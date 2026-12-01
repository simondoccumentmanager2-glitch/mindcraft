import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { whenText } from './learning.js';

// Reflection: every so often, the code model (Sonnet) reads back what Yosi did since last time
// (the experience log) and learns from it the way a player thinks back on a session:
//   - new lessons from failures that later worked, or failures that kept repeating
//   - lessons that turned out wrong (a later attempt followed one and failed for that reason)
//   - skills that keep failing, with what goes wrong (badly failing ones get hidden)
//   - what to practise next (kept for the curriculum)
//   - what players corrected, word for word
//   - facts in his memory notes that turned out wrong (cut out word for word)
// It only uses what the log shows. It runs at most MAX_PER_DAY times a day, and only when
// enough new play has happened.

const CHECK_EVERY_MS = 5 * 60 * 1000;
const MIN_GAP_MS = 30 * 60 * 1000;        // at most every 30 min of play
const MIN_NEW_LINES = 25;                  // and only with this much new experience
const IDLE_MS = 10 * 60 * 1000;            // or when idle 10 min with at least MIN_IDLE_LINES
const MIN_IDLE_LINES = 10;
// 16 runs at the 30-minute gap cover 8 hours of play. Live on 30 Nov the 8th look-back of the
// day ran at 17:04, and the three and a half hours of play after it had none. A run costs about
// $0.12 on Opus (17,923 tokens in, 2,330 out at 17:04) or $0.06 on Sonnet.
const MAX_PER_DAY = 16;
const MAX_INPUT_CHARS = 30000;
const MAX_NEW_LESSONS = 5;
const MAX_FORGET = 2;
const MAX_MEMORY_FIXES = 6; // 3 was used up by stale job notes at 13:28, leaving wrong rules in place
const MAX_RETAGS = 30;

// Lessons say what a message means, not its words: live on 30 Nov at 19:16:51 a lesson waited for
// "Path not found... destructive movements", from lines of the build before the 19:11 restart, which
// says "No path with little digging found within 1 s; digging and placing blocks where it is shorter".
const SYSTEM = `You are the reflection step of a Minecraft bot that learns from its own play.
You get the bot's experience log since its last reflection (player messages, what it said, the commands it ran with results, and each code attempt with its result), its current lessons (numbered), its saved skills with use/fail counts, and its memory notes (a summary it keeps between restarts).

Work out what the bot should learn. Only use what the log shows; never invent events. Lines between PRACTICE START and PRACTICE END are practice the bot did on its own: learn from them the same way, and use them to judge whether its practice goals are getting easier. A PLAN line is a plan the bot made by stepping back (!think); the lines after it show whether it worked. When a plan was followed and a step or check of it was wrong, learn from that like any other mistake. A LESSON CHECK line means the bot was reminded of lessons right before a command, and the lines after it show what it then did. If it made the mistake anyway, the lesson may need clearer wording: add the clearer one as a new lesson and list the old one in wrong_lessons. If a lesson came up where it did not apply (the bot sent the same command again), narrow its moments with retag.
- new_lessons: general, reusable lessons from failures that later worked, mistakes that repeated, or things a player had to correct. Each is {"text": "...", "when": [...]}: text under 180 characters; when lists the moments the lesson is about, because the bot is shown the lesson right before each of them. A moment is the name of a command or saved skill (without "!", like "fillBox"), "newAction" for writing code, or "claim" for telling a player how a job went (that it is finished, where it is, what is left). Words after the name narrow it to commands that contain them: "fillBox air" comes up only before a fillBox that places air, "claim farm" only before reporting on a farm. Name the moment where the mistake was made, as narrowly as the lesson allows, not every command the lesson mentions; leave when empty for a lesson about no single moment. No coordinates, no player names, no story. Describe a message by what it means, not word for word: messages are reworded when the bot is updated. Skip anything already covered by a current lesson. Prefer few, strong lessons over many weak ones.
- retag: current lessons whose moments are missing, wrong or too wide (each current lesson shows its moments and how often it came up), with the right ones: {"num": 3, "when": ["fillBox air"]}; an empty list clears them.
- wrong_lessons: numbers of current lessons the log shows are wrong or harmful (the bot followed it and it caused a failure, or a player said so, or it says a command fails and the command worked after a TOOLS UPDATED line where the lesson said it fails). Give the evidence.
- skills: saved skills that failed in the log, with what went wrong. action is "keep" (worked overall), "fix" (useful but has a bug, describe it), or "hide" (keeps failing, should not be offered).
- practice: up to 3 small exercises the bot should practise on its own, based on what it failed at or was slow at. Each must work at an empty spot away from its base, with cheap blocks (dirt, cobblestone, planks) or things it can gather there, and say how to check it worked, e.g. "Build a 5x5 ring of cobblestone one block high, then !scan it and count 16 blocks".
- corrections: things players told the bot it got wrong, quoted word for word.
- wrong_memory: parts of the memory notes that are wrong or out of date: a player said so, the log shows otherwise (a job the notes call done that the log shows unfinished, or a command the notes say fails that worked after a TOOLS UPDATED line), or a current lesson learned from a failure contradicts it. Copy each part exactly as it is written in the notes, the shortest part that holds the wrong fact, and give the evidence. List the most misleading first (wrong rules and wrong places before old job progress). Leave out anything the log doesn't show is wrong.
- summary: 2-3 plain sentences on how the session went.

Reply with ONLY a JSON object:
{"summary":"...","new_lessons":[{"text":"...","when":["..."]}],"retag":[{"num":1,"when":["..."]}],"wrong_lessons":[{"num":1,"evidence":"..."}],"skills":[{"name":"...","action":"keep|fix|hide","problem":"..."}],"practice":["..."],"corrections":["..."],"wrong_memory":[{"text":"...","evidence":"..."}]}`;

function readLines(file) {
    if (!existsSync(file)) return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* half-written line */ }
    }
    return out;
}

const cut = (t, n) => { t = String(t ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };

// "30 Nov 19:56" for an ISO time.
function dayTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${mon} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// One experience line as short text for the model.
export function describe(e) {
    const time = String(e.t || '').slice(11, 19);
    switch (e.kind) {
        case 'player': return `${time} PLAYER ${e.from}: ${cut(e.text, 400)}`;
        case 'said': return `${time} BOT SAID: ${cut(e.text, 300)}`;
        case 'command': return `${time} COMMAND ${e.command ? cut(e.command, 200) : e.label} -> ${e.interrupted ? 'interrupted' : e.ok ? 'ok' : 'FAILED'} (${Math.round((e.ms || 0) / 1000)}s)\n  ${cut(e.output, 400).replace(/\n/g, '\n  ')}`;
        case 'code': return `${time} CODE attempt ${e.attempt} for "${cut(e.task, 150)}" -> ${e.result}${e.error ? ': ' + cut(e.error, 200) : ''}\n  code: ${cut(e.code, e.result === 'goal_passed' ? 300 : 600).replace(/\n/g, '\n  ')}\n  output: ${cut(e.output, 300).replace(/\n/g, '\n  ')}`;
        case 'practice': return e.phase === 'start'
            ? `${time} PRACTICE START (on his own, nobody asked): ${cut(e.goal, 200)}`
            : `${time} PRACTICE END after ${e.minutes} min: ${cut(e.why, 100)}`;
        case 'plan': return `${time} PLAN (stepped back: ${e.why}${e.model ? `, ${e.model}` : ''}) on "${cut(e.problem, 200)}":\n  ${cut(e.text, 900).replace(/\n/g, '\n  ')}`;
        case 'lesson_check': return `${time} LESSON CHECK before ${cut(e.command, 200)}: reminded of ${(e.lessons || []).map(l => `"${cut(l, 200)}"`).join(' and ')}`;
        case 'order': return `${time} STANDING ORDER ${e.op === 'add' ? 'KEPT' : e.op === 'replace' ? 'CHANGED' : 'LIFTED'} from ${e.from}: "${cut(e.text, 220)}"${e.old ? ` (was: "${cut(e.old, 160)}")` : ''}, after "${cut(e.said, 200)}"${e.said_at ? ` (found in his saved log: said ${dayTime(e.said_at)} UTC)` : ''}`;
        case 'order_check': return `${time} STANDING ORDER CHECK before ${cut(e.command, 200)}: reminded of ${(e.orders || []).map(o => `"${cut(o, 200)}"`).join(' and ')}`;
        case 'tools_updated': return `${time} TOOLS UPDATED: the code behind his commands changed here, so a note from before this that a command fails may be out of date (see what the log shows since)`;
        case 'reflection': return null;
        default: return `${time} ${e.kind}: ${cut(JSON.stringify(e), 200)}`;
    }
}

// Cuts one phrase out of the memory notes, keeping the text around it readable. Returns the new
// notes, or null if the phrase isn't there word for word (then nothing changes).
export function dropFromMemory(memory, phrase) {
    const m = String(memory || ''), p = String(phrase || '').trim();
    if (p.length < 4) return null;
    const i = m.indexOf(p);
    if (i < 0) return null;
    let left = m.slice(0, i).replace(/\s+$/, '');
    const after = m.slice(i + p.length);
    const sep = after.match(/^\s*([.,;])?/)[1];
    const right = after.replace(/^\s*[.,;]?\s*/, '');
    if (sep === '.' && /[,;]$/.test(left)) left = left.slice(0, -1) + '.';
    if (!left || !right) return (left || right).trim();
    return `${left}${/[.,;:]$/.test(left) ? '' : '.'} ${right}`.trim();
}

export function parseReflection(text) {
    const s = String(text || '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try {
        const r = JSON.parse(s.slice(a, b + 1));
        return {
            summary: typeof r.summary === 'string' ? r.summary : '',
            // {text, when} objects; plain strings (older answers) are lessons with no moments
            new_lessons: Array.isArray(r.new_lessons) ? r.new_lessons
                .map(x => typeof x === 'string' ? { text: x, when: [] } : typeof x?.text === 'string' ? { text: x.text, when: Array.isArray(x.when) ? x.when : [] } : null)
                .filter(Boolean) : [],
            retag: Array.isArray(r.retag) ? r.retag.filter(x => Number.isInteger(x?.num) && Array.isArray(x.when)) : [],
            wrong_lessons: Array.isArray(r.wrong_lessons) ? r.wrong_lessons.filter(x => Number.isInteger(x?.num)) : [],
            skills: Array.isArray(r.skills) ? r.skills.filter(x => typeof x?.name === 'string') : [],
            practice: Array.isArray(r.practice) ? r.practice.filter(x => typeof x === 'string').slice(0, 3) : [],
            corrections: Array.isArray(r.corrections) ? r.corrections.filter(x => typeof x === 'string') : [],
            wrong_memory: Array.isArray(r.wrong_memory) ? r.wrong_memory.filter(x => typeof x?.text === 'string') : [],
        };
    } catch {
        return null;
    }
}

export class Reflection {
    constructor(agent) {
        this.agent = agent;
        this.state_fp = `./bots/${agent.name}/learned/reflection.json`;
        this.state = this._load();
        this.running = false;
        this.last_activity = Date.now();
    }

    _load() {
        try {
            if (existsSync(this.state_fp)) return { last_t: null, runs: [], practice: [], corrections: [], ...JSON.parse(readFileSync(this.state_fp, 'utf8')) };
        } catch (err) {
            console.warn('[reflection] could not read state:', err.message);
        }
        return { last_t: null, runs: [], practice: [], corrections: [] };
    }

    _save() {
        try {
            mkdirSync(this.state_fp.replace(/\/[^/]+$/, ''), { recursive: true });
            writeFileSync(this.state_fp + '.tmp', JSON.stringify(this.state, null, 2));
            renameSync(this.state_fp + '.tmp', this.state_fp);
        } catch (err) {
            console.warn('[reflection] could not save state:', err.message);
        }
    }

    start() {
        this.timer = setInterval(() => this.maybeReflect().catch(e => console.warn('[reflection]', e.message)), CHECK_EVERY_MS);
        this.timer.unref?.();
    }

    stop() {
        clearInterval(this.timer);
    }

    noteActivity() {
        this.last_activity = Date.now();
    }

    newLines() {
        const lines = readLines(this.agent.experience?.file);
        const since = this.state.last_t;
        return lines.filter(e => e.kind !== 'reflection' && (!since || e.t > since));
    }

    runsToday() {
        const day = new Date().toISOString().slice(0, 10);
        return this.state.runs.filter(r => String(r.t).startsWith(day)).length;
    }

    async maybeReflect() {
        if (this.running || this.runsToday() >= MAX_PER_DAY) return null;
        const last = this.state.runs.at(-1);
        if (last && Date.now() - Date.parse(last.t) < MIN_GAP_MS) return null;
        const lines = this.newLines();
        const idle = Date.now() - this.last_activity > IDLE_MS && !this.agent.actions?.executing;
        if (lines.length >= MIN_NEW_LINES || (idle && lines.length >= MIN_IDLE_LINES))
            return this.reflect('auto');
        return null;
    }

    buildPrompt(lines) {
        const L = this.agent.learning;
        let log = lines.map(describe).filter(Boolean).join('\n');
        if (log.length > MAX_INPUT_CHARS) log = '…(older lines left out)\n' + log.slice(log.length - MAX_INPUT_CHARS);
        const lessons = (L?.lessons || []).map((l, i) => {
            const tags = [whenText(l) || 'no moments set', l.reminded ? `came up ${l.reminded}x` : ''].filter(Boolean).join('; ');
            return `${i + 1}. [${tags}] ${l.text}`;
        }).join('\n') || '(none)';
        const skills = (L ? L.skillNames() : []).map(n => {
            const s = L.skills[n];
            return `${n}: ${cut(s.description, 120)} (uses ${s.uses || 0}, fails ${s.fails || 0}${s.hidden ? ', hidden' : ''})`;
        }).join('\n') || '(none)';
        const memory = this.agent.history?.memory || '(none)';
        return `CURRENT LESSONS:\n${lessons}\n\nSAVED SKILLS:\n${skills}\n\nMEMORY NOTES:\n${memory}\n\nEXPERIENCE LOG:\n${log}`;
    }

    // Runs one reflection now. Returns what it changed, or a reason it didn't run.
    async reflect(why = 'manual') {
        if (this.running) return { skipped: 'already reflecting' };
        const lines = this.newLines();
        if (lines.length < 3) return { skipped: 'not enough new experience since the last reflection' };
        this.running = true;
        const exp = this.agent.experience;
        const spend0 = exp?.spendNow();
        const upto = lines.at(-1).t;
        try {
            const model = this.agent.prompter.code_model || this.agent.prompter.chat_model;
            const res = await model.sendRequest([{ role: 'user', content: this.buildPrompt(lines) }], SYSTEM);
            const r = parseReflection(res);
            if (!r) {
                console.warn('[reflection] the model did not return usable JSON');
                return { skipped: 'no usable answer' };
            }
            const changes = this.apply(r);
            const spend1 = exp?.spendNow();
            const cost = spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null;
            this.state.last_t = upto;
            this.state.runs.push({ t: new Date().toISOString(), why, lines: lines.length, cost_usd: cost, summary: r.summary, ...changes });
            this.state.runs = this.state.runs.slice(-200);
            if (r.practice.length) this.state.practice = r.practice;
            this.state.corrections = [...this.state.corrections, ...r.corrections.map(text => ({ t: upto, text }))].slice(-100);
            this._save();
            exp?.record('reflection', { why, lines: lines.length, cost_usd: cost, summary: r.summary, ...changes, practice: r.practice });
            console.log(`[reflection] ${lines.length} lines: +${changes.added.length} lessons, -${changes.forgot.length}, ${changes.hidden.length} skills hidden, ${changes.unremembered.length} memory facts dropped. ${r.summary}`);
            // Each change on its own line, so the log can be checked for wrong causes.
            for (const t of changes.added) {
                const l = this.agent.learning?.lessons?.find(x => x.text === t);
                console.log(`[reflection] + lesson (${whenText(l) || 'no moments'}): ${t}`);
            }
            for (const t of changes.confirmed || []) console.log(`[reflection] = lesson learned again, so confirmed: ${t}`);
            for (const t of changes.dropped || []) console.log(`[reflection] - lesson (the list was full): ${t}`);
            for (const t of changes.retagged || []) console.log(`[reflection] lesson now comes up ${t.when}: ${t.text}`);
            for (const f of changes.forgot) console.log(`[reflection] - lesson: ${f.text} (evidence: ${f.evidence || 'none given'})`);
            for (const u of changes.unremembered) console.log(`[reflection] - memory: "${u.text}" (evidence: ${u.evidence || 'none given'})`);
            for (const n of changes.flagged) console.log(`[reflection] skill ${n}: ${this.agent.learning?.skills?.[n]?.problem || ''}`);
            const note = this.noteFor(r, changes);
            if (note) this.agent.history?.add('system', note);
            return { ...changes, summary: r.summary, practice: r.practice };
        } finally {
            this.running = false;
        }
    }

    apply(r) {
        const L = this.agent.learning;
        const added = [], forgot = [], hidden = [], flagged = [], unremembered = [];
        // Wrong facts come out of the memory notes word for word (a phrase that isn't there is skipped).
        const H = this.agent.history;
        if (H && typeof H.memory === 'string') {
            for (const w of r.wrong_memory) {
                if (unremembered.length >= MAX_MEMORY_FIXES) break; // a phrase that isn't in the notes uses no place
                const next = dropFromMemory(H.memory, w.text);
                if (next === null) continue;
                H.memory = next;
                unremembered.push({ text: cut(w.text.trim(), 200), evidence: cut(w.evidence, 300) });
            }
            if (unremembered.length) {
                console.log('[reflection] memory now:', H.memory);
                Promise.resolve(H.save?.()).catch(e => console.warn('[reflection] could not save memory:', e?.message));
            }
        }
        if (!L) return { added, forgot, hidden, flagged, unremembered, retagged: [] };
        // Moments first, then forgetting: numbers refer to the list the model saw.
        const retagged = [];
        if (typeof L.setLessonWhen === 'function') {
            for (const t of r.retag.slice(0, MAX_RETAGS)) {
                const l = L.lessons[t.num - 1];
                if (l && L.setLessonWhen(t.num, t.when)) retagged.push({ text: cut(l.text, 200), when: whenText(l) || 'no moments' });
            }
        }
        // then forget, highest number first
        const nums = [...new Set(r.wrong_lessons.map(w => w.num))].sort((a, b) => b - a).slice(0, MAX_FORGET);
        for (const n of nums) {
            const text = L.lessons[n - 1]?.text;
            if (text && L.forgetLesson(n)) forgot.push({ text, evidence: cut(r.wrong_lessons.find(w => w.num === n)?.evidence, 300) });
        }
        // Counted by what addLesson did, not by the list's length: once the list is full every new
        // lesson drops an old one, the length stays at 30, and live on 30 Nov the runs at 15:14,
        // 16:29 and 17:04 logged "+0 lessons" while adding lessons he was never told about.
        const confirmed = [], dropped = [];
        for (const nl of r.new_lessons.slice(0, MAX_NEW_LESSONS)) {
            L.last_twin = null;
            L.last_dropped = null;
            if (L.addLesson(nl.text, nl.when)) continue; // refused (too short)
            if (L.last_twin) { confirmed.push(L.last_twin.text); continue; }
            added.push(L.lessons.at(-1).text);
            if (L.last_dropped) dropped.push(L.last_dropped.text);
        }
        for (const s of r.skills) {
            const skill = L.skills[s.name];
            if (!skill) continue;
            if (s.action === 'fix' || s.action === 'hide') {
                skill.problem = cut(s.problem, 300);
                flagged.push(s.name);
            }
            // only hide a skill the counts also say is bad, so one bad session can't bury a good one
            if (s.action === 'hide' && (skill.fails || 0) >= 2 && (skill.fails || 0) > (skill.uses || 0)) {
                skill.hidden = true;
                hidden.push(s.name);
            }
        }
        if (flagged.length) L._saveSkills();
        return { added, forgot, hidden, flagged, unremembered, retagged, confirmed, dropped };
    }

    noteFor(r, c) {
        const parts = [];
        if (c.added.length) parts.push(`new lessons: ${c.added.join(' | ')}`);
        if (c.forgot.length) parts.push(`dropped wrong lessons: ${c.forgot.map(f => f.text).join(' | ')}`);
        if (c.hidden.length) parts.push(`stopped offering skills that keep failing: ${c.hidden.join(', ')}`);
        if (c.unremembered?.length) parts.push(`removed from your memory notes because they were wrong: ${c.unremembered.map(u => `"${u.text}"`).join(', ')}`);
        if (r.practice.length) parts.push(`worth practising: ${r.practice.join('; ')}`);
        if (!parts.length) return null;
        return `You thought back over your recent play. ${r.summary} ${parts.join('. ')}.`;
    }
}
