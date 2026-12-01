// Commands added in an update are named to him: once in his conversation when they first appear,
// and for 2 days in the steady part of his prompt (Learning.knownPromptText). In a list of 70-odd
// command docs a new one is easy to miss: live on 30 Nov at 18:14, 18 minutes after !getOut came
// ("Get out of water, a hole, a shaft or a cave onto dry open ground nearby"), he was stuck in a
// shaft, and he wrote a climbing script instead.
//
// bots/<name>/learned/commands_seen.json keeps when each command was first seen ("" for the ones
// from before the first record, which commands_baseline.json lists).
//
// A command whose docs change (a parameter's range or type, what it does) is named the same way,
// with what changed. Live on 1 Dec at 12:14 his memory said "searchForEntity range must be 32..511"
// from the range errors, and he went on saying it; an update that lets it take 4 and up would
// have told him nothing. The record keeps each command's docs; the first start with docs in it
// compares with commands_baseline.json's docs, from the build before (979a9db).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const NEW_FOR_MS = 2 * 24 * 60 * 60 * 1000;
const here = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(here, 'commands_baseline.json');

// The record for these command names: the ones already in it keep their time, new ones get now.
export function updateRecord(record, names, now = new Date().toISOString()) {
    const next = {}, added = [];
    for (const n of names) {
        if (record && Object.prototype.hasOwnProperty.call(record, n)) next[n] = record[n];
        else { next[n] = now; added.push(n); }
    }
    const removed = Object.keys(record || {}).filter(n => !names.includes(n));
    return { record: next, added, removed };
}

// The commands first seen within the last 2 days, oldest first.
export function recentCommands(record, now = Date.now(), within = NEW_FOR_MS) {
    return Object.entries(record || {})
        .filter(([, at]) => at && now - Date.parse(at) < within)
        .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
        .map(([n]) => n);
}

export function firstSentence(text, max = 160) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const first = t.split(/(?<=\.)\s/)[0];
    return first.length > max ? first.slice(0, max - 3) + '...' : first;
}

// The note for his conversation when commands are new. Empty when none are.
export function newCommandsNote(added, describe = () => '') {
    if (!added?.length) return '';
    return `New commands since you last played: ${added.map(n => `!${n} (${firstSentence(describe(n))})`).join('; ')}. `
        + 'Their docs are in your command list.';
}

// A command's docs as his command list shows them: what it does, and each parameter in order with
// its type and range ("[4, 512)", as the range errors write it) and its own words.
export function docsOf(cmd) {
    const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
    const range = (d) => Array.isArray(d) ? `${(d[2] || '[)')[0]}${d[0]}, ${d[1]}${(d[2] || '[)')[1]}` : '';
    return { d: flat(cmd?.description),
        p: Object.entries(cmd?.params || {}).map(([n, p]) => ({ n, type: String(p?.type || ''), range: range(p?.domain), d: flat(p?.description) })) };
}

function clipped(text, max) {
    const t = String(text || '');
    return t.length > max ? t.slice(0, max - 3) + '...' : t;
}

// What changed between two docs of a command, in a few words, or '' when nothing did.
export function docsChange(was, now) {
    if (!was || !now) return '';
    const bits = [];
    const old = new Map((was.p || []).map(p => [p.n, p]));
    const cur = new Map((now.p || []).map(p => [p.n, p]));
    for (const p of now.p || []) {
        const o = old.get(p.n);
        if (!o) { bits.push(`new parameter ${p.n}${p.range ? ` in ${p.range}` : ''}`); continue; }
        if (o.type !== p.type) bits.push(`${p.n} is now a ${p.type || 'value'} (was a ${o.type || 'value'})`);
        if (o.range !== p.range) bits.push(p.range ? `${p.n} now takes ${p.range}${o.range ? ` (was ${o.range})` : ''}` : `${p.n} has no range now (was ${o.range})`);
    }
    for (const o of was.p || []) if (!cur.has(o.n)) bits.push(`parameter ${o.n} is gone`);
    const order = (list) => (list || []).map(p => p.n).filter(n => old.has(n) && cur.has(n)).join(',');
    if (order(was.p) !== order(now.p)) bits.push(`its parameters are now in this order: ${(now.p || []).map(p => p.n).join(', ')}`);
    if (was.d !== now.d) {
        // Only what is new when sentences were only added (or only taken out), else the whole docs.
        const split = (t) => String(t || '').split(/(?<=[.!?])\s+/).filter(Boolean);
        const before = split(was.d), after = split(now.d);
        const added = after.filter(x => !before.includes(x)), gone = before.filter(x => !after.includes(x));
        bits.push(!gone.length && added.length ? `its docs now also say "${clipped(added.join(' '), 220)}"`
            : gone.length && !added.length ? `its docs no longer say "${clipped(gone.join(' '), 160)}"`
            : `its docs now say "${clipped(now.d, 220)}"`);
    }
    if (!bits.length) { // only a parameter's own words changed
        for (const p of now.p || []) {
            const o = old.get(p.n);
            if (o && o.d !== p.d) bits.push(`the docs of ${p.n} now say "${clipped(p.d, 160)}"`);
        }
    }
    return bits.join('; ');
}

// The commands whose docs changed in the last 2 days, oldest first: [{ name, what, at }].
export function recentChanges(changed, now = Date.now(), within = NEW_FOR_MS) {
    return Object.entries(changed || {})
        .filter(([, c]) => c?.at && c.what && now - Date.parse(c.at) < within)
        .sort((a, b) => a[1].at.localeCompare(b[1].at) || a[0].localeCompare(b[0]))
        .map(([name, c]) => ({ name, what: c.what, at: c.at }));
}

// The note for his conversation when commands changed. Empty when none did.
export function changedCommandsNote(changes) {
    if (!changes?.length) return '';
    return `Commands that changed since you last played: ${changes.map(c => `!${c.name}: ${c.what}`).join('; ')}. `
        + 'What your memory or lessons say about how they work may be out of date: go by their docs now.';
}

// For the steady part of his chat prompt (Learning.knownPromptText). Empty when nothing changed lately.
export function changedCommandsText(changed, now = Date.now(), blocked = []) {
    const list = recentChanges(changed, now).filter(c => !blocked.includes('!' + c.name));
    if (!list.length) return '';
    return `Commands changed in the last 2 days (older notes about them may be wrong): ${list.map(c => `!${c.name} (${c.what})`).join('; ')}.\n`;
}

// At start: updates the record and tells him about new and changed commands. Returns { added, removed, recent, changed }.
export async function noteNewCommands(agent, opts = {}) {
    const dir = opts.dir || agent.learning?.dir || `./bots/${agent.name}/learned`;
    const fp = `${dir}/commands_seen.json`;
    let commands = opts.commands;
    if (!commands) { // loaded here, not at the top: the command modules import each other in a cycle
        const [{ actionsList }, { queryList }, { recallList }] = await Promise.all([import('./commands/actions.js'),
            import('./commands/queries.js'), import('./commands/recall.js')]);
        commands = [...queryList, ...recallList, ...actionsList];
    }
    const blocked = agent.blocked_actions || [];
    const names = commands.map(c => String(c?.name || '').replace(/^!/, '')).filter(n => n && !blocked.includes('!' + n));
    let record = null, docs = null, changedRecord = {};
    try {
        if (existsSync(fp)) {
            const saved = JSON.parse(readFileSync(fp, 'utf8'));
            record = saved.commands || null;
            docs = saved.docs || null;
            changedRecord = saved.changed || {};
        }
    } catch (err) {
        console.warn('[commands] could not read', fp, err.message);
    }
    let baseline = null;
    if (!record || !docs) {
        try { baseline = JSON.parse(readFileSync(opts.baseline || BASELINE, 'utf8')); } catch { baseline = null; }
    }
    if (!record) // the first start with a record: the commands from before it are not new
        record = Object.fromEntries((baseline?.commands || names).map(n => [n, '']));
    // The first start that records docs compares with the docs of the build before.
    if (!docs) docs = baseline?.docs || null;
    const nowIso = opts.now || new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const { record: next, added, removed } = updateRecord(record, names, nowIso);
    const byName = new Map(commands.map(c => [String(c?.name || '').replace(/^!/, ''), c]));
    const docsNow = Object.fromEntries(names.map(n => [n, docsOf(byName.get(n))]));
    const changed = [];
    if (docs) for (const n of names) {
        if (added.includes(n) || !docs[n]) continue;
        const what = docsChange(docs[n], docsNow[n]);
        if (what) { changed.push({ name: n, what, at: nowIso }); changedRecord[n] = { at: nowIso, what }; }
    }
    for (const n of Object.keys(changedRecord)) // gone, or too old to show
        if (!names.includes(n) || !(nowMs - Date.parse(changedRecord[n]?.at) < NEW_FOR_MS)) delete changedRecord[n];
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(fp, JSON.stringify({ commands: next, docs: docsNow, changed: changedRecord }, null, 1));
    } catch (err) {
        console.warn('[commands] could not save', fp, err.message);
    }
    if (agent.learning) {
        agent.learning.command_record = next;
        agent.learning.command_changes = changedRecord;
    }
    const recent = recentCommands(next, nowMs);
    console.log(`[commands] ${names.length} commands: ${added.length} new (${added.join(', ') || '-'}), ${removed.length} gone (${removed.join(', ') || '-'}), `
        + `${changed.length} changed (${changed.map(c => `${c.name}: ${c.what}`).join(' | ') || '-'}); shown as added in the last 2 days: ${recent.join(', ') || '-'}.`);
    const note = [newCommandsNote(added, (n) => byName.get(n)?.description), changedCommandsNote(changed)].filter(Boolean).join(' ');
    if (note) agent.history?.add('system', note);
    return { added, removed, recent, changed };
}
