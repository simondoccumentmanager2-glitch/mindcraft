import { ProgressWatch } from './progress_watch.js';
const STOPPED = 0
const ACTIVE = 1
const PAUSED = 2
const REPLACE_HOLD_MS = 10 * 60 * 1000; // the goal check is shown once per goal in this long
export const DONE_MS = 3 * 60 * 60 * 1000; // a friend's praise is shown as a finished step this long
const DONE_MAX = 4;
const ORIGINS_MAX = 3;           // a friend's messages that gave or changed the goal, kept with it
const ORIGIN_DRIFT_MS = 2 * 60 * 1000; // a goal he rewrote this long after a friend's words shows those words
// Words in a friend's ask that only the friend can judge: their taste, or a job left open to him. Live
// on 1 Dec Backcraft_ asked at 13:54 to "build a lot of stuff. you decide. you have to make sure i love
// it"; at 14:05:50 he ended the goal himself, "all six builds done, each scanned and protected",
// without showing him or asking, and Simon found the builds awful.
export const TASTE_WORDS = /\b(?:love[sd]?|like[sd]? it|enjoy|happy with|impress\w*|beautiful|pretty|nice|cool|awesome|amazing|epic|good[- ]looking|look(?:s|ing)? (?:good|great|nice)|make it good|fancy|cozy|cosy|you decide|whatever you want|your choice|up to you|surprise me|a lot of|lots of|as (?:many|much) as you)\b/gi;
// After he is told to show a friend and ask, !endGoal is held again while they haven't answered, at
// most this often and for this long: then he may end it (they may be away) and tell them it's ready.
const TASTE_AGAIN_MS = 60 * 1000;
const TASTE_WAIT_MS = 5 * 60 * 1000;
export const ANSWER_WAIT_MS = 3 * 60 * 1000; // how long a goal waits for a friend to answer his question (waitForAnswer)

// The words in text that only the friend who said them can judge, each once.
export function tasteWords(text) {
    const out = [];
    for (const m of String(text || '').matchAll(TASTE_WORDS)) {
        const w = m[0].toLowerCase();
        if (!out.includes(w)) out.push(w);
    }
    return out;
}
export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.replaced = null; // { old, at }: see noteReplaced
        this.done = [];       // what friends praised: { from, said, at, after } (see noteDone)
        this.origins = [];    // the friends' own words that gave this goal: { from, said, at } (see noteOrigin)
        this.pending_origin = null;
        this.set_at = 0;      // when the goal was last set: a friend's later words win over it (Prompter.turnNotes)
        this.idle_time = 0;
        this.cooldown = 2000;
        this.progress = new ProgressWatch(); // a goal that spends without getting anywhere is paused (pauseForNoProgress)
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
        this.takeOrigin();
        this.state = ACTIVE;
        this.prompt = prompt;
        this.progress.reset();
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
        const done = this.doneText(now);
        return `Goal check (your command has not run yet, and your friend has not seen your message): !goal replaces the goal you have now, which says:\n"${shown}"\n`
            + (done ? done.replace(/ Don't redo these,.*$/, ' Leave those out.') + '\n' : '')
            + 'If the new request comes on top of it, put what is still left of the current goal into the new one (the new job first, then the rest), so the rest isn\'t lost when the new job is done. '
            + 'If your friend wants the current goal dropped, or your new goal already holds what is left of it, reply with just SAME and your message goes out as it was. Don\'t mention this check.';
    }

    // A friend praised what he just did: that step is done. Live on 1 Dec Simon said "GOOD JOB ON THE
    // GATE!" at 11:51:58, but the goals he wrote at 12:03 and 12:13 still said to fix the gate's
    // orientation first. Every goal turn pointed him back at it, and at 12:16:45 and 12:20:34 the gate
    // skill broke the gate that was right. after: what he had just done (his last command).
    noteDone(from, said, after = '', now = Date.now()) {
        this.done = this.done.filter(d => now - d.at < DONE_MS).slice(-(DONE_MAX - 1));
        this.done.push({ from, said: String(said || '').slice(0, 200), at: now, after: String(after || '').slice(0, 160) });
    }

    // The finished steps, for his goal turns and the goal check, or ''.
    doneText(now = Date.now()) {
        const done = this.done.filter(d => now - d.at < DONE_MS);
        if (!done.length) return '';
        const clock = (t) => new Date(t).toISOString().slice(11, 16);
        return 'Done already, as your friends said: ' + done.map(d => `${d.from} at ${clock(d.at)} UTC: "${d.said}"${d.after ? ` (after your ${d.after})` : ''}`).join('; ')
            + '. Don\'t redo these, and if your goal still lists one as a step, take it out with !goal.';
    }

    // A friend's message that a !goal answers (Agent.handleMessage calls it before the command runs).
    // Live on 1 Dec Simon's 11:50:43 goal said "...and breed the cows as much as possible". His own
    // rewrites at 12:03 and 12:13 left the breeding out, the memory trim dropped the rest, and at
    // 12:25:23 he ended the goal ("That wraps the goal") with no breeding done.
    noteOrigin(from, said, now = Date.now()) {
        this.pending_origin = { from, said: String(said || '').slice(0, 300), at: now };
    }

    // At start(): the friend's words that asked for this goal go with it. A goal set while another
    // runs adds them to the ones before (a change or an addition); a new goal after none starts over.
    takeOrigin(now = Date.now()) {
        const p = this.pending_origin && now - this.pending_origin.at < 2 * 60 * 1000 ? this.pending_origin : null;
        this.pending_origin = null;
        if (this.state === STOPPED) this.origins = p ? [p] : [];
        else if (p && !this.origins.some(o => o.said === p.said)) this.origins = [...this.origins, p].slice(-ORIGINS_MAX);
    }

    _originsText() {
        const clock = (t) => new Date(t).toISOString().slice(11, 16);
        return this.origins.map(o => `${o.from} at ${clock(o.at)} UTC: "${o.said}"`).join('; ');
    }

    // For his goal turns: the friends' own words, once his own rewrite of the goal came after them.
    originText() {
        const last = this.origins.at(-1);
        if (!last || !(this.set_at - last.at > ORIGIN_DRIFT_MS)) return '';
        return `Your friends' own words for this goal (your goal text is your own rewrite; where they differ, theirs hold): ${this._originsText()}.`;
    }

    // Before !endGoal: the friends' words for the goal, to check each part is done. Once per goal.
    // Returns the note (the command is held, like a lesson check), or null.
    // A goal whose words ask for what only the friend can judge (tasteWords) is held again while
    // they haven't answered since, every TASTE_AGAIN_MS for TASTE_WAIT_MS at most.
    endNote(now = Date.now()) {
        if (this.state === STOPPED || !this.origins.length) return null;
        const key = `${this.prompt}|${this.origins.map(o => o.at).join(',')}`;
        const taste = tasteWords(this.origins.map(o => o.said).join(' '));
        if (this.end_checked === key) {
            const t = this.taste_check;
            if (!t || t.key !== key) return null;
            const heard = (this.agent?.last_player_message?.time || 0) > t.since;
            if (heard || now - t.since > TASTE_WAIT_MS || now - t.last < TASTE_AGAIN_MS) return null;
            t.last = now;
            const mins = Math.max(1, Math.round((now - t.since) / 60000));
            console.log(`[goal] held !endGoal again: no friend has answered in ${mins} min, and the goal asks for their judgement (${taste.join(', ')})`);
            return `Goal end check (your command has not run yet): your friend hasn't answered since you were told, ${mins} min ago, to show them what you made and ask what they think. `
                + `Only they can judge "${taste.join('", "')}". Keep the goal for now: if you haven't shown and asked them yet, do it; otherwise make the weakest part better while you wait. `
                + `If they still haven't answered after ${TASTE_WAIT_MS / 60000} minutes, you may end it and tell them it's ready for a look. To end it now anyway, reply with just SAME. Don't mention this check.`;
        }
        this.end_checked = key;
        if (taste.length) this.taste_check = { key, since: now, last: now };
        console.log(`[goal] held !endGoal to check the goal against the friends' words: ${this._originsText().slice(0, 160)}${taste.length ? ` (only they can judge: ${taste.join(', ')})` : ''}`);
        return `Goal end check (your command has not run yet, and your friend has not seen your message): before you end this goal, check it against your friends' own words for it: ${this._originsText()}. `
            + 'Go through each part they asked for: is it done, by what you saw (a check, a scan, a result) and not by what you remember? '
            + 'If a part is not done, go on with it instead, and put it back in your goal with !goal if your goal text lost it. '
            + (taste.length
                ? `Their words also ask for what only they can judge ("${taste.join('", "')}"), and no check or scan of yours shows that. Don't end the goal yet: show them what you made (where it is and what each part is), ask what they think and what they would change, and work on their answer. A job left to you or "a lot" is done when they are happy with it, not when your own list is. `
                    + 'If they have already told you they are happy with it, or told you to stop, reply with just SAME and your message goes out as it was. Don\'t mention this check.'
                : 'If every part is done, or a friend told you to stop, reply with just SAME and your message goes out as it was. Don\'t mention this check.');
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
        this.takeOrigin();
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
            if (this.pauseForNoProgress()) break;
            if (await this.waitForAnswer()) continue;
            // A new goal is planned first by the strong model, once, so the autopilot can carry it
            // out step by step (plan_runner.js) instead of the chat model choosing every command.
            await this.planFirst();
            // A plan's next checked step runs by itself, with no model call (plan_runner.js).
            const runner = this.agent.plan_runner;
            if (runner) {
                const find = this.agent.findBlock;
                runner.recheckFailed(find);
                if (await runner.runNext(() => this.interrupt, find)) {
                    no_command_count = 0;
                    await new Promise(r => setTimeout(r, 500));
                    continue;
                }
            }
            // A step whose CHECK is in words waits for the chat model's word on it: that turn needs no
            // command, since the autopilot runs the next step after it (live on 19 Dec at 11:52:27 and
            // 11:52:33 the reply that judged a step also ran the next one, which then ran twice).
            const judging = runner?.judging;
            const next = judging != null ? runner.nextAfterText?.(judging) : '';
            const msg = judging != null
                ? `You are self-prompting with the goal: '${this.prompt}'. AUTOPILOT: step ${judging} of your plan ran, and its CHECK is in words: start your reply with CHECK OK or CHECK FAILED. After CHECK OK you need no command: the autopilot runs ${next || 'the next step'} right after your reply. Respond:`
                : `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST contain a command with this syntax: !commandName. Respond:`;
            
            const turn_start = Date.now();
            // A goal turn runs reply after reply, until a reply has no command, or (handleMessage) a
            // reply leaves the plan's next checked step ready for the autopilot.
            let used_command = await this.agent.handleMessage('system', msg, -1);
            // A turn taken over by a friend's newer message ran nothing, but he isn't stuck: the
            // friend's reply goes on, and the goal's next turn comes after it.
            const taken_over = !used_command && (this.agent.prompter?.last_superseded_at || 0) >= turn_start;
            if (taken_over) {
                await new Promise(r => setTimeout(r, this.cooldown));
            }
            else if (!used_command) {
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

    // Once per goal: when it has no plan yet, step back (!think) on how to get it done. The step back
    // keeps its own limits (a day's count, budget room, the gap between automatic ones), and says
    // nothing when one of them stops it; the goal then runs as before.
    async planFirst() {
        const t = this.agent.thinker;
        const goal = String(this.prompt || '').trim();
        if (!t?.stepBack || !goal || this.planned_goal === goal || t.currentPlan?.()) return;
        this.planned_goal = goal;
        try {
            const text = await t.stepBack(`How to get the goal done: ${goal}`, { auto: true, why: 'new goal', key: 'goal:' + goal });
            if (text) this.agent.history?.add?.('system', text);
        } catch (err) {
            console.warn('[goal] planning first failed:', err?.message || err);
        }
    }

    // He asked a friend something and they haven't answered: the goal loop waits for the answer (up to
    // ANSWER_WAIT_MS) instead of taking turns. Live on 1 Dec 16:39-17:20 he asked Backcraft_ the same
    // question about 6 times and took about 100 goal turns while waiting. Returns true when it waited
    // (the loop then checks again before its turn), false when there is nothing to wait for.
    async waitForAnswer(now = Date.now()) {
        const q = this.openQuestion(now);
        if (!q) return false;
        console.log(`[goal] waiting up to ${Math.round((q.time + ANSWER_WAIT_MS - now) / 1000)} s for an answer to: ${q.text.slice(0, 120)}`);
        while (!this.interrupt && Date.now() < q.time + ANSWER_WAIT_MS) {
            if ((this.agent.last_player_message?.time || 0) > q.time) return true;
            if (this.agent.isIdle && !this.agent.isIdle()) return false; // something started him (a friend's command, a mode): take turns again
            await new Promise(r => setTimeout(r, 1000));
        }
        if (!this.interrupt && (this.agent.last_player_message?.time || 0) <= q.time) {
            this.answer_waited = q.time;
            this.agent.history?.add?.('system', `Nobody answered your question in ${Math.round(ANSWER_WAIT_MS / 60000)} minutes ("${q.text.slice(0, 100)}"). Don't ask it again: decide yourself what is best, within what your friends have told you, and go on.`);
            console.log('[goal] no answer came; he decides himself.');
        }
        return true;
    }

    // His last chat line, when it asked a friend something within ANSWER_WAIT_MS, no player has spoken
    // since, and he hasn't already waited on it: { text, time }, else null.
    openQuestion(now = Date.now()) {
        const said = (this.agent.recent_said || []).at(-1);
        if (!said || now - said.time > ANSWER_WAIT_MS || this.answer_waited === said.time) return null;
        if ((this.agent.last_player_message?.time || 0) > said.time) return null;
        const text = String(said.text).replace(/![a-zA-Z]\w*(\([^)]*\))?/g, ' ');
        if (!/\?/.test(text)) return null;
        const names = [...new Set((this.agent.player_messages || []).map(m => m.from))].filter(Boolean);
        const asked = /\b(you|your)\b/i.test(text) || names.some(n => text.toLowerCase().includes(String(n).toLowerCase()));
        return asked ? { text: text.replace(/\s+/g, ' ').trim(), time: said.time } : null;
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

    // The goal has spent a lot in one spot while most tries failed (progress_watch.js): it is paused,
    // and he says so once, with the numbers, so a friend can tell him to go on or how. Checked before
    // each goal turn. A friend's words, or his own !goal, start it again.
    pauseForNoProgress(now = Date.now()) {
        const pos = this.agent.bot?.entity?.position;
        let usd;
        try { usd = this.agent.prompter?.chat_model?.tracker?.current?.()?.total_usd; } catch { usd = undefined; }
        this.progress.note(now, pos, usd);
        const stuck = this.progress.check(now, this.agent.coder?.recent_runs || [], this.agent.last_player_message?.time || 0);
        if (!stuck) return false;
        const goal = String(this.prompt || '').replace(/\s+/g, ' ').trim();
        const short = goal.length > 120 ? goal.slice(0, 119) + '…' : goal;
        const numbers = `$${stuck.spent.toFixed(2)} of AI budget used in the last ${stuck.minutes} minutes, all within ${stuck.moved} blocks of one spot, and ${stuck.fails} of ${stuck.tries} tries failed`;
        this.agent.openChat(`I'm not getting anywhere: ${numbers}. So I'm pausing my goal "${short}" to save budget. Tell me to go on, or how you want me to do it.`);
        this.agent.history?.add?.('system', `Your goal "${short}" is paused because it was going nowhere: ${numbers}. `
            + 'Set it again with !goal when a friend says to go on, or when you have a different way to do it.');
        console.warn(`[goal] paused, no progress: ${numbers} (${short})`);
        this.state = PAUSED;
        this.progress.reset();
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

    async stopLoop(why = '') {
        // you can call this without await if you don't need to wait for it to finish
        if (this.interrupt)
            return;
        console.log('stopping self-prompt loop' + (why ? `: ${why}` : ''))
        this.stop_why = why; // said when a reply's command is dropped because of it (Agent.interruptWhy)
        this.interrupt = true;
        while (this.loop_active) {
            await new Promise(r => setTimeout(r, 500));
        }
        this.interrupt = false;
    }

    async stop(stop_action=true) {
        if (!this.interrupt) this.stop_why = 'your goal was stopped';
        this.interrupt = true;
        if (stop_action)
            await this.agent.actions.stop();
        this.stopLoop();
        this.state = STOPPED;
    }

    async pause() {
        if (!this.interrupt) this.stop_why = 'your goal was paused';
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
            this.stopLoop('a friend\'s message came in, and you ran a command for it');
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}