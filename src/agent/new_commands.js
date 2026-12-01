// Commands added in an update are named to him: once in his conversation when they first appear,
// and for 2 days in the steady part of his prompt (Learning.knownPromptText). In a list of 70-odd
// command docs a new one is easy to miss: live on 30 Nov at 18:14, 18 minutes after !getOut came
// ("Get out of water, a hole, a shaft or a cave onto dry open ground nearby"), he was stuck in a
// shaft, and he wrote a climbing script instead.
//
// bots/<name>/learned/commands_seen.json keeps when each command was first seen ("" for the ones
// from before the first record, which commands_baseline.json lists).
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

// At start: updates the record and tells him about new commands. Returns { added, removed, recent }.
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
    let record = null;
    try {
        if (existsSync(fp)) record = JSON.parse(readFileSync(fp, 'utf8')).commands || null;
    } catch (err) {
        console.warn('[commands] could not read', fp, err.message);
    }
    if (!record) { // the first start with a record: the commands from before it are not new
        try {
            record = Object.fromEntries((JSON.parse(readFileSync(opts.baseline || BASELINE, 'utf8')).commands || []).map(n => [n, '']));
        } catch {
            record = Object.fromEntries(names.map(n => [n, '']));
        }
    }
    const { record: next, added, removed } = updateRecord(record, names, opts.now);
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(fp, JSON.stringify({ commands: next }, null, 1));
    } catch (err) {
        console.warn('[commands] could not save', fp, err.message);
    }
    if (agent.learning) agent.learning.command_record = next;
    const recent = recentCommands(next, opts.now ? Date.parse(opts.now) : Date.now());
    console.log(`[commands] ${names.length} commands: ${added.length} new (${added.join(', ') || '-'}), ${removed.length} gone (${removed.join(', ') || '-'}); `
        + `shown as added in the last 2 days: ${recent.join(', ') || '-'}.`);
    const byName = new Map(commands.map(c => [String(c?.name || '').replace(/^!/, ''), c]));
    const note = newCommandsNote(added, (n) => byName.get(n)?.description);
    if (note) agent.history?.add('system', note);
    return { added, removed, recent };
}
