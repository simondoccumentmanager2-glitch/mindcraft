import { Vec3 } from 'vec3';
import * as creatures from './creatures.js';
import { protectedAreaAt } from './protected_areas.js';
import { dimName as dimensionName } from '../way_back.js';

// The result ledger: every world-changing skill (place, break, till, collect, craft, smelt, move)
// records whether the world really changed, checked with bot.blockAt / the inventory afterwards,
// not whether the click was sent. At the end of each action the ledger is printed under the
// action's output, so Yosi and the code loop see the truth even when generated code ignores the
// return values. Goal checks written with skills.check() land here too.

// Air, liquids and the like: nothing there to break or to build on.
const NOTHING = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column', 'light', 'structure_void']);
// The game's replaceable blocks (its "replaceable" block tag): a block placed into one's spot replaces
// it, and a block placed against one goes into its spot, so they hold nothing up. Fills count them as
// empty. Live on 1 Dec at 13:55 a fill took leaf litter for blocks ("every spot already has a block")
// and passed with no fence placed; at 13:56 a fence placed on leaf litter went into it, a block lower.
const SOFT = new Set(['grass', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'bush',
    'short_dry_grass', 'tall_dry_grass', 'seagrass', 'tall_seagrass', 'vine', 'glow_lichen', 'resin_clump',
    'snow', 'leaf_litter', 'crimson_roots', 'warped_roots', 'nether_sprouts', 'hanging_roots', 'fire', 'soul_fire']);
const EMPTY = new Set([...NOTHING, ...SOFT]);
const MAX_LISTED = 6;

export function isEmptyBlock(name) {
    return EMPTY.has(name);
}

// A replaceable plant, snow layer or fire: empty for building, but there is something to break.
export function isSoftBlock(name) {
    return SOFT.has(name);
}

function entries(bot) {
    if (!bot.ledger) bot.ledger = [];
    return bot.ledger;
}

export function reset(bot) {
    bot.ledger = [];
    bot._changes = new Map();
    bot._inv_start = inventorySnapshot(bot);
    bot._held_start = heldName(bot);
    bot._took_back = {};
    bot._reset_at = Date.now();
    watchChanges(bot);
    watchPickups(bot);
    watchDimension(bot);
    creatures.watch(bot);       // what happens to the creatures he works with: the CREATURES line
    creatures.startAction(bot);
}

// What the inventory held when the action started, so the summary can say what came and went
// (pickups, drops, crafting, a tool that wore out), whichever skill or code caused it.
export function inventorySnapshot(bot) {
    try {
        if (typeof bot.inventory?.items !== 'function') return null;
        const counts = {}, uses = {};
        for (const it of bot.inventory.items()) {
            if (!it?.name) continue;
            counts[it.name] = (counts[it.name] || 0) + it.count;
            if (it.maxDurability) (uses[it.name] ??= []).push(it.maxDurability - (it.durabilityUsed || 0));
        }
        return { counts, uses };
    } catch { return null; }
}

export function inventoryText(bot) {
    const a = bot._inv_start, b = inventorySnapshot(bot);
    if (!a || !b) return '';
    const names = new Set([...Object.keys(a.counts), ...Object.keys(b.counts)]);
    const plus = [], minus = [];
    for (const n of names) {
        const d = (b.counts[n] || 0) - (a.counts[n] || 0);
        if (d > 0) plus.push(`+${d} ${n}`);
        else if (d < 0) {
            let note = '';
            if (a.uses[n]?.length) note = ` (it had ${Math.min(...a.uses[n])} use${Math.min(...a.uses[n]) === 1 ? '' : 's'} left)`;
            minus.push(`${d} ${n}${note}`);
        }
    }
    // Tools still there but worn: digs on a walk wear tools without any item coming or going.
    const worn = [];
    for (const n of names) {
        if (!a.uses[n]?.length || !b.uses[n]?.length || a.uses[n].length !== b.uses[n].length) continue;
        const used = a.uses[n].reduce((x, y) => x + y, 0) - b.uses[n].reduce((x, y) => x + y, 0);
        if (used <= 0) continue;
        // With two of a tool, the one that wore down, not the most worn: live on 19 Dec at 11:48:56
        // "diamond_pickaxe used 5 times (91 uses left)" was his old pick, and the new one had 1556.
        const wore = a.uses[n].map((x, i) => ({ d: x - b.uses[n][i], left: b.uses[n][i], i })).filter(c => c.d > 0);
        const one = wore.length === 1 ? wore[0] : null;
        const left = one ? one.left : Math.min(...b.uses[n]);
        const others = one ? b.uses[n].filter((_, i) => i !== one.i) : [];
        worn.push(`${n} used ${used} time${used === 1 ? '' : 's'} (${left} use${left === 1 ? '' : 's'} left`
            + (others.length ? `; your other ${n}${others.length > 1 ? 's have' : ' has'} ${others.join(', ')} left)` : ')'));
    }
    const hand = handText(bot);
    if (!plus.length && !minus.length && !worn.length && !hand) return '';
    // Items picked back up from a pile he dropped on purpose (see watchPickups).
    const back = Object.entries(bot._took_back || {}).filter(([n]) => (b.counts[n] || 0) > (a.counts[n] || 0))
        .map(([n, p]) => `the ${n} came back from the pile you dropped at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`);
    const backText = back.length ? ` Of these, ${back.join(', and ')}: walking within a block of dropped items picks them up.` : '';
    return `\nINVENTORY CHANGES during this action: ${[...plus, ...minus].join(', ') || 'none'}` +
        (worn.length ? `; tools worn: ${worn.join(', ')}` : '') + '.' + backText + hand;
}

// Items he walks back over after dropping them on purpose (!discard, or a throw a player didn't
// catch: bot.discarded_items) come back into his inventory. Live on 1 Dec at 14:34 he took back
// all 54 leaf litter he had just dropped to make room, and the iron he dug for had no slot left.
function watchPickups(bot) {
    if (bot._pickup_watch || typeof bot.on !== 'function') return;
    bot._pickup_watch = true;
    bot.on('playerCollect', (collector, collected) => {
        try {
            if (!collector || collector.id !== bot.entity?.id || !isPileItem(bot, collected)) return;
            const name = collected.getDroppedItem?.()?.name;
            if (name && collected.position && bot._took_back) bot._took_back[name] = collected.position.clone();
        } catch { /* must never break the bot */ }
    });
}

// An item lying in a pile he dropped on purpose: one of the items seen landing (by id), or any item
// lying where a pile of the last 20 minutes is, in this dimension. Items get new ids when their chunk
// loads again: live on 1 Dec at 15:15:23, after a trip through the portal and back, 14 seeds and 26
// saplings came back from his piles with no word of it, and he turned item collecting off himself
// "so it stops undoing my dumping".
const PILE_MS = 20 * 60000;
export function isPileItem(bot, e) {
    if (!e) return false;
    if (bot.discarded_items?.has(e.id)) return true;
    if (e.name !== 'item') return false;
    const p = e.position;
    if (!p || !bot.discard_piles?.length) return false;
    const now = Date.now(), dim = bot.game?.dimension;
    return bot.discard_piles.some(q => now - (q.t || 0) < PILE_MS && (!q.dim || !dim || q.dim === dim)
        && Math.abs(q.x - p.x) < 1.5 && Math.abs(q.z - p.z) < 1.5 && Math.abs(q.y - p.y) < 2);
}

// Going through a portal (or respawning in another dimension) changes where every coordinate is: the
// action's result says so, and a change between actions is told to him (agent.js). Live on 1 Dec at
// 15:14:11 a discard walked him back into the portal he had come through; at 15:14:17 he was in the
// overworld, and at 15:14:20 he decided from his stats that his true "I'm in the nether" was wrong.
export { dimensionName };
export function watchDimension(bot, onChange = null) {
    if (onChange) bot._on_dimension_change = onChange;
    if (bot._dim_watch || typeof bot.on !== 'function') return;
    bot._dim_watch = true;
    bot._dim_now = bot.game?.dimension;
    bot.on('death', () => { bot._died_at = Date.now(); });
    bot.on('spawn', () => { if (!bot._dim_now) bot._dim_now = bot.game?.dimension; });
    bot.on('respawn', () => {
        try {
            const at = bot.entity?.position?.clone?.() || null; // still where he was: the new spot comes after
            const from = bot._dim_now, to = bot.game?.dimension;
            bot._dim_now = to;
            if (!from || !to || from === to) return;
            const change = { from, to, at, t: Date.now(), died: Date.now() - (bot._died_at || 0) < 60000 };
            bot._dim_changes = [...(bot._dim_changes || []), change].slice(-5);
            // Said once he has landed (his new position comes a moment later).
            setTimeout(() => { try { bot._on_dimension_change?.(change); } catch { /* never break the bot */ } }, 2000);
        } catch { /* must never break the bot */ }
    });
}
export function dimensionChangeText(bot, change) {
    const fmt = (p) => p ? `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})` : '';
    const here = bot.entity?.position;
    if (change.died) return `You respawned in ${dimensionName(change.to)}${here ? ` at ${fmt(here)}` : ''}.`;
    return `You went from ${dimensionName(change.from)} to ${dimensionName(change.to)}${change.at ? ` through the portal at ${fmt(change.at)}` : ''}`
        + `${here ? `, and are at ${fmt(here)} in ${dimensionName(change.to)} now` : ''}. Standing in a portal for 4 seconds takes you through it.`;
}

function heldName(bot) {
    try { return bot.heldItem?.name || null; } catch { return null; }
}

// What is in his hand now, when the action changed it: skills equip what they need and leave it
// there. Live on 1 Dec at 13:33 !useOn("hand", ...) emptied his hand, and he went on to say he was
// holding the wheat the cow follows; from 13:14 to 13:18 !collectBlocks had left the axe in it, and
// the cow he was leading stayed behind.
function handText(bot) {
    if (bot._held_start === undefined) return '';
    const now = heldName(bot);
    if (now === bot._held_start) return '';
    return ` You now hold ${now || 'nothing'} in your hand (you held ${bot._held_start || 'nothing'} when this action began).`;
}

// World changes near Yosi during an action, read from the server's block updates. The output then
// says what really changed, whichever skill or generated code changed it, including what he did
// not mean to change. No rules here: only what happened.
export const CHANGE_REACH = 6;
const FLOWING = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column']);
const PLACED_MAX = 20000;

function watchChanges(bot) {
    if (bot._changes_watch || typeof bot.on !== 'function') return;
    bot._changes_watch = true;
    bot.on('blockUpdate', (oldBlock, newBlock) => {
        try { noteChange(bot, oldBlock, newBlock); } catch { /* must never break the bot */ }
    });
}

// A water or lava source: a bucket that takes one or puts one down changes the world; water that
// spreads or dries up around it does not. Live on 1 Dec at 13:58 he scooped the only water of the
// garden he had protected, and no WORLD CHANGES line showed it go.
function isSource(b) {
    if (b?.name !== 'water' && b?.name !== 'lava') return false;
    let level = null;
    try { level = b.getProperties?.()?.level; } catch { /* no properties */ }
    if (level == null) level = b.metadata;
    return Number(level) === 0;
}

export function noteChange(bot, oldBlock, newBlock) {
    if (!oldBlock || !newBlock?.position || !bot._changes || !bot.entity?.position) return;
    const from = oldBlock.name, to = newBlock.name;
    if (from === to) return; // growth, door states
    if (FLOWING.has(from) && FLOWING.has(to) && !isSource(oldBlock) && !isSource(newBlock)) return; // flowing water
    const p = newBlock.position;
    if (bot.entity.position.distanceTo(new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)) > CHANGE_REACH) return;
    const key = `${p.x},${p.y},${p.z}`;
    const c = bot._changes.get(key);
    if (c) c.to = to;
    else bot._changes.set(key, { x: p.x, y: p.y, z: p.z, from, to });
}

function extent(list) {
    const span = (k) => { const v = list.map(p => p[k]); const a = Math.min(...v), b = Math.max(...v); return a === b ? `${k}${a}` : `${k}${a}..${b}`; };
    return `${span('x')} ${span('y')} ${span('z')}`;
}

// "WORLD CHANGES ..." line(s) for the summary; also remembers what appeared, so a later action
// that removes it can say so.
export function changesText(bot) {
    const ch = [...(bot._changes?.values() || [])].filter(c => c.from !== c.to);
    if (ch.length === 0) return '';
    if (!bot.placed_by_me) bot.placed_by_me = new Map();
    const empty = (n) => EMPTY.has(n);
    const groups = new Map(); // label -> list
    const add = (label, c) => { if (!groups.has(label)) groups.set(label, []); groups.get(label).push(c); };
    const mine = new Map();
    for (const c of ch) {
        // A block put where there was air, or into a plant's spot, is new; a block or a plant
        // that goes is gone (a plant gone used to read "new air").
        if (AIRISH.has(c.from) || (empty(c.from) && !empty(c.to))) add(`new|${c.to}`, c);
        else if (empty(c.to)) add(`gone|${c.from}`, c);
        else add(`changed|${c.from} to ${c.to}`, c);
        const key = `${c.x},${c.y},${c.z}`;
        if (!empty(c.from) && bot.placed_by_me.get(key) === c.from) {
            if (!mine.has(c.from)) mine.set(c.from, []);
            mine.get(c.from).push(c);
        }
    }
    for (const c of ch) {
        const key = `${c.x},${c.y},${c.z}`;
        bot.placed_by_me.delete(key);
        if (!empty(c.to)) bot.placed_by_me.set(key, c.to);
    }
    while (bot.placed_by_me.size > PLACED_MAX) bot.placed_by_me.delete(bot.placed_by_me.keys().next().value);

    const at = (list, few) => list.length <= few ? 'at ' + [...list].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z).map(p => `(${p.x},${p.y},${p.z})`).join(' ') : `in ${extent(list)}`;
    const render = (few) => {
        const order = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
        const parts = order.slice(0, 8).map(([label, list]) => {
            const [verb, name] = label.split('|');
            return `${verb} ${list.length} ${name} ${at(list, few)}`;
        });
        if (order.length > 8) parts.push(`and ${order.length - 8} more kinds`);
        return parts.join('; ');
    };
    let body = render(MAX_LISTED);
    if (body.length > 500) body = render(2);
    let out = `\nWORLD CHANGES within ${CHANGE_REACH} blocks of you during this action (from the server): ${body}.`;
    out += protectedText(ch, empty);
    if (mine.size) {
        const n = [...mine.values()].reduce((a, l) => a + l.length, 0);
        out += `\n${n} of the blocks that are gone or changed had appeared during your own earlier actions: `
            + [...mine.entries()].map(([name, list]) => `${list.length} ${name} ${at(list, MAX_LISTED)}`).join('; ') + '.';
    }
    return out;
}

const AIRISH = new Set(['air', 'cave_air', 'void_air']);

// Blocks gone or changed inside his protected areas, whatever did it (a bucket, a clear, a fill
// with air, a climb out): on the WORLD CHANGES line, so he sees what it undid. Live on 1 Dec at
// 13:58 a bucket took the protected garden's only water and nothing said so.
function protectedText(ch, empty) {
    const byArea = new Map();
    let n = 0;
    for (const c of ch) {
        const liquid = c.from === 'water' || c.from === 'lava'; // a source (others aren't recorded)
        if (AIRISH.has(c.from) || (empty(c.from) && !liquid)) continue; // building in it, or a plant
        const area = protectedAreaAt(c);
        if (!area) continue;
        n++;
        if (!byArea.has(area.name)) byArea.set(area.name, []);
        byArea.get(area.name).push(`${c.from} ${empty(c.to) ? 'gone' : `now ${c.to}`} at (${c.x},${c.y},${c.z})`);
    }
    if (!n) return '';
    const parts = [...byArea].map(([name, l]) => `${name}: ${l.slice(0, 4).join(', ')}${l.length > 4 ? ` and ${l.length - 4} more` : ''}`);
    return ` ${n} of these ${n === 1 ? 'is' : 'are'} inside areas you protected to keep as they are (${parts.join('; ')}).`;
}

function fmtPos(pos) {
    if (!pos) return '';
    return ` at (${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)})`;
}

// Bumped whenever a skill really changes the world. The unstuck mode reads it, so standing in
// one spot while placing a wall isn't mistaken for being stuck.
export function markProgress(bot) {
    bot.progress_tick = (bot.progress_tick || 0) + 1;
}

// status: 'ok' | 'already' | 'failed'
export function record(bot, status, what, pos = null, reason = '') {
    if (status === 'ok') markProgress(bot);
    const list = entries(bot);
    if (list.length > 5000) list.splice(0, 1000); // runaway loops must not eat memory
    // Positions are listed separately, so take them out of the reason; then identical failures group.
    const why = String(reason || '')
        .replace(/\s*(at\s*)?\(\s*-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?\s*\)/g, '')
        .replace(/\s*(at\s*)?x:\s*-?[\d.]+,\s*y:\s*-?[\d.]+,\s*z:\s*-?[\d.]+/g, '')
        .replace(/\s+([:.,])/g, '$1').trim();
    list.push({ status, what, pos: pos ? { x: pos.x, y: pos.y, z: pos.z } : null, reason: why });
}

export function recordCheck(bot, label, ok, detail = '') {
    entries(bot).push({ status: ok ? 'pass' : 'fail', what: String(label), check: true, reason: String(detail || '') });
    noteOpenCheck(bot, label, ok, detail);
}

// Goal checks that failed and that no check since has passed, for the "done" self-check
// (Learning.checkDoneClaim): a later job's clean result doesn't cover them. Live on 1 Dec at 12:16
// his gate's facing check failed; a minute later a fillBox re-placed the gate (its result checked
// only those spots), and he told Simon "the pen is sorted". A pass covers a failed check when it
// names most of the same things (2 of its 3 words, say), or has the same label.
const OPEN_CHECK_MS = 20 * 60000;
const CHECK_STOP = new Set(['the', 'and', 'for', 'with', 'are', 'all', 'has', 'have', 'not', 'from', 'into', 'its', 'any', 'one', 'that', 'this', 'was', 'were', 'now', 'there', 'here']);
export function checkWords(label) {
    return new Set(String(label || '').toLowerCase().replace(/[^a-z]+/g, ' ').split(' ').filter(w => w.length >= 3 && !CHECK_STOP.has(w)));
}

// The things this result confirmed: words of its confirmed actions and passed goal checks ("gravel"
// from "place gravel", "tunnel" from "tunnel reached x<=-66"), without the action words themselves.
// Kept with the last outcome, for the "done" self-check (Learning.checkDoneClaim).
const ACTION_WORDS = new Set(['place', 'placed', 'collect', 'clear', 'fill', 'craft', 'smelt', 'till', 'plant', 'block', 'blocks',
    'spot', 'spots', 'every', 'done', 'check', 'keep', 'went', 'reached']);
export function subjectWords(text) {
    return new Set([...checkWords(text)].filter(w => !ACTION_WORDS.has(w)));
}
export function outcomeWords(bot) {
    const words = new Set();
    for (const e of entries(bot)) {
        if (!(e.status === 'ok' || e.status === 'already' || e.status === 'pass')) continue;
        for (const w of subjectWords(e.what)) words.add(w);
    }
    return [...words].slice(0, 40);
}
function noteOpenCheck(bot, label, ok, detail) {
    const now = Date.now();
    const text = String(label || '');
    let open = (bot._open_checks || []).filter(c => now - c.t < OPEN_CHECK_MS);
    if (ok) {
        const words = checkWords(text);
        open = open.filter(c => c.label !== text && !(c.words.size && [...c.words].filter(w => words.has(w)).length / c.words.size >= 2 / 3));
    } else {
        const same = open.find(c => c.label === text);
        if (same) Object.assign(same, { t: now, detail: String(detail || ''), claimed: false });
        else open.push({ label: text, detail: String(detail || ''), t: now, words: checkWords(text), claimed: false });
        if (open.length > 10) open.shift();
    }
    bot._open_checks = open;
}
export function openFailedChecks(bot, now = Date.now()) {
    return (bot._open_checks || []).filter(c => now - c.t < OPEN_CHECK_MS);
}

// Farmland that turned to dirt during the action: a jump or a fall onto it does that (or a block put
// on it), never a dig. It counts as a failure of the action, so the job's own checks passing can't
// hide it: on 1 Dec at 11:48 a harvest told "Do not touch any other blocks" turned 3 farmland of the
// field to dirt, its checks passed, and nothing flagged them.
function noteDamage(bot) {
    for (const c of bot._changes?.values() || []) {
        if (c.noted || c.from !== 'farmland' || c.to !== 'dirt') continue;
        c.noted = true;
        record(bot, 'failed', 'keep the farmland', c, 'it turned to dirt, which a jump or a fall onto farmland does (walking onto it does not); till it again with a hoe');
    }
}

export function counts(bot) {
    noteDamage(bot);
    const c = { ok: 0, already: 0, failed: 0, pass: 0, fail: 0 };
    for (const e of entries(bot)) c[e.status]++;
    return c;
}

export function hasProblems(bot) {
    const c = counts(bot);
    return c.failed > 0 || c.fail > 0;
}

// Only the outermost skill call records, so placeBlock's own breakBlockAt doesn't count twice.
export async function tracked(bot, fn) {
    bot._ledger_depth = (bot._ledger_depth || 0) + 1;
    const top = bot._ledger_depth === 1;
    const outBefore = (bot.output || '').length;
    try {
        return await fn(top, () => lastLine((bot.output || '').slice(outBefore)));
    } finally {
        bot._ledger_depth--;
    }
}

function lastLine(text) {
    const lines = String(text).split('\n').map(l => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
}

// Waits up to `ms` for the block at pos to satisfy pred: the server confirms a placement or a
// dig a tick or two after the client sends it.
export async function waitForBlock(bot, pos, pred, ms = 800) {
    const p = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
    const start = Date.now();
    let block = bot.blockAt(p);
    while (!(block && pred(block))) {
        if (Date.now() - start >= ms) return { ok: false, block };
        await new Promise(r => setTimeout(r, 50));
        block = bot.blockAt(p);
    }
    return { ok: true, block };
}

// What block name(s) placing this item should leave behind.
export function placedNameMatches(itemName, blockName) {
    if (!blockName) return false;
    const item = String(itemName).split('[')[0];
    if (blockName === item) return true;
    const alias = {
        water: ['water'], water_bucket: ['water'], lava: ['lava'], lava_bucket: ['lava'],
        redstone: ['redstone_wire'], redstone_wire: ['redstone_wire'],
        wheat_seeds: ['wheat'], beetroot_seeds: ['beetroots'], carrot: ['carrots'], potato: ['potatoes'],
        melon_seeds: ['melon_stem'], pumpkin_seeds: ['pumpkin_stem'], sweet_berries: ['sweet_berry_bush'],
        string: ['tripwire'],
    }[item];
    if (alias) return alias.includes(blockName);
    if (item.endsWith('torch')) return blockName === item || blockName === item.replace('torch', 'wall_torch');
    if (item.endsWith('_sign')) return blockName.startsWith(item.replace('_sign', '')) && blockName.includes('sign');
    if (item.endsWith('_banner')) return blockName.includes('banner');
    if (item.endsWith('_head') || item.endsWith('_skull')) return blockName.startsWith(item.replace(/_(head|skull)$/, ''));
    return false;
}

// The text printed under an action's output. Empty when nothing was recorded.
function dimensionLines(bot) {
    const since = bot._reset_at || 0;
    return (bot._dim_changes || []).filter(c => c.t >= since && !c.died).map(c => `\nDIMENSION CHANGE during this action: ${dimensionChangeText(bot, c)}`).join('');
}

export function summary(bot) {
    noteDamage(bot);
    const list = entries(bot);
    const changes = changesText(bot) + inventoryText(bot) + creatures.actionText(bot);
    if (list.length === 0) return changes + dimensionLines(bot);
    const c = counts(bot);
    const actions = c.ok + c.already + c.failed;
    let out = '\nRESULT CHECK (read from the world, not from the messages above):';
    if (actions > 0) {
        out += ` ${actions} action${actions === 1 ? '' : 's'}: ${c.ok} confirmed`;
        if (c.already) out += `, ${c.already} already done`;
        out += c.failed ? `, ${c.failed} FAILED.` : '.';
        const failed = list.filter(e => e.status === 'failed');
        if (failed.length) {
            // group identical reasons so 40 "nothing to place on" spots read as one line
            const groups = new Map();
            for (const e of failed) {
                const key = `${e.what}: ${e.reason || 'no reason given'}`;
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(e.pos);
            }
            let shown = 0;
            for (const [key, positions] of groups) {
                if (shown++ >= MAX_LISTED) { out += `\n- ...and ${groups.size - MAX_LISTED} more kinds of failure`; break; }
                const ps = positions.filter(Boolean);
                const where = ps.length ? ` at ${ps.slice(0, 4).map(p => fmtPos(p).replace(' at ', '')).join(' ')}${ps.length > 4 ? ` +${ps.length - 4} more` : ''}` : '';
                out += `\n- ${key}${positions.length > 1 ? ` (x${positions.length})` : ''}${where}`;
            }
        }
    }
    out += changes;
    out += dimensionLines(bot);
    if (actions > 0 && typeof bot.inventory?.emptySlotCount === 'function' && bot.inventory.emptySlotCount() === 0)
        out += '\nYour inventory is full (0 free slots): new items cannot be picked up.';
    const checks = list.filter(e => e.check);
    for (const e of checks)
        out += `\nGOAL CHECK ${e.status === 'pass' ? 'PASS' : 'FAIL'}: ${e.what}${e.reason ? ' (' + e.reason + ')' : ''}`;
    if (c.failed || c.fail)
        out += '\nThe job is NOT fully done. Do not say it is; fix or report what failed.';
    else if (checks.length === 0 && actions > 0)
        out += '\nNo goal check ran, so only these actions are confirmed, not the whole job.';
    return out;
}
