// A note that says a tool fails is a claim about the code, not the world, and the code changes
// with updates. Live on 1 Dec at 08:12 his memory still said "Wheat field at y64 above farmland
// y63 (...); collectBlocks fails there, use manual break", written on 30 Nov before cb8077b fixed
// collecting crops. Nothing would ever have told him it changed: he would have kept breaking
// wheat by hand, which had failed too.
//
// So the code behind his tools has a fingerprint (the files in TOOL_PATHS), kept with when each
// version started in learned/tool_builds.json. After it changes, a note from before the change
// that names a tool and says it fails (in his memory, his lessons or his plan) is shown to him as
// possibly fixed, so he tries the tool once before working around it. The tool failing again on
// the new code, on the things the note is about, confirms the note and the flag goes. The tool
// working there means the note is out of date: he is told so, his memory save is told to leave it
// out, and his look-back sees when the tools changed (a TOOLS UPDATED line in his log). Flags
// last for his first 6 hours of play on the new code. A saved skill hidden for failing on older
// code gets one more chance too (Learning.isReliable).
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { keyWords } from './standing_orders.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');
// What his commands do: the commands, the skills and world code they call, the movement rules,
// the pathfinder patches and the package versions. The rest of the code (prompts, learning) can
// change without making a note about a tool wrong.
export const TOOL_PATHS = ['src/agent/commands', 'src/agent/library', 'src/utils', 'patches', 'package.json'];
export const FLAG_PLAY_MS = 6 * 60 * 60 * 1000;
const KEEP_CALLS = 5, KEEP_BUILDS = 10, SHOW_MAX = 6;
const HOLD_AGAIN_MS = 30 * 60 * 1000; // the tools check is shown once per tool in this long

// Words that say a tool fails, and words that say it is worked around.
const FAILS = /\b(fail(?:s|ed|ing|ure)?|crash(?:es|ed|ing)?|broken|buggy|bug|errors?|throws?|doesn'?t work|does not work|won'?t work|wouldn'?t work|didn'?t work|did not work|not working|isn'?t working|never works|wouldn'?t take|won'?t take|can'?t|cannot|misses|keeps missing|times? out|timed out|unreliable)\b/i;
const WORKAROUND = /\b(don'?t use|do not use|avoid|instead of|by hand|manual(?:ly)?)\b/i;
export const FAIL_WORDS = new RegExp(`${FAILS.source}|${WORKAROUND.source}`, 'i');
// The words of a note that only say it fails, left out when matching a note to a command's call.
const CLAIM_NOISE = new Set(['fail', 'failure', 'crash', 'broken', 'buggy', 'bug', 'error', 'throw', 'work', 'miss', 'keep',
    'time', 'timed', 'unreliable', 'avoid', 'instead', 'hand', 'manual', 'manually', 'cannot', 'use', 'break', 'never']);

// Short notes on what changed in what his commands do or say, an entry per change that ships
// ({ id, at, changes: [...] }), written with the change. He is told the ones he hasn't been told,
// once, at start (takeNewChanges, changesNote), and they go in his log on the TOOLS UPDATED line,
// so his look-back can retire lessons and memory notes learned from what a command did or said
// before. Live on 1 Dec at 13:49 a lesson from the "not on that spot" line ("closeness 1 can stop
// 1.5 blocks short ... Use closeness 2") and a memory note from the "inside the ground
// (oak_fence_gate)" line ("Don't goto fence/solid tile") would have outlived both lines: nothing
// in them says a tool fails, so the notes above never flag them.
export const CHANGES_FILE = path.join(here, 'tool_changes.json');
export const CHANGES_MAX = 16;
const CHANGE_CHARS = 400;
export function readToolChanges(file = CHANGES_FILE) {
    try {
        const list = JSON.parse(readFileSync(file, 'utf8'));
        return Array.isArray(list) ? list.filter(e => e && typeof e.id === 'string' && Array.isArray(e.changes)) : [];
    } catch (e) {
        if (existsSync(file)) console.warn(`[updates] could not read ${file}: ${e.message}`);
        return [];
    }
}

export function fingerprint(root = REPO_ROOT, paths = TOOL_PATHS) {
    const files = [];
    const walk = (rel) => {
        const abs = path.join(root, rel);
        let st;
        try { st = statSync(abs); } catch { return; }
        if (st.isDirectory()) {
            for (const name of readdirSync(abs).sort()) if (!name.startsWith('.')) walk(path.join(rel, name));
        } else if (st.isFile()) files.push(rel);
    };
    for (const p of paths) walk(p);
    const h = createHash('sha256');
    for (const f of files.sort()) {
        h.update(f.split(path.sep).join('/') + '\0');
        try { h.update(readFileSync(path.join(root, f))); } catch { /* gone between listing and reading */ }
        h.update('\0');
    }
    return h.digest('hex').slice(0, 12);
}

function clip(text, n) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function hhmm(ms) {
    const d = new Date(ms);
    return isNaN(d) ? '' : `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function dayAndTime(ms) {
    const d = new Date(ms);
    if (isNaN(d)) return '';
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${hhmm(ms)} UTC on ${d.getUTCDate()} ${mon}`;
}

// A tool named in a note: a camelCase name of a command, skill or function (collectBlocks,
// breakBlockAt, huntWheatSeeds), or any command name written with its "!" (!scan). Plain words
// that are also command names ("stop", "stay", "goal") don't count without the "!".
const NAME_RES = new Map(); // name -> its pattern, made once (the notes are read every turn)
function nameRe(n) {
    let re = NAME_RES.get(n);
    if (!re) {
        const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = /[a-z][A-Z]/.test(n) ? new RegExp(`(?:^|[^A-Za-z0-9_])!?(?:skills\\.|world\\.|learned\\.)?${esc}(?![A-Za-z0-9_])`, 'i')
            : new RegExp(`(?:^|[^A-Za-z0-9_])!${esc}(?![A-Za-z0-9_])`);
        NAME_RES.set(n, re);
    }
    return re;
}

export function toolsIn(text, names) {
    const t = String(text || '');
    const found = [];
    for (const n of names) {
        if (!n || found.includes(n)) continue;
        if (nameRe(n).test(t)) found.push(n);
    }
    return found;
}

// The sentences of a text that name a tool and say it fails: [{ text, tools }].
export function toolClaims(text, names) {
    const out = [];
    for (const sentence of String(text || '').split(/(?<=[.!?])\s+|\n+/)) {
        const s = sentence.trim();
        if (s.length < 8 || !FAIL_WORDS.test(s)) continue;
        const tools = toolsIn(s, names);
        if (tools.length) out.push({ text: s, tools });
    }
    return out;
}

// What a note is about: its clauses up to the first one that names a tool, and later ones that
// name a tool or say it fails, but not the workaround after it ("..., use manual break", "..., so
// keep moving instead"): those words never show up in the tool's calls, so they would keep the
// note from ever matching one.
export function subjectText(text, tools) {
    const clauses = String(text || '').split(/[,;:—]|\s-\s/);
    const named = (c) => tools.some(t => nameRe(t).test(c));
    const first = clauses.findIndex(named);
    if (first < 0) return String(text || '');
    return clauses.filter((c, i) => i <= first || named(c) || FAILS.test(c)).join(' ');
}

// The words a note and a command's call are matched on: no tool names and no failure words.
function claimWords(text, tools) {
    const toolWords = new Set(tools.flatMap(t => [...keyWords(t)]));
    return new Set([...keyWords(text)].filter(w => !toolWords.has(w) && !CLAIM_NOISE.has(w)));
}

export class CodeUpdates {
    // opts.hash: the fingerprint (tests); opts.dir: where tool_builds.json goes.
    constructor(agent, { dir = null, hash = null, now = Date.now() } = {}) {
        this.agent = agent;
        this.dir = dir || agent?.learning?.dir || `./bots/${agent?.name || 'bot'}/learned`;
        this.fp = `${this.dir}/tool_builds.json`;
        this.names = [];
        this.dirty_since = 0;
        this.held = {}; // tool -> when the tools check last held a message about it
        const data = this._load();
        const hash_now = hash || fingerprint();
        if (!data.current) {
            // The first start with this record: his notes are from code nobody recorded, so they are
            // treated as from before an update.
            data.current = { hash: hash_now, since: new Date(now).toISOString(), played_ms: 0, runs: {}, first: true };
            this.changed = true;
        } else if (data.current.hash !== hash_now) {
            data.previous = [...(data.previous || []), { hash: data.current.hash, since: data.current.since, until: new Date(now).toISOString() }].slice(-KEEP_BUILDS);
            data.current = { hash: hash_now, since: new Date(now).toISOString(), played_ms: 0, runs: {} };
            this.changed = true;
        } else this.changed = false;
        this.data = data;
        this._save();
        console.log(this.changed
            ? `[updates] the code behind his tools is new (${hash_now}${data.previous?.length ? `, was ${data.previous.at(-1).hash}` : ', first record'}): notes from before ${dayAndTime(this.since)} that a tool fails are flagged for his first ${FLAG_PLAY_MS / 3600000} hours of play`
            : `[updates] same tools as since ${dayAndTime(this.since)} (${hash_now}, ${Math.round((data.current.played_ms || 0) / 60000)} min played on them)`);
    }

    _load() {
        if (!existsSync(this.fp)) return {};
        try {
            const d = JSON.parse(readFileSync(this.fp, 'utf8'));
            return d && typeof d === 'object' ? d : {};
        } catch (e) {
            console.warn(`[updates] could not read ${this.fp}: ${e.message}; starting a new record (the old file was kept as .broken).`);
            try { renameSync(this.fp, this.fp + '.broken'); } catch { /* nothing to keep */ }
            return {};
        }
    }

    _save() {
        try {
            mkdirSync(this.dir, { recursive: true });
            writeFileSync(this.fp + '.tmp', JSON.stringify(this.data, null, 1));
            renameSync(this.fp + '.tmp', this.fp);
            this.dirty_since = 0;
        } catch (e) {
            console.warn(`[updates] could not save ${this.fp}: ${e.message}`);
        }
    }

    // The change notes he hasn't been told yet (readToolChanges), now marked told: their changes,
    // oldest first, at most CHANGES_MAX. A new bot (the first record of all) is told none: nothing he
    // knows is from before them.
    takeNewChanges(entries = readToolChanges(), now = Date.now()) {
        const told = new Set(this.data.told_changes || []);
        const fresh = entries.filter(e => !told.has(e.id));
        if (!fresh.length) return [];
        this.data.told_changes = [...told, ...fresh.map(e => e.id)].slice(-200);
        if (this.data.current.first && !(this.data.previous || []).length) { this._save(); return []; }
        const changes = fresh.flatMap(e => e.changes.map(c => clip(c, CHANGE_CHARS))).filter(Boolean).slice(-CHANGES_MAX);
        // Kept with this build for his look-backs, for his first hours of play from now (changesText):
        // a change to what a command says can come without new code in the fingerprinted folders, so
        // the window is its own, not the build's. Notes whose window is over make room.
        const cur = this.data.current;
        cur.changes = [...(this._changesShown() ? cur.changes || [] : []), ...changes].slice(-CHANGES_MAX);
        cur.changes_from = cur.played_ms || 0;
        cur.changes_at = new Date(now).toISOString();
        this._save();
        console.log(`[updates] what changed in his tools since he last played: ${fresh.map(e => e.id).join(', ')} (${changes.length} changes)`);
        return changes;
    }

    // What he is told once, at start.
    changesNote(changes) {
        return `Your tools were updated since you last played. What changed: ${changes.map((c, i) => `(${i + 1}) ${c}`).join(' ')} `
            + 'Where a lesson of yours or your memory says otherwise, the change wins.';
    }

    // For his look-backs (reflection.js), in his first hours of play on this build: what changed, so
    // lessons and memory notes learned from what a command did or said before can be retired, a
    // few at each look-back. '' when nothing is listed or the hours are over.
    changesText() {
        if (!this._changesShown()) return '';
        const cur = this.data.current;
        return `WHAT CHANGED IN HIS TOOLS at ${dayAndTime(Date.parse(cur.changes_at) || this.since)} (notes that came with the update; his lessons and memory notes from before may be learned from what these replaced):\n`
            + cur.changes.map((c, i) => `${i + 1}. ${c}`).join('\n');
    }

    // Whether the change notes are still shown: for his first FLAG_PLAY_MS of play since they came.
    _changesShown() {
        const cur = this.data.current;
        return !!cur.changes?.length && (cur.played_ms || 0) - (cur.changes_from || 0) < FLAG_PLAY_MS;
    }

    get build() { return this.data.current.hash; }
    get since() { return Date.parse(this.data.current.since); }

    // Whether notes from before this code are still flagged: for his first hours of play on it.
    flagging() {
        return (this.data.current.played_ms || 0) < FLAG_PLAY_MS;
    }

    // The command names (from the command lists) and the skills/world function names; his saved
    // skills are added when the notes are read, as they change.
    setToolNames(names) {
        this.names = [...new Set((names || []).map(n => String(n || '').replace(/^!/, '')).filter(n => n.length >= 3))];
    }

    // At start: the names from the command lists and the skills and world modules (loaded here,
    // not at the top: the command modules import each other in a cycle).
    async loadToolNames() {
        const [{ actionsList }, { queryList }, { recallList }, skills, world] = await Promise.all([
            import('./commands/actions.js'), import('./commands/queries.js'), import('./commands/recall.js'),
            import('./library/skills.js'), import('./library/world.js')]);
        const fns = (m) => Object.keys(m).filter(k => typeof m[k] === 'function');
        this.setToolNames([...actionsList, ...queryList, ...recallList].map(c => c.name).concat(fns(skills), fns(world)));
        return this.names.length;
    }

    _allNames() {
        const learned = this.agent?.learning?.skillNames?.() || [];
        return [...new Set([...this.names, ...learned])];
    }

    // Play time on this code: Agent.update calls it with the time since its last call.
    tick(ms, now = Date.now()) {
        if (!(ms > 0) || ms > 60000) return;
        this.data.current.played_ms = (this.data.current.played_ms || 0) + ms;
        if (!this.dirty_since) this.dirty_since = now;
        else if (now - this.dirty_since >= 60 * 1000) this._save(); // a restart loses at most a minute
    }

    // Each command run on this code (the action wrapper): the tool, the call, whether it worked.
    noteRun(label, call, ok, now = Date.now()) {
        const tools = [String(label || '').replace(/^!/, '')];
        const skill = /^!?runSkill\(\s*"([A-Za-z]\w*)"/.exec(String(call || ''));
        if (skill) tools.push(skill[1]);
        const runs = this.data.current.runs || (this.data.current.runs = {});
        for (const t of tools) {
            if (!t) continue;
            const r = runs[t] || (runs[t] = { ok: [], failed: [] });
            const list = ok ? r.ok : r.failed;
            list.push({ call: clip(call, 200), at: new Date(now).toISOString() });
            if (list.length > KEEP_CALLS) list.shift();
        }
        this._save();
    }

    // What this code's runs say about a note: { confirmed } (its tool failed again on what the note
    // is about), { worked } (it worked there), or neither. A note about no particular thing (only
    // the tool) is matched by any run of the tool.
    evidence(claim) {
        const words = claimWords(subjectText(claim.text, claim.tools), claim.tools);
        const about = (call) => {
            if (!words.size) return true;
            const callWords = claimWords(call, claim.tools);
            return [...callWords].some(w => words.has(w));
        };
        let confirmed = null, worked = null;
        for (const t of claim.tools) {
            const r = this.data.current.runs?.[t];
            if (!r) continue;
            for (const f of r.failed || []) if (about(f.call) && (!confirmed || f.at > confirmed.at)) confirmed = f;
            for (const o of r.ok || []) if (about(o.call) && (!worked || o.at > worked.at)) worked = o;
        }
        // The newest one says how things stand now.
        if (confirmed && worked) return confirmed.at > worked.at ? { confirmed } : { worked };
        return confirmed ? { confirmed } : worked ? { worked } : {};
    }

    // His notes from before this code that say a tool fails and that no run on this code confirmed:
    // [{ source: 'memory' | 'lesson' | 'plan', num, text, tools, worked }].
    staleClaims() {
        if (!this.flagging()) return [];
        const names = this._allNames();
        if (!names.length) return [];
        const since = this.since;
        const out = [];
        const add = (source, text, num = null) => {
            for (const c of toolClaims(text, names)) {
                const ev = this.evidence(c);
                if (ev.confirmed) continue;
                out.push({ source, num, text: c.text, tools: c.tools, worked: ev.worked || null });
            }
        };
        const memory = this.agent?.history?.memory;
        if (memory) add('memory', memory);
        (this.agent?.learning?.lessons || []).forEach((l, i) => {
            const made = Date.parse(l.updated || l.created || '');
            if (!(made >= since)) add('lesson', l.text, i + 1);
        });
        const plan = this.agent?.thinker?.plan;
        if (plan?.text && !(Date.parse(plan.at) >= since)) add('plan', plan.text);
        // What the new code has shown out of date first, then the memory, the plan and the lessons.
        const rank = c => (c.worked ? 0 : 4) + ({ memory: 0, plan: 1, lesson: 2 })[c.source];
        return out.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
    }

    // The tag for a lesson shown on its own (lesson checks, the lessons in his prompts), or ''.
    lessonTag(lesson) {
        if (!this.flagging()) return '';
        const made = Date.parse(lesson?.updated || lesson?.created || '');
        if (made >= this.since) return '';
        const claims = toolClaims(lesson?.text, this._allNames());
        if (!claims.length) return '';
        const evs = claims.map(c => this.evidence(c));
        if (evs.every(e => e.confirmed)) return '';
        const worked = evs.find(e => e.worked)?.worked;
        return worked
            ? ` (out of date: written before your tools were updated at ${hhmm(this.since)} UTC, and ${clip(worked.call, 80)} has worked since)`
            : ` (from before your tools were updated at ${hhmm(this.since)} UTC; where it says a command fails, the update may have fixed that: try it once before working around it)`;
    }

    _line(c) {
        const where = c.source === 'lesson' ? `lesson ${c.num}` : c.source;
        const fix = c.source === 'lesson' ? ` !forgetLesson(${c.num}) if it no longer holds.` : c.source === 'memory' ? ' Leave it out of your memory if it no longer holds.' : '';
        return c.worked
            ? `- ${where}: "${clip(c.text, 200)}" Out of date: ${clip(c.worked.call, 80)} has worked since the update (at ${hhmm(Date.parse(c.worked.at))}).${fix}`
            : `- ${where}: "${clip(c.text, 200)}"`;
    }

    // His own words at the moment of acting: a message that says a tool fails or works around it,
    // about a tool that hasn't run since his tools were updated. Live on 1 Dec at 11:42:56, with the
    // flag in his prompt, he said "Earlier the hoe and collectBlocks wouldn't take the wheat, so this
    // time I'll write code that breaks each block by hand", and never tried collectBlocks on the new
    // code. The message is held once per tool every 30 minutes (like a lesson check), while notes are
    // flagged. Returns the note, or null.
    checkReply(text, now = Date.now()) {
        if (!this.flagging()) return null;
        const ran = (t) => { const r = this.data.current.runs?.[t]; return !!(r && ((r.ok || []).length || (r.failed || []).length)); };
        // The commands the message runs are no claim about a tool: live on 19 Dec at 10:46:45
        // !think("I keep dying/failing in the nether ...") was held as working around !think.
        const said = String(text || '').replace(/![A-Za-z_]\w*\((?:[^()"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\)/g, ' ');
        // Nor is a tool the message itself runs worked around: live on 19 Dec at 11:17:36 a reply that
        // was a !think(...) call, saying the last plan had failed, was held as working around !think.
        const used = new Set([...String(text || '').matchAll(/!([A-Za-z_]\w*)\s*\(/g)].map(m => m[1].toLowerCase()));
        const tools = [...new Set(toolClaims(said, this._allNames()).flatMap(c => c.tools))]
            .filter(t => !used.has(String(t).toLowerCase()) && !ran(t) && now - (this.held[t] || 0) >= HOLD_AGAIN_MS);
        if (!tools.length) return null;
        for (const t of tools) this.held[t] = now;
        const names = tools.map(t => '!' + t).join(' and ');
        const one = tools.length === 1;
        console.log(`[updates] held a message that works around ${names}, which hasn't run since his tools were updated`);
        return `Tools check (your message has not been sent and nothing has run yet): you say ${names} ${one ? 'fails' : 'fail'}, or work around ${one ? 'it' : 'them'}. `
            + `But your tools were updated at ${dayAndTime(this.since)}, after whatever showed you that, and you haven't used ${one ? 'it' : 'them'} since: the update may have fixed it. `
            + `Try ${one ? 'it' : 'each'} once on what you need first, and if it fails, go on your way. If a friend told you not to use ${one ? 'it' : 'them'}, reply with just SAME and your message goes out as it was. Don't mention this check.`;
    }

    // For the steady part of his chat prompt (Learning.knownPromptText). Empty when nothing is flagged.
    promptText() {
        const claims = this.staleClaims();
        if (!claims.length) return '';
        return `Your tools (the code behind your commands) were updated at ${dayAndTime(this.since)}. These notes of yours say a tool fails, but they are from before that, and the update may have fixed it: try the tool once before you work around it. If it works now, the note is out of date.\n`
            + claims.slice(0, SHOW_MAX).map(c => this._line(c)).join('\n') + '\n';
    }

    // For stepping back to think.
    thinkText() {
        const claims = this.staleClaims();
        if (!claims.length) return '';
        return `TOOLS UPDATED at ${dayAndTime(this.since)}: these notes say a tool fails but are from before the update, which may have fixed it. A plan should try the tool once before working around it:\n`
            + claims.slice(0, SHOW_MAX).map(c => this._line(c)).join('\n');
    }

    // For his memory save: the notes the new code has shown to be out of date. Empty when none.
    memoryNote() {
        const memory = String(this.agent?.history?.memory || '');
        const out = this.staleClaims().filter(c => c.source === 'memory' && c.worked && memory.includes(c.text));
        if (!out.length) return '';
        return `These notes say a tool fails, but it has worked since your tools were updated at ${dayAndTime(this.since)}, so they are out of date; leave them out:\n`
            + out.map(c => `- "${clip(c.text, 300)}" (${clip(c.worked.call, 80)} worked at ${hhmm(Date.parse(c.worked.at))})`).join('\n') + '\n';
    }
}
