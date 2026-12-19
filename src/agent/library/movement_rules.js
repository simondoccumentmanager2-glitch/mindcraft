import pf from 'mineflayer-pathfinder';
import { protectedAreaAt } from './protected_areas.js';

// Rules every path follows, wherever it is planned: don't dig or build inside protected areas
// (his cottage), don't dig up farmland or crops, and keep off farmland, because standing or
// jumping on it turns it back to dirt (Yosi trampled his own planted rows on 2026-11-30).
const FARM = new Set(['farmland', 'wheat', 'carrots', 'potatoes', 'beetroots', 'melon_stem', 'pumpkin_stem',
    'attached_melon_stem', 'attached_pumpkin_stem', 'sweet_berry_bush']);
// Things people place and use: a path never digs out the block holding one up (a collect run dug
// a 12-deep shaft straight down under his enchanting table on 2026-11-30).
const PLACED = /^(enchanting_table|crafting_table|furnace|blast_furnace|smoker|chest|trapped_chest|barrel|anvil|chipped_anvil|damaged_anvil|brewing_stand|lectern|bookshelf|chiseled_bookshelf|jukebox|note_block|loom|cartography_table|fletching_table|smithing_table|grindstone|stonecutter|composter|beacon|ender_chest|respawn_anchor|lodestone|bell|campfire|soul_campfire|cauldron|.*_bed|.*_shulker_box|shulker_box|.*_banner|.*_sign|.*_hanging_sign|flower_pot|potted_.*|armor_stand|decorated_pot|crafter)$/;
const FORBIDDEN = 100;    // the pathfinder never breaks or places where the cost is 100 or more
const KEEP_OFF_FARM = 10; // walking on farmland still possible when there is no other way
// A jump or a fall that lands on farmland turns it to dirt; walking onto it doesn't. Such a landing
// costs as much as 5 steps on farmland, so a path walks round a water hole in a field instead of
// jumping it: on 1 Dec three farmland blocks beside the hole at (-642,63,-777) turned to dirt
// during a harvest, and parkour jumps had cost no more than a step (they missed KEEP_OFF_FARM).
const TRAMPLE = 50;
const OWN_BLOCK = 40;      // digging through a block he put there: the last choice short of forbidden
// Each block swum costs this much more than a block walked: swimming is about half as fast as walking,
// and a walk through a lake ended in water about 12 times an hour on 30 Nov and 1 Dec (getOut after
// each). So a walk goes around a pond when that is up to about three times as long as the swim.
const SWIM = 2;
const UNDER_WATER = 4;    // per block of a path with water over it, so a path through deep water is the last choice
const WATERY = new Set(['water', 'bubble_column', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);

// A tool with its last uses (10%, at least 3) left: a walk never digs with it.
export function nearlyBroken(item) {
    if (!item?.maxDurability) return false;
    const left = item.maxDurability - (item.durabilityUsed || 0);
    return left <= Math.max(3, Math.ceil(item.maxDurability * 0.1));
}

function enchanted(item) {
    try { return Array.isArray(item?.enchants) && item.enchants.length > 0; } catch { return false; }
}

// What to dig with on a walk (the pathfinder's bestHarvestTool, used for its dig costs too): the
// fastest plain tool that gets the block, or the bare hand when that is as quick; an enchanted tool
// only when no plain one gets the block; never a tool's last uses. With nothing fitting, something
// that is not a tool goes in the hand, so the dig does not wear the tool held. (Walks through hills
// wore out his enchanted diamond pickaxe and his iron one within 3 minutes, 2026-11-30.)
export function pathDigTool(bot, block) {
    if (!block) return null;
    const items = bot.inventory.items();
    const time = (it) => block.digTime(it ? it.type : null, false, false, false, [], bot.entity.effects);
    const notTool = items.find(it => !it.maxDurability) ?? null;
    const usable = items.filter(it => it.maxDurability && !nearlyBroken(it) && block.canHarvest(it.type));
    const fastest = (list, best = null, bestTime = Infinity) => {
        for (const it of list) {
            const t = time(it);
            if (t < bestTime) { best = it; bestTime = t; }
        }
        return [best, bestTime];
    };
    const [plain, plainTime] = fastest(usable.filter(it => !enchanted(it)));
    if (block.canHarvest(null) && time(null) <= plainTime) return notTool;
    if (plain) return plain;
    const [ench] = fastest(usable.filter(enchanted));
    return ench ?? notTool;
}

// breakCrops: for choosing what to harvest only. Paths still never break crops or farmland.
// Blocks a walk that may build places (to climb or bridge out of a closed-in spot), junk first. The
// pathfinder's own list is only dirt and cobblestone: live on 19 Dec by the portal in the nether a
// walk said "no way there, even digging and placing blocks" six times in 50 s with 133 netherrack in
// his pack, while his own pillar of it got him out. No falling blocks (sand, gravel).
const SCAFFOLD = ['cracked_polished_blackstone_bricks', 'polished_blackstone_bricks', 'cobblestone', 'dirt', 'netherrack',
    'cobbled_deepslate', 'blackstone', 'andesite', 'diorite', 'granite', 'tuff', 'stone', 'deepslate', 'basalt', 'soul_soil', 'end_stone', 'calcite'];

export function safeMovements(bot, { breakCrops = false } = {}) {
    const m = new pf.Movements(bot);
    try {
        const ids = SCAFFOLD.map(n => bot.registry?.itemsByName?.[n]?.id).filter(id => id != null);
        if (ids.length) m.scafoldingBlocks = ids;
    } catch { /* the pathfinder's own list stays */ }
    m.canOpenDoors = true; // walk in through doors instead of digging through walls
    m.liquidCost = SWIM;
    m.exclusionAreasBreak.push((b) => (b && ((!breakCrops && FARM.has(b.name)) || protectedAreaAt(b.position))) ? FORBIDDEN : 0);
    m.exclusionAreasBreak.push((b) => {
        if (!b || !b.position) return 0;
        const above = bot.blockAt(b.position.offset(0, 1, 0));
        return above && PLACED.test(above.name) ? FORBIDDEN : 0;
    });
    // Blocks that appeared around him during his own earlier actions (what he built) cost more to
    // dig through, so a path or a climb out goes another way when there is one. Live on 1 Dec at
    // 13:58 getOut broke a plank of the well ring he had just built.
    m.exclusionAreasBreak.push((b) => (b?.position
        && bot.placed_by_me?.get(`${b.position.x},${b.position.y},${b.position.z}`) === b.name) ? OWN_BLOCK : 0);
    m.exclusionAreasPlace.push((b) => {
        if (!b || !b.position) return 0;
        if (protectedAreaAt(b.position) || FARM.has(b.name)) return FORBIDDEN;
        // No scaffold bridges over a field: they cover crops and dodge the keep-off rule below.
        // mineflayer-pathfinder's forward move passes the block ABOVE the spot it fills, so look
        // a few blocks down, through air.
        for (const dy of [-1, -2, -3, -4]) {
            const below = bot.blockAt(b.position.offset(0, dy, 0));
            if (below && FARM.has(below.name)) return FORBIDDEN;
            if (below && below.name !== 'air' && below.name !== 'cave_air') break;
        }
        return 0;
    });
    // Walking over items picks them up, so paths go around what he dropped on purpose in the last
    // 5 minutes (15:29: unstuck walked him back onto 14 dirt he had just discarded).
    m.exclusionAreasStep.push((b) => {
        const piles = bot.discard_piles;
        if (!piles?.length || !b?.position) return 0;
        const now = Date.now(), dim = bot.game?.dimension;
        for (const p of piles)
            if (now - (p.t || 0) < 5 * 60000 && (!p.dim || !dim || p.dim === dim) && Math.abs(p.x - (b.position.x + 0.5)) < 1.5
                && Math.abs(p.z - (b.position.z + 0.5)) < 1.5 && Math.abs(p.y - b.position.y) < 2) return 20;
        return 0;
    });
    // Under water he runs out of air: paths keep his head above water where they can (an explore
    // leg took him along the bottom of a lake until he was down to 5 of 20 air).
    m.exclusionAreasStep.push((b) => {
        if (!b?.position || !WATERY.has(b.name)) return 0;
        const above = bot.blockAt(b.position.offset(0, 1, 0));
        return above && WATERY.has(above.name) ? UNDER_WATER : 0;
    });
    m.exclusionAreasStep.push((b) => {
        if (!b || !b.position) return 0;
        if (FARM.has(b.name)) return KEEP_OFF_FARM;
        const below = bot.blockAt(b.position.offset(0, -1, 0));
        return below && below.name === 'farmland' ? KEEP_OFF_FARM : 0;
    });
    // A portal takes him through after 4 s in it: paths go around portal blocks unless one is the goal.
    // (Live on 1 Dec at 15:14:11 a walk back after a discard ended in the portal he had come through.)
    m.exclusionAreasStep.push((b) => b && PORTALS.has(b.name) ? PORTAL_DETOUR : 0);
    // A step with lava right beside him (at his feet, his head or the floor next to him, or a block
    // below that) costs more, so a path keeps a block from lava where it can: one misstep, a knockback
    // or a slip off a soul sand edge there ends in lava. Live on 19 Dec a nether walk died at 10:11
    // ("doomed to fall" on a soul sand edge by lava), and at 10:37 a walk up to the portal led down
    // along a lava sea at y31, where he caught fire 3 times. In lava already, it doesn't apply.
    m.exclusionAreasStep.push((b) => {
        if (!b?.position || bot.entity?.isInLava) return 0;
        return lavaBeside(bot, b.position) ? LAVA_EDGE : 0;
    });
    m.jumpLandCost = (floor) => floor?.name === 'farmland' ? TRAMPLE : 0; // see TRAMPLE (patched pathfinder)
    // No sprinting with 6 food or less (the game's rule): a walk that planned sprint jumps then stood
    // at the edge. Without sprinting the pathfinder plans no jump over more than a 1-block gap.
    if (bot.food != null && bot.food <= 6) m.allowSprinting = false;
    jumpRules(m);
    return m;
}

// A jump lands where the step rules look. The pathfinder's jump forward checks its step costs at head
// height where it lands, so a step a walk avoids (stepAvoider: the step it stood still on) and the
// farm, portal and lava-side costs of the landing spot did not count for jumps: live on 19 Dec at
// 13:13 and 13:14 two walks planned again "around" the step they stood still on, a 4-block jump over
// water, and got the same jump. And the longest jump (4 blocks on, over a 3-block gap, not down) needs
// a run-up: from a one-block tongue of grass with water on three sides he stood at its edge and never
// jumped (65 s, twice, and !moveAway got "0.0 of 4 blocks" there, as its cheapest way was that jump).
// It is planned only with RUN_UP blocks to run along behind the spot it starts from.
export const RUN_UP = 2;
export function jumpRules(m) {
    const plain = m?.getMoveParkourForward;
    if (typeof plain !== 'function' || plain.jumpRules) return m;
    const rules = function (node, dir, neighbors) {
        const n0 = neighbors.length;
        plain.call(this, node, dir, neighbors);
        for (let i = neighbors.length - 1; i >= n0; i--) {
            const mv = neighbors[i];
            const far = Math.max(Math.abs(mv.x - node.x), Math.abs(mv.z - node.z));
            if (far >= 4 && mv.y >= node.y && !hasRunUp(this, node, dir)) {
                neighbors.splice(i, 1);
                continue;
            }
            mv.cost += this.exclusionStep(this.getBlock(mv, 0, 0, 0));
        }
    };
    rules.jumpRules = true;
    m.getMoveParkourForward = rules;
    return m;
}

// Whether there are RUN_UP blocks to walk along behind node (away from dir), on its level.
function hasRunUp(m, node, dir) {
    const floor0 = m.getBlock(node, 0, -1, 0);
    for (let k = 1; k <= RUN_UP; k++) {
        const floor = m.getBlock(node, -dir.x * k, -1, -dir.z * k);
        const feet = m.getBlock(node, -dir.x * k, 0, -dir.z * k);
        const head = m.getBlock(node, -dir.x * k, 1, -dir.z * k);
        if (!floor.physical || Math.abs(floor.height - floor0.height) > 0.01 || !feet.safe || feet.liquid || !head.safe) return false;
    }
    return true;
}
const LAVA_EDGE = 3; // per block of his body next to lava: about 6 per step, so a detour of up to ~6 blocks is taken

// Lava near him by "x,z" column (its heights), read once and again after he has moved 12 blocks or
// 20 s have passed, so a long walk plans with the lava near where it is now.
function lavaColumnsNear(bot) {
    const id = bot.registry?.blocksByName?.lava?.id;
    const p = bot.entity?.position;
    if (id == null || !p || typeof bot.findBlocks !== 'function') return null;
    const c = bot._lava_cols;
    if (c && Date.now() - c.t < 20000 && c.at.distanceTo(p) < 12 && c.dim === bot.game?.dimension) return c.cols;
    const cols = new Map();
    try {
        for (const q of bot.findBlocks({ matching: id, maxDistance: 32, count: 12000 })) {
            const k = `${q.x},${q.z}`;
            if (!cols.has(k)) cols.set(k, []);
            cols.get(k).push(q.y);
        }
    } catch { /* nothing loaded */ }
    bot._lava_cols = { t: Date.now(), at: p.clone(), dim: bot.game?.dimension, cols };
    return cols;
}

// Whether lava is in a column right beside p (the 8 around it), from 2 below p to 1 above.
export function lavaBeside(bot, p, cols = lavaColumnsNear(bot)) {
    if (!cols?.size) return false;
    for (let dx = -1; dx <= 1; dx++)
        for (let dz = -1; dz <= 1; dz++) {
            if (!dx && !dz) continue;
            const ys = cols.get(`${p.x + dx},${p.z + dz}`);
            if (ys && ys.some(y => y >= p.y - 2 && y <= p.y + 1)) return true;
        }
    return false;
}
const PORTALS = new Set(['nether_portal', 'end_portal', 'end_gateway']);
const PORTAL_DETOUR = 30;

// A walk that digs only to get somewhere (it was not asked to dig) never opens a block beside lava,
// nor one he would drop through onto a floor beside lava. Live on 1 Dec at 15:01:46 a
// !useOn("water_bucket", "lava") from the bottom of his shaft had nowhere to walk, so its walk dug
// out the floor under him and dropped him into the cave right beside the lava pool, against Simon's
// "don't dig down onto lava". Where lava is near is read once per plan (findBlocks), so a plan far
// from lava costs nothing more. In lava already, it doesn't apply: getting out comes first.
const DROP_LOOK = 6; // how far down an opened block is followed to the floor he would land on
export function keepLavaShut(bot, m) {
    const id = bot.registry?.blocksByName?.lava?.id;
    if (id == null || typeof bot.findBlocks !== 'function') return m;
    let cols = null; // "x,z" -> heights of lava in that column, near him
    const lavaCols = () => {
        if (cols) return cols;
        cols = new Map();
        try {
            for (const p of bot.findBlocks({ matching: id, maxDistance: 32, count: 4096 })) {
                const k = `${p.x},${p.z}`;
                if (!cols.has(k)) cols.set(k, []);
                cols.get(k).push(p.y);
            }
        } catch { /* nothing loaded */ }
        return cols;
    };
    m.exclusionAreasBreak.push((b) => {
        if (!b?.position || bot.entity?.isInLava) return 0;
        return lavaBesideOpening(bot, b.position, lavaCols()) ? FORBIDDEN : 0;
    });
    return m;
}

// Whether opening the block at p puts lava within a block of the space opened, or of the spot he
// would land on, falling through open space under it. cols: lava heights by "x,z" column.
export function lavaBesideOpening(bot, p, cols) {
    if (!cols?.size) return false;
    const at = (dx, dz) => cols.get(`${p.x + dx},${p.z + dz}`);
    let near = false;
    for (let dx = -1; dx <= 1 && !near; dx++)
        for (let dz = -1; dz <= 1 && !near; dz++)
            near = !!at(dx, dz)?.some(y => y >= p.y - DROP_LOOK - 1 && y <= p.y + 1);
    if (!near) return false;
    const ring = (y) => {
        for (let dx = -1; dx <= 1; dx++)
            for (let dz = -1; dz <= 1; dz++)
                if (at(dx, dz)?.includes(y)) return true;
        return false;
    };
    for (let y = p.y + 1; y >= p.y - 1; y--) if (ring(y)) return true;
    // Down through open space under it to the floor: the spots on the way, and the floor's level.
    let y = p.y - 1;
    const open = (yy) => {
        const b = bot.blockAt(p.offset(0, yy - p.y, 0));
        return b && b.boundingBox === 'empty';
    };
    while (y > p.y - DROP_LOOK && open(y)) {
        if (ring(y) || ring(y - 1)) return true;
        y--;
    }
    return false;
}
