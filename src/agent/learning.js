import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'fs';
import { ESLint } from 'eslint';
import { Vec3 } from 'vec3';
import * as skills from './library/skills.js';
import * as world from './library/world.js';
import { makeCompartment, lockdown, outputConsole } from './library/lockdown.js';
import { wordOverlapScore } from '../utils/text.js';
import { starterSkills } from './library/starter_skills.js';
import { setProtectedAreas } from './library/protected_areas.js';
import { recentCommands, changedCommandsText } from './new_commands.js';
import { openFailedChecks, subjectWords } from './library/ledger.js';
import { keyWords } from './standing_orders.js';

// Yosi's long-term learning: skills he saved from code that worked, and lessons he proved by
// retrying. Both live in ./bots/<name>/learned/, which is on the Railway volume, so they
// survive redeploys. Nothing here retrains the model; it changes what goes into its prompts.

const MAX_SKILLS = 60;

// Hand-written starter skills that the engine now does better and in a general way (!fillBox,
// !scan and the result checks). Removed from Yosi's library unless one of his own skills calls one.
const RETIRED_STARTERS = ['inspectArea', 'placeRow', 'placeAt', 'farmArea', 'breakArea', 'waterChannel'];
const LESSON_MIN_GAP_MS = 3 * 60 * 1000;
const LESSONS_PER_DAY = 15;
export const MAX_LESSONS = 30;
// His archive of lessons that went to make room (Learning._archive), and what brings one back.
export const MAX_ARCHIVED = 200;
export const RESTORE_GAP_MS = 20 * 60 * 1000; // after a failure brings one back, the next failure of that command waits this long
export const GOAL_RESTORES = 3;               // a new goal brings back at most this many
const SHOWN_RESULT_MS = 10 * 60 * 1000;       // a command's result counts for the lessons shown before it this long

// What a lesson is worth keeping when the list is full: each time it was learned again counts 2, each
// time it came up before acting counts 1, and so does each plan that followed it (think.js). Live on 1
// Dec the list was full, and in 4 minutes the oldest of the once-confirmed lessons went to make room
// for new ones, though "need a crafting table first" and "discard in open space" had come up 3 and 4
// times; one that never came up stayed. At 14:47:04 "Discard drops items at your feet..." went as
// "came up 0x", though his 14:39:33 plan had followed it ("discard ... here, then walk 8 blocks").
// With now given, how often it came up and was followed counts for less the longer ago that last
// happened: half for every LESSON_FADE_MS. Live on 1 Dec at 15:10:29 the full list held 26 lessons
// that had come up twice or more, some not since the day before, so the look-back's 4 new lessons
// had the 4 slots left to share, and one went in the same second it was learned.
export const LESSON_FADE_MS = 12 * 60 * 60 * 1000;
function faded(at, now) {
    const age = now - Date.parse(at || '');
    return age > 0 ? Math.pow(0.5, age / LESSON_FADE_MS) : 1;
}
// A command that worked right after the lesson came up before it counts 1 more (worked, noteCommandResult).
export function lessonWorth(l, now = null) {
    const f = (at) => (now === null ? 1 : faded(at, now));
    return 2 * Math.max(0, (l?.confirmed || 1) - 1) + (l?.reminded || 0) * f(l?.reminded_at) + (l?.used || 0) * f(l?.used_at)
        + (l?.worked || 0) * f(l?.worked_at);
}

// A lesson learned in the last LESSON_GRACE_MS hasn't had its chance to come up yet, so when the
// list is full it counts as if it had come up once: it goes before a lesson that came up again and
// again, but after one that has had hours and never came up. Live on 1 Dec at 14:03:43 the look-back
// added 5 lessons to the full list and 4 of them went in the same second, with the auto lesson from
// 14:03:27: each new one was "the oldest of the least used" (came up 0x), so he kept one at a time.
export const LESSON_GRACE_MS = 2 * 60 * 60 * 1000;
// A lesson learned in the last LESSON_FRESH_MS (the look-back's gap) is not the one to go while an
// older one can: it has had no chance to come up at all.
export const LESSON_FRESH_MS = 30 * 60 * 1000;
// A lesson about what can kill him (lava, a fall, drowning, fire) counts as having come up once more,
// and that never fades: live on 1 Dec at 15:36:14, mining beside lava in the nether, "Before tunnelling
// toward a distant target in lava-prone terrain, scan the whole area around the route for lava..." went
// for a routine auto lesson ("Before goToCoordinates, make sure the target is open air...").
const DANGER_LESSON = /\b(?:lava|magma|fall(?:s|ing)?|fall damage|cliffs?|ravines?|drown\w*|suffocat\w*|fire|burn\w*|explo(?:de|des|sion|sions)|creepers?|die|dies|died|death|out of air|air ran out)\b/i;
export function isDangerLesson(text) {
    return DANGER_LESSON.test(String(text || ''));
}
// When a lesson came into the list: learned, or brought back from his archive (Learning._restore).
export function cameIn(l) {
    return Math.max(Date.parse(l?.created || '') || 0, Date.parse(l?.restored || '') || 0);
}
export function keepWorth(l, now = Date.now()) {
    const w = lessonWorth(l, now);
    const age = now - cameIn(l);
    return (age >= 0 && age < LESSON_GRACE_MS ? Math.max(w, 1) : w) + (isDangerLesson(l?.text) ? 1 : 0);
}

// How much two job descriptions are the same kind of job: the share of their key words they have in
// common (keyWords: no little words, numbers or coordinates, each word once). Live on 1 Dec at
// 15:26:50, 15:28:06 and 15:31:41 three jobs that worked (a tunnel to ancient debris, a small place
// job, a lava-safe tunnel) were not saved, as checkItemEnchantments "already does this kind of job":
// wordOverlapScore counted the empty words left where coordinates were cut out, and every repeat of
// "the", as words two long tasks shared.
export const SAME_JOB = 0.4;
export function sameJobScore(a, b) {
    const A = keyWords(a), B = keyWords(b);
    if (!A.size || !B.size) return 0;
    let n = 0;
    for (const w of A) if (B.has(w)) n++;
    return n / (A.size + B.size - n);
}

// A command (or saved skill) that failed at a job, then code that did the same job: the workaround is a
// lesson for that command, shown before it runs again. Live on 1 Dec at 15:24:10 !smeltItem("ancient_
// debris") refused ("Cannot smelt ancient_debris"); code smelted it at 15:25:55, he noted only "Furnace
// placed in open air spot works", and at 15:31:41 he ran the same !smeltItem again, with the same
// refusal. runs: as Coder.noteRun keeps them; task: the code's job (its !newAction text). Returns the
// newest failed run whose call (its name and settings) is mostly in the task, or null.
const RUN_WORDS = new Set(['run', 'skill', 'command']);
export function workaroundOf(runs, task, now = Date.now(), within = 15 * 60 * 1000) {
    const T = keyWords(task);
    if (!T.size) return null;
    for (const r of (runs || []).slice().reverse()) {
        if (now - r.time > within) break;
        if (r.ok || r.learned || r.kind === 'code' || !r.output) continue;
        const call = String(r.output).split('\n')[0].replace(/^Command:\s*/, '');
        const C = [...keyWords(call)].filter(w => !RUN_WORDS.has(w));
        const hit = C.filter(w => T.has(w)).length;
        if (hit >= 2 && hit / C.length >= 0.6) return r;
    }
    return null;
}

// A skill's one-sentence description is the job when nearly all its key words (3 or more) are in it.
export const DESCRIBES_JOB = 0.8;
export function describesJob(description, task) {
    const D = keyWords(description), T = keyWords(task);
    if (D.size < 3) return 0;
    let n = 0;
    for (const w of D) if (T.has(w)) n++;
    return n / D.size;
}

// An answer that isn't one short lesson with a cause: the writer was told to keep it under 180
// characters and to name only a cause the two tries show, else say NONE. Live on 1 Dec at 11:50:05
// a 400-character answer that said "The cause isn't shown" was kept as a lesson.
// It also isn't one when it describes the tries instead of saying what to do (live 1 Dec 13:04:02:
// "The commands differ in the target position: the failed one asked for y=64 ...").
export function notALesson(text) {
    const t = String(text || '');
    return t.length > 240 || /\b(?:cause|reason)\b[^.]{0,20}\b(?:isn'?t|is not|wasn'?t|was not|not)\s+(?:shown|known|clear|visible)\b|\b(?:unclear|not clear|unknown) why\b/i.test(t)
        || /\b(?:the (?:failed|successful|working) (?:one|try|attempt|command|run)|the try that (?:worked|failed)|the (?:two )?(?:commands|tries|attempts|runs) differ|the lesson is|the difference (?:is|was|lies))\b/i.test(t);
}

// The lesson in an auto lesson answer: its last "LESSON:" line, else (an answer in the old form) its
// first line. '' when there is none.
export function autoLessonText(answer) {
    const raw = String(answer || '').replace(/<\/?think>[\s\S]*?(<\/think>)?/g, '').trim();
    const tagged = [...raw.matchAll(/^[ \t*_#>-]*LESSON[ \t*_]*:[ \t*_]*(.*)$/gim)].pop();
    const line = tagged ? tagged[1] : raw.split('\n')[0];
    return String(line || '').trim().replace(/^["'“]+|["'”*_]+$/g, '').trim();
}
const MAX_LESSON_CHARS = 200;
export const PRAISE_PROOF_MS = 15 * 60 * 1000; // !saveLesson takes a friend's praise from this long ago as proof

// A lesson over the limit loses whole sentences from its end, not the end of a sentence: live on
// 1 Dec at 12:22:44 a lesson was kept as "...check with !entities that the animal is inside before
// closing the gate. Don't close it just".
export function fitLesson(text, max = MAX_LESSON_CHARS) {
    const t = String(text || '');
    if (t.length <= max) return t;
    let end = -1;
    for (const m of t.slice(0, max + 1).matchAll(/[.!?;](?=\s|$)/g)) {
        if (m.index >= max) break;
        if (m[0] === '.' && /\b(?:e\.g|i\.e|vs|approx)$/i.test(t.slice(0, m.index))) continue;
        end = m.index;
    }
    if (end >= max / 2) return t.slice(0, end) + (t[end] === ';' ? '.' : t[end]);
    const sp = t.lastIndexOf(' ', max - 1);
    return t.slice(0, sp > max / 2 ? sp : max - 1).replace(/[\s,;:]+$/, '') + '…';
}
const REMIND_GAP_MS = 20 * 60 * 1000; // a lesson comes up before its command or claim at most this often
const HOLD_GAP_MS = 2 * 60 * 1000;    // after a command is held for its lessons, no other command is held for this long
export const SKILL_FAIL_SHOW_MS = 3 * 60 * 60 * 1000; // a saved skill's failure is shown before it runs again within this long

// The line of a command's output that says what failed, for the skill check.
export function failLine(output) {
    const lines = String(output || '').split('\n').map(l => l.trim()).filter(Boolean);
    const hit = lines.find(l => /\b(GOAL CHECK FAIL|FAILED|refused|error|exception|couldn'?t|could not|cannot|can'?t|unable|not enough|no path)\b/i.test(l)
        && !/\bfail(ed|ures?)?:? (none|0)\b/i.test(l));
    const t = hit || '';
    return t.length > 200 ? t.slice(0, 197) + '...' : t;
}
const MAX_SHOWN = 5;                  // lessons shown at one hold: every due lesson at once, so one command is never held twice in a row
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9]{1,39}$/;
const PARAM_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,29}$/;

// Rough check of an action's output for signs it did not work. Used to decide whether a lesson is
// backed by a failure and a later success, and to notice the same failure coming back (repeatNote),
// so a few false alarms do little harm. Dropped items that came back were not dropped.
// Lines the result check adds about his state, not about how the command went. Live on 30 Nov at
// 18:56-18:57 five crafts that worked ("1 action: 1 confirmed") read as failed because the check
// ended with "Your inventory is full (0 free slots): new items cannot be picked up.": he was told
// "REPEATED FAILURE ... It will keep failing" three times, and his look-back saw them as FAILED.
// The report lines about what changed around him are facts too, not how the command went: live on
// 1 Dec at 13:03:57 a walk the check confirmed ("1 action: 1 confirmed") read as failed because its
// CREATURES line said a cow "did not keep up", and the next walk made an auto lesson out of the pair.
const STATE_LINES = [
    /^Your inventory is full \(0 free slots\): new items cannot be picked up\.[ \t]*$/gim,
    /^(?:WORLD CHANGES|INVENTORY CHANGES|CREATURES you are working with)\b.*$/gm,
    /^\d+ of the blocks that are gone or changed had appeared during your own earlier actions\b.*$/gm,
];

export function looksFailed(output) {
    let t = String(output || '');
    for (const re of STATE_LINES) t = t.replace(re, '');
    return /\b(fail(ed|s|ure)?|error|exception|timed? ?out|refused|cannot|can't|couldn't|could not|did not|unable|not enough|missing|no path|came back into your inventory)\b/i.test(t)
        && !/\bfail(ed|ures?)?:? (none|0)\b/i.test(t);
}

// Whether a lesson is about a command (or saved skill): it names it ("fillBox", "!fillBox"), or,
// for a name of two or more real words, it uses all of them ("craftRecipe": "crafting ... recipe").
export function lessonNames(text, cmd) {
    const t = String(text || '').toLowerCase();
    const c = String(cmd || '').replace(/^!/, '');
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(c)) return false;
    // A one-word name ("stay", "equip") is an everyday word too, so it counts only written as "!stay".
    const oneWord = !/[a-z0-9][A-Z]/.test(c);
    if (new RegExp(`(^|[^a-z0-9])${oneWord ? '!' : '!?'}${c.toLowerCase()}(?![a-z0-9])`).test(t)) return true;
    const parts = c.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/\s+/).filter(p => p.length >= 3);
    if (parts.length < 2) return false;
    const words = t.split(/[^a-z0-9]+/);
    return parts.every(p => words.some(w => w.startsWith(p) && w.length <= p.length + 3));
}

// The moments a lesson is about: names of commands or saved skills (without "!"), "newAction" for
// writing code, or "claim" for telling a player a job is finished. A name can be followed by words
// the command must contain, so "fillBox air" comes up only before a fillBox that places air. His
// look-back picks them.
export function normalizeWhen(when) {
    const list = Array.isArray(when) ? when : typeof when === 'string' ? when.split(/[,;]+/) : [];
    const out = [];
    for (const raw of list) {
        const [first = '', ...rest] = String(raw ?? '').trim().replace(/^!/, '').replace(/[()"']/g, ' ').split(/\s+/);
        let w = /^claims?$/i.test(first) ? 'claim' : first;
        if (!NAME_RE.test(w)) continue;
        const words = rest.filter(Boolean).map(x => x.toLowerCase());
        if (words.length > 3 || !words.every(x => /^[a-z0-9_]{2,30}$/.test(x))) continue; // junk, not a moment
        if (words.length) w += ' ' + words.join(' ');
        if (!out.some(o => o.toLowerCase() === w.toLowerCase())) out.push(w);
    }
    return out.slice(0, 4);
}

// The moments of a lesson in words: "before !fillBox, saying a job is finished". Empty when none are set.
export function whenText(lesson) {
    const when = Array.isArray(lesson?.when) ? lesson.when : [];
    if (!when.length) return '';
    return 'before ' + when.map(w => {
        const [name, ...words] = w.split(' ');
        const base = name === 'claim' ? 'saying a job is finished' : name.toLowerCase() === 'newaction' ? 'writing code' : '!' + name;
        return words.length ? `${base} (${words.join(' ')})` : base;
    }).join(', ');
}

// Whether a lesson is about one of these moments. text is the command (or the message, for a claim):
// a moment with words after its name needs each of them in it ("fillBox air" and !fillBox("air", ...)).
// A lesson with no moments set is matched by the commands its text names, so lessons from before
// moments existed still come up.
export function lessonApplies(lesson, names, text = '') {
    const when = lesson?.when;
    if (Array.isArray(when) && when.length) {
        const t = String(text || '').toLowerCase();
        return when.some(w => {
            const [name, ...words] = w.split(' ');
            return names.some(n => name.toLowerCase() === String(n).toLowerCase())
                && words.every(word => new RegExp(`(^|[^a-z0-9])${word}`).test(t));
        });
    }
    return names.some(n => n !== 'claim' && n !== 'newAction' && lessonNames(lesson?.text, n));
}

// Whether a message tells the player a job is finished. An honest partial count ("36 of the 63")
// or an honest "not yet" is not a claim.
// Only the words before a command are a claim: a command's text says what he means to do. Live on 1 Dec
// at 15:23:43 "... standing in place and never walking toward lava ..." inside a !newAction was taken
// for a done claim, and the message and its command were held.
function saidPart(message) {
    return String(message || '').replace(/![a-zA-Z]\w*\([\s\S]*$/, '');
}
// And only what he says is so, not what he says he will do next: live on 1 Dec at 15:45:26 "The
// pocket is filled, so I'll make room another way: put the whole junk stack into my own tunnel" was
// held as a claim that a whole job was done.
export function claimPart(message) {
    return saidPart(message).replace(/\b(i'll|i will|i'm going to|i am going to|let me|next i'll|next i will)\b[^.!?\n]*/gi, ' ');
}

export function isDoneClaim(message) {
    const m = claimPart(message).toLowerCase()
        .replace(/\b(nothing|none)( else)?('s| is| are)? (missing|left)\b/g, 'all'); // "nothing missing" is a claim, not a doubt
    for (const [, a, b] of m.matchAll(/\b(\d+)\s*(?:of|out of|\/)\s*(?:the\s+)?(\d+)\b/g))
        if (Number(a) < Number(b)) return false;
    // ("n't" has no word break before it.)
    if (/\b(not|failed|couldn't|missing|except|but|still|almost|nearly|short|remaining|to go)\b|n't\b|\bneeds?\b[^.!?]{0,30}\bmore\b|\bout of (?!\d)/.test(m)) return false;
    // A word in a compound is no claim: "the built-in command fails" (live on 1 Dec at 15:33:06).
    return /\b(done|finished|complete|completed|built|all set|in place|ready|it's up|tilled|planted|placed|closed|sealed|filled|cleared|removed|fixed)\b(?!-)/.test(m);
}

// A held message's command does not run either: it is named, so he can send it again. Live on 1 Dec
// at 15:33:06 a held message took its !saveSkill with it, and his next turn moved on to gold with
// nothing saved.
export function droppedCommandText(message) {
    const m = String(message || '').match(/(?:^|\s)(![a-zA-Z]\w*(?:\([\s\S]*)?)/);
    if (!m) return '';
    let cmd = m[1].trim().replace(/\s+/g, ' ');
    if (cmd.length > 140) cmd = `${cmd.slice(0, 137)}...`;
    return ` Its command did not run either: ${cmd} If you still mean it, send it again.`;
}

// A claim about what the last result just confirmed, with nothing failed in it, goes past older
// failed goal checks of other things: it names something the result confirmed, and nothing an open
// failed check is about (words like "placed" or "spot" don't count either way). Live on 1 Dec at
// 14:51:44 "Gravel is placed right next to me" (placeHere had confirmed the gravel 2 s before) and at
// 15:18:50 "Tunnel's done" (two goal checks of the tunnel had just passed) were stopped by older failed
// checks of other jobs, and each cost a turn. "The pen is sorted" with the gate's facing check still
// failed (12:17) names the gate, and is still stopped.
export function claimBackedByResult(message, o, open, now = Date.now()) {
    if (!o || now - o.time > 3 * 60 * 1000 || o.failed > 0 || o.fail > 0 || !((o.ok || 0) + (o.already || 0) + (o.pass || 0))) return false;
    const said = subjectWords(claimPart(message));
    if (!(o.words || []).some(w => said.has(w))) return false;
    return !open.some(c => [...subjectWords(c.label)].some(w => said.has(w)));
}

// What a failed command's output says went wrong, for telling one failure from another: without
// the lines about what changed during it, with the command's own settings (item and block names)
// masked, and with numbers left out (positions, counts). So "10 of the 10 granite came back" and
// "7 of the 7 gravel came back" are the same failure of !discard.
function failureGist(output, command = '') {
    let t = String(output || '').split('\n')
        .filter(l => !/^\s*(INVENTORY CHANGES|WORLD CHANGES|BLOCK CHANGES)\b/i.test(l))
        .join(' ');
    const args = [...String(command).matchAll(/"([^"]{2,60})"/g)].map(m => m[1]).sort((a, b) => b.length - a.length);
    for (const a of args) t = t.split(a).join('<arg>');
    return t.replace(/-?\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim().slice(0, 400);
}

// How many times in a row the newest run's command has now failed the same way, counting back over
// the runs of the last 15 minutes (as Coder.noteRun keeps them: {ok, kind, output: "Command: ...\n
// result", time}). Counted two ways, and the longer run wins: the exact same command (other
// commands, and this one with other settings, in between don't end it), and this command with any
// settings (other commands in between don't end it). A success or a different failure ends a run.
// n is 0 when the newest run worked; same says whether the run is of the exact same command.
export function repeatedFailures(runs, now = Date.now()) {
    const none = { n: 0, since: now, same: true };
    const last = runs?.[runs.length - 1];
    if (!last || last.ok) return none;
    const split = (r) => { const t = String(r.output || ''); const i = t.indexOf('\n'); return i < 0 ? [t, ''] : [t.slice(0, i), t.slice(i + 1)]; };
    const [cmd, body] = split(last);
    if (!cmd.startsWith('Command: ')) return none;
    const gist = failureGist(body, cmd);
    const count = (exact) => {
        let n = 0, since = last.time;
        for (let i = runs.length - 1; i >= 0; i--) {
            const r = runs[i];
            if (now - r.time > 15 * 60 * 1000) break;
            if (r.kind !== last.kind) continue;
            const [c, b] = split(r);
            if (exact && c !== cmd) continue;
            if (r.ok || failureGist(b, c) !== gist) break;
            n++; since = r.time;
        }
        return { n, since };
    };
    const exact = count(true), any = count(false);
    return exact.n >= any.n ? { ...exact, same: true } : { ...any, same: false };
}

// Said after a command's result from the third failure of the same kind in a row on. Live on 30 Nov
// he ran !craftRecipe("diamond_hoe", 1) 13 times in 4 minutes, each failing with "no room", and at
// 14:51-14:56 ran !discard 14 times in a shaft where everything he dropped came back; each time he
// expected it to work now, and nothing told him he was going round in a circle.
export function repeatNote(runs, now = Date.now()) {
    const { n, since, same } = repeatedFailures(runs, now);
    if (n < 3) return '';
    const mins = Math.max(1, Math.round((now - since) / 60000));
    const name = (String(runs[runs.length - 1].output).match(/^Command: (![A-Za-z]+)/) || [])[1] || 'this command';
    const what = same ? 'this exact command has now failed the same way' : `${name} has now failed the same way, with other settings,`;
    return `\nREPEATED FAILURE: ${what} ${n} times in a row in ${mins} minute${mins === 1 ? '' : 's'}. ` +
        'It will keep failing until something changes, so find out from the results why it fails before you try it again. ' +
        `It won't be run again for ${Math.round(REPEAT_BLOCK_MS / 60000)} minutes unless something changes first: you move, your items change, or someone speaks.`;
}

// A name for the newest run's failure, the same for every run that failed the same way: the command
// and what went wrong (failureGist). '' when the newest run worked. A step back is keyed by it, so
// a new problem gets one sooner than the same problem again (Thinker.blocked).
export function failureKey(runs) {
    const last = runs?.[runs.length - 1];
    if (!last || last.ok) return '';
    const t = String(last.output || '');
    const i = t.indexOf('\n');
    return `${last.kind}|${failureGist(i < 0 ? '' : t.slice(i + 1), i < 0 ? t : t.slice(0, i))}`;
}

// A command that has failed the same way 3 times in a row (repeatedFailures, with any settings) is
// not run again while nothing has changed since its last failure: he stands in the same spot, holds
// the same items, and no player has said anything, within 2 minutes of it. Live on 30 Nov from
// 20:33:56 to 20:34:29 !collectBlocks("wheat", 8, then 4, then 1) said "No wheat nearby to collect."
// 7 times in 33 s. After the REPEATED FAILURE notes he wrote "I'll break the block I'm standing
// next to by hand instead" and "Five misses in a row, so I'm stopping the collectBlocks loop", each
// time with !collectBlocks again in the same reply. A note alone did not stop him; this does, and
// it tells him what to do instead.
export const REPEAT_BLOCK_AT = 3;
export const REPEAT_BLOCK_MS = 2 * 60 * 1000;

// Where he stands (to the block) and what he holds, to tell whether anything changed since a run.
export function situation(bot) {
    const p = bot?.entity?.position;
    let inv = null;
    try {
        if (typeof bot?.inventory?.items === 'function')
            inv = bot.inventory.items().map(i => `${i.name}:${i.count}`).sort().join(',');
    } catch { inv = null; }
    return { pos: p ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } : null, inv };
}

function sameSituation(a, b) {
    if (!a?.pos || !b?.pos || a.inv == null || b.inv == null) return false;
    const moved = Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y), Math.abs(a.pos.z - b.pos.z));
    return moved <= 1 && a.inv === b.inv;
}

// The line of a run's result that says what went wrong, for quoting: the first one that reads as a
// failure, else the first one ("No wheat nearby to collect."), leaving out headings and the result
// check's summary line ("1 action: 0 confirmed, 1 FAILED"), which say nothing about why.
function failureLine(output) {
    const lines = String(output || '').split('\n').map(l => l.trim())
        .filter(l => l && !/^(Command: |Action output)/.test(l) && !/^(INVENTORY CHANGES|WORLD CHANGES|BLOCK CHANGES|RESULT CHECK)\b/i.test(l));
    const line = lines.find(l => looksFailed(l)) || lines[0] || '';
    return line.length > 160 ? line.slice(0, 160) + '...' : line;
}

// Why `command` (as the AI wrote it, like !collectBlocks("wheat", 1)) should not run now, or '' if
// it may. runs: as Coder.noteRun keeps them, a failed one with the situation after it in `at` (the
// command wrapper records it). here: situation() now. lastPlayerAt: when a player last spoke.
export function repeatBlock(runs, command, here, lastPlayerAt = 0, now = Date.now()) {
    const name = (String(command || '').match(/^!(\w+)/) || [])[1];
    if (!name || !Array.isArray(runs)) return '';
    // A saved skill's runs are noted under its own name ("skill huntWheatSeeds").
    const skill = name === 'runSkill' ? (String(command).match(/^!runSkill\(\s*"([^"]+)"/) || [])[1] : null;
    if (name === 'runSkill' && !skill) return '';
    const mine = runs.filter(r => r.kind === (skill ? 'skill ' + skill : name));
    const last = mine[mine.length - 1];
    if (!last || last.ok || !last.at || now - last.time > REPEAT_BLOCK_MS) return '';
    if (lastPlayerAt > last.time) return '';
    const { n } = repeatedFailures(mine, now);
    if (n < REPEAT_BLOCK_AT || !sameSituation(last.at, here)) return '';
    const secs = Math.max(1, Math.round((now - last.time) / 1000));
    const what = failureLine(String(last.output || '').split('\n').slice(1).join('\n'));
    return `Not run: ${skill ? `the skill ${skill}` : '!' + name} has failed the same way ${n} times in a row, the last time ${secs} s ago${what ? ` ("${what}")` : ''}, ` +
        'and nothing has changed since: you are in the same spot with the same items, and no one has said anything. It would fail again. ' +
        'Do it another way (another command, or code with !newAction), change something first, or !think to work out why it fails.';
}

// Whether two lessons say the same thing in other words. Seen live: "To free inventory slots,
// discard whole stacks of your most plentiful junk item. Dropping part of a stack leaves the slot
// occupied..." (14:26) and "...discard an item's entire stack or full count. Dropping only part of
// a stack leaves the slot occupied..." (14:29) both went in: their plain word overlap was 0.54,
// under the 0.7 bar. Counting only the words that carry meaning, twins score 0.65 or more and
// different lessons at most 0.17 (all 17 live lessons on 30 Nov).
const LESSON_STOP_WORDS = new Set('a an the to of and or for in on at by with is are be it its your you that this so as from not no if when then than only one'.split(' '));
function lessonWords(text) {
    return [...new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1 && !LESSON_STOP_WORDS.has(w)))];
}
export function isTwinLesson(a, b) {
    if (wordOverlapScore(String(a || ''), String(b || '')) > 0.7) return true;
    const x = lessonWords(a), y = lessonWords(b);
    const shared = x.filter(w => y.includes(w)).length;
    if (!shared) return false;
    const shorter = Math.min(x.length, y.length);
    return shared / (x.length + y.length - shared) >= 0.5 || (shorter >= 6 && shared / shorter >= 0.75);
}

// How alike two lessons are when they are near twins (looser than isTwinLesson: much the same advice
// in other words), else 0. When the list is full, one of a pair goes before a lesson no other repeats.
export function nearTwinScore(a, b) {
    const x = lessonWords(a), y = lessonWords(b);
    const shared = x.filter(w => y.includes(w)).length;
    if (!shared) return 0;
    const j = shared / (x.length + y.length - shared);
    const shorter = Math.min(x.length, y.length);
    return j >= 0.35 || (shorter >= 6 && shared / shorter >= 0.6) ? j : 0;
}

// Which lessons bear on the goal (its text and the friends' words that gave it): the ones sharing two
// or more of its words that few lessons have ("block" or "check" is in many and says nothing about the
// goal), at most a third of the list, the closest first. texts: the lessons' texts. Half was too many:
// live on 1 Dec, 15 of 30 bore on the netherite goal, its new lessons were all kept, and the ones that
// went were his broad lessons that had come up 4 and 5 times (15:21 to 16:12).
export function goalLessons(texts, goal, max = Math.floor(texts.length / 3)) {
    const gw = keyWords(goal);
    if (!gw.size || !texts.length) return new Set();
    const words = texts.map(t => keyWords(t));
    const df = new Map();
    for (const ws of words) for (const w of ws) df.set(w, (df.get(w) || 0) + 1);
    const rare = Math.max(2, Math.floor(texts.length / 5));
    return new Set(words.map((ws, i) => ({ i, n: [...ws].filter(w => gw.has(w) && df.get(w) <= rare).length }))
        .filter(x => x.n >= 2).sort((a, b) => b.n - a.n).slice(0, max).map(x => x.i));
}

function headInWater(bot) {
    const p = bot.entity?.position;
    if (!p || typeof bot.blockAt !== 'function') return true; // can't tell: keep the old answer
    try { return world.isWet(bot.blockAt(p.offset(0, 1.62, 0))); } catch { return true; }
}

// Why this is no moment to hold a message for a lesson check, or '' if it is one. A hold costs a
// round trip (3-5 s): live on 30 Nov at 15:19:34 a goToSurface was held while he sank in a lake and
// the player shouted "QUICK YOU'RE GONNA DIE".
export function urgentMoment(bot, lastPlayer, now = Date.now()) {
    if (bot) {
        // Air counts only with his head under water: the server may not send the refill, and at
        // 18:32-18:33 on 30 Nov four lesson checks were skipped as "losing air" a minute after he
        // had left the river, standing by the enchanting table.
        if (typeof bot.oxygenLevel === 'number' && bot.oxygenLevel < 20 && headInWater(bot)) return 'losing air';
        if (typeof bot.health === 'number' && bot.health < 12) return 'hurt';
        if (bot.entity?.isInLava) return 'in lava';
    }
    const t = String(lastPlayer?.text || '');
    if (lastPlayer && now - lastPlayer.time < 30 * 1000 && (t.match(/[A-Z]/g) || []).length >= 4 && !/[a-z]/.test(t))
        return 'the player is shouting';
    return '';
}

export class Learning {
    constructor(agent) {
        this.agent = agent;
        this.dir = `./bots/${agent.name}/learned`;
        this.skills_fp = `${this.dir}/skills.json`;
        this.lessons_fp = `${this.dir}/lessons.json`;
        mkdirSync(this.dir, { recursive: true });
        this.skills = this._load(this.skills_fp, {});
        this.lessons = this._load(this.lessons_fp, []);
        this._mergeTwinLessons();
        // Lessons that went to make room, kept to bring back (_archive, _restore).
        this.archive_fp = `${this.dir}/lessons_archive.json`;
        this.archive = this._load(this.archive_fp, []);
        if (!Array.isArray(this.archive)) this.archive = [];
        this.protected_fp = `${this.dir}/protected.json`;
        this.protected = this._load(this.protected_fp, []);
        setProtectedAreas(this.protected);
        this._compiled = {};

        // Starter skills are added once. If Yosi later changes or deletes one, his version wins.
        // Starter skills Yosi hasn't replaced get the latest code from the repo, keeping their counts.
        let added = 0;
        for (const s of starterSkills) {
            const have = this.skills[s.name];
            if (!have && !this._deletedStarter(s.name)) {
                this.skills[s.name] = { ...s, uses: 0, fails: 0, starter: true, created: new Date().toISOString() };
                added++;
            } else if (have && have.starter && (have.code !== s.code || have.description !== s.description
                       || JSON.stringify(have.params) !== JSON.stringify(s.params))) {
                Object.assign(have, { code: s.code, description: s.description, params: s.params });
                added++;
            }
        }
        // Repeat until nothing more goes: a retired starter used only by another retired starter
        // (placeAt calls placeRow) goes in the same start, not one restart later.
        let removed;
        do {
            removed = 0;
            for (const name of RETIRED_STARTERS) {
                const s = this.skills[name];
                if (!s || !s.starter) continue;
                const usedBy = this.skillNames().filter(n => n !== name && (this.skills[n].code || '').includes('learned.' + name));
                if (usedBy.length) { if (!s.retired) { s.retired = true; added++; } }
                else { delete this.skills[name]; added++; removed++; }
            }
        } while (removed);
        if (added) this._saveSkills();
        this.lesson_times = [];
        this.success_history = []; // recent code that worked, to spot jobs done twice
        console.log(`[learning] ${Object.keys(this.skills).length} skills, ${this.lessons.length} lessons${this.archive.length ? ` (and ${this.archive.length} in his archive)` : ''} loaded from ${this.dir}`);
    }

    // ---------- storage ----------

    _load(fp, fallback) {
        if (!existsSync(fp)) return fallback;
        try {
            return JSON.parse(readFileSync(fp, 'utf8'));
        } catch (e) {
            // Keep the broken file for a human to look at instead of silently overwriting it.
            console.error(`[learning] Could not read ${fp}: ${e.message}. Starting empty; the old file was kept as .broken.`);
            try { renameSync(fp, fp + '.broken'); } catch (_) { /* nothing to keep */ }
            return fallback;
        }
    }

    _write(fp, data) {
        // Write to a temp file, then rename, so a crash mid-write can't leave half a file.
        const tmp = fp + '.tmp';
        writeFileSync(tmp, JSON.stringify(data, null, 2));
        renameSync(tmp, fp);
    }

    _saveSkills() { this._write(this.skills_fp, this.skills); }
    _saveLessons() { this._write(this.lessons_fp, this.lessons); }
    _saveArchive() { this._write(this.archive_fp, this.archive); }

    // Lessons saved before twins were recognized (isTwinLesson) can say the same thing two or three
    // times; live on 30 Nov three "drop a whole stack" lessons each steered him back to discarding.
    // They are folded together at start: the most confirmed one stays (the older one on a tie), in
    // the older one's place, and the confirmations add up.
    _mergeTwinLessons() {
        if (!Array.isArray(this.lessons)) { this.lessons = []; return; }
        let merged = 0;
        for (let i = 0; i < this.lessons.length; i++) {
            for (let j = this.lessons.length - 1; j > i; j--) {
                const a = this.lessons[i], b = this.lessons[j];
                if (!a?.text || !b?.text || !isTwinLesson(a.text, b.text)) continue;
                const keep = (b.confirmed || 1) > (a.confirmed || 1) ? b : a;
                keep.confirmed = (a.confirmed || 1) + (b.confirmed || 1);
                this.lessons[i] = keep;
                this.lessons.splice(j, 1);
                merged++;
                console.log(`[learning] merged twin lessons: kept "${keep.text}", dropped "${(keep === a ? b : a).text}"`);
            }
        }
        if (merged) this._saveLessons();
    }

    _deletedStarter(name) {
        return (this.skills._deleted_starters || []).includes(name);
    }

    skillNames() {
        return Object.keys(this.skills).filter(n => !n.startsWith('_'));
    }

    // Skills shown to the model: not retired, not failing.
    visibleSkills() {
        return this.skillNames().map(k => this.skills[k]).filter(s => !s.retired && !s.hidden && this.isReliable(s));
    }

    // ---------- skills ----------

    // A skill is hidden from prompts once it has clearly failed more than it worked. If its last
    // failure was on older code behind his tools, it gets one more chance on this code: the update
    // may have fixed what made it fail (code_updates.js). One more failure hides it again.
    isReliable(s) {
        if (!(s.fails >= 3 && s.fails > 2 * (s.uses + 2 * (s.praised || 0)))) return true;
        const build = this.agent?.updates?.build;
        return !!build && s.fail_build !== build;
    }

    skillSignature(s) {
        const params = (s.params || []).map(p => `${p.name}:${p.type}`).join(' ');
        return `${s.name}(${params})`;
    }

    skillDoc(s) {
        const params = (s.params || []).map(p => `  ${p.name} (${p.type}): ${p.description}`).join('\n');
        const record = (s.uses || s.fails ? ` [worked ${s.uses}x, failed ${s.fails}x` : ' [not used yet')
            + (s.praised ? `, praised ${s.praised}x]` : ']');
        const problem = s.problem ? `\nKnown problem (from reflection): ${s.problem}` : '';
        return `learned.${s.name}(bot, {${(s.params || []).map(p => p.name).join(', ')}})\n${s.description}${record}${problem}\n${params}`;
    }

    relevantSkills(text, n) {
        const list = this.visibleSkills();
        if (!text) return list.slice(0, n);
        return list
            .map(s => ({ s, score: wordOverlapScore(text, `${s.name.replace(/([A-Z])/g, ' $1')} ${s.description}`)
                + (s.uses > 0 ? 0.01 : 0) + 0.03 * Math.min(s.praised || 0, 5) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, n)
            .map(x => x.s);
    }

    _compile(s) {
        lockdown();
        const src = `(async function ${s.name}(bot, args) {\n${s.code}\n})`;
        // The same names !newAction code has (coder.js), console included (outputConsole)
        const compartment = makeCompartment({ skills, world, Vec3, log: skills.log, learned: this.callable(),
            console: outputConsole(text => { if (this.agent?.bot) skills.log(this.agent.bot, text); }) });
        return compartment.evaluate(src);
    }

    getFn(name) {
        const s = this.skills[name];
        if (!s) return null;
        if (!this._compiled[name] || this._compiled[name].code !== s.code)
            this._compiled[name] = { code: s.code, fn: this._compile(s) };
        return this._compiled[name].fn;
    }

    // The `learned` object that generated code and other skills can call:
    // await learned.placeRow(bot, {block: 'oak_planks', ...})
    callable() {
        if (this._callable) return this._callable;
        const self = this;
        this._callable = new Proxy({}, {
            get(_, name) {
                if (typeof name !== 'string' || !self.skills[name]) return undefined;
                return async (bot, args = {}) => {
                    const fn = self.getFn(name);
                    try {
                        const r = await fn(bot, self.fillDefaults(self.skills[name], args));
                        self.record(name, !self.resultFailed(r));
                        return r;
                    } catch (e) {
                        self.record(name, false);
                        throw e;
                    }
                };
            },
            has(_, name) { return !!self.skills[name]; },
        });
        return this._callable;
    }

    // Skills report trouble in what they return: {error}, {ok: false} or a non-empty failed list.
    resultFailed(r) {
        if (!r || typeof r !== 'object') return false;
        return !!r.error || r.ok === false || (Array.isArray(r.failed) && r.failed.length > 0);
    }

    fillDefaults(s, args) {
        const out = { ...args };
        for (const p of s.params || [])
            if (out[p.name] === undefined && p.default !== undefined) out[p.name] = p.default;
        return out;
    }

    record(name, ok) {
        const s = this.skills[name];
        if (!s) return;
        if (ok) s.uses = (s.uses || 0) + 1; else s.fails = (s.fails || 0) + 1;
        if (!ok && this.agent?.updates?.build) s.fail_build = this.agent.updates.build; // see isReliable
        if (ok && s.hidden && s.uses > s.fails) delete s.hidden; // hidden by reflection, but working again
        s.last_used = new Date().toISOString();
        this._saveSkills();
    }

    // A saved skill's last run, for the skill check: when, whether it worked, and the line of its
    // output that says why not (the runSkill command calls it with what the run printed).
    noteSkillRun(name, ok, output, now = Date.now()) {
        const s = this.skills[name];
        if (!s) return;
        s.last_run = { at: new Date(now).toISOString(), ok: !!ok, ...(ok ? {} : { why: failLine(output) }) };
        this._saveSkills();
    }

    // Before !runSkill: a skill whose last run failed, within the last 3 hours, is held once for that
    // failure, with when and why, like a lesson check. Live on 1 Dec fixFenceGateOrientation (saved
    // when Simon praised the gate at 11:51) failed at 12:16:45: it broke the gate, which was already
    // right, and the server refused to put it back. At 12:20:34, to close the gate with the cow
    // inside, he ran it again, it failed the same way, and the cow walked out. Returns the note, or null.
    skillCheck(message, now = Date.now()) {
        const m = /!runSkill\(\s*"([^"]+)"/.exec(String(message || ''));
        const s = m && this.skills[m[1]];
        const r = s?.last_run;
        if (!r || r.ok || !(now - Date.parse(r.at) < SKILL_FAIL_SHOW_MS)) return null;
        const key = `${s.name}|${r.at}`;
        this.skill_checked ||= {};
        if (this.skill_checked[key]) return null;
        this.skill_checked[key] = now;
        const at = `${r.at.slice(11, 16)} UTC`;
        console.log(`[learning] held !runSkill("${s.name}") to show that it failed at ${at}${r.why ? `: ${r.why}` : ''}`);
        return `Skill check (your command has not run yet, and your friend has not seen your message): your skill ${s.name} failed the last time it ran, at ${at}${r.why ? `: "${r.why}"` : ''}.`
            + (s.problem ? ` Known problem: ${s.problem}` : '')
            + ` What it does: ${String(s.description || '').trim().replace(/([^.!?])$/, '$1.')} A saved skill does its whole job again from the start, so on a job that is already partly or fully done it can undo what is there. `
            + 'Check what is there now first. If running it is still right, reply with just SAME and it runs as it was; if not, do the job another way. Don\'t mention this check.';
    }

    // "block=oak_planks x1=-575 x2=-570 y=66 z=-748" -> {block:'oak_planks', x1:-575, ...}
    // Commands can't carry quotes, so arguments use this plain key=value form.
    parseArgs(s, text) {
        const args = {};
        const errors = [];
        for (const part of (text || '').trim().split(/\s+/).filter(Boolean)) {
            const eq = part.indexOf('=');
            if (eq < 1) { errors.push(`"${part}" is not key=value`); continue; }
            args[part.slice(0, eq)] = part.slice(eq + 1);
        }
        for (const p of s.params || []) {
            if (args[p.name] === undefined) {
                if (p.default === undefined) errors.push(`missing ${p.name}`);
                continue;
            }
            if (p.type === 'number') {
                const n = Number(args[p.name]);
                if (Number.isNaN(n)) errors.push(`${p.name} must be a number`);
                else args[p.name] = n;
            } else if (p.type === 'boolean') {
                args[p.name] = args[p.name] === 'true';
            }
        }
        const known = new Set((s.params || []).map(p => p.name));
        for (const k of Object.keys(args)) if (!known.has(k)) errors.push(`unknown setting ${k}`);
        return { args, errors };
    }

    // Checks a skill before it is saved: valid name, lints clean, compiles.
    async validateSkill(s) {
        if (!NAME_RE.test(s.name || '')) return `Skill name "${s.name}" must be camelCase letters and digits.`;
        if (!s.description || typeof s.code !== 'string' || !s.code.trim()) return 'Skill needs a description and code.';
        if (!Array.isArray(s.params)) return 'Skill params must be a list.';
        for (const p of s.params) {
            if (!PARAM_RE.test(p.name || '')) return `Param name "${p.name}" is not valid.`;
            if (!['number', 'string', 'boolean'].includes(p.type)) return `Param ${p.name} has type ${p.type}; use number, string or boolean.`;
        }
        const missing = [...s.code.matchAll(/(?:skills|world)\.(\w+)\(/g)]
            .map(m => m[0].slice(0, -1))
            .filter(f => {
                const [mod, fn] = f.split('.');
                return typeof (mod === 'skills' ? skills : world)[fn] !== 'function';
            });
        if (missing.length) return `These functions do not exist: ${[...new Set(missing)].join(', ')}`;
        const lint_src =
            `import * as skills from '../../../src/agent/library/skills.js';\n` +
            `import * as world from '../../../src/agent/library/world.js';\n` +
            `import Vec3 from 'vec3';\nconst log = skills.log;\nconst learned = {};\n` +
            `export async function skill(bot, args) {\n${s.code}\n}\n`;
        const results = await new ESLint().lintText(lint_src);
        const errs = results.flatMap(r => r.messages).map(m => (m.line > 6 ? `line ${m.line - 6}: ` : '') + m.message);
        if (errs.length) return 'Lint errors: ' + errs.join('; ');
        try { this._compile(s); } catch (e) { return 'Does not compile: ' + e.message; }
        return null;
    }

    async addSkill(s, task, praised = 0) {
        const err = await this.validateSkill(s);
        if (err) return err;
        const existing = this.skills[s.name];
        if (!existing && this.skillNames().length >= MAX_SKILLS) {
            // Make room by dropping the least useful unreliable or unused skill.
            const victim = this.skillNames().map(k => this.skills[k])
                .sort((a, b) => (a.uses - a.fails) - (b.uses - b.fails))[0];
            delete this.skills[victim.name];
        }
        this.skills[s.name] = {
            name: s.name,
            description: String(s.description).slice(0, 300),
            params: s.params.map(p => ({ name: p.name, type: p.type, description: String(p.description || '').slice(0, 120), ...(p.default !== undefined ? { default: p.default } : {}) })),
            code: s.code,
            task: (task || '').slice(0, 500),
            uses: 0,
            fails: 0,
            praised,
            created: new Date().toISOString(),
            replaced: existing ? existing.created : undefined,
        };
        delete this._compiled[s.name];
        this._saveSkills();
        return null;
    }

    deleteSkill(name) {
        const s = this.skills[name];
        if (!s) return false;
        if (s.starter) {
            this.skills._deleted_starters = [...(this.skills._deleted_starters || []), name];
        }
        delete this.skills[name];
        delete this._compiled[name];
        this._saveSkills();
        return true;
    }

    // ---------- praise ----------

    // Positive reinforcement. When a player praises what Yosi just did, the skill he ran gets a
    // praise point (ranked higher and kept longer), or, for fresh code, he is told to save it.
    // No API call: this is a word match on the player's message.
    isPraise(message) {
        const m = String(message || '').toLowerCase();
        if (/\b(not|isn't|wasn't|don't|didn't|no)\b/.test(m)) return false;
        return /\b(good job|nice job|nice work|great job|great work|good work|well done|perfect|nailed it|good boy|love it|awesome|amazing|looks (great|good|nice|amazing))\b/.test(m);
    }

    onPraise(from, coder) {
        this.last_praise = { from, at: Date.now() }; // proof for !saveLesson (praisedRecently)
        const last = coder?.last_action;
        if (!last || Date.now() - last.time > 10 * 60 * 1000) return null;
        if (last.type === 'skill' && this.skills[last.name]) {
            const s = this.skills[last.name];
            s.praised = (s.praised || 0) + 1;
            this._saveSkills();
            coder.last_action = null;
            return `${from} praised that. Your skill ${s.name} has now been praised ${s.praised}x, so it is ranked higher. Keep using it for jobs like this.`;
        }
        if (last.type === 'code' && coder.last_success && !coder.last_success.saved) {
            coder.last_success.praised = true;
            coder.last_action = null;
            this.autoSave(coder.last_success, 'praised by ' + from);
            return `${from} praised the code you just ran, so it is being saved as a skill automatically.`;
        }
        return null;
    }

    // A friend praised how something went within PRAISE_PROOF_MS: like a retry that worked, that
    // proves a lesson about it (!saveLesson). Live on 1 Dec the memory notes kept sending how-to tips
    // to !saveLesson, which took only a retry, so a method praised as "AMAZING WORK WITH THE FARM!"
    // at 11:49 could not be written down.
    praisedRecently(now = Date.now()) {
        const p = this.last_praise;
        return p && now - p.at < PRAISE_PROOF_MS ? p : null;
    }

    // ---------- automatic learning ----------
    // These run in the background (never block the bot) and each costs at most one API call.

    // Turns code into a reusable, named skill. name/description are optional: without them the
    // code model picks them. Used by !saveSkill and by the automatic saves below.
    async generalizeAndSave(last, name = null, description = null) {
        const system = `You turn Minecraft bot code that just worked into a reusable skill. Rewrite it as the body of
async function (bot, args), where every coordinate, block name or count that would change next time is read from args
instead of being hard-coded. Keep the logic that made it work. Keep checks that confirm the result. Use log(bot, ...)
for a short summary at the end. Return an object with the results; if the job was not fully done, include
error (a short reason) or failed (a list of what did not work). Available: bot, args, skills, world, Vec3, log, learned.
Start with the check the code ends with, where it can be read from the world before acting: if the result is already
there, log that it was already done and return {ok: true, already: true} without changing anything, so running the skill
on a job that is done can't undo it.
Use await for every async call. Do not use console.log, setTimeout, setInterval or imports.
Reply with only a JSON object, no other text:
{"name":"camelCaseName","description":"what it does and when to use it, one sentence","params":[{"name":"x1","type":"number","description":"..."}],"code":"...function body..."}
Param types are number, string or boolean. Use at most 10 params.`;
        const user = (name ? `Skill name: ${name}\nWhat it does: ${description}\n` : `Existing skill names (do not reuse): ${this.skillNames().join(', ') || 'none'}\n`)
            + `Task it was written for: ${last.task}\nCode that worked:\n${last.code}`;
        this.saving_tasks = [...(this.saving_tasks || []), last.task || ''];
        try {
            return await this._generalize(last, name, description, system, user);
        } finally {
            const i = this.saving_tasks.indexOf(last.task || '');
            if (i !== -1) this.saving_tasks.splice(i, 1);
        }
    }

    async _generalize(last, name, description, system, user) {
        let error = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            const turns = [{ role: 'user', content: error ? `${user}\n\nYour last answer had a problem: ${error}\nFix it.` : user }];
            const res = await this.agent.prompter.code_model.sendRequest(turns, system);
            let parsed;
            try {
                parsed = JSON.parse(res.slice(res.indexOf('{'), res.lastIndexOf('}') + 1));
            } catch (e) {
                error = 'the reply was not valid JSON';
                continue;
            }
            const finalName = name || parsed.name;
            if (!name && this.skills[finalName]) { error = `the name ${finalName} is taken`; continue; }
            error = await this.addSkill({ name: finalName, description: description || parsed.description, params: parsed.params || [], code: parsed.code },
                last.task, last.praised ? 1 : 0);
            if (!error) {
                last.saved = true;
                return { name: finalName };
            }
        }
        return { error };
    }

    autoSave(last, why) {
        if (!last || last.saved || last.saving) return;
        last.saving = true;
        this.generalizeAndSave(last).then(r => {
            last.saving = false;
            if (r.error) { console.log(`[learning] auto-save failed (${why}): ${r.error}`); return; }
            console.log(`[learning] auto-saved skill ${r.name} (${why})`);
            this.agent.history.add('system', `Your code was saved as the skill ${this.skillSignature(this.skills[r.name])} (${why}). Use !runSkill next time.`);
        }).catch(e => { last.saving = false; console.warn('[learning] auto-save error:', e.message); });
    }

    // Called when generated code ran and its result check passed. If a similar job already worked
    // once before and wasn't saved, this is the second time: save it.
    onCodeSuccess(last) {
        if (!last || !last.goal_passed) return;
        const twin = this.success_history.find(p => !p.saved && sameJobScore(p.task, last.task) >= SAME_JOB);
        this.success_history.push(last);
        if (this.success_history.length > 20) this.success_history.shift();
        if (twin) {
            twin.saved = true;
            const covered = this.coveringSkill(last.task);
            if (covered) {
                last.saved = true;
                console.log(`[learning] not auto-saving: ${covered} already does this kind of job${this.last_cover ? ` (${this.last_cover})` : ''}`);
                return;
            }
            this.autoSave(last, 'the same kind of job worked twice');
        }
    }

    // The saved (or being saved) skill that was made for the same kind of job, if any. Seen live:
    // huntWheatSeeds was saved by hand and 7 s later huntGrassForSeeds was auto-saved for the
    // same job, so the skill list filled up with twins. What matched, and how well: last_cover.
    coveringSkill(task) {
        this.last_cover = null;
        if (!task) return null;
        const pct = (x) => `${Math.round(x * 100)}%`;
        const cut = (t) => `"${String(t).slice(0, 100)}${String(t).length > 100 ? '...' : ''}"`;
        for (const name of this.skillNames()) {
            const sk = this.skills[name];
            const by_task = sameJobScore(sk.task || '', task);
            if (by_task >= SAME_JOB) {
                this.last_cover = `the task it was made for shares ${pct(by_task)} of the key words: ${cut(sk.task)}`;
                return name;
            }
            const by_desc = describesJob(sk.description || '', task);
            if (by_desc >= DESCRIBES_JOB) {
                this.last_cover = `${pct(by_desc)} of the key words of what it does are in this job: ${cut(sk.description)}`;
                return name;
            }
        }
        const pending = (this.saving_tasks || []).find(t => sameJobScore(t, task) >= SAME_JOB);
        if (pending) this.last_cover = `the task it is being made for shares ${pct(sameJobScore(pending, task))} of the key words: ${cut(pending)}`;
        return pending ? '(a skill being saved now)' : null;
    }

    // A failure followed by a success at the same kind of thing: ask the chat model, once, what
    // made the difference, and keep that as a lesson. Rate limited.
    autoLesson(kind, failed, worked) {
        const now = Date.now();
        this.lesson_times = this.lesson_times.filter(t => now - t < 24 * 60 * 60 * 1000);
        if (this.lesson_times.length >= LESSONS_PER_DAY) return;
        if (this.lesson_times.length && now - this.lesson_times[this.lesson_times.length - 1] < LESSON_MIN_GAP_MS) return;
        this.lesson_times.push(now);
        // The lesson is asked for on a line of its own: live on 1 Dec at 13:04:02 the answer's first
        // line, which was kept, was the comparison ("The commands differ in the target position: the
        // failed one asked for y=64 ... The lesson is about choosing the y value.").
        const system = `You help a Minecraft bot learn from its own mistakes. It tried something, it failed, then a later try worked.
Compare the two commands first: if only their settings differ (a height, a position, a count, a block), the lesson is
about how to choose that setting, said generally.
The lesson is ONE instruction the bot can follow next time in a different place, under 180 characters: when or if
something is so, what to do or not do (for example: Give the y of the ground block, not the air above it). It is not a
description of the two tries.
Only name a cause the two tries show. No coordinates, no names of players, no story.
Describe a message by what it means, not word for word: messages are reworded when the bot is updated.
Write your comparison first if it helps, then end with one line: LESSON: the lesson. If the difference was just luck
or nothing general can be learned, end with LESSON: NONE.
The bot's lessons that bear on it come last. They were learned from other times, often from what went wrong (a flood,
a fall, a lost item): one try that worked doesn't make them wrong. If your lesson would go against one of them, end with
LESSON: NONE, unless the two tries show plainly why that lesson is wrong here.`;
        const clip = (t) => String(t || '').slice(0, 1500);
        // Live on 1 Dec at 14:47:04 an auto lesson from code said water beside an ore is no reason to
        // skip it, only lava is, 11 minutes after his air ran out in the shaft he dug beside water, and
        // against his 14:39 plan's "never dig a block next to water".
        const related = this.bearingLessons(`${kind}\n${clip(failed)}\n${clip(worked)}`, 5).map(l => `- ${l.text}`);
        const user = `Kind of action: ${kind}\n\nFAILED TRY:\n${clip(failed)}\n\nTRY THAT WORKED:\n${clip(worked)}`
            + `\n\nHIS LESSONS THAT BEAR ON IT:\n${related.join('\n') || '(none)'}`;
        // The code model: lessons are rare and a wrong one misleads him for days, so this is worth the stronger model.
        this.agent.prompter.code_model.sendRequest([{ role: 'user', content: user }], system).then(res => {
            const text = autoLessonText(res);
            if (!text || /^none\b/i.test(text) || text.length < 12) { console.log('[learning] no lesson from', kind); return; }
            if (notALesson(text)) { console.log(`[learning] no lesson from ${kind}: the answer was not one short lesson with a cause: ${text.slice(0, 160)}`); return; }
            // Its moment: the command or saved skill that failed and then worked, or writing code.
            const k = String(kind);
            const before = this.lessons.length;
            const err = this.addLesson(text, [k.startsWith('writing code') ? 'newAction' : k.replace(/^skill /, '')]);
            if (err) return;
            if (this.lessons.length > before || !this.last_twin) {
                console.log(`[learning] auto lesson (${kind}): ${text}`);
                this.agent.history.add('system', `You learned a lesson from that: ${text}`);
            } else { // the same lesson in other words: it was counted again, not added
                console.log(`[learning] auto lesson (${kind}) repeats lesson ${this.lessons.indexOf(this.last_twin) + 1}, confirmed ${this.last_twin.confirmed}x: ${text}`);
                this.agent.history.add('system', `That confirms a lesson you already had: ${this.last_twin.text}`);
            }
        }).catch(e => console.warn('[learning] auto lesson error:', e.message));
    }

    // ---------- checking "done" claims ----------

    // Self-check before a "done" message goes out. Returns the note to give Yosi (the message is
    // then not sent), or null to let the message through.
    checkDoneClaim(message, bot) {
        // An honest partial count goes through: "36 of the 63", "14/16". Seen live at 12:50: the
        // old check stopped "Got 36 of the 63 floor spots placed..." and dropped his next command.
        if (!isDoneClaim(message)) return null;
        const m = claimPart(message).toLowerCase()
            .replace(/\b(nothing|none)( else)?('s| is| are)? (missing|left)\b/g, 'all');
        const now = Date.now();
        const o = bot.last_outcome;
        const recent = o && now - o.time <= 3 * 60 * 1000;
        if (recent && (o.failed > 0 || o.fail > 0)) {
            bot.last_outcome = null; // only once per result
            return `Self-check (your message was not sent): you were about to say the job is done, but the last RESULT CHECK found ${o.failed || 0} failed action(s) and ${o.fail || 0} failed goal check(s). `
                + 'Tell the player honestly what is not done yet, then fix it or ask.' + droppedCommandText(message);
        }
        // A goal check that failed and that no check since has passed: a later job's clean result
        // doesn't cover it (ledger.openFailedChecks). Live on 1 Dec at 12:17 a fillBox re-placed the
        // pen's gate, its result checking only those spots, and he said "the pen is sorted" though
        // the gate's facing check had failed a minute before. Once per failed check, so it can't loop.
        const open = openFailedChecks(bot, now).filter(c => !c.claimed);
        if (open.length && !claimBackedByResult(message, o, open, now)) {
            for (const c of open) c.claimed = true;
            const c = open[open.length - 1];
            const ago = Math.max(1, Math.round((now - c.t) / 60000));
            return `Self-check (your message was not sent): you were about to say the job is done, but your GOAL CHECK "${c.label}" failed ${ago} min ago${c.detail ? ` (${c.detail})` : ''}`
                + `${open.length > 1 ? ` (and ${open.length - 1} other goal check(s) failed too)` : ''}, and no check since has passed it: the results after it checked other things. `
                + 'Check it again before you say the job is done, or tell the player honestly what is not right yet. If your message is about another job, say which.'
                + droppedCommandText(message);
        }
        // A claim about a whole area needs a check of the whole area. Seen live: a goal check passed
        // on 2 spots, then "Farm's fully planted"; later "full of wheat, all 24 spots" with 2 left.
        // At most once every 5 minutes, so a true claim costs one extra turn and it can never loop.
        if (!/\b(fully|completely|entire|entirely|whole|every|everything|all \d+|all of (it|them|the)|full of|the rest)\b/.test(m)) return null;
        // A claim that names how many spots is backed when the last check covered at least that many
        // (failures were handled above). Seen live at 13:21: "all 35 spots are already oak_planks"
        // right after a check of 35 spots was stopped, and the re-check misled him.
        const claimed = Math.max(0, ...[...m.matchAll(/\ball (\d+)\b|\b(\d+) (?:spots?|blocks?|tiles?|planks?|crops?|plants?|seeds?|wheat|farmland)\b/g)].map(x => Number(x[1] || x[2])));
        if (claimed > 0 && recent && (o.ok || 0) + (o.already || 0) >= claimed) return null;
        if (now - (this._whole_claim_note_at || 0) <= 5 * 60 * 1000) return null;
        this._whole_claim_note_at = now;
        const seen = [];
        if (recent) {
            const actions = (o.ok || 0) + (o.already || 0) + (o.failed || 0);
            const covered = [actions ? `${actions} action(s)` : '', o.pass ? `${o.pass} passing goal check(s)` : ''].filter(Boolean);
            if (covered.length) seen.push(`Your last RESULT CHECK covered ${covered.join(' and ')}.`);
        }
        const s = bot.last_scan;
        if (s && now - s.time <= 3 * 60 * 1000)
            seen.push(`Your last !scan covered x ${s.x1}..${s.x2}, y ${s.y1}..${s.y2}, z ${s.z1}..${s.z2}.`);
        const head = 'Self-check (your message was not sent): you were about to say the whole job is done.';
        if (!seen.length)
            return `${head} No result check or scan ran in the last 3 minutes. Check the whole area first (for example with !scan), `
                + 'count what is still missing, then tell the player.' + droppedCommandText(message);
        return `${head} ${seen.join(' ')} If that covers every spot you mean, say so with the count. `
            + 'If not, check the rest first (for example !scan over the whole area), count what is still missing, then tell the player.'
            + droppedCommandText(message);
    }

    // ---------- lessons at the moment of acting ----------

    // A lesson sits in the prompt among many others, and at the moment it matters he may not use it.
    // Seen live at 13:29: a minute after his look-back learned that a full-footprint fillBox air also
    // removes the wall ring, he ran exactly that and took out 7 new oak planks. So a lesson is put in
    // front of him right before the moment it is about: a command or saved skill, or telling a player
    // a job is finished ("claim"). His look-back picks each lesson's moments; nothing here knows
    // what any lesson says. The command or message is held once, with every lesson due for it, and
    // he sends it again or a better one. Each lesson comes up at most once every 20 minutes, and
    // after a command is held no other command is held for 2 minutes, so this can never loop. Seen
    // live at 14:08: one fillBox was held three times in 2 seconds, three lessons at a time, and
    // each hold is a paid answer; his replies ("None of those apply... sending it unchanged") went
    // to chat. So the player never sees the check: he answers SAME to send his message as it was
    // (Agent.handleMessage sends the held one), or sends a better one. Retyping it, he still talked
    // about the check in chat ("The lesson was about handing over items, so it doesn't change my
    // message.", 15:37:23 on 30 Nov).

    // A lesson as he is shown it: with a note when it is from before the code behind his tools
    // changed and says a command fails (code_updates.js).
    _lessonText(l) {
        return l.text + (this.agent?.updates?.lessonTag?.(l) || '');
    }

    _dueLessons(names, now, text) {
        return this.lessons.filter(l => lessonApplies(l, names, text)
            && now - (l.reminded_at ? Date.parse(l.reminded_at) : 0) > REMIND_GAP_MS);
    }

    _remind(due, message, field, now) {
        const shown = due
            .map(l => ({ l, score: wordOverlapScore(String(message || ''), l.text) + 0.02 * Math.min(l.confirmed || 1, 5) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_SHOWN)
            .map(x => x.l);
        const at = new Date(now).toISOString();
        for (const l of shown) { l.reminded = (l.reminded || 0) + 1; l.reminded_at = at; }
        this._saveLessons();
        this.agent?.experience?.record('lesson_check', { [field]: String(message || '').slice(0, 300), lessons: shown.map(l => l.text) });
        return shown;
    }

    // The lessons due before the command in message (an action command named commandName, or the
    // first command in the message), without marking anything. Null when there are none.
    _commandDue(commandName, message, now) {
        const msg = String(message || '');
        const name = String(commandName || (/!([a-zA-Z]\w*)\(/.exec(msg) || [])[1] || '').replace(/^!/, '');
        // Code jobs get their lessons in the code prompt, and stopping must never wait.
        if (!name || name === 'newAction' || name === 'stop' || !this.lessons.length) return null;
        const names = [name];
        const skill = name === 'runSkill' && /runSkill\(\s*["']([A-Za-z][A-Za-z0-9]*)["']/.exec(msg);
        if (skill) names.push(skill[1]);
        const call = msg.includes('!' + name) ? msg.slice(msg.indexOf('!' + name)) : msg; // the command and its arguments
        const due = this._dueLessons(names, now, call);
        return due.length ? { label: skill ? skill[1] : name, due, names } : null;
    }

    _urgent(now) {
        const why = urgentMoment(this.agent?.bot, this.agent?.last_player_message, now);
        return why;
    }

    // Before an action command runs. Returns the note to give Yosi (the command is held), or null.
    checkCommandLessons(commandName, message, now = Date.now()) {
        if (now - (this._last_command_hold || 0) < HOLD_GAP_MS) return null;
        const c = this._commandDue(commandName, message, now);
        if (!c) return null;
        const urgent = this._urgent(now);
        if (urgent) { console.log(`[learning] no lesson check before !${c.label}: ${urgent}`); return null; }
        this._last_command_hold = now;
        const shown = this._remind(c.due, message, 'command', now);
        this.last_shown = { names: c.names, lessons: shown, at: now };
        const one = shown.length === 1;
        return `Lesson check (your command has not run yet, and the player has not seen your message): you learned ${one ? 'this lesson' : 'these lessons'} about !${c.label}:\n`
            + shown.map(l => `- ${this._lessonText(l)}`).join('\n')
            + `\nIf your message already fits ${one ? 'it' : 'them'}, reply with just SAME and it goes out as it was. If not, send a better one. Don't mention this check: the player doesn't see it.`;
    }

    // Before he tells a player how a job went: the first message with words in it after an action's
    // result (under 3 minutes old). A word list can't spot every claim ("I'm up top now" at 13:40,
    // right after a failed RESULT CHECK), and a greeting must not count, so the moment is set by the
    // result, not by the words. Returns the note (the message is held), or null.
    checkClaimLessons(message, bot, now = Date.now()) {
        const o = bot?.last_outcome;
        if (!this.lessons.length || !o || now - o.time > 3 * 60 * 1000 || o.claim_checked) return null;
        const said = String(message || '').replace(/![a-zA-Z]\w*\([\s\S]*$/, '').trim(); // the words before any command
        if (said.length < 3) return null; // a bare command tells nobody anything
        o.claim_checked = true; // only the first message after each result
        const due = this._dueLessons(['claim'], now, said);
        if (!due.length) return null;
        const urgent = this._urgent(now);
        if (urgent) { console.log(`[learning] no lesson check before a claim: ${urgent}`); return null; }
        const shown = this._remind(due, message, 'claim', now);
        // The message's command is checked in the same hold, so it isn't held a second time
        // (15:17:02 and 15:17:04 on 30 Nov: one reply, two holds, three paid answers).
        const c = now - (this._last_command_hold || 0) < HOLD_GAP_MS ? null : this._commandDue(null, message, now);
        const also = c ? this._remind(c.due.filter(l => !shown.includes(l)), message, 'command', now) : [];
        if (also.length) this.last_shown = { names: c.names, lessons: also, at: now };
        this._last_command_hold = now;
        const one = shown.length === 1;
        const quote = said.replace(/\s+/g, ' ');
        return `Lesson check (your message was not sent yet: "${quote.length > 160 ? quote.slice(0, 160) + '…' : quote}"): you learned ${one ? 'this lesson' : 'these lessons'} about telling a player how a job went:\n`
            + shown.map(l => `- ${this._lessonText(l)}`).join('\n')
            + (also.length ? `\nand ${also.length === 1 ? 'this one' : 'these'} about !${c.label}:\n` + also.map(l => `- ${this._lessonText(l)}`).join('\n') : '')
            + `\nIf what you were about to say already fits ${one && !also.length ? 'it' : 'them'}, reply with just SAME and it goes out as it was. If not, do what ${one && !also.length ? 'it says' : 'they say'} first. Don't mention this check: the player doesn't see it.`;
    }

    // ---------- protected areas ----------

    protectArea(name, x1, y1, z1, x2, y2, z2) {
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(name || '')) return 'Area name must be letters, digits, - or _.';
        const a = { name, x1: Math.min(x1, x2), x2: Math.max(x1, x2), y1: Math.min(y1, y2), y2: Math.max(y1, y2), z1: Math.min(z1, z2), z2: Math.max(z1, z2) };
        this.protected = this.protected.filter(p => p.name !== name).concat([a]);
        this._write(this.protected_fp, this.protected);
        setProtectedAreas(this.protected);
        return null;
    }

    unprotectArea(name) {
        const before = this.protected.length;
        this.protected = this.protected.filter(p => p.name !== name);
        this._write(this.protected_fp, this.protected);
        setProtectedAreas(this.protected);
        return this.protected.length < before;
    }

    protectedText() {
        return this.protected.map(a => `${a.name} x${a.x1}..${a.x2} y${a.y1}..${a.y2} z${a.z1}..${a.z2}`).join('; ');
    }

    // ---------- lessons ----------

    // when: the moments the lesson is about (see normalizeWhen); none means it is matched by the
    // commands its text names.
    addLesson(text, when = null) {
        text = String(text || '').trim().replace(/\s+/g, ' ');
        if (text.length < 8) return 'Lesson is too short to be useful.';
        this.last_cut = null;
        if (text.length > MAX_LESSON_CHARS) {
            const whole = text;
            text = fitLesson(text);
            this.last_cut = { whole, kept: text };
            console.log(`[learning] a lesson was over ${MAX_LESSON_CHARS} characters, so it keeps only its first whole sentences: "${text}" (was: "${whole}")`);
        }
        const moments = normalizeWhen(when);
        const dup = this.lessons.find(l => isTwinLesson(l.text, text));
        this.last_twin = dup || null;
        if (dup) {
            dup.confirmed = (dup.confirmed || 1) + 1;
            dup.updated = new Date().toISOString();
            if (moments.length) dup.when = normalizeWhen([...(dup.when || []), ...moments]);
            this._saveLessons();
            return null;
        }
        this.last_dropped = null;
        // Learned again after it went to the archive: it comes back with its counts, learned once more.
        const put_away = this.archive.find(a => isTwinLesson(a.text, text));
        if (put_away) {
            put_away.confirmed = (put_away.confirmed || 1) + 1;
            put_away.updated = new Date().toISOString();
            if (moments.length) put_away.when = normalizeWhen([...(put_away.when || []), ...moments]);
            this._restore(put_away, 'learned again');
            return null;
        }
        const lesson = { text, confirmed: 1, created: new Date().toISOString(), ...(moments.length ? { when: moments } : {}) };
        if (this.lessons.length >= MAX_LESSONS) this._makeRoom(lesson);
        this.lessons.push(lesson);
        this._saveLessons();
        return null;
    }

    // The list is full: one lesson goes, so the new one fits. A lesson that bears on his current goal
    // stays while another can go (goalLessons). Of the others, one that much the same advice keeps
    // goes first, into its twin (the twin, or the new lesson, takes its counts and moments); else the
    // oldest of those worth least (keepWorth: confirmed, and how often it came up before acting; one
    // from the last 2 hours counts as having come up once).
    // The others keep their order (and numbers): sorting the list renumbered every lesson he had seen
    // in !lessons. Live on 1 Dec at 13:28:44 and 13:32:14, with the goal "...walk in through the gate,
    // confirm with !entities, close the gate", the lessons on placing and fixing a pen gate went, as
    // the oldest that hadn't come up yet: at 3 new lessons a look-back, an unused lesson lived an hour.
    _makeRoom(lesson, now = Date.now()) {
        const { pool, keep } = this._roomPool(now);
        const older = (a, b) => String(a.created || '') < String(b.created || '');
        // The closest near twins, the one worth less (else the older) going into the other.
        let pair = null;
        for (const i of pool) {
            const others = [...this.lessons.map((l, j) => ({ l, j })).filter(x => x.j !== i), { l: lesson, j: -1 }];
            for (const { l, j } of others) {
                const score = nearTwinScore(this.lessons[i].text, l.text);
                if (!score) continue;
                // Of a pair that can both go, the one worth less goes (else the older).
                const a = this.lessons[i];
                const goes = j < 0 || keep.has(j) || !pool.includes(j) ? true
                    : lessonWorth(a, now) < lessonWorth(l, now) || (lessonWorth(a, now) === lessonWorth(l, now) && older(a, l));
                if (goes && (!pair || score > pair.score)) pair = { i, into: l, score };
            }
        }
        let why;
        let gone;
        if (pair) {
            [gone] = this.lessons.splice(pair.i, 1);
            const into = pair.into;
            into.confirmed = (into.confirmed || 1) + Math.max(0, (gone.confirmed || 1) - 1);
            if (gone.reminded) into.reminded = (into.reminded || 0) + gone.reminded;
            if (gone.used) into.used = (into.used || 0) + gone.used;
            if (gone.worked) into.worked = (into.worked || 0) + gone.worked;
            // The counts it takes fade from the newer of the two times (lessonWorth).
            for (const k of ['reminded_at', 'used_at', 'worked_at']) if (gone[k] && !(String(into[k] || '') >= gone[k])) into[k] = gone[k];
            if (gone.when?.length) into.when = normalizeWhen([...(into.when || []), ...gone.when]);
            why = `a lesson much like it stays${into === lesson ? ' (the new one)' : ''}: "${into.text}"`;
        } else {
            // The new lesson is always kept: a list that only kept lessons worth more would stop him
            // learning anything new once every lesson had come up twice.
            let worst = pool[0];
            for (const i of pool.slice(1)) {
                const a = this.lessons[i], b = this.lessons[worst];
                const wa = keepWorth(a, now), wb = keepWorth(b, now);
                if (wa < wb || (wa === wb && older(a, b))) worst = i;
            }
            [gone] = this.lessons.splice(worst, 1);
            why = `the oldest of the least used (one from the last ${LESSON_GRACE_MS / 3600000} hours counts as having come up once, and what came up long ago counts for less)`;
            this._archive(gone, now);
            why += '; it is kept in his archive, and a failure at its command or a goal it bears on brings it back';
        }
        this.last_dropped = gone;
        console.log(`[learning] the lesson list is full (${MAX_LESSONS}), so one went: "${gone.text}" (confirmed ${gone.confirmed || 1}x, came up ${gone.reminded || 0}x${gone.used ? `, followed by ${gone.used} plan${gone.used === 1 ? '' : 's'}` : ''}${gone.worked ? `, worked after it ${gone.worked}x` : ''}, learned ${String(gone.created || '').slice(0, 16)}); ${why}`
            + (keep.size ? `. ${keep.size} that bear on the goal stayed` : ''));
    }

    // The lessons that may go to make room (by index), and the ones kept for his goal: a lesson that
    // bears on it stays while another can go, and so does one from the last LESSON_FRESH_MS.
    _roomPool(now = Date.now()) {
        const sp = this.agent?.self_prompter;
        // A practice drill is a goal too: its own words, not the rules about where to practise (live
        // on 1 Dec at 13:49:22, 41 s into a drill to "collect 10 oak_log from ground-reachable
        // trunks in batches of 4", the lesson it rehearses was the one that went).
        const drill = this.agent?.practice?.current;
        const goal = !sp || sp.isStopped?.() ? ''
            : drill && sp.prompt === drill.prompt ? String(drill.goal || '')
            : [sp.prompt, ...(sp.origins || []).map(o => o.said)].join(' ');
        const keep = goal ? goalLessons(this.lessons.map(l => l.text), goal) : new Set();
        let pool = this.lessons.map((_, i) => i).filter(i => !keep.has(i));
        if (!pool.length) pool = this.lessons.map((_, i) => i);
        const settled = pool.filter(i => !(now - cameIn(this.lessons[i]) < LESSON_FRESH_MS));
        if (settled.length) pool = settled;
        return { pool, keep };
    }

    // The lessons (by index) that k new ones would push out of a full list, the first to go first: the
    // oldest of those worth least, as _makeRoom picks them (near twins aside). For his look-back, so it
    // weighs a new lesson against the one it would push out: live on 1 Dec at 15:21:27 "If a search
    // repeats the same failure, make only one change..." went, though it had come up 4 times.
    nextToGo(k, now = Date.now()) {
        const n = Math.min(k, this.lessons.length + k - MAX_LESSONS);
        if (n <= 0) return [];
        const { pool } = this._roomPool(now);
        const created = (i) => String(this.lessons[i].created || '');
        return pool.slice().sort((i, j) => keepWorth(this.lessons[i], now) - keepWorth(this.lessons[j], now)
            || (created(i) < created(j) ? -1 : created(i) > created(j) ? 1 : 0)).slice(0, n);
    }

    // ---------- his archive of lessons that went to make room ----------
    // Live on 1 Dec the full list dropped 40 lessons from 13:04 to 16:12, about 13 an hour, so it
    // turned over in 2.5 hours, and what went was his broad knowledge that had come up 4 and 5 times
    // ("Before crafting, check that you hold the ingredients multiplied by the count...", "When a goto
    // target is a solid block... pick a nearby open tile"). A lesson that goes is kept here, and comes
    // back when a command it is about fails, when a new goal bears on it, or when it is learned again.

    _archive(l, now = Date.now()) {
        if (!l?.text) return;
        const twin = this.archive.find(a => isTwinLesson(a.text, l.text));
        if (twin) {
            twin.confirmed = Math.max(twin.confirmed || 1, l.confirmed || 1);
            for (const k of ['reminded', 'used', 'worked']) if (l[k]) twin[k] = Math.max(twin[k] || 0, l[k]);
            for (const k of ['reminded_at', 'used_at', 'worked_at']) if (l[k] && !(String(twin[k] || '') >= l[k])) twin[k] = l[k];
            twin.archived = new Date(now).toISOString();
        } else {
            const a = { ...l, archived: new Date(now).toISOString() };
            delete a.restored;
            this.archive.push(a);
        }
        // Full: the one worth least goes for good, the longest archived first on a tie.
        while (this.archive.length > MAX_ARCHIVED) {
            let worst = 0;
            for (let i = 1; i < this.archive.length; i++) {
                const wa = lessonWorth(this.archive[i], now), wb = lessonWorth(this.archive[worst], now);
                if (wa < wb || (wa === wb && String(this.archive[i].archived || '') < String(this.archive[worst].archived || ''))) worst = i;
            }
            this.archive.splice(worst, 1);
        }
        this._saveArchive();
    }

    // An archived lesson back into the list (made room for like a new one), fresh again for
    // LESSON_FRESH_MS (cameIn).
    _restore(a, why, now = Date.now()) {
        const i = this.archive.indexOf(a);
        if (i < 0) return null;
        this.archive.splice(i, 1);
        const l = { ...a, restored: new Date(now).toISOString() };
        delete l.archived;
        if (this.lessons.length >= MAX_LESSONS) this._makeRoom(l, now);
        this.lessons.push(l);
        this._saveLessons();
        this._saveArchive();
        console.log(`[learning] brought a lesson back from his archive (${why}): "${l.text}" (confirmed ${l.confirmed || 1}x, came up ${l.reminded || 0}x)`);
        return l;
    }

    // A command (or saved skill) failed: the archived lesson about it that fits the failure best comes
    // back, at most one per command every RESTORE_GAP_MS. kind: as Coder.noteRun names it ("smeltItem",
    // "skill name"). Returns the lesson, or null.
    restoreFor(kind, output, now = Date.now()) {
        if (!this.archive.length) return null;
        const k = String(kind || '');
        const names = k.startsWith('skill ') ? ['runSkill', k.slice(6)] : [k];
        if (!names.at(-1) || names.at(-1) === 'code') return null;
        this._restored_at ||= {};
        const key = names.join(' ');
        if (now - (this._restored_at[key] || 0) < RESTORE_GAP_MS) return null;
        const call = String(output || '').split('\n')[0].replace(/^Command:\s*/, '');
        const fits = this._putAway(this.archive.filter(a => lessonApplies(a, names, call)));
        if (!fits.length) return null;
        const words = keyWords(output);
        const score = (a) => {
            const w = [...keyWords(a.text)];
            return (w.length ? w.filter(x => words.has(x)).length / w.length : 0) + 0.1 * Math.min(lessonWorth(a), 10);
        };
        const best = fits.sort((a, b) => score(b) - score(a))[0];
        this._restored_at[key] = now;
        return this._restore(best, `!${names.at(-1)} failed`, now);
    }

    // A new goal: the archived lessons that bear on it most come back (at most GOAL_RESTORES).
    onNewGoal(goal, now = Date.now()) {
        if (!this.archive.length || !String(goal || '').trim()) return [];
        const out = this._putAway(this.archive);
        const picks = [...goalLessons(out.map(a => a.text), goal, GOAL_RESTORES)].map(i => out[i]);
        return picks.map(a => this._restore(a, 'his new goal bears on it', now)).filter(Boolean);
    }

    // The archived lessons in list that are not in his list already: one learned again since it went
    // is there as a new lesson, and bringing it back would make two.
    _putAway(list) {
        return list.filter(a => !this.lessons.some(l => isTwinLesson(l.text, a.text)));
    }

    // A command's result (Coder.noteRun). Right after a lesson check before it, a command that worked
    // counts for each lesson shown (worked); one that failed brings back an archived lesson about it.
    noteCommandResult(kind, ok, output, now = Date.now()) {
        const k = String(kind || '');
        const names = k.startsWith('skill ') ? ['runSkill', k.slice(6)] : [k];
        const s = this.last_shown;
        if (s && now - s.at < SHOWN_RESULT_MS && s.names.at(-1) === names.at(-1)) {
            this.last_shown = null;
            if (ok) {
                const at = new Date(now).toISOString();
                for (const l of s.lessons) if (this.lessons.includes(l)) { l.worked = (l.worked || 0) + 1; l.worked_at = at; }
                this._saveLessons();
            }
        }
        if (!ok) {
            const back = this.restoreFor(kind, output, now);
            if (back) this.agent?.history?.add?.('system', `A lesson about !${names.at(-1)} that you had put away came back: ${back.text}`);
            return back;
        }
        return null;
    }

    // Lessons that give the same advice in other words become one (his look-back names them, merge):
    // the text that says it best, in the place of the first, with all their counts and moments. The
    // same idea learned N times is confirmed N times. Live on 1 Dec three "discard in open space or it
    // comes back" lessons (14:36, 14:51, 15:02) took a place each. Returns the lesson, or null.
    mergeLessons(list, text, now = Date.now()) {
        const ls = [...new Set(list)].filter(l => this.lessons.includes(l)).sort((a, b) => this.lessons.indexOf(a) - this.lessons.indexOf(b));
        text = String(text || '').trim().replace(/\s+/g, ' ');
        if (ls.length < 2 || text.length < 8 || text.length > MAX_LESSON_CHARS || notALesson(text)) return null;
        const keep = ls[0];
        const sum = (k) => ls.reduce((n, l) => n + (l[k] || 0), 0);
        const latest = (k) => ls.map(l => l[k]).filter(Boolean).sort().at(-1);
        const merged_from = ls.map(l => l.text);
        keep.text = text;
        keep.confirmed = ls.reduce((n, l) => n + (l.confirmed || 1), 0);
        for (const k of ['reminded', 'used', 'worked']) { const n = sum(k); if (n) keep[k] = n; }
        for (const k of ['reminded_at', 'used_at', 'worked_at']) { const t = latest(k); if (t) keep[k] = t; }
        keep.created = ls.map(l => l.created).filter(Boolean).sort()[0] || keep.created;
        const when = normalizeWhen(ls.flatMap(l => l.when || []));
        if (when.length) keep.when = when; else delete keep.when;
        keep.merged = new Date(now).toISOString();
        for (const l of ls.slice(1)) this.lessons.splice(this.lessons.indexOf(l), 1);
        this._saveLessons();
        console.log(`[learning] ${ls.length} lessons that said the same thing are one now: "${text}" (from ${merged_from.map(t => `"${t.slice(0, 60)}"`).join(', ')})`);
        return keep;
    }

    // Lessons a plan followed (think.js): each counts toward keeping it, like coming up before acting.
    noteLessonsUsed(list, now = Date.now()) {
        const at = new Date(now).toISOString();
        let n = 0;
        for (const l of new Set(list || [])) {
            if (!l || !this.lessons.includes(l)) continue;
            l.used = (l.used || 0) + 1;
            l.used_at = at;
            n++;
        }
        if (n) this._saveLessons();
        return n;
    }

    // Sets the moments of lesson number num (1-based). An empty list clears them.
    setLessonWhen(num, when) {
        const l = this.lessons[num - 1];
        if (!l) return false;
        const moments = normalizeWhen(when);
        if (moments.join() === (l.when || []).join()) return false;
        if (moments.length) l.when = moments; else delete l.when;
        this._saveLessons();
        return true;
    }

    forgetLesson(num) {
        if (num < 1 || num > this.lessons.length) return false;
        this.lessons.splice(num - 1, 1);
        this._saveLessons();
        return true;
    }

    // The lessons most of whose words are in a long text (two tries of code, say), most first: the
    // overlap score of relevantLessons is tiny against a long text, and how often a lesson was
    // confirmed decides it there.
    bearingLessons(text, n, min = 0.25) {
        const words = keyWords(text);
        return this.lessons
            .map(l => { const k = [...keyWords(l.text)]; return { l, score: k.length ? k.filter(w => words.has(w)).length / k.length : 0 }; })
            .filter(x => x.score >= min)
            .sort((a, b) => b.score - a.score)
            .slice(0, n)
            .map(x => x.l);
    }

    relevantLessons(text, n) {
        const indexed = this.lessons.map((l, i) => ({ l, i }));
        if (!text) return indexed.slice(-n);
        return indexed
            .map(x => ({ ...x, score: wordOverlapScore(text, x.l.text) + 0.02 * Math.min(x.l.confirmed || 1, 5) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, n);
    }

    // ---------- prompt text ----------

    codingPromptText(task) {
        let out = '';
        const sk = this.relevantSkills(task, 6);
        if (sk.length) {
            out += '\n#### YOUR LEARNED SKILLS ###\nYou saved these from code that worked. Call them with await, they are already tested:\n';
            out += sk.map(s => this.skillDoc(s)).join('\n### ') + '\n';
        }
        // Lessons his look-back marked as being about writing code come first, then the most related.
        const forCode = this.lessons.filter(l => l.when?.some(w => w.toLowerCase() === 'newaction')).slice(-3);
        const ls = [...forCode, ...this.relevantLessons(task, 6).map(x => x.l).filter(l => !forCode.includes(l))].slice(0, 6);
        if (ls.length) {
            out += '\n#### LESSONS YOU LEARNED ###\n' + ls.map(l => `- ${this._lessonText(l)}`).join('\n') + '\n';
        }
        return out;
    }

    conversingPromptText(recent) {
        return this.knownPromptText() + this.lessonsPromptText(recent);
    }

    // The part that changes only now and then (a new skill, a new protected area), so it can be cached.
    knownPromptText(now = Date.now()) {
        const names = this.visibleSkills();
        let out = '';
        if (names.length)
            out += 'Your saved skills (run with !runSkill, no code needed; check these before saying you can\'t do something):\n'
                + names.map(s => `- !runSkill("${s.name}", "${(s.params || []).map(p => p.name + '=' + (p.default !== undefined && p.default !== -999 ? p.default : '<' + p.type + '>')).join(' ')}"): ${s.description.split('. ')[0].slice(0, 150)}`).join('\n') + '\n';
        if (this.protected.length)
            out += `Protected areas (your builds; !collectBlocks won't mine there): ${this.protectedText()}.\n`;
        // Commands an update added (new_commands.js): in a list of 70-odd docs a new one is easy to miss.
        const blocked = this.agent?.blocked_actions || [];
        const recent = recentCommands(this.command_record, now).filter(n => !blocked.includes('!' + n));
        if (recent.length)
            out += `Commands added in the last 2 days (docs in your command list): ${recent.map(n => '!' + n).join(', ')}.\n`;
        // Commands whose docs changed (new_commands.js): a note written from the old docs misleads him.
        out += changedCommandsText(this.command_changes, now, blocked);
        // His notes that a tool fails, from before the code behind his tools changed (code_updates.js).
        out += this.agent?.updates?.promptText?.() || '';
        return out;
    }

    // The lessons most related to the last few messages: changes every turn.
    lessonsPromptText(recent) {
        const ls = this.relevantLessons(recent, 4);
        return ls.length ? 'Lessons you learned:\n' + ls.map(x => `${x.i + 1}. ${this._lessonText(x.l)}`).join('\n') + '\n' : '';
    }
}
