// Skills Yosi starts with, taken from jobs he kept rewriting from scratch in the Railway logs of
// 2026-11-29 (wall scans, placing a row and checking it, the cobble pillar that let him reach the
// roof). Each `code` is the body of `async function (bot, args)`, with skills, world, Vec3, log
// and learned available, the same as code he writes himself.

export const starterSkills = [
    {
        name: 'inspectArea',
        description: 'Look at a box of blocks without changing anything and print a compact map, one line per y level and row, with a legend. Use it to check what is really built before or after placing.',
        params: [
            { name: 'x1', type: 'number', description: 'first corner x' },
            { name: 'y1', type: 'number', description: 'first corner y' },
            { name: 'z1', type: 'number', description: 'first corner z' },
            { name: 'x2', type: 'number', description: 'opposite corner x' },
            { name: 'y2', type: 'number', description: 'opposite corner y' },
            { name: 'z2', type: 'number', description: 'opposite corner z' },
        ],
        code: `
const [xa, xb] = [Math.min(args.x1, args.x2), Math.max(args.x1, args.x2)];
const [ya, yb] = [Math.min(args.y1, args.y2), Math.max(args.y1, args.y2)];
const [za, zb] = [Math.min(args.z1, args.z2), Math.max(args.z1, args.z2)];
const volume = (xb - xa + 1) * (yb - ya + 1) * (zb - za + 1);
if (volume > 600) {
    log(bot, 'Area is ' + volume + ' blocks; inspect at most 600 at a time.');
    return { error: 'too big' };
}
await skills.wait(bot, 1); // lets the last chunk updates land before reading
const legend = {};
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const code = (b) => {
    if (!b) return '?';
    if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') return '.';
    for (const k of Object.keys(legend)) if (legend[k] === b.name) return k;
    const k = letters[Object.keys(legend).length] || '#';
    legend[k] = b.name;
    return k;
};
// Rows run along whichever of x or z is longer, so walls print as one line each.
const alongX = (xb - xa) >= (zb - za);
const grid = {};
const lines = [];
for (let y = yb; y >= ya; y--) {
    if (alongX) {
        for (let z = za; z <= zb; z++) {
            let row = '';
            for (let x = xa; x <= xb; x++) {
                const c = code(bot.blockAt(new Vec3(x, y, z)));
                row += c;
                grid[x + ',' + y + ',' + z] = c === '.' ? 'air' : (legend[c] || 'unknown');
            }
            lines.push('y' + y + ' z' + z + ' x' + xa + '..' + xb + ': ' + row);
        }
    } else {
        for (let x = xa; x <= xb; x++) {
            let row = '';
            for (let z = za; z <= zb; z++) {
                const c = code(bot.blockAt(new Vec3(x, y, z)));
                row += c;
                grid[x + ',' + y + ',' + z] = c === '.' ? 'air' : (legend[c] || 'unknown');
            }
            lines.push('y' + y + ' x' + x + ' z' + za + '..' + zb + ': ' + row);
        }
    }
}
log(bot, lines.join('\\n'));
log(bot, 'Legend: .=air ' + Object.keys(legend).map(k => k + '=' + legend[k]).join(' '));
return { blocks: grid, legend };
`,
    },
    {
        name: 'placeRow',
        description: 'Place one block type on every spot in a line or box, bottom layer first, then check each spot with bot.blockAt so the report is the truth. Skips spots that already have the block. Reports placed, already there, blocked and failed spots.',
        params: [
            { name: 'block', type: 'string', description: 'block to place, e.g. oak_planks' },
            { name: 'x1', type: 'number', description: 'start x' },
            { name: 'y1', type: 'number', description: 'start y' },
            { name: 'z1', type: 'number', description: 'start z' },
            { name: 'x2', type: 'number', description: 'end x' },
            { name: 'y2', type: 'number', description: 'end y' },
            { name: 'z2', type: 'number', description: 'end z' },
        ],
        code: `
const [xa, xb] = [Math.min(args.x1, args.x2), Math.max(args.x1, args.x2)];
const [ya, yb] = [Math.min(args.y1, args.y2), Math.max(args.y1, args.y2)];
const [za, zb] = [Math.min(args.z1, args.z2), Math.max(args.z1, args.z2)];
const count = () => bot.inventory.items().filter(i => i.name === args.block).reduce((s, i) => s + i.count, 0);
const isEmpty = (b) => !b || ['air', 'cave_air', 'void_air', 'water', 'short_grass', 'tall_grass', 'snow'].includes(b.name);
const placed = [], already = [], blocked = [], failed = [];
let ranOut = false;
for (let y = ya; y <= yb && !ranOut; y++) {
    for (let x = xa; x <= xb && !ranOut; x++) {
        for (let z = za; z <= zb && !ranOut; z++) {
            const spot = x + ',' + y + ',' + z;
            const before = bot.blockAt(new Vec3(x, y, z));
            if (before && before.name === args.block) { already.push(spot); continue; }
            if (!isEmpty(before)) { blocked.push(spot + '(' + before.name + ')'); continue; }
            if (count() === 0) { ranOut = true; failed.push(spot + '(none left)'); break; }
            let ok = false;
            for (let attempt = 0; attempt < 2 && !ok; attempt++) {
                await skills.placeBlock(bot, args.block, x, y, z);
                await skills.wait(bot, 150);
                const after = bot.blockAt(new Vec3(x, y, z));
                ok = !!after && after.name === args.block;
            }
            if (ok) placed.push(spot);
            else failed.push(spot);
        }
    }
}
const short = (a) => a.length > 8 ? a.slice(0, 8).join(' ') + ' +' + (a.length - 8) + ' more' : a.join(' ');
log(bot, 'placeRow ' + args.block + ': placed ' + placed.length + ', already there ' + already.length +
    ', blocked ' + blocked.length + (blocked.length ? ' [' + short(blocked) + ']' : '') +
    ', failed ' + failed.length + (failed.length ? ' [' + short(failed) + ']' : '') +
    ', ' + count() + ' ' + args.block + ' left' + (ranOut ? ' (ran out)' : ''));
return { placed, already, blocked, failed };
`,
    },
    {
        name: 'pillarUp',
        description: 'Jump and place a block under your feet, repeated to rise straight up by height blocks (use height=1 for one block), to reach high spots like a roof. Stand where the pillar should go first. Break the pillar afterwards if you do not want it.',
        params: [
            { name: 'block', type: 'string', description: 'block to stand on, e.g. cobblestone', default: 'cobblestone' },
            { name: 'height', type: 'number', description: 'how many blocks to rise, 1 to 10' },
        ],
        code: `
const height = Math.max(1, Math.min(10, Math.floor(args.height)));
const item = bot.inventory.items().find(i => i.name === args.block);
if (!item) { log(bot, 'pillarUp: no ' + args.block + ' in inventory.'); return { risen: 0, ok: false }; }
await bot.equip(item, 'hand');
const startY = Math.floor(bot.entity.position.y + 0.01);
for (let i = 0; i < height + 2 && Math.floor(bot.entity.position.y + 0.01) < startY + height; i++) {
    const base = Math.floor(bot.entity.position.y + 0.01);
    const ref = bot.blockAt(new Vec3(Math.floor(bot.entity.position.x), base - 1, Math.floor(bot.entity.position.z)));
    if (!ref || ref.boundingBox !== 'block') { log(bot, 'pillarUp: nothing solid under me at y' + (base - 1)); break; }
    await bot.lookAt(ref.position.offset(0.5, 1, 0.5), true);
    bot.setControlState('jump', true);
    for (let k = 0; k < 20 && bot.entity.position.y < base + 1.0; k++) await skills.wait(bot, 30);
    try {
        await bot.placeBlock(ref, new Vec3(0, 1, 0));
    } catch (e) {
        log(bot, 'pillarUp place error: ' + e.message);
    }
    bot.setControlState('jump', false);
    await skills.wait(bot, 250);
}
bot.setControlState('jump', false);
const risen = Math.floor(bot.entity.position.y + 0.01) - startY;
log(bot, 'pillarUp: rose ' + risen + ' of ' + height + ', feet now at y' + Math.floor(bot.entity.position.y + 0.01));
return { risen, ok: risen >= height };
`,
    },
    {
        name: 'breakArea',
        description: 'Break exactly the blocks inside a box and nothing else, top layer first, then check each spot is clear. Use it whenever someone asks you to remove or break specific blocks (a path, a pillar, scaffolding). Set only to one block name to break just that type, or any.',
        params: [
            { name: 'x1', type: 'number', description: 'first corner x' },
            { name: 'y1', type: 'number', description: 'first corner y' },
            { name: 'z1', type: 'number', description: 'first corner z' },
            { name: 'x2', type: 'number', description: 'opposite corner x' },
            { name: 'y2', type: 'number', description: 'opposite corner y' },
            { name: 'z2', type: 'number', description: 'opposite corner z' },
            { name: 'only', type: 'string', description: 'block name to break, e.g. cobblestone, or any', default: 'any' },
        ],
        code: `
const [xa, xb] = [Math.min(args.x1, args.x2), Math.max(args.x1, args.x2)];
const [ya, yb] = [Math.min(args.y1, args.y2), Math.max(args.y1, args.y2)];
const [za, zb] = [Math.min(args.z1, args.z2), Math.max(args.z1, args.z2)];
const volume = (xb - xa + 1) * (yb - ya + 1) * (zb - za + 1);
if (volume > 64) {
    log(bot, 'breakArea: box is ' + volume + ' blocks; break at most 64 at a time so nothing else gets hit.');
    return { error: 'too big' };
}
const skip = ['air', 'cave_air', 'void_air', 'water', 'lava', 'bedrock'];
const broken = [], failed = [], left = [];
for (let y = yb; y >= ya; y--) {
    for (let x = xa; x <= xb; x++) {
        for (let z = za; z <= zb; z++) {
            const b = bot.blockAt(new Vec3(x, y, z));
            if (!b || skip.includes(b.name)) continue;
            if (args.only && args.only !== 'any' && b.name !== args.only) { left.push(x + ',' + y + ',' + z + '(' + b.name + ')'); continue; }
            const name = b.name;
            await skills.breakBlockAt(bot, x, y, z);
            const after = bot.blockAt(new Vec3(x, y, z));
            if (after && after.name === name) failed.push(x + ',' + y + ',' + z + '(' + name + ')');
            else broken.push(x + ',' + y + ',' + z);
        }
    }
}
await skills.pickupNearbyItems(bot);
const short = (a) => a.length > 8 ? a.slice(0, 8).join(' ') + ' +' + (a.length - 8) + ' more' : a.join(' ');
log(bot, 'breakArea: broke ' + broken.length + ', failed ' + failed.length + (failed.length ? ' [' + short(failed) + ']' : '') +
    (left.length ? ', left alone ' + left.length + ' other blocks' : ''));
return { broken, failed };
`,
    },
    {
        name: 'placeAt',
        description: 'Place one block at exact x, y, z coordinates, walking to a spot in reach, then check the block is really there. Use this, not !placeHere, whenever a position is given (!placeHere only places where you stand).',
        params: [
            { name: 'block', type: 'string', description: 'block to place, e.g. dirt' },
            { name: 'x', type: 'number', description: 'x' },
            { name: 'y', type: 'number', description: 'y' },
            { name: 'z', type: 'number', description: 'z' },
        ],
        code: `
const r = await learned.placeRow(bot, { block: args.block, x1: args.x, y1: args.y, z1: args.z, x2: args.x, y2: args.y, z2: args.z });
const b = bot.blockAt(new Vec3(args.x, args.y, args.z));
const ok = !!b && b.name === args.block;
log(bot, 'placeAt: ' + args.x + ',' + args.y + ',' + args.z + ' is now ' + (b ? b.name : 'unknown') + (ok ? ' (done)' : ' (NOT placed)'));
return { ok, failed: ok ? [] : r.failed.concat(r.blocked) };
`,
    },
    {
        name: 'farmArea',
        description: 'Till the ground and plant seeds on every grass or dirt block in a rectangle, all in one go, then count what got planted. A hoe tills grass directly, so never collect dirt for a farm. Put the farm where the player asked, next to water if possible.',
        params: [
            { name: 'x1', type: 'number', description: 'first corner x' },
            { name: 'z1', type: 'number', description: 'first corner z' },
            { name: 'x2', type: 'number', description: 'opposite corner x' },
            { name: 'z2', type: 'number', description: 'opposite corner z' },
            { name: 'seed', type: 'string', description: 'seed item, e.g. wheat_seeds', default: 'wheat_seeds' },
            { name: 'y', type: 'number', description: 'height of the soil or of where you stand on it, either works; leave out to find the ground near you', default: -999 },
        ],
        code: `
const [xa, xb] = [Math.min(args.x1, args.x2), Math.max(args.x1, args.x2)];
const [za, zb] = [Math.min(args.z1, args.z2), Math.max(args.z1, args.z2)];
if ((xb - xa + 1) * (zb - za + 1) > 100) { log(bot, 'farmArea: at most 100 blocks (10x10) at a time.'); return { error: 'too big' }; }
const hoe = bot.inventory.items().find(i => i.name.endsWith('_hoe'));
if (!hoe) { log(bot, 'farmArea: I need a hoe first.'); return { error: 'no hoe' }; }
const seeds = () => bot.inventory.items().filter(i => i.name === args.seed).reduce((s, i) => s + i.count, 0);
const baseY = Math.floor(bot.entity.position.y);
if (seeds() === 0) log(bot, 'farmArea: I have no ' + args.seed + ', so I will only till. Get seeds (break grass) and run it again to plant.');
const planted = [], tilledOnly = [], failed = [];
for (let x = xa; x <= xb; x++) {
    for (let z = za; z <= zb; z++) {
        // the ground here: the top grass, dirt or farmland block near my height
        let y = null;
        if (args.y !== -999) {
            // y may be the ground itself or the level you stand on (one above it)
            for (const yy of [args.y, args.y - 1]) {
                const b = bot.blockAt(new Vec3(x, yy, z));
                if (b && ['grass_block', 'dirt', 'farmland'].includes(b.name)) { y = yy; break; }
            }
        } else for (let yy = baseY + 3; yy >= baseY - 6; yy--) {
            const b = bot.blockAt(new Vec3(x, yy, z));
            if (b && ['grass_block', 'dirt', 'farmland'].includes(b.name)) { y = yy; break; }
            if (b && b.boundingBox === 'block') break;
        }
        if (y === null) { failed.push(x + ',' + z + '(no ground)'); continue; }
        const plant = seeds() > 0 ? args.seed : null;
        await skills.tillAndSow(bot, x, y, z, plant);
        const ground = bot.blockAt(new Vec3(x, y, z));
        const above = bot.blockAt(new Vec3(x, y + 1, z));
        if (ground && ground.name === 'farmland' && above && above.name !== 'air') planted.push(x + ',' + z);
        else if (ground && ground.name === 'farmland') tilledOnly.push(x + ',' + z);
        else failed.push(x + ',' + z + '(' + (ground ? ground.name : '?') + '/' + (above ? above.name : '?') + ')');
    }
}
const short = (a) => a.length > 8 ? a.slice(0, 8).join(' ') + ' +' + (a.length - 8) + ' more' : a.join(' ');
log(bot, 'farmArea: planted ' + planted.length + ', tilled but no seed ' + tilledOnly.length + ', failed ' + failed.length + (failed.length ? ' [' + short(failed) + ']' : '') + ', ' + seeds() + ' ' + args.seed + ' left');
if (tilledOnly.length) log(bot, 'Out of ' + args.seed + ': get more (break grass for wheat seeds) and run farmArea again on the same area to plant the rest.');
return { planted, tilledOnly, failed };
`,
    },
];
