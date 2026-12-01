const STOPPED = 0
const ACTIVE = 1
const PAUSED = 2
const REPLACE_HOLD_MS = 10 * 60 * 1000; // the goal check is shown once per goal in this long
export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.replaced = null; // { old, at }: see noteReplaced
        this.set_at = 0;      // when the goal was last set: a friend's later words win over it (Prompter.turnNotes)
        this.idle_time = 0;
        this.cooldown = 2000;
    }

    start(prompt) {
        console.log('Self-prompting started.');
        if (!prompt) {
            if (!this.prompt)
                return 'No prompt specified. Ignoring request.';
            prompt = this.prompt;
            if (!this.set_at) this.set_at = Date.now();
        }
        else this.set_at = Date.now();
        this.noteReplaced(prompt);
        this.state = ACTIVE;
        this.prompt = prompt;
        // A goal loop already running takes the new goal at its next turn ("already active, ignoring
        // request" read as if the new goal had been dropped).
        if (this.loop_active) console.log(`[goal] set; the goal loop already running goes on with it: ${String(prompt).replace(/\s+/g, ' ').slice(0, 120)}`);
        else this.startLoop();
    }

    // A goal he replaces with a different one, which his next prompts show him for a while
    // (Prompter.turnNotes). Live on 30 Nov at 18:15 he set his own plan as the goal over the one he
    // was given at 17:58, and "15 bookshelves" and "keep working until it's done" were gone from it.
    noteReplaced(prompt, now = Date.now()) {
        const old = String(this.prompt || '').trim();
        if (this.state === STOPPED || !old) this.replaced = null; // a new goal, not a change
        else if (String(prompt || '').trim() !== old) this.replaced = { old: this.prompt, at: now };
    }

    // Before !goal replaces a goal he still has: the goal check (the command is held, like a lesson
    // check), once per goal every 10 minutes, or null. Live on 1 Dec at 11:47 "now replant the entire
    // field" got a goal for the replanting alone: "After that, get back to the cow pen" went with the
    // old goal, he said "Hanging tight here until you tell me what's next", and Simon had to give the
    // cow pen goal again at 11:50. The note after a goal is replaced (noteReplaced) came too late.
    replaceNote(prompt, now = Date.now()) {
        const old = String(this.prompt || '').trim();
        const next = String(prompt || '').trim();
        if (this.state === STOPPED || !old || !next || next === old || next.includes(old)) return null;
        if (this.replace_held?.old === old && now - this.replace_held.at < REPLACE_HOLD_MS) return null;
        this.replace_held = { old, at: now };
        const shown = old.length > 600 ? old.slice(0, 600) + '…' : old;
        console.log(`[goal] held a new goal to show the one it replaces: "${shown.slice(0, 120)}"`);
        return `Goal check (your command has not run yet, and your friend has not seen your message): !goal replaces the goal you have now, which says:\n"${shown}"\n`
            + 'If the new request comes on top of it, put what is still left of the current goal into the new one (the new job first, then the rest), so the rest isn\'t lost when the new job is done. '
            + 'If your friend wants the current goal dropped, or your new goal already holds what is left of it, reply with just SAME and your message goes out as it was. Don\'t mention this check.';
    }

    isActive() {
        return this.state === ACTIVE;
    }

    isStopped() {
        return this.state === STOPPED;
    }

    isPaused() {
        return this.state === PAUSED;
    }

    async handleLoad(prompt, state) {
        if (state == undefined)
            state = STOPPED;
        this.state = state;
        this.prompt = prompt;
        if (state !== STOPPED && !prompt)
            throw new Error('No prompt loaded when self-prompting is active');
        if (state === ACTIVE) {
            await this.start(prompt);
        }
    }

    setPromptPaused(prompt) {
        this.set_at = Date.now();
        this.noteReplaced(prompt);
        this.prompt = prompt;
        this.state = PAUSED;
    }

    async startLoop() {
        if (this.loop_active) {
            console.warn('Self-prompt loop is already active. Ignoring request.');
            return;
        }
        console.log('starting self-prompt loop')
        this.loop_active = true;
        let no_command_count = 0;
        const MAX_NO_COMMAND = 3;
        while (!this.interrupt) {
            if (this.pauseForBudget()) break;
            const msg = `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST contain a command with this syntax: !commandName. Respond:`;
            
            let used_command = await this.agent.handleMessage('system', msg, -1);
            if (!used_command) {
                no_command_count++;
                if (no_command_count >= MAX_NO_COMMAND) {
                    // Said in plain words, so a friend knows he is stuck rather than idle, and kept
                    // in his history, so his next reply knows the goal has ended.
                    const goal = String(this.prompt || '').replace(/\s+/g, ' ').trim();
                    const short = goal.length > 120 ? goal.slice(0, 119) + '…' : goal;
                    let out = `I've stopped working on my goal "${short}": my last ${MAX_NO_COMMAND} turns on it ran no command, so I seem to be stuck. Tell me how you want me to go on.`;
                    this.agent.openChat(out);
                    this.agent.history?.add?.('system', `Your goal "${short}" was stopped: your last ${MAX_NO_COMMAND} turns on it ran no command. Set it again with !goal when you know the next step.`);
                    console.warn(`[goal] stopped after ${MAX_NO_COMMAND} turns with no command: ${short}`);
                    this.state = STOPPED;
                    break;
                }
            }
            else {
                no_command_count = 0;
                await new Promise(r => setTimeout(r, this.cooldown));
            }
        }
        console.log('self prompt loop stopped')
        this.loop_active = false;
        this.interrupt = false;
    }

    // The month's AI budget is used up: the goal is paused, not stopped, and he says so once. He never
    // switches to a cheaper model to keep going (Simon, 1 Dec: on Haiku he "just becomes" worse).
    // Before, each goal turn got an empty answer, and after three the goal ended with "I seem to be
    // stuck", which hid the reason. Checked before each goal turn, so a turn already under way ends
    // normally. Once there is budget again, a friend's !goal takes it up again (it stays paused across a restart).
    pauseForBudget() {
        const chat = this.agent.prompter?.chat_model;
        if (!chat?._overMonthlyBudget?.()) return false;
        const goal = String(this.prompt || '').replace(/\s+/g, ' ').trim();
        const short = goal.length > 120 ? goal.slice(0, 119) + '…' : goal;
        const cap = chat._monthlyCap?.();
        this.agent.openChat(`I've used up this month's AI budget${cap ? ` ($${cap})` : ''}, so I'm pausing my goal "${short}" and staying put. `
            + `I can't think or talk until next month, or until the budget is raised.`);
        this.agent.history?.add?.('system', `Your goal "${short}" is paused: this month's AI budget is used up.`);
        console.warn(`[goal] paused: this month's AI budget is used up (${short})`);
        this.state = PAUSED;
        return true;
    }

    update(delta) {
        // automatically restarts loop
        if (this.state === ACTIVE && !this.loop_active && !this.interrupt) {
            if (this.agent.isIdle())
                this.idle_time += delta;
            else
                this.idle_time = 0;

            if (this.idle_time >= this.cooldown) {
                console.log('Restarting self-prompting...');
                this.startLoop();
                this.idle_time = 0;
            }
        }
        else {
            this.idle_time = 0;
        }
    }

    async stopLoop() {
        // you can call this without await if you don't need to wait for it to finish
        if (this.interrupt)
            return;
        console.log('stopping self-prompt loop')
        this.interrupt = true;
        while (this.loop_active) {
            await new Promise(r => setTimeout(r, 500));
        }
        this.interrupt = false;
    }

    async stop(stop_action=true) {
        this.interrupt = true;
        if (stop_action)
            await this.agent.actions.stop();
        this.stopLoop();
        this.state = STOPPED;
    }

    async pause() {
        this.interrupt = true;
        await this.agent.actions.stop();
        this.stopLoop();
        this.state = PAUSED;
    }

    shouldInterrupt(is_self_prompt) { // to be called from handleMessage
        return is_self_prompt && (this.state === ACTIVE || this.state === PAUSED) && this.interrupt;
    }

    handleUserPromptedCmd(is_self_prompt, is_action) {
        // if a user messages and the bot responds with an action, stop the self-prompt loop
        if (!is_self_prompt && is_action) {
            this.stopLoop();
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}