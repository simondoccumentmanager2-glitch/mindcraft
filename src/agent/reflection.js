import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { whenText, MAX_LESSONS } from './learning.js';
import { clipKeepingChecks } from './experience.js';
import { keyWords } from './standing_orders.js';

const ordinal = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');

// Reflection: every so often, the code model (Sonnet) reads back what Yosi did since last time
// (the experience log) and learns from it the way a player thinks back on a session:
//   - new lessons from failures that later worked, or failures that kept repeating, and the method
//     behind a job that finally went right or was praised. Each new lesson is then replayed on the
//     log lines it came from (checkLessons), and one that would have led to the same failure there
//     is turned the right way round or left out.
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
const MAX_MERGES = 5;

// Lessons say what a message means, not its words: live on 30 Nov at 19:16:51 a lesson waited for
// "Path not found... destructive movements", from lines of the build before the 19:11 restart, which
// says "No path with little digging found within 1 s; digging and placing blocks where it is shorter".
const SYSTEM = `You are the reflection step of a Minecraft bot that learns from its own play.
You get the bot's experience log since its last reflection (player messages, what it said, the commands it ran with results, each code attempt with its result, and what its reflexes did on their own), its current lessons (numbered), its saved skills with use/fail counts, and its memory notes (a summary it keeps between restarts); in its first hours on updated tools, also what changed in them (WHAT CHANGED IN HIS TOOLS).

Work out what the bot should learn. Only use what the log shows; never invent events. Lines between PRACTICE START and PRACTICE END are practice the bot did on its own: learn from them the same way, and use them to judge whether its practice goals are getting easier. A MODE line is a reflex that ran on its own, not a command the bot chose (coming up for air and getting out of water, getting unstuck, fighting back, placing a torch, picking up items): it shows what happened to the bot, so learn from what the bot was doing that led to it. A PLAN line is a plan the bot made by stepping back (!think); the lines after it show whether it worked. When a plan was followed and a step or check of it was wrong, learn from that like any other mistake. A LESSON CHECK line means the bot was reminded of lessons right before a command, and the lines after it show what it then did. If it made the mistake anyway, the lesson may need clearer wording: add the clearer one as a new lesson and list the old one in wrong_lessons. If a lesson came up where it did not apply (the bot sent the same command again), narrow its moments with retag. A MEMORY DROPPED line lists facts that left the memory notes to keep them short: a how-to tip among them that the log backs up (a retry, a correction or a result that shows it) can become a new lesson, since the notes keep no tips.
- new_lessons: general, reusable lessons from failures that later worked, mistakes that repeated, or things a player had to correct, and from what worked: when a job that kept failing, or that a player kept correcting, finally went right, or a player praised how it went, the method that made it work (the steps, their order, and the check after each step). When a player judges something the bot made (how a build looks, whether they like it), learn about its method of making things (how it planned the look, looked at each piece, fixed what looked wrong, and asked the player), not about the blocks. Each is {"text": "...", "when": [...], "from": [...]}: text under 180 characters; from lists the times (like "12:20:41") of the log lines it is learned from: the moment of the mistake (or of what worked) and the line that shows how it went (the failure, a player's words, a check). Every new lesson is replayed on those lines before it is kept, and one that, followed there, would have led to the same failure is turned around or left out, so replay it yourself first and check each "not", "unless" and "only" in it against what happened. when lists the moments the lesson is about, because the bot is shown the lesson right before each of them. A moment is the name of a command or saved skill (without "!", like "fillBox"), "newAction" for writing code, or "claim" for telling a player how a job went (that it is finished, where it is, what is left). Words after the name narrow it to commands that contain them: "fillBox air" comes up only before a fillBox that places air, "claim farm" only before reporting on a farm. Name the moment where the mistake was made, as narrowly as the lesson allows, not every command the lesson mentions; leave when empty for a lesson about no single moment. No coordinates, no player names, no story. Describe a message by what it means, not word for word: messages are reworded when the bot is updated. Skip anything already covered by a current lesson. Prefer few, strong lessons over many weak ones. When the list is full, each new lesson pushes out a current one, those marked "next to go" first: add a lesson only where it matters more than the one it would push out.
- retag: current lessons whose moments are missing, wrong or too wide (each current lesson shows its moments and how often it came up), with the right ones: {"num": 3, "when": ["fillBox air"]}; an empty list clears them.
- merge: current lessons that give the same advice in other words (not only the same topic), each group with one text under 180 characters that says it best: {"nums": [3, 7], "text": "..."}. They become one lesson with all their counts and moments, which frees their places for new lessons.
- wrong_lessons: numbers of current lessons the log shows are wrong or harmful (the bot followed it and it caused a failure, or a player said so, or it says a command fails and the command worked after a TOOLS UPDATED line where the lesson said it fails, or it was learned from what a command did or said that a change listed under WHAT CHANGED IN HIS TOOLS replaced: give that change as the evidence). Give the evidence.
- skills: saved skills that failed in the log, with what went wrong. action is "keep" (worked overall), "fix" (useful but has a bug, describe it), or "hide" (keeps failing, should not be offered).
- practice: up to 3 small exercises the bot should practise on its own, based on what it failed at or was slow at. Each must work at an empty spot away from its base, with cheap blocks (dirt, cobblestone, planks) or things it can gather there, and say how to check it worked, e.g. "Build a 5x5 ring of cobblestone one block high, then !scan it and count 16 blocks".
- corrections: things players told the bot it got wrong, quoted word for word.
- wrong_memory: parts of the memory notes that are wrong or out of date: a player said so, the log shows otherwise (a job the notes call done that the log shows unfinished, or a command the notes say fails that worked after a TOOLS UPDATED line, or a note learned from what a command did or said that a change listed under WHAT CHANGED IN HIS TOOLS replaced), or a current lesson learned from a failure contradicts it. Copy each part exactly as it is written in the notes, the shortest part that holds the wrong fact, and give the evidence: the line that shows it wrong. List the most misleading first (wrong rules and wrong places before old job progress). Leave out anything the log doesn't show is wrong. Missing proof is not evidence: the log covers only the last stretch of play, so a note that something is done, built, placed or protected stays unless a line shows it was undone or never finished. A note says how things are now, so judge it by the newest lines about it: a line from before something made it true (crafted, got, built, placed) does not show it wrong, and a line where it came true backs it up. A RESULT CHECK or GOAL CHECK line, and a CODE attempt whose goal check passed, read the blocks in the world.
- summary: 2-3 plain sentences on how the session went.

Reply with ONLY a JSON object:
{"summary":"...","new_lessons":[{"text":"...","when":["..."],"from":["12:20:41","12:20:50"]}],"retag":[{"num":1,"when":["..."]}],"merge":[{"nums":[2,5],"text":"..."}],"wrong_lessons":[{"num":1,"evidence":"..."}],"skills":[{"name":"...","action":"keep|fix|hide","problem":"..."}],"practice":["..."],"corrections":["..."],"wrong_memory":[{"text":"...","evidence":"..."}]}`;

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

// A command's result for the log: its start, and in a long one the lines that read the world, which
// come last (experience.js clipKeepingChecks): at 14:03:43 on 1 Dec the look-back dropped a true
// note on finished work as "only confirmed by code output", its GOAL CHECK line unseen.
// The ledger's closing lines that a look-back line already says (FAILED, HIS INVENTORY WAS FULL) are
// left out of a long result, so the room goes to what changed in the world: live on 1 Dec at
// 14:34:39 they took the place of "WORLD CHANGES ...: gone 4 stone ...; gone 2 dirt", the shaft he
// dug into a water pocket, and the replay found "no shaft being dug".
const SAID_IN_HEADER = /^[ \t]*(?:Your inventory is full \(0 free slots\): new items cannot be picked up\.|The job is NOT fully done\. Do not say it is; fix or report what failed\.)[ \t]*$\n?/gm;
function outputText(output, short = 400, max = 600) {
    let o = String(output ?? '');
    if (o.length <= short) return o;
    o = o.replace(SAID_IN_HEADER, '');
    return o.length <= short ? o : clipKeepingChecks(o, max);
}

// "action:newAction" -> "!newAction", "mode:unstuck" -> "the unstuck mode".
function actionName(label) {
    const l = String(label || '');
    return l.startsWith('mode:') ? `the ${l.slice(5)} mode` : l.startsWith('action:') ? '!' + l.slice(7) : l;
}

// A result that says his inventory was full (library/ledger.js, skills.js): the cause of what was
// lost, named on the command's line. Live on 1 Dec the iron pickups at 14:33:07 and 14:34:39 failed
// on "Your inventory is full (0 free slots)", 40 minutes after it filled.
const FULL_INVENTORY = /inventory is full \(0 free slots\)|it is full \(0 free slots\)/i;

// What a code attempt's result means: "goal_passed" read as the code's own word for it.
const CODE_RESULTS = {
    goal_passed: 'goal_passed (its GOAL CHECK read the blocks in the world and passed)',
    problems: 'problems (its RESULT CHECK, read from the world, found parts that did not work)',
    ran: 'ran (no goal check)',
};

// Evidence for a wrong memory note that only says it wasn't proven ("only confirmed by code
// output"), with nothing that shows it wrong: the log covers the last stretch of play, so a note
// is never dropped for that. Live on 1 Dec at 14:03:43 "Done+protected: garden, well, lamp posts,
// plank walkway, barn (door placed)" went for "the final door was only confirmed by code output",
// though a GOAL CHECK had read the door from the world at 14:02:10.
const NO_PROOF = /\b(?:only|merely|just)\s+(?:confirmed|verified|checked|reported|claimed|stated|said|based)\b|\bnot\s+(?:been\s+)?(?:confirmed|verified|proven|checked|shown)\b|\bun(?:confirmed|verified|proven)\b|\bno\s+(?:proof|evidence|confirmation|check)\b|\black\s+of\s+(?:proof|evidence|confirmation)\b|\bnever\s+(?:confirmed|verified|checked)\b/i;
const SHOWS_WRONG = /\b(?:shows?|showed|shown that|said|says|told|asked|corrected|failed|fails|FAIL|missing|gone|removed|broke|broken|destroyed|is not there|isn'?t there|wasn'?t there|not there|empty|still (?:open|unfinished|missing)|contradicts?|wrong|moved|replaced|instead)\b/i;
export function onlyMissingProof(evidence) {
    const e = String(evidence || '');
    return NO_PROOF.test(e) && !SHOWS_WRONG.test(e.replace(NO_PROOF, ' '));
}

// Evidence that shows a note coming true backs it up: live on 1 Dec at 14:36:15 "Have diamond
// pickaxe." went for "At 14:31:06 the bot said it had no pickaxe, held a diamond_axe, and crafted a
// new diamond_pickaxe at 14:31:30", and the notes had been written after the craft. A short note
// (up to four words that carry meaning, besides have, built and the like) is kept when all of them
// follow a word for getting or making it, and nothing after the last such place says it was undone.
const CAME_TRUE = /\b(?:crafted|made|smelted|cooked|built|placed|got|obtained|picked up|collected|bought|received|traded for|tamed|planted|filled|repaired|finished|completed)\b/gi;
const UNDONE_AFTER = /\b(?:no|not|none|never|without|lacks?|lacked|lacking|missing|broke|broken|wore out|worn out|lost|gone|used up|ran out|dropped|discarded|threw|gave|given|handed|stored|destroyed|removed|died|despawned|burn(?:ed|t)|stolen|taken|took|undone|empty|blew|blown|exploded|tore|torn|knocked|flooded|collapsed)\b|n't\b/i;
const NOTE_VERBS = new Set(['have', 'has', 'had', 'own', 'carry', 'hold', 'build', 'built', 'craft', 'plac', 'place', 'finish', 'made', 'got']);
export function showsComingTrue(note, evidence) {
    const keys = [...keyWords(note)].filter(k => !NOTE_VERBS.has(k));
    if (!keys.length || keys.length > 4) return false;
    const ev = String(evidence || '');
    let end = -1;
    for (const m of ev.matchAll(CAME_TRUE)) {
        const next = keyWords(ev.slice(m.index + m[0].length).trim().split(/\s+/).slice(0, 7).join(' '));
        if (keys.every(k => next.has(k))) end = m.index + m[0].length;
    }
    return end >= 0 && !UNDONE_AFTER.test(ev.slice(end));
}

// One experience line as short text for the model.
export function describe(e) {
    const time = String(e.t || '').slice(11, 19);
    switch (e.kind) {
        case 'player': return `${time} PLAYER ${e.from}: ${cut(e.text, 400)}`;
        case 'said': return `${time} BOT SAID: ${cut(e.text, 300)}`;
        case 'command': return `${time} COMMAND ${e.command ? cut(e.command, 200) : e.label} -> ${e.interrupted ? `interrupted${e.stopped_by ? ' by ' + actionName(e.stopped_by) : ''}` : e.ok ? 'ok' : 'FAILED'}${FULL_INVENTORY.test(String(e.output || '')) ? ' (HIS INVENTORY WAS FULL: what he picked up was lost or left on the ground)' : ''} (${Math.round((e.ms || 0) / 1000)}s)\n  ${outputText(e.output).replace(/\n/g, '\n  ')}`;
        case 'code': return `${time} CODE attempt ${e.attempt} for "${cut(e.task, 150)}" -> ${CODE_RESULTS[e.result] || e.result}${e.error ? ': ' + cut(e.error, 200) : ''}\n  code: ${cut(e.code, e.result === 'goal_passed' ? 300 : 600).replace(/\n/g, '\n  ')}\n  output: ${outputText(e.output, 300, 450).replace(/\n/g, '\n  ')}`;
        case 'mode': return `${time} MODE ${e.mode} (a reflex, not a command he chose${e.stopped ? `; it stopped ${actionName(e.stopped)}` : ''}) -> ${e.interrupted ? `interrupted${e.stopped_by ? ' by ' + actionName(e.stopped_by) : ''}` : e.ok ? 'ok' : 'FAILED'} (${Math.round((e.ms || 0) / 1000)}s)\n  ${outputText(e.output).replace(/\n/g, '\n  ')}`;
        case 'practice': return e.phase === 'start'
            ? `${time} PRACTICE START (on his own, nobody asked): ${cut(e.goal, 200)}`
            : `${time} PRACTICE END after ${e.minutes} min: ${cut(e.why, 100)}`;
        case 'plan': return `${time} PLAN (stepped back: ${e.why}${e.model ? `, ${e.model}` : ''}) on "${cut(e.problem, 200)}":\n  ${cut(e.text, 900).replace(/\n/g, '\n  ')}`;
        case 'lesson_check': return `${time} LESSON CHECK before ${cut(e.command, 200)}: reminded of ${(e.lessons || []).map(l => `"${cut(l, 200)}"`).join(' and ')}`;
        case 'order': return `${time} STANDING ORDER ${e.op === 'add' ? 'KEPT' : e.op === 'replace' ? 'CHANGED' : 'LIFTED'} from ${e.from}: "${cut(e.text, 220)}"${e.old ? ` (was: "${cut(e.old, 160)}")` : ''}, after "${cut(e.said, 200)}"${e.said_at ? ` (found in his saved log: said ${dayTime(e.said_at)} UTC)` : ''}`;
        case 'order_check': return e.after
            ? `${time} STANDING ORDER DUE after ${cut(e.command, 200)} (what it did leaves this to do): reminded of ${(e.orders || []).map(o => `"${cut(o, 200)}"`).join(' and ')}`
            : `${time} STANDING ORDER CHECK before ${cut(e.command, 200)}: reminded of ${(e.orders || []).map(o => `"${cut(o, 200)}"`).join(' and ')}`;
        case 'memory_dropped': return `${time} MEMORY DROPPED (left his memory notes to keep them short): ${(e.facts || []).map(f => `"${cut(f, 200)}"`).join(' ')}`;
        case 'tools_updated': return e.changes?.length
            ? `${time} TOOLS UPDATED: the code behind his commands changed here (${e.changes.length} change${e.changes.length === 1 ? '' : 's'}: ${e.changes.map(c => cut(c, 90)).join(' | ')}), so a note from before this that a command fails, or that was learned from what a command did or said that changed, may be out of date`
            : `${time} TOOLS UPDATED: the code behind his commands changed here, so a note from before this that a command fails may be out of date (see what the log shows since)`;
        case 'reflection': return null;
        default: return `${time} ${e.kind}: ${cut(JSON.stringify(e), 200)}`;
    }
}

// ---------- the lesson check ----------
// Each new lesson is replayed on the log lines it was learned from before it is kept. Live on 1 Dec
// at 12:22:44 the look-back learned "don't break the gate unless the cow is already inside", from
// lines where the cow was inside at 12:20:25, a skill broke the gate to close it at 12:20:41, and the
// cow walked out of the gap at 12:20:50: followed there, the lesson allows the very thing that failed.
export const CHECK_SYSTEM = `You check the lessons a Minecraft bot just learned from its own play log, before it keeps them. Each lesson comes with the log lines it was learned from. Replay those lines as if the bot had followed the lesson there, line by line: what would it have done differently, and how would that have turned out, by what the lines show?
- "keep": following the lesson there would have avoided what went wrong, or done what worked.
- "backwards": following it there would have led to the same failure, or stopped what worked (often a "not", "unless", "only" or "before" the wrong way round). Give the lesson turned the right way in "fixed".
- "unsupported": the lines show that something else went wrong, or nothing the lesson is about.
A lesson marked TOO LONG also needs "fixed": the same lesson (or the turned one) in under 180 characters.
"fixed" follows the rules of a lesson: general and reusable, no coordinates, no player names, no story.
Reply with ONLY a JSON object, with one check for each lesson:
{"checks":[{"num":1,"replay":"what the bot would have done at those lines, and how it would have gone","verdict":"keep|backwards|unsupported","fixed":""}]}`;

// A look-back line is up to about 900 characters (a command and its result); a longer one keeps its
// world lines (clipKeepingChecks), which the first 500 characters had cut (live on 1 Dec at 14:36:15).
const CHECK_LINE_CHARS = 900;
const CHECK_LESSON_CHARS = 4000;  // lines shown for one lesson
const CHECK_TOTAL_CHARS = 16000;  // lines shown in one check
const LESSON_MAX_CHARS = 200;     // learning.js keeps at most this much of a lesson

// The times a lesson says it was learned from, as "HH:MM:SS" or "HH:MM"; null when none were given.
export function fromTimes(v) {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]| and /) : [];
    const out = [];
    for (const x of list) {
        const m = String(x).match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
        if (m) out.push(`${m[1].padStart(2, '0')}:${m[2]}${m[3] ? ':' + m[3] : ''}`);
    }
    return out.length ? [...new Set(out)].slice(0, 6) : null;
}

// The log lines a lesson was learned from, with a few around each, as text for the check. '' when
// none of the times is in the log, null when no times were given.
export function sourceLines(lines, times, maxChars = CHECK_LESSON_CHARS) {
    if (!times?.length) return null;
    const at = [];
    lines.forEach((e, i) => { const t = String(e.t || '').slice(11, 19); if (t && times.some(x => t.startsWith(x))) at.push(i); });
    if (!at.length) return '';
    const render = (before, after) => {
        const keep = new Set();
        for (const i of at) for (let j = Math.max(0, i - before); j <= Math.min(lines.length - 1, i + after); j++) keep.add(j);
        let last = -1;
        const out = [];
        for (const j of [...keep].sort((a, b) => a - b)) {
            const d = describe(lines[j]);
            if (!d) continue;
            if (last >= 0 && j > last + 1) out.push('…');
            out.push(clipKeepingChecks(d, CHECK_LINE_CHARS));
            last = j;
        }
        return out.join('\n');
    };
    for (const [b, a] of [[2, 4], [1, 2], [0, 0]]) {
        const text = render(b, a);
        if (text.length <= maxChars) return text;
    }
    return cut(render(0, 0), maxChars);
}

// The check's question: each lesson with its moments and the lines it came from.
export function checkPrompt(items) {
    let left = CHECK_TOTAL_CHARS;
    return items.map(({ lesson, src }, i) => {
        const long = lesson.text.length > LESSON_MAX_CHARS ? ` TOO LONG (${lesson.text.length} characters)` : '';
        const when = lesson.when?.length ? ` (comes up before: ${lesson.when.join(', ')})` : '';
        const shown = cut(src, Math.max(300, Math.min(src.length, left)));
        left -= shown.length;
        return `LESSON ${i + 1}${long}${when}: ${lesson.text}\nLINES IT WAS LEARNED FROM:\n${shown}`;
    }).join('\n\n');
}

export function parseChecks(text) {
    const s = String(text || '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try {
        const r = JSON.parse(s.slice(a, b + 1));
        if (!Array.isArray(r.checks)) return null;
        return r.checks
            .filter(c => Number.isInteger(c?.num) && ['keep', 'backwards', 'unsupported'].includes(c.verdict))
            .map(c => ({ num: c.num, verdict: c.verdict, why: cut(String(c.replay || c.why || '').trim(), 300), fixed: String(c.fixed || '').trim().replace(/\s+/g, ' ') }));
    } catch {
        return null;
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
            // from: the times of the lines it was learned from (null when none were given)
            new_lessons: Array.isArray(r.new_lessons) ? r.new_lessons
                .map(x => typeof x === 'string' ? { text: x, when: [], from: null }
                    : typeof x?.text === 'string' ? { text: x.text, when: Array.isArray(x.when) ? x.when : [], from: fromTimes(x.from) }
                    : null)
                .filter(Boolean) : [],
            retag: Array.isArray(r.retag) ? r.retag.filter(x => Number.isInteger(x?.num) && Array.isArray(x.when)) : [],
            merge: Array.isArray(r.merge) ? r.merge.filter(x => Array.isArray(x?.nums) && x.nums.filter(Number.isInteger).length >= 2 && typeof x.text === 'string') : [],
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
        // What his reflexes did (MODE lines) goes in the look-back, but doesn't call one by itself.
        const n = this.newLines().filter(e => e.kind !== 'mode').length;
        const idle = Date.now() - this.last_activity > IDLE_MS && !this.agent.actions?.executing;
        if (n >= MIN_NEW_LINES || (idle && n >= MIN_IDLE_LINES))
            return this.reflect('auto');
        return null;
    }

    buildPrompt(lines) {
        const L = this.agent.learning;
        let log = lines.map(describe).filter(Boolean).join('\n');
        if (log.length > MAX_INPUT_CHARS) log = '…(older lines left out)\n' + log.slice(log.length - MAX_INPUT_CHARS);
        // On a full list, the ones new lessons would push out (Learning.nextToGo), the first to go first.
        let going = [];
        try { going = L?.nextToGo ? L.nextToGo(MAX_NEW_LESSONS) : []; } catch (err) { console.warn('[reflection] could not tell which lessons go next:', err?.message || err); }
        const lessons = (L?.lessons || []).map((l, i) => {
            const next = going.indexOf(i);
            const tags = [whenText(l) || 'no moments set', l.reminded ? `came up ${l.reminded}x` : '', l.worked ? `the command worked after it ${l.worked}x` : '',
                next < 0 ? '' : next === 0 ? 'next to go' : `next to go, ${ordinal(next + 1)}`].filter(Boolean).join('; ');
            return `${i + 1}. [${tags}] ${l.text}`;
        }).join('\n') || '(none)';
        const head = going.length ? `CURRENT LESSONS (${L.lessons.length}; he keeps at most ${MAX_LESSONS}, so each new lesson pushes out one marked "next to go", the first to go first):` : 'CURRENT LESSONS:';
        const skills = (L ? L.skillNames() : []).map(n => {
            const s = L.skills[n];
            return `${n}: ${cut(s.description, 120)} (uses ${s.uses || 0}, fails ${s.fails || 0}${s.hidden ? ', hidden' : ''})`;
        }).join('\n') || '(none)';
        const memory = this.agent.history?.memory || '(none)';
        // What changed in his tools, while notes from before are flagged (code_updates.js changesText).
        let changed = '';
        try { changed = this.agent.updates?.changesText?.() || ''; } catch { /* no notes */ }
        return `${changed ? changed + '\n\n' : ''}${head}\n${lessons}\n\nSAVED SKILLS:\n${skills}\n\nMEMORY NOTES:\n${memory}\n\nEXPERIENCE LOG:\n${log}`;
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
            const checked = await this.checkLessons(model, r.new_lessons.slice(0, MAX_NEW_LESSONS), lines);
            r.new_lessons = checked.lessons;
            const changes = { ...this.apply(r), checked: checked.report };
            const spend1 = exp?.spendNow();
            const cost = spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null;
            this.state.last_t = upto;
            this.state.runs.push({ t: new Date().toISOString(), why, lines: lines.length, cost_usd: cost, summary: r.summary, ...changes });
            this.state.runs = this.state.runs.slice(-200);
            if (r.practice.length) this.state.practice = r.practice;
            this.state.corrections = [...this.state.corrections, ...r.corrections.map(text => ({ t: upto, text }))].slice(-100);
            this._save();
            exp?.record('reflection', { why, lines: lines.length, cost_usd: cost, summary: r.summary, ...changes, practice: r.practice });
            console.log(`[reflection] ${lines.length} lines: +${changes.added.length} lessons, -${changes.forgot.length}, ${changes.merged?.length || 0} merged, ${changes.hidden.length} skills hidden, ${changes.unremembered.length} memory facts dropped. ${r.summary}`);
            // Each change on its own line, so the log can be checked for wrong causes.
            const k = checked.report;
            if (k.asked) console.log(`[reflection] replayed ${k.asked} new lesson(s) on the lines they came from: ${k.kept.length} kept, ${k.turned.length} turned the right way, ${k.left_out.length} left out${k.shortened.length ? `, ${k.shortened.length} shortened` : ''}${k.unchecked.length ? `, ${k.unchecked.length} not checked` : ''}.`);
            for (const t of k.turned) console.log(`[reflection] lesson turned the right way: "${t.text}" -> "${t.fixed}" (${t.why || 'no reason given'})`);
            for (const t of k.shortened) console.log(`[reflection] lesson shortened: "${t.text}" -> "${t.fixed}"`);
            for (const t of k.left_out) console.log(`[reflection] lesson left out: "${t.text}" (${t.why || 'no reason given'})`);
            for (const t of k.unchecked) console.log(`[reflection] lesson not checked (${t.why}): "${t.text}"`);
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

    // Replays each new lesson on the log lines it came from (CHECK_SYSTEM), in one request. Returns
    // the lessons to keep, in their order (a backwards one turned the right way round when the check
    // gives the fix), and a report of what happened to each. A lesson the check can't judge (no times
    // given, or the check failed) is kept as it was, as before the check existed; one whose times are
    // none of the log's is left out, since the log doesn't show it.
    async checkLessons(model, lessons, lines) {
        const report = { asked: 0, kept: [], turned: [], shortened: [], left_out: [], unchecked: [] };
        const verdicts = lessons.map(() => null);
        const items = [];
        lessons.forEach((l, i) => {
            const src = sourceLines(lines, l.from);
            if (src === null) verdicts[i] = { keep: l, unchecked: 'no log lines given' };
            else if (!src) verdicts[i] = { left_out: `none of the times it gives (${l.from.join(', ')}) is in the log` };
            else items.push({ lesson: l, src, i });
        });
        if (items.length) {
            report.asked = items.length;
            let checks = null;
            try {
                checks = parseChecks(await model.sendRequest([{ role: 'user', content: checkPrompt(items) }], CHECK_SYSTEM));
            } catch (err) {
                console.warn('[reflection] the lesson check failed:', err?.message || err);
            }
            if (!checks) console.warn('[reflection] the lesson check gave no usable answer, so the new lessons are kept unchecked');
            items.forEach(({ lesson, i }, n) => {
                const c = checks?.find(x => x.num === n + 1);
                const fixed = c?.fixed && c.fixed.length >= 8 && c.fixed !== lesson.text ? c.fixed : '';
                if (!c) verdicts[i] = { keep: lesson, unchecked: checks ? 'the check skipped it' : 'the check failed' };
                else if (c.verdict === 'backwards') verdicts[i] = fixed ? { keep: { ...lesson, text: fixed }, turned: { text: lesson.text, fixed, why: c.why } }
                    : { left_out: `backwards, and the check gave no fix: ${c.why}` };
                else if (c.verdict === 'unsupported') verdicts[i] = { left_out: `the lines don't show it: ${c.why}` };
                else if (fixed && lesson.text.length > LESSON_MAX_CHARS) verdicts[i] = { keep: { ...lesson, text: fixed }, shortened: { text: lesson.text, fixed } };
                else verdicts[i] = { keep: lesson, kept: true };
            });
        }
        const out = [];
        verdicts.forEach((v, i) => {
            const text = lessons[i].text;
            if (v.keep) out.push(v.keep);
            if (v.kept) report.kept.push(text);
            if (v.turned) report.turned.push(v.turned);
            if (v.shortened) report.shortened.push(v.shortened);
            if (v.unchecked) report.unchecked.push({ text, why: v.unchecked });
            if (v.left_out) report.left_out.push({ text, why: cut(v.left_out, 300) });
        });
        return { lessons: out, report };
    }

    apply(r) {
        const L = this.agent.learning;
        const added = [], forgot = [], hidden = [], flagged = [], unremembered = [];
        // Wrong facts come out of the memory notes word for word (a phrase that isn't there is skipped).
        const H = this.agent.history;
        if (H && typeof H.memory === 'string') {
            for (const w of r.wrong_memory) {
                if (unremembered.length >= MAX_MEMORY_FIXES) break; // a phrase that isn't in the notes uses no place
                if (onlyMissingProof(w.evidence)) {
                    console.log(`[reflection] kept in his memory, since the evidence only says it wasn't proven: "${cut(w.text, 200)}" (evidence: ${cut(w.evidence, 300)})`);
                    continue;
                }
                if (showsComingTrue(w.text, w.evidence)) {
                    console.log(`[reflection] kept in his memory, since the evidence shows it coming true: "${cut(w.text, 200)}" (evidence: ${cut(w.evidence, 300)})`);
                    continue;
                }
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
        if (!L) return { added, forgot, hidden, flagged, unremembered, retagged: [], merged: [] };
        // Moments first, then forgetting: numbers refer to the list the model saw.
        const retagged = [];
        if (typeof L.setLessonWhen === 'function') {
            for (const t of r.retag.slice(0, MAX_RETAGS)) {
                const l = L.lessons[t.num - 1];
                if (l && L.setLessonWhen(t.num, t.when)) retagged.push({ text: cut(l.text, 200), when: whenText(l) || 'no moments' });
            }
        }
        // Numbers refer to the list the model saw, so the lessons to forget and to merge are found first.
        const nums = [...new Set(r.wrong_lessons.map(w => w.num))].sort((a, b) => b - a).slice(0, MAX_FORGET);
        const wrong = nums.map(n => ({ n, l: L.lessons[n - 1] })).filter(x => x.l);
        const groups = (r.merge || []).slice(0, MAX_MERGES)
            .map(m => ({ text: m.text, ls: [...new Set(m.nums)].map(n => L.lessons[n - 1]).filter(l => l && !wrong.some(x => x.l === l)) }))
            .filter(g => g.ls.length >= 2);
        // then merge: same advice in other words, one place
        const merged = [];
        if (typeof L.mergeLessons === 'function') {
            for (const g of groups) {
                const n = g.ls.filter(l => L.lessons.includes(l)).length;
                if (L.mergeLessons(g.ls, g.text)) merged.push({ text: cut(g.text, 200), from: n });
            }
        }
        // then forget
        for (const { n, l } of wrong) {
            const i = L.lessons.indexOf(l);
            if (i >= 0 && L.forgetLesson(i + 1)) forgot.push({ text: l.text, evidence: cut(r.wrong_lessons.find(w => w.num === n)?.evidence, 300) });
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
        return { added, forgot, hidden, flagged, unremembered, retagged, confirmed, dropped, merged };
    }

    noteFor(r, c) {
        const parts = [];
        if (c.added.length) parts.push(`new lessons: ${c.added.join(' | ')}`);
        if (c.forgot.length) parts.push(`dropped wrong lessons: ${c.forgot.map(f => f.text).join(' | ')}`);
        if (c.merged?.length) parts.push(`lessons that said the same thing, now one each: ${c.merged.map(m => m.text).join(' | ')}`);
        if (c.hidden.length) parts.push(`stopped offering skills that keep failing: ${c.hidden.join(', ')}`);
        if (c.unremembered?.length) parts.push(`removed from your memory notes because they were wrong: ${c.unremembered.map(u => `"${u.text}"`).join(', ')}`);
        if (r.practice.length) parts.push(`worth practising: ${r.practice.join('; ')}`);
        if (!parts.length) return null;
        return `You thought back over your recent play. ${r.summary} ${parts.join('. ')}.`;
    }
}
