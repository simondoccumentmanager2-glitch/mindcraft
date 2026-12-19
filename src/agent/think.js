import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { describe } from './reflection.js';
import { gameFactsText, briefFactsText } from './game_facts.js';
import { firstSentence } from './new_commands.js';
import { questionMatch } from './research.js';

// Stepping back (!think): when a job is big or new, a result says he can't, or the same thing
// keeps failing, one request to the strongest model the day's budget allows (Opus, else Sonnet)
// works the problem through the way an expert player would: what has to be true at the end, what
// is known (his state, the last minutes of results, his memory and lessons, the game's own data
// for his version, earlier research), what isn't and how to find out, two or three ways to do
// it and how each could fail, and then the chosen way as steps, each with a check that shows it
// worked. The plan stays in his prompt ($PLAN, the cached part) while the cheaper chat model
// works through it, until the goal changes. Nothing here knows any job: the model plans from
// what it is given, and it may search the trusted sites (research.js) for a fact it lacks.
//
// It starts by itself when the same command fails the same way 3 times in a row (Learning's
// repeatNote), only while today's budget has room: for the same problem at most once every 10
// minutes, for a new one 3 minutes after the last. Plans go into the experience log, so his
// look-back sees which plans worked.

const PLAN_MAX_CHARS = 2800;

// A step back's answer cut to fit his prompt, keeping its PLAN whole: the thinking before it (PROBLEM,
// KNOW, OPTIONS) goes first, whole lines from its end, and only a plan too long by itself loses its last
// steps, at a step's end. Live on 19 Dec at 10:47:33 a 2,400-character cut of the whole answer ended
// inside step 3 ("DO:…"), so steps 3 on (the trip, the portal, the bastion) never reached the autopilot.
export function fitPlan(text, max = PLAN_MAX_CHARS) {
    const t = String(text || '').trim();
    if (t.length <= max) return t;
    const at = t.search(/^\s*PLAN:/m);
    const lines = (s) => s.split('\n');
    const fill = (ls, room) => { const out = []; let n = 0; for (const l of ls) { if (n + l.length + 1 > room) break; out.push(l); n += l.length + 1; } return out; };
    if (at < 0) return fill(lines(t), max - 2).join('\n') + '\n…';
    const head = t.slice(0, at).trim(), plan = t.slice(at).trim();
    if (plan.length + 2 <= max) {
        const room = max - plan.length - 2;
        const hl = head ? fill(lines(head), room) : [];
        // The line that did not fit, cut to the room left (a long KNOW line is worth its first part).
        const used = hl.reduce((n, l) => n + l.length + 1, 0), next = head ? lines(head)[hl.length] : null;
        if (next && room - used > 80) hl.push(next.slice(0, room - used - 2).trimEnd() + '…');
        return (hl.length ? hl.join('\n') + '\n' : '') + plan;
    }
    const kept = fill(lines(plan), max - 60);
    return kept.join('\n') + '\n(The rest of the plan was cut: it was too long. !think again when you get there.)';
}
const AUTO_GAP_MS = 10 * 60 * 1000;       // the same problem again
// A different problem (another command, or the same one failing another way) waits less. Live on 30
// Nov the 20:25:21 step back was about finding cows; from 20:33:56 !collectBlocks failed 7 times in
// 33 s with "No wheat nearby to collect.", and no step back could start until 20:35:21.
const NEW_PROBLEM_GAP_MS = 3 * 60 * 1000;
// He works on a plan before asking for another: for 5 minutes, or until he has run as many commands
// since it was made as it has steps (planSteps), at least 2. Live on 1 Dec the 13:11:25 plan's three
// ways were all tried by 13:13:07 (17 commands), yet !think was refused at 13:13:07 and 13:14:02,
// though the plan says to !think again when a check fails; with no plan left he reached for !explore,
// which would have left the cow he was leading behind.
const MANUAL_GAP_MS = 5 * 60 * 1000;
const MIN_COMMANDS = 2;
const PLAN_TTL_MS = 2 * 60 * 60 * 1000;     // a plan for a goal: until the goal changes, at most this long
const LOOSE_PLAN_TTL_MS = 30 * 60 * 1000;   // a plan made with no goal set
const RECENT_MS = 15 * 60 * 1000;
const RECENT_CHARS = 9000;
// What the friends said before that, back this far: their wishes outlast the 15 minutes. Live on 30
// Nov the 20:14:59 step back did not see Simon's 19:56:36 "remember. dont kill them. you're making a
// cow pen" (the memory had lost it too), and its plan went on with the hunt.
const FRIENDS_MS = 60 * 60 * 1000;
const FRIENDS_CHARS = 2500;

const SYSTEM = (version) => `You are the part of a Minecraft bot that steps back to think when a job is big or new, when a result says it can't do something, or when the same thing keeps failing. The bot plays Minecraft Java Edition ${version} on a multiplayer server with its friends. An autopilot carries out your plan: for each step it runs the step's DO commands in order as one chain, then reads the step's CHECK from the world, and goes on to the next step with no model call. A cheaper model takes over only when a chain fails or a check fails, and it sees the plan in every prompt until the goal changes, so the plan must be clear on its own.

Think it through like an expert player and a careful engineer:
1. The problem in one sentence: what has to be true when the job is done, in the friend's own words and numbers.
2. What is known that matters: from the state, the recent results, the game data and the saved research below. Do the arithmetic: how many of each item are needed, how many are held, how many crafts or trips that makes, and how many free inventory slots the job needs for what it will pick up (each kind of item, and each full stack, takes a slot).
3. What is not known yet, and the command that finds out each one. When something keeps failing, list the likely causes and the cheapest check that tells them apart.
4. Two or three ways to do it, and how each could fail. Choose one and say why.
5. The plan: numbered steps, each on one line: what it does, then DO: the commands from the list below that do it, written one after another exactly as called (up to 8; a long or repeated job is one !newAction with the whole job in words), then CHECK: the checks the world can show once it worked, joined with and (or with or, when any one of them is enough). The checks are has("item", n) (at least n in the inventory; "*_log" matches any name ending so), at(x, y, z, r) (standing within r blocks), block(x, y, z, "name") (that block there, "air" for empty), near("name", r) (such a block within r), free(n) (at least n empty inventory slots), dimension("overworld" or "the_nether" or "the_end"), wearing("item") (worn, or in hand), day() and night(); not before a check turns it round (not has("item", 1): none left). Use them wherever they can show the step worked, and a check that is already true before the step is no check. Only where nothing the world shows can tell, write the CHECK in words: the autopilot then hands that step's result to the cheaper model. Steps that need a friend's answer or a look at how something looks have no DO. Where a step follows one of its LESSONS, end the step with (lesson N). When the job will pick things up and the free slots are too few, the first step makes room: store what isn't needed in a chest, or discard junk away from where the work is.
6. What to do when a check fails: what it would mean and what to try next. Write that only under IF A CHECK FAILS, never as numbered steps: the autopilot runs every numbered step in order, so a step "if that fails, ..." runs after the one before it worked.
For something made for a friend (a build, a farm, a pen, a path), say in KNOW how the finished thing should look and why they would like it, from their words; after each piece the CHECK also looks at it (!viewArea) and names what looks plain, unfinished or out of place, and the next step fixes the worst of that before moving on; when it is done, a step takes real pictures with !lookAtArea and a question about how it looks and fixes what they show; the last step shows it to the friend and asks what they would change.

Use only the commands listed. Respect everything the friends asked for or forbade: their standing orders, their words quoted in the memory and what they said; where they changed their mind, their newest words win, over the goal too, and a plan step that goes against them must not be in the plan. The question (WHY YOU ARE THINKING), the memory's other notes and an older plan are the bot's own words and can be wrong: a limit that only they state (a "can't" or "not allowed") may be the bot's own guess, so where the goal or a friend's words ask for what it rules out, the goal and the friend win. Places and counts in the memory or the goal can be out of date: where the recent results show a place used up or a fact wrong, trust the results and plan around it. A step that takes from or changes something (water, blocks, a gate, a pen) must not undo what is already finished: a protected area, a finished build, a done part of the goal or animals kept behind a gate; plan to get it elsewhere, or to ask the friend. Prefer few, robust steps over clever ones. If the job can't be done with what the bot has and can get, say so plainly and plan how to tell the friend.
You may search the trusted sites for a fact you need and don't know for ${version}; most of the time the data below is enough.

Reply in this format, plain text without markdown, under 2400 characters, with PROBLEM, KNOW, DON'T KNOW and OPTIONS short (a line or two each), so the PLAN has the room:
PROBLEM: ...
KNOW: ...
DON'T KNOW: ... (find out with !...)
OPTIONS: 1) ... (fails if ...) 2) ... (fails if ...) Chosen: ... because ...
PLAN:
1. ... DO: !... !... CHECK: has("...", n)
2. ... DO: !... CHECK: at(x, y, z, 2)
IF A CHECK FAILS: ...`;

const cut = (t, n) => { t = String(t ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const hhmm = (iso) => String(iso || '').slice(11, 16);

// The chat prompt's cached middle says where the plan is instead of holding it: a new plan rewrote that
// middle and the whole conversation after it in the cache, 30-35k tokens ($0.08-0.09) a plan, and live
// on 19 Dec from 12:28 to 12:34 he made 4 plans. The plan is in the conversation, where !think put it
// (Thinker.planTurnIfMissing puts it back when it leaves with older turns); the code prompt keeps it.
export const PLAN_POINTER = 'YOUR PLAN: a plan you made with !think is in the conversation (its turn starts "YOUR PLAN", or has "Your plan, which stays in your prompt"); the turn notes say which one is yours now and how far the autopilot got. Work through its steps and compare each result with its CHECK. When a check fails, don\'t repeat the step: !think again with what you learned. Where it and your goal or a friend\'s words differ, theirs win.';

// The lines that show a turn holds the whole plan: its first and last numbered steps.
export function planKeys(text) {
    const steps = String(text || '').split('\n').map(l => l.trim()).filter(l => /^\d+\.\s/.test(l));
    if (!steps.length) return [String(text || '').trim().slice(0, 100)].filter(Boolean);
    return [...new Set([steps[0], steps[steps.length - 1]])].map(l => l.slice(0, 100));
}

// The lessons a plan says its steps follow: "(lesson 3)", "(lessons 2 and 5)", "(lesson 1, 4)".
const CITATION = /\s*\((?:following |per |from )?lessons?\s+(\d+(?:\s*(?:,|and|&|\+)\s*\d+)*)\)/gi;
export function lessonsCited(text) {
    const out = new Set();
    for (const m of String(text || '').matchAll(CITATION))
        for (const n of m[1].match(/\d+/g)) out.add(Number(n));
    return [...out];
}
export function stripCitations(text) {
    return String(text || '').replace(CITATION, '');
}

// The numbered steps of a plan's PLAN part, each with the commands it names.
export function planSteps(text) {
    let part = String(text ?? '');
    const at = part.search(/^PLAN:/m);
    if (at >= 0) part = part.slice(at);
    const end = part.search(/^IF A CHECK FAILS/m);
    if (end > 0) part = part.slice(0, end);
    return [...part.matchAll(/^[ \t]*(\d+)[.)][ \t]+(.+)$/gm)]
        .map(m => ({ n: Number(m[1]), text: m[2].trim(), commands: [...new Set(m[2].match(/![a-zA-Z]+/g) || [])] }));
}

function readRecent(file, since) {
    if (!file || !existsSync(file)) return [];
    try {
        // Only the end of the file: it can be many megabytes.
        const text = readFileSync(file, 'utf8');
        const tail = text.length > 400000 ? text.slice(text.length - 400000) : text;
        const out = [];
        for (const line of tail.split('\n')) {
            if (!line.trim()) continue;
            try { const e = JSON.parse(line); if (e.t >= since) out.push(e); } catch { /* half a line */ }
        }
        return out;
    } catch {
        return [];
    }
}

export class Thinker {
    constructor(agent, dir = null) {
        this.agent = agent;
        this.fp = `${dir || `./bots/${agent.name}/learned`}/plan.json`;
        this.plan = this._load();
        this.thinking = false;
        this.last_auto = 0;
        this.last_auto_key = ''; // the problem the last automatic step back was about (Learning's failureKey)
        this.last_manual = 0;
        this.ran = []; // the commands he has run since the last plan was made (noteCommand)
    }

    // Agent.handleMessage, after each command he runs.
    noteCommand(name) {
        if (!name || name === '!think') return;
        this.ran.push(name);
        if (this.ran.length > 50) this.ran.shift();
    }

    // Why he can't ask for another plan yet, or '' once he has worked through the one he has: since
    // it was made he ran as many commands as it has steps, or each command its steps name (and at
    // least MIN_COMMANDS), or the gap is over.
    notThroughText(now = Date.now()) {
        if (now - this.last_manual >= MANUAL_GAP_MS) return '';
        const steps = planSteps(this.plan?.text);
        const need = Math.max(MIN_COMMANDS, steps.length);
        const ran = new Set(this.ran);
        const left = steps.filter(st => st.commands.length && !st.commands.some(c => ran.has(c)));
        const tried_each = steps.some(st => st.commands.length) && !left.length;
        if (this.ran.length >= need || (tried_each && this.ran.length >= MIN_COMMANDS)) return '';
        const mins = Math.max(1, Math.ceil((this.last_manual + MANUAL_GAP_MS - now) / 60000));
        return `you stepped back ${Math.round((now - this.last_manual) / 60000)} min ago and have run ${this.ran.length} command${this.ran.length === 1 ? '' : 's'} since; `
            + `work on that plan first${left.length ? ` (not run yet: ${left.map(st => `step ${st.n}, ${st.commands.join(' or ')}`).join('; ')})` : ''}. `
            + `!think opens again once you have run ${need} since the plan${left.length ? ' or tried each step' : ''}, or in ${mins} min`;
    }

    _load() {
        try {
            if (existsSync(this.fp)) {
                const p = JSON.parse(readFileSync(this.fp, 'utf8'));
                return p && typeof p.text === 'string' ? p : null;
            }
        } catch (err) {
            console.warn('[think] could not read the saved plan:', err.message);
        }
        return null;
    }

    _save() {
        try {
            mkdirSync(this.fp.replace(/\/[^/]+$/, ''), { recursive: true });
            writeFileSync(this.fp + '.tmp', JSON.stringify(this.plan, null, 2));
            renameSync(this.fp + '.tmp', this.fp);
        } catch (err) {
            console.warn('[think] could not save the plan:', err.message);
        }
    }

    goal() {
        const sp = this.agent?.self_prompter;
        return sp && !sp.isStopped() ? String(sp.prompt || '').trim() : '';
    }

    // The plan, while it still belongs to what he is doing: made for the goal he has now (or with
    // no goal, in the last half hour), and not too old.
    currentPlan(now = Date.now()) {
        const p = this.plan;
        if (!p?.text) return null;
        const age = now - Date.parse(p.at);
        if (!(age >= 0)) return null;
        const goal = this.goal();
        // The same goal, or the same goal reworded (he re-sets it with a spot struck out).
        if (p.goal) return goal && (p.goal === goal || questionMatch(p.goal, goal) >= 0.6) && age < PLAN_TTL_MS ? p : null;
        return age < LOOSE_PLAN_TTL_MS ? p : null;
    }

    // For the prompt ($PLAN): the plan, and the game's facts about what his goal names (a recipe
    // line keeps "a book needs 3 leather", said at 18:53 on 30 Nov, from steering a hunt).
    promptText(now = Date.now(), { pointer = false } = {}) {
        let out = '';
        const goal = this.goal();
        const version = this.agent?.bot?.version;
        if (goal && version) {
            if (this._facts_for !== goal + version) {
                this._facts_for = goal + version;
                this._facts = briefFactsText(version, goal, { max: 6, maxChars: 900 });
            }
            if (this._facts) out += this._facts + '\n';
        }
        if (pointer) return out + PLAN_POINTER + '\n';
        const p = this.currentPlan(now);
        if (p) out += `YOUR PLAN (you made it with !think at ${hhmm(p.at)}${p.goal ? ' for your current goal' : ''}): work through the steps and compare each result with its CHECK. When a check fails, don't repeat the step: !think again with what you learned. Where it and your goal or a friend's words differ, theirs win.\n${p.text}\n`;
        return out;
    }

    // The turn to add to his conversation when the current plan is not in it whole (it left with the
    // older turns saved to memory), or null. See PLAN_POINTER.
    planTurnIfMissing(turns, now = Date.now()) {
        const p = this.currentPlan(now);
        if (!p?.text) return null;
        const keys = planKeys(p.text);
        if ((turns || []).some(t => typeof t?.content === 'string' && keys.every(k => t.content.includes(k)))) return null;
        return `YOUR PLAN (you made it with !think at ${hhmm(p.at)}${p.goal ? ' for your current goal' : ''}; it is still your plan, so it is put back here as older talk leaves the conversation):\n${p.text}`;
    }

    // For the turn notes: which plan in the conversation is his now.
    planNote(now = Date.now()) {
        const p = this.currentPlan(now);
        if (p) return `Your plan now: the one you made with !think at ${hhmm(p.at)} (in the conversation).`;
        const old = this.plan?.at ? now - Date.parse(this.plan.at) : Infinity;
        if (old >= 0 && old < 2 * 3600 * 1000) return `You have no plan now: the one from ${hhmm(this.plan.at)} in the conversation was for an earlier goal.`;
        return '';
    }

    // Today's spend is under today's budget (the code model's own reckoning), so an automatic
    // step back has room. A step back he asks for himself is always allowed within the daily cap.
    budgetRoom() {
        const m = this.agent?.prompter?.code_model;
        try {
            const cap = m?._monthlyCap?.();
            if (!m?.tracker || !cap) return true;
            const cur = m.tracker.current();
            const day = new Date().toISOString().slice(0, 10);
            return (cur.by_day?.[day] || 0) < m._dayBudget(cap, cur);
        } catch {
            return true;
        }
    }

    // Why a step back can't start now, or '' if it can. key: the problem an automatic one is about.
    blocked(auto, now = Date.now(), key = '') {
        const R = this.agent?.research;
        if (this.thinking) return 'you are already thinking';
        if (R && R.used('think', now) >= R.limit('think')) return `you have used today's ${R.limit('think')} step backs`;
        if (auto) {
            const gap = key && key !== this.last_auto_key ? NEW_PROBLEM_GAP_MS : AUTO_GAP_MS;
            if (now - this.last_auto < gap) return `you stepped back less than ${Math.round(gap / 60000)} minutes ago`;
            if (!this.budgetRoom()) return "today's budget is used up";
        } else {
            const not_yet = this.notThroughText(now);
            if (not_yet) return not_yet;
        }
        return '';
    }

    async _commandList() {
        try {
            const { actionsList } = await import('./commands/actions.js');
            const { queryList } = await import('./commands/queries.js');
            const { recallList } = await import('./commands/recall.js');
            const blocked = this.agent?.blocked_actions || [];
            return [...queryList, ...recallList, ...actionsList]
                .filter(c => !blocked.includes(c.name))
                .map(c => `${c.name}${c.params ? `(${Object.keys(c.params).join(', ')})` : ''}: ${firstSentence(c.description, 140)}`)
                .join('\n');
        } catch (err) {
            return `(the command list could not be read: ${err.message})`;
        }
    }

    async _state() {
        const parts = [];
        try {
            const { getCommand } = await import('./commands/index.js');
            for (const name of ['!stats', '!inventory', '!nearbyBlocks', '!entities']) {
                const c = getCommand(name);
                // !inventory ends its item list with the free slots (queries.js), for a plan's arithmetic.
                if (c) parts.push(cut(await c.perform(this.agent), 2500));
            }
        } catch (err) {
            parts.push(`(the state could not be read: ${err.message})`);
        }
        // The chests he opened, from his own record (a memory trim cut the searched ones on 19 Dec).
        try {
            const { openedListText } = await import('./library/containers.js');
            const t = this.agent?.bot ? openedListText(this.agent.bot, 12) : '';
            if (t) parts.push(`CHESTS YOU OPENED (newest first, with what was in them):\n${t}`);
        } catch { /* best effort */ }
        return parts.join('\n');
    }

    // Everything the step back is given, as one text.
    async context(problem, now = Date.now()) {
        const A = this.agent;
        const goal = this.goal();
        const version = A?.bot?.version || 'unknown';
        const about = `${goal}\n${problem}`;
        const sp = A?.self_prompter;
        const origins = goal && sp?.origins?.length ? sp._originsText?.() || '' : '';
        const read = readRecent(A?.experience?.file, new Date(now - FRIENDS_MS).toISOString());
        const recent_since = new Date(now - RECENT_MS).toISOString();
        const recent = read.filter(e => e.t >= recent_since).map(describe).filter(Boolean).join('\n');
        const earlier = read.filter(e => e.t < recent_since && e.kind === 'player').map(describe).filter(Boolean).join('\n');
        const L = A?.learning;
        // Numbered, so a plan step can say which it follows (lessonsCited).
        this.shown_lessons = L ? L.relevantLessons(about, 10).map(x => x.l) : [];
        const lessons = this.shown_lessons.map((l, i) => `${i + 1}. ${l.text}`).join('\n');
        const skills = L ? L.visibleSkills().map(s => `- ${s.name}: ${cut(s.description, 160)}`).join('\n') : '';
        // How to get each thing (with what goes into it, one level down), then the full facts.
        const facts = version !== 'unknown' ? [briefFactsText(version, about, { max: 6, maxChars: 1200 }),
            gameFactsText(version, about, { max: 3, maxChars: 1800 })].filter(Boolean).join('\n') : '';
        const research = (A?.research?.related(about, 3, now) || []).map(a => `- Q: ${a.q}\n  A: ${a.answer}`).join('\n');
        const prev = this.currentPlan(now);
        const sections = [
            `WHY YOU ARE THINKING: ${problem}`,
            `GOAL: ${goal || '(no goal set)'}${origins ? `\nTHE FRIENDS' OWN WORDS THAT GAVE THE GOAL: ${origins}` : ''}`,
            A?.orders?.thinkText?.() || '',
            A?.updates?.thinkText?.() || '',
            `STATE NOW:\n${await this._state()}`,
            earlier ? `WHAT THE FRIENDS SAID EARLIER (${Math.round(RECENT_MS / 60000)} to ${Math.round(FRIENDS_MS / 60000)} minutes ago, oldest first; newer words win over older ones, over the memory and over the goal):\n${earlier.length > FRIENDS_CHARS ? '…' + earlier.slice(earlier.length - FRIENDS_CHARS) : earlier}` : '',
            `RECENT (the last ${Math.round(RECENT_MS / 60000)} minutes, oldest first):\n${recent.length > RECENT_CHARS ? '…' + recent.slice(recent.length - RECENT_CHARS) : recent || '(nothing yet)'}`,
            `MEMORY (what the bot keeps between restarts; the friends' wishes are in it):\n${A?.history?.memory || '(none)'}`,
            lessons ? `LESSONS IT LEARNED:\n${lessons}` : '',
            skills ? `SAVED SKILLS (run with !runSkill):\n${skills}` : '',
            facts,
            research ? `SAVED RESEARCH:\n${research}` : '',
            prev ? `THE PLAN IT MADE AT ${hhmm(prev.at)} (now being replaced):\n${prev.text}` : '',
            `COMMANDS:\n${await this._commandList()}`,
        ];
        return sections.filter(Boolean).join('\n\n');
    }

    // Steps back on the problem and keeps the plan. Returns the text for the bot.
    async stepBack(problem, { auto = false, why = auto ? 'repeated failure' : 'asked', key = '' } = {}, now = Date.now()) {
        problem = String(problem || '').trim() || (this.goal() ? `How to get the goal done: ${this.goal()}` : '');
        if (!problem) return 'Say what to think about, like !think("how to get 15 bookshelves around the table").';
        const no = this.blocked(auto, now, key);
        if (no) return auto ? '' : `Not now: ${no}.`;
        const code = this.agent?.prompter?.code_model;
        if (typeof code?.ask !== 'function') return auto ? '' : 'Thinking ahead is not available with this model.';
        this.thinking = true;
        if (auto) { this.last_auto = now; this.last_auto_key = key; } else this.last_manual = now;
        this.agent?.research?.count('think', now);
        const strong = code.upgrade?.model;
        const model = strong && code._pickModel?.() === strong ? strong : code._baseModel?.() || null;
        const version = this.agent?.bot?.version || 'unknown';
        const spend0 = this.agent?.experience?.spendNow?.();
        try {
            const user = await this.context(problem, now);
            const sites = this.agent?.research?.sites?.() || [];
            const tools = sites.length ? [
                { type: 'web_search_20260209', name: 'web_search', max_uses: 2, allowed_domains: sites },
                { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 1, allowed_domains: sites, max_content_tokens: 6000 },
            ] : null;
            const effort = this.agent?.prompter?.profile?.research?.think_effort || 'medium';
            let r = await code.ask({ system: SYSTEM(version), user, model, tools, effort, max_tokens: 16000, label: 'think' });
            if (r.error && r.status === 400 && tools) {
                // The web tools may be what was refused: think without them rather than not at all.
                console.warn(`[think] the request was refused (${r.error}); thinking again without the web tools.`);
                r = await code.ask({ system: SYSTEM(version), user, model, effort, max_tokens: 16000, label: 'think' });
            }
            const spend1 = this.agent?.experience?.spendNow?.();
            const cost = spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e4) / 1e4 : null;
            if (r.error || !r.text) {
                console.warn(`[think] no plan: ${r.error || 'empty answer'}`);
                return auto ? '' : `Thinking failed (${r.error || 'no answer'}). Go on with what you know.`;
            }
            // The lessons its steps follow count toward keeping them (learning.js lessonWorth); the
            // numbers are only for this, so they come out of the plan he sees.
            const cited = lessonsCited(r.text);
            const followed = cited.map(n => this.shown_lessons?.[n - 1]).filter(Boolean);
            if (followed.length && this.agent?.learning?.noteLessonsUsed?.(followed, now))
                console.log(`[think] the plan follows ${followed.length} lesson(s): ${followed.map(l => `"${cut(l.text, 80)}"`).join(', ')}`);
            const plain = stripCitations(r.text);
            const text = fitPlan(plain, PLAN_MAX_CHARS);
            this.plan = { text, at: new Date(now).toISOString(), goal: this.goal(), why, problem: cut(problem, 400), model: r.model, cost_usd: cost };
            this.ran = [];
            this._save();
            this.agent?.experience?.record('plan', { why, problem: cut(problem, 500), text, model: r.model, cost_usd: cost });
            console.log(`[think] ${why} (${r.model}${cost != null ? `, $${cost}` : ''}): ${text.replace(/\n/g, ' | ')}`);
            const head = why === 'new goal' ? 'You planned your new goal before starting it.' : auto
                ? `\nYou stepped back to think it through (this keeps failing, so a new way is needed).`
                : 'You stepped back and thought it through.';
            return `${head} Your plan, which stays in your prompt until the goal changes:\n${text}\nWhile a goal runs, the autopilot carries out the steps that have DO and a CHECK by itself and tells you when one fails; otherwise start on it now.`;
        } finally {
            this.thinking = false;
        }
    }
}
