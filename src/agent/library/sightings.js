// What Yosi has seen of the world. For every chunk that loads around him, this keeps one example
// spot of each kind of block in it (the highest one open to air or water, if there is one), how
// many there were, how deep it is under the ground there, the biome, any caves, and the creatures
// that showed up. It is saved to bots/<name>/sightings.json, so a later "find X" can start from
// places he has already been near, the way a player remembers where the lava pool was.
import { Vec3 } from 'vec3';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { isMine, mineWords } from './creatures.js';

// In nearly every chunk, so a sighting says nothing.
const SKIP = new Set(['air', 'cave_air', 'void_air', 'bedrock', 'stone', 'deepslate', 'tuff', 'dirt',
    'grass_block', 'granite', 'diorite', 'andesite', 'netherrack', 'end_stone']);
const AIRISH = new Set(['air', 'cave_air', 'void_air']);
const SEE_THROUGH = new Set(['air', 'cave_air', 'void_air', 'water']);
const TREE = /_leaves$|_log$|_wood$|^mangrove_roots$|^vine$/;
const LIVING = new Set(['passive', 'animal', 'hostile', 'water_creature', 'ambient', 'mob']);
const RESCAN_MS = 10 * 60 * 1000;   // a chunk seen again within 10 minutes is not scanned again
const MAX_CHUNKS = 4000;            // oldest chunks are forgotten past this
const SAVE_EVERY_MS = 60 * 1000;
const SLICE_MS = 20;                // scanning time per 100 ms, so movement and replies stay smooth
const MIN_CAVE = 40;                // underground air blocks in a chunk before it counts as a cave

// Words that name a thing no single block name does.
const ALIASES = {
    village: { kinds: ['bell'], mobs: ['villager'] },
    villages: { kinds: ['bell'], mobs: ['villager'] },
    cave: { kinds: ['cave'] },
    caves: { kinds: ['cave'] },
};

function store(bot) {
    return bot.sightings;
}

export function init(bot, name) {
    const file = `./bots/${name}/sightings.json`;
    const s = { file, chunks: new Map(), queue: [], queued: new Set(), later: new Map(), dirty: false, timer: null, lastSave: Date.now() };
    try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        for (const [k, v] of Object.entries(data.chunks || {})) s.chunks.set(k, v);
        console.log(`Sightings: remembered ${s.chunks.size} chunks.`);
    } catch (err) { /* nothing seen yet */ }
    bot.sightings = s;
    bot.on('chunkColumnLoad', (p) => enqueue(bot, Math.floor(p.x / 16), Math.floor(p.z / 16)));
    bot.on('entitySpawn', (e) => noteEntity(bot, e));
    bot.on('blockUpdate', (o, nw) => noteChange(bot, o, nw));
    s.timer = setInterval(() => work(bot), 100);
    s.timer.unref?.();
    s.creatureTimer = setInterval(() => { try { refreshCreatures(bot); } catch (err) { /* next time */ } }, 2000);
    s.creatureTimer.unref?.();
    return s;
}

// Creatures move and die, so their remembered spots go stale (he was sent to cow spots 20-40 minutes
// old where no cow was left). Every 2 s: where each creature in view is now, and spots near him where
// that kind is no longer to be seen are forgotten.
const CHECK_NEAR = 24; // a remembered spot this close to him is well inside the range creatures show up in
export function refreshCreatures(bot) {
    const s = store(bot);
    const me = bot.entity?.position;
    if (!s || !me) return;
    const now = Date.now();
    // His own creatures (creatures.isMine: ones he led, fed or went to) are not sightings: a search for
    // more of their kind kept finding the cow he had just penned (1 Dec, 12:26).
    const living = Object.values(bot.entities || {}).filter(e => e !== bot.entity && e.position && e.name && LIVING.has(e.type) && !isMine(bot, e));
    for (const e of living) {
        const key = `${Math.floor(e.position.x / 16)},${Math.floor(e.position.z / 16)}`;
        let rec = s.chunks.get(key);
        if (!rec) { rec = { t: 0, k: {} }; s.chunks.set(key, rec); }
        rec.m ??= {};
        const m = rec.m[e.name];
        rec.m[e.name] = [Math.floor(e.position.x), Math.floor(e.position.y), Math.floor(e.position.z), m?.[3] || 1, now];
    }
    if (living.length) s.dirty = true;
    const cx0 = Math.floor(me.x / 16), cz0 = Math.floor(me.z / 16);
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const rec = s.chunks.get(`${cx0 + dx},${cz0 + dz}`);
        if (!rec?.m) continue;
        for (const [name, v] of Object.entries(rec.m)) {
            if (now - (v[4] || 0) < 3000 || Math.hypot(v[0] + 0.5 - me.x, v[2] + 0.5 - me.z) > CHECK_NEAR) continue;
            if (living.some(e => e.name === name && Math.hypot(e.position.x - v[0], e.position.z - v[2]) < 16)) continue;
            delete rec.m[name];
            s.dirty = true;
        }
        if (!Object.keys(rec.m).length) delete rec.m;
    }
}

// How far away creatures show up: the server only sends creatures within its tracking range (48
// blocks for animals on Paper), and they show up as they come into it, so that is where most first
// appear. A search for a creature can't see farther than this.
export function creatureRange(bot) {
    const d = store(bot)?.edge;
    if (!d || d.length < 10) return 48;
    const sorted = [...d].sort((a, b) => a - b);
    return Math.max(24, Math.min(160, Math.round(sorted[Math.floor(sorted.length / 2)])));
}

function enqueue(bot, cx, cz, force = false) {
    const s = store(bot);
    const key = `${cx},${cz}`;
    if (s.queued.has(key)) return;
    const old = s.chunks.get(key);
    if (old && Date.now() - old.t < (force ? 5000 : RESCAN_MS)) {
        if (force) s.later.set(key, old.t + 5000); // changed right after a scan: look again soon
        return;
    }
    s.later.delete(key);
    s.queued.add(key);
    s.queue.push([cx, cz]);
}

// A chunk is scanned again soon when a block changes where it matters: a new kind shows up, or
// the spot remembered for a kind changes (the lava pool he turned to obsidian is not lava any more).
function noteChange(bot, o, nw) {
    const s = store(bot);
    if (!s || !o || !nw || o.name === nw.name || !nw.position) return;
    const p = nw.position;
    const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16);
    const rec = s.chunks.get(`${cx},${cz}`);
    if (!rec || !rec.t) return;
    const ex = rec.k?.[o.name];
    const atExample = ex && ex[0] === p.x && ex[1] === p.y && ex[2] === p.z;
    const newKind = !SKIP.has(nw.name) && !AIRISH.has(nw.name) && !rec.k?.[nw.name];
    if (atExample || newKind) enqueue(bot, cx, cz, true);
}

function work(bot, budgetMs = SLICE_MS) {
    const s = store(bot);
    if (!s) return;
    const start = Date.now();
    for (const [key, due] of s.later) {
        if (due > start) continue;
        const [cx, cz] = key.split(',').map(Number);
        enqueue(bot, cx, cz, true);
    }
    while (s.queue.length && Date.now() - start < budgetMs) {
        const [cx, cz] = s.queue.shift();
        s.queued.delete(`${cx},${cz}`);
        try {
            const rec = scanColumn(bot, cx, cz);
            if (rec) remember(bot, `${cx},${cz}`, rec);
        } catch (err) {
            console.log(`Sightings: could not scan chunk ${cx},${cz}: ${err.message}`);
        }
    }
    if (s.dirty && Date.now() - s.lastSave > SAVE_EVERY_MS) save(bot);
}

// Scan everything waiting now (explore calls this after each leg, so what came into view counts).
export async function catchUp(bot, maxMs = 3000) {
    const end = Date.now() + maxMs;
    while (store(bot)?.queue.length && Date.now() < end) {
        work(bot, 40);
        await new Promise(r => setTimeout(r, 0));
    }
}

function remember(bot, key, rec) {
    const s = store(bot);
    const old = s.chunks.get(key);
    if (old?.m) rec.m = old.m; // creatures seen there before
    s.chunks.delete(key);
    s.chunks.set(key, rec);
    while (s.chunks.size > MAX_CHUNKS) s.chunks.delete(s.chunks.keys().next().value);
    s.dirty = true;
}

export function save(bot) {
    const s = store(bot);
    if (!s) return;
    try {
        mkdirSync(s.file.replace(/\/[^/]+$/, ''), { recursive: true });
        writeFileSync(s.file, JSON.stringify({ v: 1, chunks: Object.fromEntries(s.chunks) }));
        s.dirty = false;
        s.lastSave = Date.now();
    } catch (err) {
        console.log('Sightings: could not save:', err.message);
    }
}

function stateNames(bot) {
    if (!bot._state_names || bot._state_names_reg !== bot.registry) {
        bot._state_names = [];
        bot._state_names_reg = bot.registry;
    }
    return bot._state_names;
}

// One chunk column: kinds of blocks with an example spot, caves, the ground height and the biome.
export function scanColumn(bot, cx, cz) {
    const col = bot.world?.getColumn?.(cx, cz);
    if (!col || !col.sections) return null;
    const reg = bot.registry;
    const names = stateNames(bot);
    const nameOf = (st) => {
        let n = names[st];
        if (n === undefined) n = names[st] = reg.blocksByStateId?.[st]?.name ?? 'unknown';
        return n;
    };
    const minY = col.minY ?? 0;
    const sections = col.sections;
    const stateAt = (x, y, z) => {
        const sec = sections[(y - minY) >> 4];
        return sec ? sec.data.get((((y - minY) & 15) << 8) | (z << 4) | x) : 0;
    };
    const single = (sec) => sec.data.value !== undefined && !sec.data.palette && !sec.data.data;

    // Ground height of each column: the highest block that is not air or part of a tree.
    const top = new Int32Array(256).fill(minY - 1);
    let left = 256;
    for (let si = sections.length - 1; si >= 0 && left > 0; si--) {
        const sec = sections[si];
        if (!sec) continue;
        const baseY = minY + si * 16;
        if (single(sec)) {
            const n = nameOf(sec.data.value);
            if (AIRISH.has(n) || TREE.test(n)) continue;
            for (let i = 0; i < 256; i++) if (top[i] < minY) { top[i] = baseY + 15; left--; }
            continue;
        }
        for (let y = 15; y >= 0 && left > 0; y--) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
            const i = z * 16 + x;
            if (top[i] >= minY) continue;
            const n = nameOf(sec.data.get((y << 8) | (z << 4) | x));
            if (!AIRISH.has(n) && !TREE.test(n)) { top[i] = baseY + y; left--; }
        }
    }
    const open = (x, y, z) => {
        const lava = nameOf(stateAt(x, y, z)) === 'lava';
        for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
            const nx = x + dx, nz = z + dz, ny = y + dy;
            if (nx < 0 || nx > 15 || nz < 0 || nz > 15) continue;
            const n = nameOf(stateAt(nx, ny, nz));
            if (lava ? AIRISH.has(n) : SEE_THROUGH.has(n)) return true;
        }
        return false;
    };

    // Every kind of block, highest first; the first open one found is the example.
    const kinds = new Map();
    let caveN = 0, cave = null;
    for (let si = sections.length - 1; si >= 0; si--) {
        const sec = sections[si];
        if (!sec) continue;
        const baseY = minY + si * 16;
        if (single(sec)) {
            const n = nameOf(sec.data.value);
            if (AIRISH.has(n)) {
                for (let i = 0; i < 256; i++) {
                    const under = Math.max(0, Math.min(16, top[i] - 1 - baseY));
                    if (under > 0) { caveN += under; if (!cave) cave = { x: i % 16, y: baseY + under - 1, z: Math.floor(i / 16) }; }
                }
            } else if (!SKIP.has(n)) {
                let k = kinds.get(n);
                if (!k) kinds.set(n, k = { n: 0, x: 8, y: baseY + 15, z: 8, open: false });
                k.n += 4096;
            }
            continue;
        }
        for (let y = 15; y >= 0; y--) {
            const wy = baseY + y;
            for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
                const n = nameOf(sec.data.get((y << 8) | (z << 4) | x));
                if (AIRISH.has(n)) {
                    if (wy < top[z * 16 + x] - 1) { caveN++; if (!cave) cave = { x, y: wy, z }; }
                    continue;
                }
                if (SKIP.has(n)) continue;
                let k = kinds.get(n);
                if (!k) kinds.set(n, k = { n: 0, x, y: wy, z, open: false });
                k.n++;
                if (!k.open && open(x, wy, z)) { k.open = true; k.x = x; k.y = wy; k.z = z; }
            }
        }
    }
    const ox = cx * 16, oz = cz * 16;
    const rec = { t: Date.now(), g: top[8 * 16 + 8], k: {} };
    for (const [n, k] of kinds) {
        const depth = Math.max(0, top[k.z * 16 + k.x] - k.y);
        rec.k[n] = [ox + k.x, k.y, oz + k.z, k.n, depth, k.open ? 1 : 0];
    }
    if (caveN >= MIN_CAVE && cave)
        rec.k.cave = [ox + cave.x, cave.y, oz + cave.z, caveN, Math.max(0, top[cave.z * 16 + cave.x] - cave.y), 1];
    try {
        const id = bot.world.getBiome(new Vec3(ox + 8, Math.max(minY, rec.g), oz + 8));
        const b = reg.biomes?.[id]?.name;
        if (b) rec.b = b;
    } catch (err) { /* no biome data */ }
    return rec;
}

function noteEntity(bot, e) {
    const s = store(bot);
    if (!s || !e?.position || !e.name || !LIVING.has(e.type) || isMine(bot, e)) return;
    const me = bot.entity?.position;
    if (me) { // how far away it showed up; past 24 blocks that is about the edge of the range
        const d = Math.hypot(e.position.x - me.x, e.position.z - me.z);
        if (d > 24) { s.edge ??= []; s.edge.push(d); if (s.edge.length > 60) s.edge.shift(); }
    }
    const key = `${Math.floor(e.position.x / 16)},${Math.floor(e.position.z / 16)}`;
    let rec = s.chunks.get(key);
    if (!rec) { rec = { t: 0, k: {} }; s.chunks.set(key, rec); } // scanned when its chunk is
    rec.m ??= {};
    const m = rec.m[e.name];
    const p = [Math.floor(e.position.x), Math.floor(e.position.y), Math.floor(e.position.z)];
    rec.m[e.name] = [...p, (m?.[3] || 0) + 1, Date.now()];
    s.dirty = true;
}

// What a name means: block kinds and creatures that match it, and biomes.
function matcher(bot, what) {
    const q = String(what || '').toLowerCase().trim().replace(/\s+/g, '_');
    const alias = ALIASES[q];
    const word = (n) => n === q || n.startsWith(q + '_') || n.endsWith('_' + q) || n.includes('_' + q + '_');
    const biomeNames = new Set(Object.values(bot.registry?.biomes || {}).map(b => b.name));
    const biome = biomeNames.has(q) ? (b) => b === q : [...biomeNames].some(word) ? word : null;
    return {
        q,
        kind: alias ? (n) => (alias.kinds || []).includes(n) : word,
        mob: alias ? (n) => (alias.mobs || []).includes(n) : word,
        biome: alias ? null : biome,
    };
}

// Whether a search for `what` can ever match: an alias ("village", "cave"), or the name, or part of
// the name, of a block, a creature or a biome of the game. biomeDims: the dimensions of the biomes it
// names, when it names only biomes (a nether biome is never seen in the overworld). Live on 19 Dec at
// 11:35:58 !explore("nether_fortress", 200) in the overworld walked him 71 blocks down into a cave,
// looking for a name that no block, creature or biome has.
export function canMatch(bot, what) {
    const m = matcher(bot, what);
    if (!m.q) return { ok: false };
    if (ALIASES[m.q]) return { ok: true };
    const reg = bot.registry || {};
    const thing = [...Object.keys(reg.blocksByName || {}), ...Object.keys(reg.entitiesByName || {})].some(n => m.kind(n) || m.mob(n));
    if (thing) return { ok: true };
    const biomes = Object.values(reg.biomes || {}).filter(b => b?.name && m.biome?.(b.name));
    if (!biomes.length) return { ok: false };
    return { ok: true, biomeDims: [...new Set(biomes.map(b => b.dimension).filter(Boolean))] };
}

// Whether a creature's name is what a search for `what` means (with the same aliases as find).
export function creatureMatches(bot, what, name) {
    return !!name && matcher(bot, what).mob(name);
}

// Every remembered sighting that matches, nearest first.
export function find(bot, what, { since = 0 } = {}) {
    const s = store(bot);
    if (!s) return [];
    const m = matcher(bot, what);
    const me = bot.entity?.position || new Vec3(0, 64, 0);
    const out = [];
    for (const [key, rec] of s.chunks) {
        // since: blocks and biomes of a chunk seen since then; creatures seen themselves since then. A
        // chunk seen again kept its old creature spots, so !explore said "Found cow" for a cow last
        // seen 17 h before (1 Dec, 11:52) and walked to an empty field.
        const chunkSince = !since || (rec.t || 0) >= since;
        if (chunkSince) for (const [n, v] of Object.entries(rec.k || {})) {
            if (!m.kind(n)) continue;
            out.push({ what: n, x: v[0], y: v[1], z: v[2], n: v[3], depth: v[4], open: !!v[5], t: rec.t, key });
        }
        for (const [n, v] of Object.entries(rec.m || {})) {
            if (!m.mob(n) || (since && (v[4] || 0) < since)) continue;
            out.push({ what: n, mob: true, x: v[0], y: v[1], z: v[2], n: v[3], t: v[4], key });
        }
        if (chunkSince && m.biome && rec.b && m.biome(rec.b)) {
            const [cx, cz] = key.split(',').map(Number);
            out.push({ what: rec.b, biome: true, x: cx * 16 + 8, y: rec.g ?? 64, z: cz * 16 + 8, t: rec.t, key });
        }
    }
    for (const o of out) o.dist = Math.round(Math.hypot(o.x + 0.5 - me.x, o.y - me.y, o.z + 0.5 - me.z));
    out.sort((a, b) => a.dist - b.dist);
    return out;
}

function ago(t) {
    if (!t) return '';
    const min = Math.round((Date.now() - t) / 60000);
    return min < 1 ? 'just now' : min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

export function describeOne(o) {
    const where = `(${o.x}, ${o.y}, ${o.z}), ${o.dist} blocks away`;
    if (o.biome) return `${o.what} biome around ${where}`;
    if (o.mob) return `${o.what} at ${where}, seen ${o.n} time${o.n === 1 ? '' : 's'}, last ${ago(o.t)}`;
    const depth = o.depth <= 1 ? 'at the ground surface' : `${o.depth} blocks below the ground`;
    return `${o.what} at ${where}: ${o.n} in that chunk, ${o.open ? 'open to air or water' : 'enclosed (no open side)'}, ${depth}, seen ${ago(o.t)}`;
}

// The answer to "where have I seen X?", for the AI.
export function describeFind(bot, what, max = 6) {
    const s = store(bot);
    if (!s) return 'Nothing is remembered yet.';
    const list = find(bot, what);
    const mine = mineNote(bot, what);
    // Blocks in nearly every chunk are not kept: say so, not "none seen". Live on 1 Dec at 13:21 it
    // said "You have not seen any grass_block" with him standing on grass, looking for where the land
    // went on past a lake.
    const name = String(what).toLowerCase().trim().replace(/ +/g, '_');
    const untracked = SKIP.has(name) ? name : SKIP.has(name.replace(/s$/, '')) ? name.replace(/s$/, '') : null;
    if (!list.length && untracked)
        return `${untracked} is not kept in the memory of places: it is in nearly every chunk, so where it was seen would say nothing. This does not mean you have not seen any. !scan shows the blocks in a box around you.` + mine;
    if (!list.length)
        return `You have not seen any ${what} in the ${s.chunks.size} chunks you remember (everything that loaded around you since you started remembering).` + mine;
    // Several chunks of one lake or forest are one place: keep the nearest per 3x3-chunk area.
    const seen = new Set(), picked = [];
    for (const o of list) {
        const [cx, cz] = o.key.split(',').map(Number);
        const area = `${o.what}|${Math.floor(cx / 3)},${Math.floor(cz / 3)}`;
        if (seen.has(area)) continue;
        seen.add(area);
        picked.push(o);
        if (picked.length >= max) break;
    }
    const kinds = [...new Set(list.map(o => o.what))];
    const oldMobs = picked.some(o => o.mob && Date.now() - (o.t || 0) > 20 * 60000);
    return `${what}: seen in ${list.length} chunk${list.length === 1 ? '' : 's'}`
        + (kinds.length > 1 || kinds[0] !== String(what).toLowerCase() ? ` (as ${kinds.slice(0, 8).join(', ')})` : '')
        + `. Nearest places first:\n` + picked.map(o => '- ' + describeOne(o)).join('\n')
        + (oldMobs ? '\nCreatures wander off: a creature seen more than 20 minutes ago is often not there any more, and !explore finds where they are now.' : '')
        + mine;
}

// His own creatures of that kind are not sightings (creatures.isMine): say where the ones in view are.
function mineNote(bot, what) {
    const me = bot.entity?.position;
    const own = Object.values(bot.entities || {}).filter(e => e !== bot.entity && e.position && creatureMatches(bot, what, e.name) && isMine(bot, e));
    if (!own.length || !me) return '';
    own.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
    return `\nNot counted as sightings: ${own.slice(0, 4).map(e => `${mineWords(bot, e)}, ${Math.round(e.position.distanceTo(me))} blocks away at (${Math.floor(e.position.x)}, ${Math.floor(e.position.y)}, ${Math.floor(e.position.z)})`).join('; ')}${own.length > 4 ? ` and ${own.length - 4} more` : ''}.`;
}

// Chunks never seen, around a spot, for choosing where to explore.
export function unseenAround(bot, x, z, radiusChunks = 4) {
    const s = store(bot);
    const cx0 = Math.floor(x / 16), cz0 = Math.floor(z / 16);
    let n = 0;
    for (let dx = -radiusChunks; dx <= radiusChunks; dx++) for (let dz = -radiusChunks; dz <= radiusChunks; dz++) {
        const rec = s?.chunks.get(`${cx0 + dx},${cz0 + dz}`);
        if (!rec || !rec.t) n++;
    }
    return n;
}

export function rememberedCount(bot) {
    return store(bot)?.chunks.size || 0;
}
