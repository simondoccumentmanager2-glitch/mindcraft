// Look before writing code for an area. Live on 1 Dec at 11:42:56 his !newAction said "Harvest the
// wheat field at x-644..-638, z-779..-773", a box from his memory notes. The field is
// x-646..-638, z-781..-773, so the code missed the ripe rows at z-781/-780 and a side column, and
// Simon said "i think you messed up the code there bud". He used the right box only after he read
// the ground map at 11:46. So before the code is written, each box a task names is read from the
// world: what is in it now, and which of those things go on past its edges and how far. The code
// writer gets that with the task (Coder._generateCode).
import { Vec3 } from 'vec3';

const MARGIN = 6;      // how far past a box to look for what goes on past it
const MAX_SIDE = 64;   // bigger boxes are not read (too slow, and rarely a typo)
const MAX_BOXES = 3;
// The ground and what grows on it everywhere: that it goes on past a box says nothing.
const GROUND = new Set(('grass_block dirt coarse_dirt rooted_dirt podzol mycelium mud stone deepslate andesite diorite '
    + 'granite tuff calcite sand red_sand sandstone red_sandstone gravel clay water lava snow snow_block powder_snow ice '
    + 'packed_ice blue_ice bedrock netherrack end_stone moss_block deep').split(' '));
// What the top of a column is not: air, and small plants a crop or a build would never be.
const SEE_THROUGH = /^(air|cave_air|void_air|light|short_grass|tall_grass|grass|fern|large_fern|dead_bush|seagrass|tall_seagrass|torch|wall_torch|.*_flower|dandelion|poppy|blue_orchid|allium|azure_bluet|.*_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|vine)$/;
// Crops: the age at which they are ripe.
const RIPE_AGE = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, nether_wart: 3, torchflower_crop: 2 };

const n = (v) => Number(v);
function box(x1, x2, z1, z2, y = null) {
    const b = { x1: Math.min(n(x1), n(x2)), x2: Math.max(n(x1), n(x2)), z1: Math.min(n(z1), n(z2)), z2: Math.max(n(z1), n(z2)) };
    if (y !== null && y !== undefined && !isNaN(n(y))) b.y = n(y);
    return b;
}

// The boxes a task names: "x-644..-638, z-779..-773" (with or without a y between), corners
// "(-644,64,-779) to (-638,64,-773)", or skill settings "x1=-644 z1=-779 x2=-638 z2=-773".
export function boxesIn(text) {
    const t = String(text || '');
    const out = [];
    const range = String.raw`(-?\d+)\s*(?:\.\.|to|–|—)\s*(-?\d+)`;
    const xz = new RegExp(String.raw`\bx\s*[:=]?\s*${range}[\s,;]*(?:y\s*[:=]?\s*(-?\d+)(?:\s*(?:\.\.|to)\s*-?\d+)?[\s,;]*)?(?:and\s+)?z\s*[:=]?\s*${range}`, 'gi');
    for (const m of t.matchAll(xz)) out.push(box(m[1], m[2], m[4], m[5], m[3]));
    const corner = String.raw`\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)`;
    for (const m of t.matchAll(new RegExp(`${corner}\\s*(?:to|and|-|–|—|\\.\\.)\\s*${corner}`, 'gi')))
        out.push(box(m[1], m[4], m[3], m[6], m[2]));
    const set = (k) => (new RegExp(String.raw`\b${k}\s*=\s*(-?\d+)`).exec(t) || [])[1];
    if (set('x1') !== undefined && set('z1') !== undefined && set('x2') !== undefined && set('z2') !== undefined)
        out.push(box(set('x1'), set('x2'), set('z1'), set('z2'), set('y1') ?? null));
    // The same box twice counts once.
    const seen = new Set();
    return out.filter(b => {
        const k = `${b.x1},${b.x2},${b.z1},${b.z2}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return b.x2 - b.x1 < MAX_SIDE && b.z2 - b.z1 < MAX_SIDE;
    }).slice(0, MAX_BOXES);
}

// The top block of a column, looking down from top to bottom: { name, y, ripe } or null if not loaded.
function topAt(bot, x, z, top, bottom) {
    for (let y = top; y >= bottom; y--) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b) return null;
        if (SEE_THROUGH.test(b.name)) continue;
        const age = RIPE_AGE[b.name] !== undefined ? b.getProperties?.()?.age : undefined;
        return { name: b.name, y, ...(age !== undefined ? { ripe: Number(age) >= RIPE_AGE[b.name] } : {}) };
    }
    return { name: 'deep', y: bottom - 1 };
}

const span = (a, b, axis) => (a === b ? `${axis}${a}` : `${axis}${a}..${b}`);
const where = (b) => `${span(b.x1, b.x2, 'x')}, ${span(b.z1, b.z2, 'z')}`;

// What is in a box now, and what of it goes on past the box: lines of text, or null when the
// box isn't loaded. yHint: the height the task names, else his own.
export function readArea(bot, b, yHint = null) {
    const feet = Math.floor(bot?.entity?.position?.y ?? 64);
    const y0 = yHint ?? b.y ?? feet;
    const top = y0 + 6, bottom = y0 - 10;
    const rx1 = b.x1 - MARGIN, rx2 = b.x2 + MARGIN, rz1 = b.z1 - MARGIN, rz2 = b.z2 + MARGIN;
    const cells = new Map(); // "x,z" -> top
    let inBox = 0, read = 0;
    for (let x = rx1; x <= rx2; x++) for (let z = rz1; z <= rz2; z++) {
        const inside = x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2;
        if (inside) inBox++;
        const t = topAt(bot, x, z, top, bottom);
        if (!t) continue;
        if (inside) read++;
        cells.set(`${x},${z}`, t);
    }
    if (!inBox || read < inBox / 2) return null; // not loaded: nothing to say
    const isIn = (x, z) => x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2;
    // In the box: each kind of top block that isn't ground, with its count, height and ripe count.
    const kinds = new Map();
    for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) {
        const t = cells.get(`${x},${z}`);
        if (!t || GROUND.has(t.name)) continue;
        const k = kinds.get(t.name) || { name: t.name, n: 0, ripe: 0, ys: {} };
        k.n++;
        if (t.ripe) k.ripe++;
        k.ys[t.y] = (k.ys[t.y] || 0) + 1;
        kinds.set(t.name, k);
    }
    const lines = [];
    const census = [...kinds.values()].sort((a, c) => c.n - a.n);
    const yOf = (k) => Object.entries(k.ys).sort((a, c) => c[1] - a[1])[0][0];
    const ripeText = (k, count = k.n) => RIPE_AGE[k.name] !== undefined ? `, ${k.ripe} of ${count} ripe` : '';
    for (const k of census) {
        if (k.n < 2) continue;
        // The patch of it that touches the box (side by side, at about the same height), past the box too.
        const ky = Number(yOf(k));
        const same = (x, z) => { const t = cells.get(`${x},${z}`); return t && t.name === k.name && Math.abs(t.y - ky) <= 1; };
        const seen = new Set(), queue = [];
        for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) if (same(x, z)) { seen.add(`${x},${z}`); queue.push([x, z]); }
        let ex1 = Infinity, ex2 = -Infinity, ez1 = Infinity, ez2 = -Infinity, outside = 0, total = 0, ripeAll = 0;
        while (queue.length) {
            const [x, z] = queue.pop();
            total++;
            if (!isIn(x, z)) outside++;
            if (cells.get(`${x},${z}`).ripe) ripeAll++;
            ex1 = Math.min(ex1, x); ex2 = Math.max(ex2, x); ez1 = Math.min(ez1, z); ez2 = Math.max(ez2, z);
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const nx = x + dx, nz = z + dz, key = `${nx},${nz}`;
                if (nx < rx1 || nx > rx2 || nz < rz1 || nz > rz2 || seen.has(key) || !same(nx, nz)) continue;
                seen.add(key);
                queue.push([nx, nz]);
            }
        }
        if (outside >= 2) {
            const atEdge = ex1 === rx1 || ex2 === rx2 || ez1 === rz1 || ez2 === rz2;
            lines.push(`- ${k.name} (top at y${ky}): ${k.n} in that box${ripeText(k)}, but it goes on past it: ${where({ x1: ex1, x2: ex2, z1: ez1, z2: ez2 })}${atEdge ? ' or further' : ''} has ${total}${RIPE_AGE[k.name] !== undefined ? ` (${ripeAll} ripe)` : ''}, ${outside} of them outside the box.`);
        }
    }
    const inside = census.length
        ? census.slice(0, 6).map(k => `${k.name} ${k.n} (y${yOf(k)}${ripeText(k)})`).join(', ')
        : 'nothing but ground';
    return { past: lines, inside };
}

// The note for the code writer, or '' when the task names no box or none is loaded.
export function areaCheckText(bot, task) {
    if (!bot?.blockAt) return '';
    const boxes = boxesIn(task);
    if (!boxes.length) return '';
    const yHint = (/\b(?:at\s+)?y\s*=?\s*(-?\d{1,3})\b/i.exec(String(task)) || [])[1];
    const parts = [];
    let past = false;
    for (const b of boxes) {
        const r = readArea(bot, b, yHint !== undefined ? Number(yHint) : null);
        if (!r) continue;
        past ||= r.past.length > 0;
        parts.push(`The task names ${where(b)}. In it now: ${r.inside}.` + (r.past.length ? '\n' + r.past.join('\n') : ' Nothing in it goes on past its edges.'));
    }
    if (!parts.length) return '';
    return 'AREA CHECK (the world read just now, before you write the code):\n' + parts.join('\n')
        + (past ? '\nThe coordinates in a task, or in the notes it came from, can be off: if the job is about all of it, work on all of it, and check all of it at the end.' : '');
}
