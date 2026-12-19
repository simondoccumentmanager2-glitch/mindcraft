// The chests he has opened: where, when, and what was in them. A record of his own that no memory
// trim drops. Live on 19 Dec the memory save at 10:58 cut "Bastion chests searched, no template:
// ...", at 11:10:38 he walked back and opened a double chest he had already searched, and at 11:16
// his memory still listed the first chest he had opened as one to check.
import { Vec3 } from 'vec3';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';

const MAX = 40;
export const CONTAINER_NAMES = ['chest', 'trapped_chest', 'barrel'];

function fileOf(bot) {
    return bot?.username ? `./bots/${bot.username}/learned/containers.json` : null;
}

function list(bot) {
    if (Array.isArray(bot._containers)) return bot._containers;
    let got = [];
    try {
        const fp = fileOf(bot);
        if (fp) got = JSON.parse(readFileSync(fp, 'utf8'));
    } catch { /* none yet */ }
    bot._containers = Array.isArray(got) ? got : [];
    return bot._containers;
}

function save(bot) {
    const fp = fileOf(bot);
    if (!fp || bot._containers_no_save) return;
    try {
        mkdirSync(fp.replace(/\/[^/]+$/, ''), { recursive: true });
        writeFileSync(fp + '.tmp', JSON.stringify(bot._containers));
        renameSync(fp + '.tmp', fp);
    } catch (err) {
        console.warn('[containers] could not save:', err?.message || err);
    }
}

// What was in it, short: "3 gold_ingot, 1 ancient_debris" (counts added up per item).
export function contentsText(items, max = 220) {
    const counts = new Map();
    for (const it of items || []) if (it?.name) counts.set(it.name, (counts.get(it.name) || 0) + (it.count || 0));
    if (!counts.size) return 'empty';
    const text = [...counts].map(([n, c]) => `${c} ${n}`).join(', ');
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// The record of this container, or null. The two halves of a double chest are one chest: a record
// of either half counts for both.
export function openedRecord(bot, pos) {
    const dim = bot?.game?.dimension || '';
    const p = pos.floored ? pos.floored() : pos;
    return list(bot).find(r => (r.dim || '') === dim && r.y === p.y
        && (r.x === p.x && r.z === p.z || r.double && Math.abs(r.x - p.x) + Math.abs(r.z - p.z) === 1)) || null;
}

// Called once a container is open: keeps where it is, what was in it and when.
export function noteOpened(bot, block, container, now = Date.now()) {
    try {
        const p = block.position;
        const items = container?.containerItems?.() || [];
        // A double chest by the block's own state (type left or right), or by a 54-slot window. The
        // window's whole slot list counts his inventory too, so it says nothing on its own.
        let type = null;
        try { type = block.getProperties?.()?.type ?? null; } catch { /* older blocks have no state */ }
        const start = Number.isFinite(container?.inventoryStart) ? container.inventoryStart : null;
        const double = type === 'left' || type === 'right' || (type == null && start != null && start >= 54);
        const dim = bot?.game?.dimension || '';
        const all = list(bot).filter(r => !((r.dim || '') === dim && r.x === p.x && r.y === p.y && r.z === p.z));
        all.push({ dim, x: p.x, y: p.y, z: p.z, name: block.name, at: now, items: contentsText(items), double });
        bot._containers = all.slice(-MAX);
        save(bot);
    } catch (err) {
        console.warn('[containers] could not note a container:', err?.message || err);
    }
}

const ago = (t, now) => {
    const m = Math.round((now - t) / 60000);
    return m < 1 ? 'just now' : m < 120 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

// For a result: "You opened this chest 12 min ago too (it had: ...)." or ''.
export function openedBeforeWords(bot, pos, now = Date.now()) {
    const r = openedRecord(bot, pos);
    return r ? `You opened this ${r.name.replace(/_/g, ' ')} ${ago(r.at, now)} too (it had: ${r.items}).` : '';
}

// The containers near him that he has not opened, nearest first: "(x, y, z) ..." or ''.
export function unopenedNearText(bot, range = 32, n = 6) {
    try {
        const ids = CONTAINER_NAMES.map(name => bot.registry?.blocksByName?.[name]?.id).filter(id => id != null);
        if (!ids.length || !bot.findBlocks) return '';
        const me = bot.entity.position;
        const seen = new Set();
        const out = [];
        for (const p of bot.findBlocks({ matching: ids, maxDistance: range, count: 60 })) {
            if (openedRecord(bot, p)) continue;
            // One entry per double chest.
            const k = `${p.x},${p.y},${p.z}`;
            if (seen.has(k)) continue;
            seen.add(k);
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) seen.add(`${p.x + dx},${p.y},${p.z + dz}`);
            out.push({ p, d: me.distanceTo(new Vec3(p.x + 0.5, p.y, p.z + 0.5)), name: bot.blockAt(p)?.name || 'chest' });
            if (out.length >= n) break;
        }
        if (!out.length) return '';
        return out.sort((a, b) => a.d - b.d).map(o => `${o.name} at (${o.p.x}, ${o.p.y}, ${o.p.z}), ${Math.round(o.d)} blocks away`).join('; ');
    } catch { return ''; }
}

// For !think: the containers opened lately, newest first, with what was in them.
export function openedListText(bot, n = 12, now = Date.now()) {
    const all = list(bot).slice(-n).reverse();
    if (!all.length) return '';
    return all.map(r => `- ${r.name} at (${r.x}, ${r.y}, ${r.z})${/nether/.test(r.dim || '') ? ' in the nether' : /end/.test(r.dim || '') ? ' in the end' : ''}, opened ${ago(r.at, now)}: ${r.items}`).join('\n');
}

// For his turn notes: the chests he opened near here (same dimension, within range), newest first,
// short. Live on 19 Dec at 11:21:57, with "all chests opened" cut from his memory, he set off 52
// blocks back to a chest he had opened at 11:07:52.
export function openedNearText(bot, range = 64, n = 5, now = Date.now()) {
    try {
        const dim = bot?.game?.dimension || '';
        const me = bot.entity.position;
        const near = list(bot).filter(r => (r.dim || '') === dim && Math.hypot(r.x + 0.5 - me.x, r.y - me.y, r.z + 0.5 - me.z) <= range)
            .slice(-n).reverse();
        if (!near.length) return '';
        const short = (t) => t.length > 70 ? t.slice(0, 69) + '…' : t;
        return 'Chests you opened near here (from your own record): '
            + near.map(r => `(${r.x}, ${r.y}, ${r.z}) ${ago(r.at, now)}: ${short(r.items)}`).join('; ') + '.';
    } catch { return ''; }
}
