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
export function safeMovements(bot, { breakCrops = false } = {}) {
    const m = new pf.Movements(bot);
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
        const now = Date.now();
        for (const p of piles)
            if (now - (p.t || 0) < 5 * 60000 && Math.abs(p.x - (b.position.x + 0.5)) < 1.5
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
    m.jumpLandCost = (floor) => floor?.name === 'farmland' ? TRAMPLE : 0; // see TRAMPLE (patched pathfinder)
    return m;
}
