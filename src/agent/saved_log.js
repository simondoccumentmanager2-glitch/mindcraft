// His saved log (experience.jsonl, experience.js): everything friends and he said, and the facts
// his memory dropped. The memory in his prompt is a short summary (history.js) that drops facts at
// almost every save once it is full: live on 1 Dec from 11:46 to 12:01, six saves dropped 3 to 12
// facts each, among them Simon's "feeding it is not necessary" a minute after he said it, and at
// 11:59:32 Yosi told him "I just made up that Backcraft_ said no feeding. He never did". The log
// still had the line. !recall searches it, and History.dropFacts asks it how old a quote is.
import { readdirSync, readFileSync, openSync, readSync, fstatSync, closeSync } from 'fs';
import { Buffer } from 'buffer';
import { keyWords } from './standing_orders.js';

const KIND_RE = /"kind"\s*:\s*"(?:player|said|memory_dropped)"/;
export const RECALL_MAX = 10;
const TEXT_CHARS = 300;

// The log files of a folder, newest first: experience.jsonl, then the ones renamed when it grew.
export function logFiles(dir) {
    let files = [];
    try {
        files = readdirSync(dir).filter(f => /^experience(-\d{4}-\d{2}-\d{2}-\d+)?\.jsonl$/.test(f));
    } catch {
        return [];
    }
    return files.sort((a, b) => (b === 'experience.jsonl') - (a === 'experience.jsonl') || b.localeCompare(a, 'en', { numeric: true }));
}

// The last `bytes` of a file, from the first whole line on.
export function readTail(file, bytes) {
    let fd = null;
    try {
        fd = openSync(file, 'r');
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - bytes);
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, buf.length, start);
        const text = buf.toString('utf8');
        return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
    } catch {
        return '';
    } finally {
        if (fd !== null) try { closeSync(fd); } catch { /* closed */ }
    }
}

// The said and dropped lines of a log's text, oldest first. A dropped-memory line gives one entry per fact.
export function chatEntries(text) {
    const out = [];
    for (const line of String(text || '').split('\n')) {
        if (!KIND_RE.test(line)) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; } // half a line
        if (e.kind === 'memory_dropped') {
            for (const f of Array.isArray(e.facts) ? e.facts : []) if (typeof f === 'string' && f.trim()) out.push({ t: e.t, kind: e.kind, text: f.trim() });
        } else if (typeof e.text === 'string' && e.text.trim()) {
            out.push({ t: e.t, kind: e.kind, from: e.from, text: e.text });
        }
    }
    return out;
}

// What friends said lately (the last megabyte of the log), oldest first.
export function recentChat(dir, bytes = 1024 * 1024) {
    return chatEntries(readTail(`${dir}/experience.jsonl`, bytes)).filter(e => e.kind !== 'memory_dropped');
}

// Text cut down for matching: lower case, letters and digits, single spaces.
export const flat = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The quoted passages in a fact (in straight or curly double quotes), 4 or more letters long.
export function quotesIn(text) {
    return [...String(text ?? '').matchAll(/["“]([^"“”]{4,}?)["”]/g)].map(m => m[1]).filter(q => flat(q).length >= 4);
}

// The newest line a friend said with this passage in it, or null. entries: oldest first.
export function whoSaid(entries, passage, botName = null) {
    const q = flat(passage);
    if (q.length < 4) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.kind !== 'player' || (botName && e.from === botName)) continue;
        if (flat(e.text).includes(q)) return e;
    }
    return null;
}

export function dayTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${mon} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

export function agoText(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

// What a search asks for: its key words (stems, as standing orders match them) and its numbers
// (coordinates), each of which a line must have.
export function searchTerms(query) {
    const words = [...keyWords(query)];
    const numbers = [...new Set(String(query ?? '').match(/-?\d+/g) || [])];
    return { words, numbers };
}

// How many of the terms a text has.
function score(text, terms) {
    const kw = keyWords(text);
    let n = 0;
    for (const w of terms.words) if (kw.has(w)) n++;
    if (terms.numbers.length) {
        const nums = new Set(String(text).match(/-?\d+/g) || []);
        for (const x of terms.numbers) if (nums.has(x)) n++;
    }
    return n;
}

// The lines of his saved log that have every term of the query, newest first (or, when none has
// all, the ones with the most, at least half). { lines, total, partial, since }.
export function searchLog(dir, query, { max = RECALL_MAX, botName = null, now = Date.now() } = {}) {
    const terms = searchTerms(query);
    const need = terms.words.length + terms.numbers.length;
    if (!need) return { lines: [], total: 0, partial: false, since: null, empty: true };
    const full = [], part = [];
    let best = 0, since = null, stopped = false;
    const files = logFiles(dir);
    for (const [k, f] of files.entries()) {
        let text = '';
        try { text = readFileSync(`${dir}/${f}`, 'utf8'); } catch { continue; }
        const entries = chatEntries(text);
        if (entries.length) since = entries[0].t;
        for (let i = entries.length - 1; i >= 0; i--) {
            const e = entries[i];
            const s = score(`${e.from || ''} ${e.text}`, terms);
            if (s === need) full.push(e);
            else if (!full.length && s >= Math.ceil(need / 2) && s >= best) {
                if (s > best) { part.length = 0; best = s; }
                part.push(e);
            }
        }
        if (full.length >= max) { // enough from the newer files
            stopped = k < files.length - 1;
            break;
        }
    }
    const pick = full.length ? full : part;
    const lines = pick.slice(0, max).map(e => {
        const when = `${dayTime(e.t)} (${agoText(now - Date.parse(e.t))})`;
        if (e.kind === 'memory_dropped') return `${when}, dropped from your memory: ${clipText(e.text)}`;
        const who = e.kind === 'said' || (botName && e.from === botName) ? 'you' : e.from;
        return `${when} ${who}: "${clipText(e.text)}"`;
    });
    return { lines, total: pick.length, more: stopped, partial: !full.length && pick.length > 0, since };
}

const clipText = (t) => (t.length > TEXT_CHARS ? t.slice(0, TEXT_CHARS - 3) + '...' : t);

// The answer to !recall.
export function recallText(dir, query, opts = {}) {
    const r = searchLog(dir, query, opts);
    if (r.empty) return 'Give a few words to look for, like !recall("feed cow") or !recall("pen gate").';
    if (!r.lines.length)
        return `Nothing in your saved log has "${query}"${r.since ? ` (it goes back to ${dayTime(r.since)})` : ''}. Try other words, or fewer.`;
    const head = r.partial
        ? `No line in your saved log has all of "${query}". The newest with most of it:`
        : `Your saved log has ${r.total}${r.more ? ' or more' : ''} line${r.total === 1 ? '' : 's'} with "${query}"${r.total > r.lines.length ? `, the ${r.lines.length} newest` : ''}:`;
    return `${head}\n${r.lines.join('\n')}`;
}
