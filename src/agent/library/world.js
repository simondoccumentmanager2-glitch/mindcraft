import pf from 'mineflayer-pathfinder';
import { safeMovements } from './movement_rules.js';
import * as mc from '../../utils/mcdata.js';
import { Vec3 } from 'vec3';
import { parseSpec, propMismatches } from './block_spec.js';
import { placedNameMatches } from './ledger.js';
import { CONTAINER_NAMES, openedRecord } from './containers.js';


export function getNearestFreeSpace(bot, size=1, distance=8) {
    /**
     * Get the nearest empty space with solid blocks beneath it of the given size.
     * @param {Bot} bot - The bot to get the nearest free space for.
     * @param {number} size - The (size x size) of the space to find, default 1.
     * @param {number} distance - The maximum distance to search, default 8.
     * @returns {Vec3} - The south west corner position of the nearest free space.
     * @example
     * let position = world.getNearestFreeSpace(bot, 1, 8);
     **/
    let empty_pos = bot.findBlocks({
        matching: (block) => {
            return block && block.name == 'air';
        },
        maxDistance: distance,
        count: 1000
    });
    for (let i = 0; i < empty_pos.length; i++) {
        let empty = true;
        for (let x = 0; x < size; x++) {
            for (let z = 0; z < size; z++) {
                let top = bot.blockAt(empty_pos[i].offset(x, 0, z));
                let bottom = bot.blockAt(empty_pos[i].offset(x, -1, z));
                if (!top || !top.name == 'air' || !bottom || bottom.drops.length == 0 || !bottom.diggable) {
                    empty = false;
                    break;
                }
            }
            if (!empty) break;
        }
        if (empty) {
            return empty_pos[i];
        }
    }
}


export function getBlockAtPosition(bot, x=0, y=0, z=0) {
     /**
     * Get a block from the bot's relative position 
     * @param {Bot} bot - The bot to get the block for.
     * @param {number} x - The relative x offset to serach, default 0.
     * @param {number} y - The relative y offset to serach, default 0.
     * @param {number} y - The relative z offset to serach, default 0. 
     * @returns {Block} - The nearest block.
     * @example
     * let blockBelow = world.getBlockAtPosition(bot, 0, -1, 0);
     * let blockAbove = world.getBlockAtPosition(bot, 0, 2, 0); since minecraft position is at the feet
     **/
    let block = bot.blockAt(bot.entity.position.offset(x, y, z));
    if (!block) block = {name: 'air'};
       
    return block;
}


export function getSurroundingBlocks(bot) {
    /**
     * Get the surrounding blocks from the bot's environment.
     * @param {Bot} bot - The bot to get the block for.
     * @returns {string[]} - A list of block results as strings.
     * @example
     **/
    // Create a list of block position results that can be unpacked.
    let res = [];
    res.push(`Block Below: ${getBlockAtPosition(bot, 0, -1, 0).name}`);
    res.push(`Block at Legs: ${getBlockAtPosition(bot, 0, 0, 0).name}`);
    res.push(`Block at Head: ${getBlockAtPosition(bot, 0, 1, 0).name}`);

    return res;
}


export function getFirstBlockAboveHead(bot, ignore_types=null, distance=32) {
     /**
     * Searches a column from the bot's position for the first solid block above its head
     * @param {Bot} bot - The bot to get the block for.
     * @param {string[]} ignore_types - The names of the blocks to ignore.
     * @param {number} distance - The maximum distance to search, default 32.
     * @returns {string} - The fist block above head.
     * @example
     * let firstBlockAboveHead = world.getFirstBlockAboveHead(bot, null, 32);
     **/
    // if ignore_types is not a list, make it a list.
    let ignore_blocks = []; 
    if (ignore_types === null) ignore_blocks = ['air', 'cave_air'];
    else {
        if (!Array.isArray(ignore_types))
            ignore_types = [ignore_types];
        for(let ignore_type of ignore_types) {
            if (mc.getBlockId(ignore_type)) ignore_blocks.push(ignore_type);
        }
    }
    // The block above, stops when it finds a solid block .
    let block_above = {name: 'air'};
    let height = 0
    for (let i = 0; i < distance; i++) {
        let block = bot.blockAt(bot.entity.position.offset(0, i+2, 0));
        if (!block) block = {name: 'air'};
        // Ignore and continue
        if (ignore_blocks.includes(block.name)) continue;
        // Defaults to any block
        block_above = block;
        height = i;
        break;
    }

    if (ignore_blocks.includes(block_above.name)) return 'none';
    
    return `${block_above.name} (${height} blocks up)`;
}


export function getNearestBlocks(bot, block_types=null, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks of the given types.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string[]} block_types - The names of the blocks to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks of the given type.
     * @example
     * let woodBlocks = world.getNearestBlocks(bot, ['oak_log', 'birch_log'], 16, 1);
     **/
    // if blocktypes is not a list, make it a list
    let block_ids = [];
    if (block_types === null) {
        block_ids = mc.getAllBlockIds(['air']);
    }
    else {
        if (!Array.isArray(block_types))
            block_types = [block_types];
        for(let block_type of block_types) {
            block_ids.push(mc.getBlockId(block_type));
        }
    }
    return getNearestBlocksWhere(bot, block_ids, distance, count);  
}

export function getNearestBlocksWhere(bot, predicate, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks that satisfy the given predicate.
     * @param {Bot} bot - The bot to get the nearest blocks for.
     * @param {function} predicate - The predicate to filter the blocks.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks that satisfy the given predicate.
     * @example
     * let waterBlocks = world.getNearestBlocksWhere(bot, block => block.name === 'water', 16, 10);
     **/
    let positions = bot.findBlocks({matching: predicate, maxDistance: distance, count: count});
    let blocks = positions.map(position => bot.blockAt(position));
    return blocks;
}


export function getNearestBlock(bot, block_type, distance=16) {
     /**
     * Get the nearest block of the given type.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string} block_type - The name of the block to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {Block} - The nearest block of the given type.
     * @example
     * let coalBlock = world.getNearestBlock(bot, 'coal_ore', 16);
     **/
    let blocks = getNearestBlocks(bot, block_type, distance, 1);
    if (blocks.length > 0) {
        return blocks[0];
    }
    return null;
}


export function getNearbyEntities(bot, maxDistance=16) {
    let entities = [];
    for (const entity of Object.values(bot.entities)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        entities.push({ entity: entity, distance: distance });
    }
    entities.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < entities.length; i++) {
        res.push(entities[i].entity);
    }
    return res;
}

export function getNearestEntityWhere(bot, predicate, maxDistance=16) {
    return bot.nearestEntity(entity => predicate(entity) && bot.entity.position.distanceTo(entity.position) < maxDistance);
}


export function getNearbyPlayers(bot, maxDistance) {
    if (maxDistance == null) maxDistance = 16;
    let players = [];
    for (const entity of Object.values(bot.entities)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        if (entity.type == 'player' && entity.username != bot.username) {
            players.push({ entity: entity, distance: distance });
        } 
    }
    players.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < players.length; i++) {
        res.push(players[i].entity);
    }
    return res;
}

// Helper function to get villager profession from metadata
export function getVillagerProfession(entity) {
    // Villager profession mapping based on metadata
    const professions = {
        0: 'Unemployed',
        1: 'Armorer',
        2: 'Butcher', 
        3: 'Cartographer',
        4: 'Cleric',
        5: 'Farmer',
        6: 'Fisherman',
        7: 'Fletcher',
        8: 'Leatherworker',
        9: 'Librarian',
        10: 'Mason',
        11: 'Nitwit',
        12: 'Shepherd',
        13: 'Toolsmith',
        14: 'Weaponsmith'
    };
    
    if (entity.metadata && entity.metadata[18]) {
        // Check if metadata[18] is an object with villagerProfession property
        if (typeof entity.metadata[18] === 'object' && entity.metadata[18].villagerProfession !== undefined) {
            const professionId = entity.metadata[18].villagerProfession;
            const level = entity.metadata[18].level || 1;
            const professionName = professions[professionId] || 'Unknown';
            return `${professionName} L${level}`;
        }
        // Fallback for direct profession ID
        else if (typeof entity.metadata[18] === 'number') {
            const professionId = entity.metadata[18];
            return professions[professionId] || 'Unknown';
        }
    }
    
    // If we can't determine profession but it's an adult villager
    if (entity.metadata && entity.metadata[16] !== 1) { // Not a baby
        return 'Adult';
    }
    
    return 'Unknown';
}


export function getInventoryCounts(bot) {
    /**
     * Get an object representing the bot's inventory.
     * @param {Bot} bot - The bot to get the inventory for.
     * @returns {object} - An object with item names as keys and counts as values.
     * @example
     * let inventory = world.getInventoryCounts(bot);
     * let oakLogCount = inventory['oak_log'];
     * let hasWoodenPickaxe = inventory['wooden_pickaxe'] > 0;
     **/
    let inventory = {};
    // Carried items only: armor you wear (slots 5 to 8) and the 2x2 crafting grid (0 to 4) are not
    // in your bag. The off hand (45) is.
    const start = bot.inventory.inventoryStart;
    const slots = start == null ? bot.inventory.slots
        : bot.inventory.slots.filter((s, i) => i >= start && i <= 45);
    for (const slot of slots) {
        if (slot != null && slot.name) {
            if (inventory[slot.name] == null) {
                inventory[slot.name] = 0;
            }
            inventory[slot.name] += slot.count;
        }
    }
    return inventory;
}


export function getCraftableItems(bot) {
    /**
     * Get a list of all items that can be crafted with the bot's current inventory.
     * @param {Bot} bot - The bot to get the craftable items for.
     * @returns {string[]} - A list of all items that can be crafted.
     * @example
     * let craftableItems = world.getCraftableItems(bot);
     **/
    let table = getNearestBlock(bot, 'crafting_table');
    if (!table) {
        for (const item of bot.inventory.items()) {
            if (item != null && item.name === 'crafting_table') {
                table = item;
                break;
            }
        }
    }
    let res = [];
    for (const item of mc.getAllItems()) {
        let recipes = bot.recipesFor(item.id, null, 1, table);
        if (recipes.length > 0)
            res.push(item.name);
    }
    return res;
}


export function getPosition(bot) {
    /**
     * Get your position in the world (Note that y is vertical).
     * @param {Bot} bot - The bot to get the position for.
     * @returns {Vec3} - An object with x, y, and x attributes representing the position of the bot.
     * @example
     * let position = world.getPosition(bot);
     * let x = position.x;
     **/
    return bot.entity.position;
}


export function getNearbyEntityTypes(bot) {
    /**
     * Get a list of all nearby mob types.
     * @param {Bot} bot - The bot to get nearby mobs for.
     * @returns {string[]} - A list of all nearby mobs.
     * @example
     * let mobs = world.getNearbyEntityTypes(bot);
     **/
    let mobs = getNearbyEntities(bot, 16);
    let found = [];
    for (let i = 0; i < mobs.length; i++) {
        if (!found.includes(mobs[i].name)) {
            found.push(mobs[i].name);
        }
    }
    return found;
}

export function isEntityType(name) {
    /**
     * Check if a given name is a valid entity type.
     * @param {string} name - The name of the entity type to check.
     * @returns {boolean} - True if the name is a valid entity type, false otherwise.
     */
    return mc.getEntityId(name) !== null;
}

export function getNearbyPlayerNames(bot) {
    /**
     * Get a list of all nearby player names.
     * @param {Bot} bot - The bot to get nearby players for.
     * @returns {string[]} - A list of all nearby players.
     * @example
     * let players = world.getNearbyPlayerNames(bot);
     **/
    let players = getNearbyPlayers(bot, 64);
    let found = [];
    for (let i = 0; i < players.length; i++) {
        if (!found.includes(players[i].username) && players[i].username != bot.username) {
            found.push(players[i].username);
        }
    }
    return found;
}


export function getNearbyBlockTypes(bot, distance=16) {
    /**
     * Get a list of all nearby block names.
     * @param {Bot} bot - The bot to get nearby blocks for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {string[]} - A list of all nearby blocks.
     * @example
     * let blocks = world.getNearbyBlockTypes(bot);
     **/
    let blocks = getNearestBlocks(bot, null, distance);
    let found = [];
    for (let i = 0; i < blocks.length; i++) {
        if (!found.includes(blocks[i].name)) {
            found.push(blocks[i].name);
        }
    }
    return found;
}

export async function isClearPath(bot, target) {
    /**
     * Check if there is a path to the target that requires no digging or placing blocks.
     * @param {Bot} bot - The bot to get the path for.
     * @param {Entity} target - The target to path to.
     * @returns {boolean} - True if there is a clear path, false otherwise.
     */
    let movements = safeMovements(bot)
    movements.canDig = false;
    movements.canPlaceOn = false;
    movements.canOpenDoors = false;
    let goal = new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 1);
    let path = await bot.pathfinder.getPathTo(movements, goal, 100);
    return path.status === 'success';
}

export function shouldPlaceTorch(bot) {
    if (!bot.modes.isOn('torch_placing') || bot.interrupt_code) return false;
    const pos = getPosition(bot);
    // TODO: check light level instead of nearby torches, block.light is broken
    let nearest_torch = getNearestBlock(bot, 'torch', 6);
    if (!nearest_torch)
        nearest_torch = getNearestBlock(bot, 'wall_torch', 6);
    if (!nearest_torch) {
        const block = bot.blockAt(pos);
        let has_torch = bot.inventory.findInventoryItem('torch');
        return has_torch && block?.name === 'air';
    }
    return false;
}

export function getBiomeName(bot) {
    /**
     * Get the name of the biome the bot is in.
     * @param {Bot} bot - The bot to get the biome for.
     * @returns {string} - The name of the biome.
     * @example
     * let biome = world.getBiomeName(bot);
     **/
    const biomeId = bot.world.getBiome(bot.entity.position);
    return mc.getAllBiomes()[biomeId].name;
}


// ---------------------------------------------------------------------------------------------
// Spatial view: what the ground around the bot looks like, with real coordinates, so the model
// doesn't have to guess heights or ask for !nearbyBlocks lists without positions.
// ---------------------------------------------------------------------------------------------

const SEE_THROUGH = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'grass', 'tall_grass', 'fern',
    'large_fern', 'dead_bush', 'snow', 'dandelion', 'poppy', 'torch', 'wall_torch', 'vine', 'light']);
const MNEMONIC = { grass_block: 'G', dirt: 'D', farmland: 'F', water: 'W', lava: 'L', sand: 'S', stone: 'T',
    cobblestone: 'C', gravel: 'V', oak_planks: 'P', oak_log: 'O', oak_leaves: 'E', dirt_path: 'H', snow_block: 'N',
    wheat: 'w', carrots: 'c', potatoes: 'p', beetroots: 'b' };
const INTERESTING = ['chest', 'barrel', 'crafting_table', 'furnace', 'smoker', 'blast_furnace', 'bed', 'door',
    'water', 'lava', 'log', 'ore', 'wheat', 'carrots', 'potatoes', 'beetroots', 'farmland', 'sugar_cane',
    'pumpkin', 'melon', 'hay_block', 'composter', 'anvil', 'enchanting_table', 'torch', 'fence_gate', 'ladder'];

// What a block's name doesn't say: doors, trapdoors and fence gates open or closed (and, with
// facing, which way they face), a lever on or off. Shown on his maps and in !scan, so he sees what
// he changes by using a block. Live on 1 Dec at 12:20 his map showed the pen's gate only as "A64":
// he said twice that it was closed, and his own skill then read it as open.
const STATEFUL = /door|fence_gate|(^|_)lever$/;
export function blockStateWords(b, { facing = false } = {}) {
    if (!b?.name || !STATEFUL.test(b.name) || typeof b.getProperties !== 'function') return '';
    let p;
    try { p = b.getProperties(); } catch { return ''; }
    if (!p) return '';
    const yes = (v) => v === true || v === 'true';
    const out = [];
    if ('open' in p) out.push(yes(p.open) ? 'open' : 'closed');
    else if (/lever$/.test(b.name) && 'powered' in p) out.push(yes(p.powered) ? 'on' : 'off');
    if (!out.length) return '';
    if (facing && typeof p.facing === 'string') out.push(`facing ${p.facing}`);
    return out.join(', ');
}

function surfaceAt(bot, x, z, fromY, toY) {
    for (let y = fromY; y >= toY; y--) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b) return null; // chunk not loaded
        if (!SEE_THROUGH.has(b.name)) return { y, name: b.name };
    }
    return { y: toY - 1, name: 'deep' };
}

export function getSurfaceY(bot, x, z) {
    /**
     * Find the ground at a column: the highest solid block (or water) at x,z, looking down from 8
     * above your feet to 24 below. Grass and flowers are skipped. Crops count as the surface, so the
     * soil under a crop is y-1. Use it instead of guessing the height of a spot.
     * @param {Bot} bot - The bot.
     * @param {number} x - The x coordinate.
     * @param {number} z - The z coordinate.
     * @returns {{y:number, name:string}|null} - The surface block's y and name, null if not loaded.
     * @example
     * const ground = world.getSurfaceY(bot, -640, -775);
     * await skills.placeBlock(bot, 'oak_planks', -640, ground.y + 1, -775);
     **/
    const feet = Math.floor(bot.entity.position.y);
    return surfaceAt(bot, Math.floor(x), Math.floor(z), feet + 8, feet - 24);
}

export function scanBox(bot, blockName, x1, y1, z1, x2, y2, z2) {
    /**
     * Compare every block in a box with blockName ('air' means empty, 'any' means any solid block).
     * Reads the world only, at most 4096 blocks.
     * @param {Bot} bot - The bot.
     * @param {string} blockName - The block every spot should be.
     * @returns {{total:number, wrong:Vec3[], found:Object}} - wrong lists the spots that differ;
     *   found maps "x,y,z" to the block name there.
     * @example
     * const { wrong } = world.scanBox(bot, 'farmland', -647, 63, -782, -637, 63, -772);
     **/
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)].map(Math.floor);
    const [ya, yb] = [Math.min(y1, y2), Math.max(y1, y2)].map(Math.floor);
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)].map(Math.floor);
    const total = (xb - xa + 1) * (yb - ya + 1) * (zb - za + 1);
    if (total > 4096) throw new Error(`scanBox: ${total} blocks is too many; split the box (max 4096).`);
    const wrong = [];
    const found = {};
    const isEmpty = (n) => n === 'air' || n === 'cave_air' || n === 'void_air';
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) for (let z = za; z <= zb; z++) {
        const b = bot.blockAt(new Vec3(x, y, z));
        const name = b ? b.name : 'unloaded';
        found[`${x},${y},${z}`] = name;
        const ok = blockName === 'air' ? isEmpty(name)
            : blockName === 'any' ? (b && !isEmpty(name) && name !== 'water' && name !== 'lava')
            : name === blockName;
        if (!ok) wrong.push(new Vec3(x, y, z));
    }
    return { total, wrong, found };
}

export function renderBox(bot, x1, y1, z1, x2, y2, z2, maxBlocks = 600) {
    // Compact text picture of a box: one line per y level and row, with a legend.
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)].map(Math.floor);
    const [ya, yb] = [Math.min(y1, y2), Math.max(y1, y2)].map(Math.floor);
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)].map(Math.floor);
    const volume = (xb - xa + 1) * (yb - ya + 1) * (zb - za + 1);
    if (volume > maxBlocks) {
        // Too big for one scan: the part of it around him that fits, at the level of his feet, and what
        // was left out. Live on 19 Dec at 11:11:43 a plan's scan of 8190 blocks came back as only a
        // refusal, and the next reply did the one level that fitted.
        const me = bot.entity?.position?.floored?.() || new Vec3(xa, ya, za);
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        let wx = xb - xa + 1, wz = zb - za + 1;
        if (wx * wz > maxBlocks) {
            const side = Math.floor(Math.sqrt(maxBlocks));
            if (Math.min(wx, wz) >= side) wx = wz = side;
            else if (wx < wz) wz = Math.floor(maxBlocks / wx);
            else wx = Math.floor(maxBlocks / wz);
        }
        const levels = Math.max(1, Math.min(yb - ya + 1, Math.floor(maxBlocks / (wx * wz))));
        // His feet level first, then the floor under it, then upward.
        const y0 = clamp(me.y - (levels >= 2 ? 1 : 0), ya, yb - levels + 1);
        const x0 = clamp(me.x - Math.floor(wx / 2), xa, xb - wx + 1), z0 = clamp(me.z - Math.floor(wz / 2), za, zb - wz + 1);
        const part = [x0, y0, z0, x0 + wx - 1, y0 + levels - 1, z0 + wz - 1];
        const ys = levels === 1 ? `y${y0}` : `y${y0}..${y0 + levels - 1}`;
        const flat = wx === xb - xa + 1 && wz === zb - za + 1;
        const left = [ya < y0 ? `y${ya}..${y0 - 1}` : '', yb > y0 + levels - 1 ? `y${y0 + levels}..${yb}` : ''].filter(Boolean).join(' and ');
        const head = `That box is ${volume} blocks, more than the ${maxBlocks} one scan shows, so this is ${flat ? ys : `x${x0}..${x0 + wx - 1} z${z0}..${z0 + wz - 1} at ${ys}, the part nearest you,`} only`
            + `${me.y >= ya && me.y <= yb ? ' (your feet are at y' + me.y + ')' : ''}.${left ? ` Not shown: ${left}${flat ? '' : ' and the rest of the area'}; scan those by name.` : flat ? '' : ' The rest of the area is not shown; scan it by name.'}`;
        return head + '\n' + renderBox(bot, ...part, maxBlocks);
    }
    const legend = {};
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const code = (b) => {
        if (!b) return '?';
        if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') return '.';
        const st = blockStateWords(b, { facing: true }); // a gate open or closed gets its own letter
        const key = st ? `${b.name} (${st})` : b.name;
        for (const k of Object.keys(legend)) if (legend[k] === key) return k;
        const k = letters[Object.keys(legend).length] || '#';
        legend[k] = key;
        return k;
    };
    const alongX = (xb - xa) >= (zb - za);
    const lines = [];
    for (let y = yb; y >= ya; y--) {
        if (alongX) for (let z = za; z <= zb; z++) {
            let row = '';
            for (let x = xa; x <= xb; x++) row += code(bot.blockAt(new Vec3(x, y, z)));
            lines.push(`y${y} z${z} x${xa}..${xb}: ${row}`);
        } else for (let x = xa; x <= xb; x++) {
            let row = '';
            for (let z = za; z <= zb; z++) row += code(bot.blockAt(new Vec3(x, y, z)));
            lines.push(`y${y} x${x} z${za}..${zb}: ${row}`);
        }
    }
    return lines.join('\n') + '\nLegend: .=air ?=not loaded ' + Object.keys(legend).map(k => `${k}=${legend[k]}`).join(' ')
        + describeShape(bot, xa, ya, za, xb, yb, zb);
}

export function comparePlan(bot, plan, extras = true) {
    /**
     * Check a design against the world without changing anything: which spots of the plan are right,
     * which are missing (empty) or wrong (another block, or the right block in the wrong state), and,
     * with extras, the solid blocks inside the plan's box that the plan doesn't list. Use it after
     * building in several steps, or to see how far a build is from the design you wrote.
     * @param {Bot} bot - The bot.
     * @param {Object[]} plan - The design: [{x, y, z, block}], block as for skills.buildPlan (states allowed).
     * @param {boolean} extras - Also list unplanned solid blocks inside the plan's box. Defaults to true.
     * @returns {{right:number, total:number, missing:Object[], wrong:Object[], extra:Object[], text:string}}
     * @example
     * const c = world.comparePlan(bot, design);
     * log(bot, c.text);
     **/
    const spots = new Map();
    for (const p of plan || []) {
        if (p == null || p.x == null || p.y == null || p.z == null || !p.block) continue;
        spots.set(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`, { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), block: String(p.block) });
    }
    const empty = (n) => !n || SEE_THROUGH.has(n) || n === 'water';
    const missing = [], wrong = [], extra = [];
    let right = 0;
    for (const s of spots.values()) {
        const b = bot.blockAt(new Vec3(s.x, s.y, s.z));
        const { name, props } = parseSpec(s.block);
        const now = b ? b.name : 'unloaded';
        if (name === 'air') { if (b && SEE_THROUGH.has(b.name)) right++; else wrong.push({ ...s, now }); continue; }
        if (b && (b.name === name || placedNameMatches(name, b.name))) {
            const off = propMismatches(b, props);
            if (!off.length) right++;
            else wrong.push({ ...s, now: `${b.name} with ${off.map(o => `${o.key}=${o.now}`).join(',')}` });
        } else if (b && empty(b.name)) missing.push({ ...s, now });
        else wrong.push({ ...s, now });
    }
    if (extras && spots.size) {
        const v = [...spots.values()];
        const lo = (k) => Math.min(...v.map(p => p[k])), hi = (k) => Math.max(...v.map(p => p[k]));
        const volume = (hi('x') - lo('x') + 1) * (hi('y') - lo('y') + 1) * (hi('z') - lo('z') + 1);
        if (volume <= 40000) for (let y = lo('y'); y <= hi('y'); y++) for (let x = lo('x'); x <= hi('x'); x++) for (let z = lo('z'); z <= hi('z'); z++) {
            if (spots.has(`${x},${y},${z}`)) continue;
            const b = bot.blockAt(new Vec3(x, y, z));
            if (b && !SEE_THROUGH.has(b.name) && b.name !== 'water' && b.name !== 'lava') extra.push({ x, y, z, now: b.name });
        }
    }
    const show = (l, f) => l.slice(0, 15).map(f).join(' ') + (l.length > 15 ? ` ...and ${l.length - 15} more` : '');
    let text = `DESIGN CHECK: ${right} of ${spots.size} spots right.`;
    if (missing.length) text += `\nMissing (${missing.length}): ` + show(missing, s => `${s.block}@(${s.x},${s.y},${s.z})`);
    if (wrong.length) text += `\nWrong (${wrong.length}): ` + show(wrong, s => `(${s.x},${s.y},${s.z}) is ${s.now}, want ${s.block}`);
    if (extra.length) text += `\nNot in the design but inside its box (${extra.length}): ` + show(extra, s => `${s.now}@(${s.x},${s.y},${s.z})`);
    return { right, total: spots.size, missing, wrong, extra, text };
}

export function viewArea(bot, x1, y1, z1, x2, y2, z2) {
    /**
     * See a build the way a player walking around it does: a view from above and a view from each
     * side (north, south, east, west), each cell the nearest block seen from that side, with a legend.
     * Reads the world only. Free. Up to 40 blocks across and 32 high.
     * @param {Bot} bot - The bot.
     * @param {number} x1, y1, z1, x2, y2, z2 - Opposite corners of the area.
     * @returns {string} The views.
     * @example
     * log(bot, world.viewArea(bot, -580, 63, -750, -568, 72, -740));
     **/
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)].map(Math.floor);
    const [ya, yb] = [Math.min(y1, y2), Math.max(y1, y2)].map(Math.floor);
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)].map(Math.floor);
    const dx = xb - xa + 1, dy = yb - ya + 1, dz = zb - za + 1;
    if (dx > 40 || dz > 40 || dy > 32) {
        // Too big along a side: the part that fits is viewed, from the low end of each side, and the
        // note says which side was cut and what was left out. Live on 19 Dec at 12:46:09 the area was
        // 41 high, he took "too big" for the z side, cut z and sent 41 high again; at 13:17 a plan
        // step's view of 41 x 5 x 41 was refused, so the step ran on without it and its CHECK in
        // words was judged with no view.
        const over = [['x', dx, 40, xa, xb], ['y', dy, 32, ya, yb], ['z', dz, 40, za, zb]].filter(([, d, max]) => d > max);
        const note = `Viewed only part of the area (${dx} x ${dy} x ${dz}, x by y by z): a view shows at most 40 blocks along x and z and 32 along y, so it shows `
            + over.map(([k, d, max, a, b]) => `${k} ${a}..${a + max - 1} of ${a}..${b} (${k} ${a + max === b ? b : `${a + max}..${b}`} is left out)`).join(' and ') + '.\n';
        return note + viewArea(bot, xa, ya, za, Math.min(xb, xa + 39), Math.min(yb, ya + 31), Math.min(zb, za + 39));
    }
    const legend = {};
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const cache = new Map();
    const at = (x, y, z) => {
        const k = `${x},${y},${z}`;
        if (!cache.has(k)) cache.set(k, bot.blockAt(new Vec3(x, y, z)));
        return cache.get(k);
    };
    const isOpen = (b) => b && (SEE_THROUGH.has(b.name));
    const code = (b) => {
        if (!b) return '?';
        if (isOpen(b)) return '.';
        let key = b.name;
        try { // the parts of a shape that change how it looks: stairs' and slabs' halves, which way it faces
            const p = b.getProperties?.() || {};
            const w = [];
            if (p.half === 'top' || p.type === 'top') w.push('upper');
            if (p.type === 'double') w.push('double');
            if (typeof p.facing === 'string' && /stairs|door|trapdoor|gate/.test(b.name)) w.push(`facing ${p.facing}`);
            if (typeof p.axis === 'string' && p.axis !== 'y' && /log|wood|stem|pillar|basalt|hay/.test(b.name)) w.push(`lying along ${p.axis}`);
            if ('open' in p && /door|gate/.test(b.name)) w.push(p.open === true || p.open === 'true' ? 'open' : 'closed');
            if (w.length) key += ` (${w.join(', ')})`;
        } catch { /* no state */ }
        for (const k of Object.keys(legend)) if (legend[k] === key) return k;
        const k = letters[Object.keys(legend).length] || '#';
        legend[k] = key;
        return k;
    };
    // Where each kind was seen (the blocks the views show), for the exact spots of the rare kinds below.
    const spots = {};
    const seen = (k, x, y, z) => { if (k !== '?' && k !== '.') (spots[k] ||= new Set()).add(`${x},${y},${z}`); return k; };
    // The first block along a line of sight, from `from` toward `to` (inclusive), or '.' if none.
    const firstAlong = (cells) => {
        for (const [x, y, z] of cells) {
            const b = at(x, y, z);
            if (!b) return '?';
            if (!isOpen(b)) return seen(code(b), x, y, z);
        }
        return '.';
    };
    const range = (a, b) => { const r = []; if (a <= b) for (let i = a; i <= b; i++) r.push(i); else for (let i = a; i >= b; i--) r.push(i); return r; };
    const out = [`VIEWS of x${xa}..${xb} y${ya}..${yb} z${za}..${zb} (north is -z, east is +x). Each cell is the nearest block seen from that side; . is open.`];

    // From above: rows north to south, columns west to east, and the height of the top block.
    const heights = [];
    out.push(`\nFrom above (rows z${za}..${zb} north to south, columns x${xa}..${xb} west to east):`);
    for (const z of range(za, zb)) {
        let row = '', hrow = '';
        for (const x of range(xa, xb)) {
            let found = null;
            for (const y of range(yb, ya)) { const b = at(x, y, z); if (!b) { found = { c: '?', y: null }; break; } if (!isOpen(b)) { found = { c: seen(code(b), x, y, z), y }; break; } }
            row += found ? found.c : '.';
            hrow += found && found.y != null ? (found.y - ya).toString(36) : '.';
        }
        out.push(`z${z}: ${row}`);
        heights.push(`z${z}: ${hrow}`);
    }
    out.push(`Height of the top block above y${ya} (0-9 then a=10, b=11...):`, ...heights);

    const side = (title, cols, colLabel, line) => {
        out.push(`\n${title}:`);
        for (const y of range(yb, ya)) out.push(`y${y}: ${cols.map(c => firstAlong(line(c, y))).join('')}`);
        out.push(`     ${colLabel}`);
    };
    // A viewer standing south of it looks north: west is on the left.
    side('From the south (looking north)', range(xa, xb), `columns x${xa}..${xb}, west on the left`, (x, y) => range(zb, za).map(z => [x, y, z]));
    side('From the north (looking south)', range(xb, xa), `columns x${xb}..${xa}, east on the left`, (x, y) => range(za, zb).map(z => [x, y, z]));
    side('From the east (looking west)', range(zb, za), `columns z${zb}..${za}, south on the left`, (z, y) => range(xb, xa).map(x => [x, y, z]));
    side('From the west (looking east)', range(za, zb), `columns z${za}..${zb}, north on the left`, (z, y) => range(xa, xb).map(x => [x, y, z]));
    out.push('\nLegend: .=open ?=not loaded ' + Object.keys(legend).map(k => `${k}=${legend[k]}`).join(' '));
    const rare = rareSpotsText(bot, legend, spots);
    if (rare) out.push(rare);
    return out.join('\n');
}

// The exact spots of the kinds the views show in RARE_SPOTS places or fewer, with the chests he has
// opened marked: a letter in a 33-wide grid is easy to read one cell off. Live on 19 Dec he walked 95
// blocks to a "chest" read from a view at (-203,73,-352) where a scan showed netherrack, and read
// another at (-181,69,-296..-290) that was not there.
const RARE_SPOTS = 6;
export function rareSpotsText(bot, legend, spots) {
    const keys = Object.keys(legend);
    if (keys.length < 2) return '';
    const parts = [];
    for (const k of keys) {
        const at = [...(spots[k] || [])];
        if (!at.length || at.length > RARE_SPOTS) continue;
        const base = String(legend[k]).split(' (')[0];
        const words = at.map(t => {
            const [x, y, z] = t.split(',').map(Number);
            let opened = '';
            if (CONTAINER_NAMES.includes(base)) {
                try {
                    const r = openedRecord(bot, new Vec3(x, y, z));
                    if (r) opened = ` (you opened it at ${new Date(r.at).toISOString().slice(11, 16)} UTC: ${r.items})`;
                } catch { /* no record */ }
            }
            return `(${x}, ${y}, ${z})${opened}`;
        });
        parts.push(`${k}=${legend[k]} at ${words.join(' ')}`);
    }
    return parts.length ? `Exact spots of what the views show in ${RARE_SPOTS} places or fewer (the grids are easy to read one cell off): ${parts.join('; ')}` : '';
}

// A plain-words reading of a box, so the model doesn't have to decode the grid: per y level, where
// the solid blocks are (their own extent, not the scanned box's edge), whether they form a ring of
// walls (with its gaps), a filled layer, or scattered spots.
function describeShape(bot, xa, ya, za, xb, yb, zb) {
    if (xb - xa < 2 || zb - za < 2) return '';
    const solid = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return b && !SEE_THROUGH.has(b.name) && b.name !== 'water' && b.name !== 'lava'; };
    const list = (pts) => (pts.length > 12 ? `${pts.length} spots, e.g. ` + pts.slice(0, 6).map(([x, z]) => `(${x},${z})`).join(' ')
        : pts.map(([x, z]) => `(${x},${z})`).join(' '));
    const span = (a, b, axis) => a === b ? `${axis}${a}` : `${axis}${a}..${b}`;
    const out = ['\nReading by level (x,z spots; extents are of the solid blocks, not of the scanned box):'];
    for (let y = yb; y >= ya; y--) {
        const pts = [];
        for (let x = xa; x <= xb; x++) for (let z = za; z <= zb; z++) if (solid(x, y, z)) pts.push([x, z]);
        if (pts.length === 0) { out.push(`y${y}: empty`); continue; }
        // Name the odd blocks out (a few of a type among many of another) with exact coordinates.
        const byName = {};
        for (const [x, z] of pts) { const n = bot.blockAt(new Vec3(x, y, z)).name; (byName[n] ??= []).push([x, z]); }
        const names = Object.keys(byName).sort((a, b) => byName[b].length - byName[a].length);
        const odd = names.length > 1 ? names.slice(1).filter(n => byName[n].length <= 6)
            .map(n => `${n} at ${byName[n].map(([x, z]) => `(${x},${y},${z})`).join(' ')}`) : [];
        const oddNote = odd.length ? `; mostly ${names[0]}, also ${odd.join('; ')}` : '';
        const [x0, x1] = [Math.min(...pts.map(p => p[0])), Math.max(...pts.map(p => p[0]))];
        const [z0, z1] = [Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[1]))];
        const area = (x1 - x0 + 1) * (z1 - z0 + 1);
        const where = `${span(x0, x1, 'x')} ${span(z0, z1, 'z')}`;
        if (pts.length === area) { out.push(`y${y}: filled layer ${where} (${area} of ${area})${oddNote}`); continue; }
        const has = new Set(pts.map(([x, z]) => x + ',' + z));
        const rowsAlong = (axis) => { // all spots on up to 3 full straight rows?
            const key = axis === 'x' ? (p) => p[1] : (p) => p[0];
            const len = axis === 'x' ? x1 - x0 + 1 : z1 - z0 + 1;
            const groups = {};
            for (const p of pts) groups[key(p)] = (groups[key(p)] || 0) + 1;
            const ks = Object.keys(groups).map(Number).sort((a, b) => a - b);
            return len >= 3 && ks.length <= 3 && ks.every(k => groups[k] === len) ? ks : null;
        };
        const rx = rowsAlong('x'), rz = rx ? null : rowsAlong('z');
        if (rx) { out.push(`y${y}: ${rx.length === 1 ? 'one row' : rx.length + ' rows'} along x (${span(x0, x1, 'x')}) at ${rx.map(k => 'z' + k).join(', ')}${oddNote}`); continue; }
        if (rz) { out.push(`y${y}: ${rz.length === 1 ? 'one row' : rz.length + ' rows'} along z (${span(z0, z1, 'z')}) at ${rz.map(k => 'x' + k).join(', ')}${oddNote}`); continue; }
        const ringOpen = [], inside = [];
        let ringN = 0;
        for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
            const onRing = x === x0 || x === x1 || z === z0 || z === z1;
            if (onRing) { ringN++; if (!has.has(x + ',' + z)) ringOpen.push([x, z]); }
            else if (has.has(x + ',' + z)) inside.push([x, z]);
        }
        const ringSolid = ringN - ringOpen.length;
        const inN = area - ringN;
        if (inN > 0 && inside.length > inN * 0.4) {
            // Mostly solid ground or a slab: the open spots are what matter (holes, shafts, caves).
            const open = [];
            for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) if (!has.has(x + ',' + z)) open.push([x, z]);
            out.push(`y${y}: solid ${where} except ${open.length} open spot${open.length === 1 ? '' : 's'}: ${list(open)}${oddNote}`);
            continue;
        }
        if (x1 - x0 >= 2 && z1 - z0 >= 2 && ringSolid >= ringN * 0.6) {
            let line = `y${y}: walls around ${where}, ${ringSolid}/${ringN} solid`;
            if (ringOpen.length) line += `, gaps: ${list(ringOpen)}`;
            line += inside.length === 0 ? ', inside empty' : `, inside solid at: ${list(inside)}`;
            out.push(line + oddNote);
        } else {
            out.push(`y${y}: ${pts.length} solid spots within ${where}: ${list(pts)}${oddNote}`);
        }
    }
    return out.join('\n');
}

export function getLocalMap(bot, radius = 5) {
    // The SURROUNDINGS block for prompts: a top-down map of the ground around the bot, each cell
    // the surface block's letter and its absolute y, and the nearest useful blocks with coordinates.
    const p = bot.entity.position;
    const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
    const legend = {};
    const used = new Set(['@']);
    const letterFor = (name) => {
        if (legend[name]) return legend[name];
        let l = MNEMONIC[name];
        if (!l || used.has(l)) {
            l = [...(name.replace(/[^a-z]/g, '').toUpperCase() + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')].find(c => !used.has(c)) || '#';
        }
        used.add(l);
        legend[name] = l;
        return l;
    };
    const under = bot.blockAt(new Vec3(fx, fy - 1, fz));
    const lines = [];
    lines.push(`SURROUNDINGS: you stand at (${fx},${fy},${fz}) on ${under ? under.name : 'unknown'} at y=${fy - 1}. ` +
        `Feet: ${getBlockAtPosition(bot, 0, 0, 0).name}, head: ${getBlockAtPosition(bot, 0, 1, 0).name}.`);
    lines.push(`Ground map, north up. Columns x${fx - radius}..x${fx + radius}, rows z${fz - radius}..z${fz + radius}. ` +
        `Each cell is the top block's letter and its y (crops count as the top; their soil is y-1). @ is you.`);
    for (let z = fz - radius; z <= fz + radius; z++) {
        const cells = [];
        for (let x = fx - radius; x <= fx + radius; x++) {
            const s = surfaceAt(bot, x, z, fy + 3, fy - 12);
            if (!s) { cells.push('  ?'); continue; }
            const st = STATEFUL.test(s.name) ? blockStateWords(bot.blockAt(new Vec3(x, s.y, z))) : '';
            const l = (x === fx && z === fz) ? '@' : (s.name === 'deep' ? '_' : letterFor(st ? `${s.name} (${st})` : s.name));
            const yy = s.name === 'deep' ? '' : String(s.y);
            cells.push((l + yy).padStart(3 + Math.max(0, yy.length - 2)));
        }
        lines.push(`z${z}:`.padStart(7) + cells.join(' '));
    }
    lines.push('Map letters: ' + Object.entries(legend).map(([n, l]) => `${l}=${n}`).join(' ') + ' _=drop over 12 deep');

    // Nearest useful blocks, with where they are.
    const seen = new Map();
    const blocks = getNearestBlocksWhere(bot, (b) => b && INTERESTING.some(k => b.name.includes(k)), 16, 400);
    for (const b of blocks) {
        let key = b.name.replace(/_(head|foot|top|bottom)$/, '');
        if (!seen.has(key)) seen.set(key, { pos: b.position, n: 0, all: [], state: blockStateWords(b, { facing: true }) });
        seen.get(key).n++;
        seen.get(key).all.push(b.position);
    }
    if (seen.size) {
        const items = [...seen.entries()].slice(0, 14).map(([name, v]) => {
            let veins = '';
            if (/_ore$|ancient_debris/.test(name) && v.n > 1) {
                // Ores come in veins: say how many, and how big the nearest one is, so a vein gets finished.
                const vs = groupIntoVeins(v.all);
                const nearest = vs.find(vein => vein.some(q => q.equals(v.pos)));
                veins = vs.length === 1 ? ' in 1 vein' : ` in ${vs.length} veins, the nearest has ${nearest ? nearest.length : '?'}`;
            }
            return `${name} x${v.n}${veins} nearest (${v.pos.x},${v.pos.y},${v.pos.z})${v.state ? ` ${v.state}` : ''}`;
        });
        lines.push('Useful blocks within 16: ' + items.join('; '));
    }
    return lines.join('\n');
}

// The horizontal direction to throw things in: open space (feet and head level, up to 4 blocks),
// where they come down 2 to 3 blocks out on a dry floor at his feet level, and as far as it can be
// from the spots in `away` (where he works, earlier piles). Thrown down a hole or into water they
// slide or sink back into his work: live on 1 Dec at 14:33 the leaf litter he dropped to make room
// fell into the pit he was mining, and he took all 54 back with the next dig there.
export function getOpenDirection(bot, away = []) {
    const me = bot.entity.position.floored();
    const clear = (b) => b != null && b.boundingBox === 'empty';
    let best = { dx: 0, dz: 0, run: 0, floored: false, score: -Infinity };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        let run = 0;
        for (let k = 1; k <= 4; k++) {
            if (!clear(bot.blockAt(me.offset(dx * k, 0, dz * k))) || !clear(bot.blockAt(me.offset(dx * k, 1, dz * k)))) break;
            run = k;
        }
        if (run === 0) continue;
        const out = Math.min(run, 3);
        let floored = run >= 2;
        for (let k = 2; k <= out && floored; k++) {
            const feet = bot.blockAt(me.offset(dx * k, 0, dz * k)), floor = bot.blockAt(me.offset(dx * k, -1, dz * k));
            floored = !isWet(feet) && floor?.boundingBox === 'block' && !isWet(floor);
        }
        const lx = me.x + 0.5 + dx * out, lz = me.z + 0.5 + dz * out;
        const far = away.length ? Math.min(16, ...away.map(p => Math.hypot(lx - p.x, lz - p.z))) : 0;
        const score = (run >= 2 ? 1000 : 0) + (floored ? 200 : 0) + far * 5 + run * 10; // in that order
        if (score > best.score) best = { dx, dz, run, floored, score };
    }
    return best;
}

// ---- Radar: where you are and what is around you, a few short lines for every turn ----

const WATERY = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);
export function isWet(b) {
    // Water (or lava) to stand in, swim in or drown in, including waterlogged blocks.
    if (!b) return false;
    if (WATERY.has(b.name) || b.name === 'lava') return true;
    try { return b.getProperties?.()?.waterlogged === true; } catch (e) { return false; }
}

// A floor that is ground to stand on: not leaves (a tree's top) and not a lily pad or another thin
// block lying on water. below: the block under the floor, when known.
export function isGround(floor, below = null) {
    if (!floor || floor.boundingBox !== 'block') return false;
    if (/_leaves$/.test(floor.name) || floor.name === 'lily_pad') return false;
    if (below && isWet(below)) {
        const top = Math.max(0, ...(floor.shapes || []).map(sh => sh[4] ?? 0));
        if (top > 0 && top < 0.5) return false; // a thin block (a carpet, a slab's half, a pad) on water
    }
    return true;
}

// Whether one stands dry on floor, with feet and head in the two blocks over it (below: the block
// under the floor). Ground, not a lily pad on the water or the top of a tree: live on 19 Dec at 12:21
// at a swamp !getOut said "onto dry ground" on a lily pad in the lake, and named a spot in the leaves
// 4 blocks over the water as the nearest dry ground.
export function standsDry(floor, feet, head, below = null) {
    if (!floor || !feet || !head) return false;
    if (floor.boundingBox !== 'block' || isWet(floor) || floor.name === 'magma_block') return false;
    if (!isGround(floor, below)) return false;
    if (feet.boundingBox !== 'empty' || head.boundingBox !== 'empty' || isWet(feet) || isWet(head)) return false;
    return !/fire|lava|powder_snow|cactus|sweet_berry|campfire/.test(feet.name);
}

// How many blocks of dry ground the patch at p (the feet block) has, counted up to cap: the spots to
// stand dry joined to it side by side, a block up or down at a time. A sand bar in a swamp is 1 to 3,
// and the next walk from it is back in the water. 0 when p is no spot to stand dry.
export function dryPatchSize(bot, p, cap = DRY_LAND_MIN) {
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z));
    const ok = (x, y, z) => standsDry(at(x, y - 1, z), at(x, y, z), at(x, y + 1, z), at(x, y - 2, z));
    const x0 = Math.floor(p.x), y0 = Math.floor(p.y), z0 = Math.floor(p.z);
    if (!ok(x0, y0, z0)) return 0;
    const seen = new Set([`${x0},${y0},${z0}`]);
    const queue = [[x0, y0, z0]];
    while (queue.length && seen.size < cap) {
        const [x, y, z] = queue.shift();
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            for (const dy of [0, 1, -1]) {
                const k = `${x + dx},${y + dy},${z + dz}`;
                if (seen.has(k) || !ok(x + dx, y + dy, z + dz)) continue;
                seen.add(k);
                queue.push([x + dx, y + dy, z + dz]);
                break;
            }
            if (seen.size >= cap) break;
        }
    }
    return Math.min(seen.size, cap);
}
// A dry patch this big is land to walk on from, not an islet (a 3 x 3 field).
export const DRY_LAND_MIN = 9;

// The size of the dry patch each spot (from dryStandingSpots) is in, counted among the spots alone
// (no blocks read), up to cap: "x,y,z" -> size. Spots at the edge of the search can count short.
export function dryPatchSizes(spots, cap = DRY_LAND_MIN) {
    const by = new Map(spots.map(s => [`${s.x},${s.y},${s.z}`, s]));
    const size = new Map();
    for (const s of spots) {
        const k0 = `${s.x},${s.y},${s.z}`;
        if (size.has(k0)) continue;
        const group = [k0];
        const seen = new Set(group);
        for (let i = 0; i < group.length; i++) {
            const [x, y, z] = group[i].split(',').map(Number);
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]])
                for (const dy of [0, 1, -1]) {
                    const k = `${x + dx},${y + dy},${z + dz}`;
                    if (!seen.has(k) && by.has(k)) { seen.add(k); group.push(k); }
                }
        }
        for (const k of group) size.set(k, Math.min(group.length, cap));
    }
    return size;
}

export function dryStandingSpots(bot, center, R, yMin, yMax, enough = Infinity) {
    // Spots within R blocks (sideways) where you can stand dry: a solid dry floor, and room for your
    // feet and head out of any water. Nearest first. Searched in rings from the center outwards, and
    // done after the ring in which `enough` spots are found (so a far search costs little near a shore).
    const spots = [];
    const column = (dx, dz) => {
        const x = center.x + dx, z = center.z + dz;
        const col = [];
        for (let y = yMin - 2; y <= yMax + 1; y++) col.push(bot.blockAt(new Vec3(x, y, z)));
        for (let i = 2; i < col.length - 1; i++) {
            if (!standsDry(col[i - 1], col[i], col[i + 1], col[i - 2])) continue;
            const y = yMin - 2 + i;
            spots.push({ x, y, z, d: Math.hypot(dx, dz) + Math.abs(y - center.y) * 0.5 });
        }
    };
    for (let r = 0; r <= R; r++) {
        if (r === 0) column(0, 0);
        for (let k = -r; k < r; k++) { // the ring at distance r, each column once
            column(k, -r); column(r, k); column(-k, r); column(-r, -k);
        }
        if (spots.length >= enough) break;
    }
    return spots.sort((a, b) => a.d - b.d);
}

export function directionName(dx, dz) {
    // N is -z, E is +x.
    if (Math.hypot(dx, dz) < 0.5) return 'here';
    const a = Math.atan2(dx, -dz) * 180 / Math.PI;
    return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((a + 360) % 360) / 45) % 8];
}

// A 16-point compass name in full words ("west-northwest"): N is -z, E is +x. Written out, not
// "WNW": he read the pen's bearing wrong for 10 minutes running on 1 Dec.
export function directionName16(dx, dz) {
    if (Math.hypot(dx, dz) < 0.5) return 'here';
    const a = Math.atan2(dx, -dz) * 180 / Math.PI;
    return ['north', 'north-northeast', 'northeast', 'east-northeast', 'east', 'east-southeast', 'southeast', 'south-southeast',
        'south', 'south-southwest', 'southwest', 'west-southwest', 'west', 'west-northwest', 'northwest', 'north-northwest'][Math.round(((a + 360) % 360) / 22.5) % 16];
}

// The spots named by coordinates in his goal, plan or memory ("gate at (-631,64,-733)"), with how far
// and which way each is from where he stands now, the blocks along x and z, and whether he has been
// getting closer. Live on 1 Dec, 12:31-12:41, leading a cow to the pen whose gate his goal named, he
// worked the bearing out by hand, called it "south-west" (it was west-northwest), wrote that into
// his memory, and walked from 254 to 276 blocks away without noticing. Places he saved with
// !rememberHere are in the Places line; these are only in his words.
const SPOT_RE = /\(\s*(-?\d{1,7})\s*,\s*(-?\d{1,4})\s*,\s*(-?\d{1,7})\s*\)/g;
const SPOT_SKIP = new Set(['at', 'to', 'the', 'a', 'an', 'of', 'on', 'in', 'near', 'by', 'is', 'from', 'and', 'with', 'go', 'its', 'my', 'your']);
const TREND_MS = 15 * 60000;
function spotsIn(text) {
    const out = [];
    for (const m of String(text || '').matchAll(SPOT_RE)) {
        const [x, y, z] = [m[1], m[2], m[3]].map(Number);
        // its name: the last words of its own clause before it ("gate at (...)" -> gate)
        const before = String(text).slice(Math.max(0, m.index - 40), m.index).split(/[.;:!?)\]\n,]/).pop();
        const words = before.toLowerCase().match(/[a-z_]+/g) || [];
        while (words.length && SPOT_SKIP.has(words[words.length - 1])) words.pop();
        out.push({ x, y, z, key: `${x},${y},${z}`, name: words.slice(-2).filter(w => !SPOT_SKIP.has(w)).join(' ') || 'spot' });
    }
    return out;
}
export function describeGoalSpots(bot, text, { memory = '', max = 5, now = Date.now() } = {}) {
    const me = bot.entity?.position;
    if (!me || (!text && !memory)) return '';
    const dist = (s) => Math.hypot(s.x + 0.5 - me.x, s.z + 0.5 - me.z);
    const picked = [], seen = new Set();
    const take = (list) => { for (const s of list) if (!seen.has(s.key) && picked.length < max) { seen.add(s.key); picked.push(s); } };
    take(spotsIn(text));                                              // the goal and plan first, in their order
    take(spotsIn(memory).sort((a, b) => dist(a) - dist(b)));          // then his memory's, nearest first
    if (!picked.length) return '';
    const hist = bot._spot_hist ??= new Map();
    const lines = picked.map(({ x, y, z, key, name }) => {
        const dx = x + 0.5 - me.x, dz = z + 0.5 - me.z;
        const d = Math.hypot(dx, dz);
        // how the distance went over the last minutes (sampled every 30 s, kept 15 minutes)
        const h = (hist.get(key) || []).filter(e => now - e.t <= TREND_MS);
        if (!h.length || now - h[h.length - 1].t >= 30000) h.push({ t: now, d });
        hist.set(key, h);
        const old = h[0];
        const trend = old && now - old.t >= 2 * 60000 && Math.abs(d - old.d) >= 5
            ? `; ${Math.round(Math.abs(d - old.d))} blocks ${d > old.d ? 'farther' : 'closer'} than ${Math.round((now - old.t) / 60000)} min ago` : '';
        if (d < 2) return `${name} (${x},${y},${z}): here`;
        const parts = [Math.abs(dx) >= 1 ? `${Math.round(Math.abs(dx))} ${dx > 0 ? 'east' : 'west'}` : '', Math.abs(dz) >= 1 ? `${Math.round(Math.abs(dz))} ${dz > 0 ? 'south' : 'north'}` : '',
            Math.abs(y - me.y) >= 3 ? `${Math.round(Math.abs(y - me.y))} ${y > me.y ? 'up' : 'down'}` : ''].filter(Boolean);
        return `${name} (${x},${y},${z}): ${Math.round(d)} blocks ${directionName16(dx, dz)} of you (${parts.join(', ')})${trend}`;
    });
    if (hist.size > 40) for (const k of [...hist.keys()].slice(0, hist.size - 40)) hist.delete(k);
    return '- Spots named in your goal and memory, worked out now from where you stand (go by these, not by directions written in your memory or chat; north is -z, east is +x): '
        + lines.join('; ');
}

const TREE_PART = /(_leaves|_log|_wood)$/;
// The nether has a roof over everything (bedrock at y=127), so the ground there is found from the
// floor up, not from the sky down.
export function inNether(bot) {
    return /nether/.test(String(bot?.game?.dimension || ''));
}

// The first floor of a column at or above `from` (a solid block with two open blocks over it), up
// to `to`: the standing height, or null. For the nether, where the first block from above is the roof.
export function floorUp(bot, x, z, from, to) {
    const open = (b) => b && b.boundingBox === 'empty' && b.name !== 'lava';
    for (let y = from; y <= to; y++) {
        const under = bot.blockAt(new Vec3(x, y - 1, z));
        if (!under) return null;
        if (under.boundingBox !== 'block' || under.name === 'bedrock' && y - 1 >= 120) continue;
        if (open(bot.blockAt(new Vec3(x, y, z))) && open(bot.blockAt(new Vec3(x, y + 1, z)))) return y;
    }
    return null;
}

export function getGroundInfo(bot, ring = 3) {
    // land: the standing height of the open ground around you (the median of 8 columns `ring` blocks
    // away, trees skipped). roof: the first solid block above your head, null under open sky.
    // In the nether, land is the first floor of each column from 3 below your feet up: from the sky
    // down every column ends at the roof. Live on 19 Dec at 11:12 the radar said "deep underground"
    // there, and !getOut dug straight up 31 blocks through a bastion toward "open ground" at y=128.
    const p = bot.entity.position.floored();
    const hi = Math.min(p.y + 48, 319);
    const nether = inNether(bot);
    const top = nether ? (x, z) => floorUp(bot, x, z, p.y - 3, Math.min(p.y + 12, 125)) : (x, z) => {
        for (let y = hi; y >= p.y - 3; y--) {
            const b = bot.blockAt(new Vec3(x, y, z));
            if (!b) return null;
            if (b.boundingBox === 'block' && !TREE_PART.test(b.name)) return y + 1;
        }
        return null;
    };
    const ys = [];
    for (const [dx, dz] of [[ring, 0], [-ring, 0], [0, ring], [0, -ring], [ring, ring], [ring, -ring], [-ring, ring], [-ring, -ring]]) {
        const t = top(p.x + dx, p.z + dz);
        if (t != null) ys.push(t);
    }
    ys.sort((a, b) => a - b);
    const land = ys.length ? ys[Math.floor(ys.length / 2)] : null;
    // low: the sides where the ground is no higher than one step up from you, so you can walk out
    // that way. A pit or shaft has none; a slope or a dip has some (live on 1 Dec he called slopes
    // "a pit" 4 times, and !getOut pillared up 2 blocks out of one).
    const low = ys.filter(y => y <= p.y + 1).length;
    let roof = null;
    for (let y = p.y + 2; y <= hi; y++) {
        const b = bot.blockAt(new Vec3(p.x, y, p.z));
        if (!b) break;
        if (b.boundingBox === 'block' && !TREE_PART.test(b.name)) { roof = y; break; }
    }
    return { land, roof, depth: land == null ? 0 : land - p.y, low, nether };
}

// The water around him as he would see it: how deep (bottom and surface), whether air is open straight
// above, and which way it flows. For the radar line, and for code (world.describeWaterHere).
export function describeWaterHere(bot) {
    const f = bot.entity.position.floored();
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z));
    let surface = f.y;
    while (surface < f.y + 24 && isWet(at(f.x, surface + 1, f.z))) surface++;
    let bottom = f.y;
    while (bottom > f.y - 64 && isWet(at(f.x, bottom - 1, f.z))) bottom--;
    const above = at(f.x, surface + 1, f.z);
    const roofed = !!above && above.boundingBox === 'block';
    const parts = [`Water ${surface - bottom + 1} deep here (bottom y=${bottom}, top water block y=${surface})`];
    if (roofed) parts.push(`no air straight above: ${above.name} over the water at y=${surface + 1}`);
    const flow = waterFlow(bot, at(f.x, f.y, f.z));
    if (flow) parts.push(flow);
    return { surface, bottom, roofed, text: parts.join('; ') + '.' };
}

function waterLevel(b) {
    // 0 a still source, 1..7 flowing (farther from its source), 8+ falling; null when not water.
    if (!b || b.name !== 'water') return null;
    try { const l = b.getProperties?.()?.level; return l == null ? (b.metadata ?? 0) : Number(l); } catch { return b.metadata ?? 0; }
}

function waterFlow(bot, b) {
    const lv = waterLevel(b);
    if (lv == null || lv === 0) return '';
    if (lv >= 8) return 'falling water: it pushes you down';
    let best = null;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const n = bot.blockAt(b.position.offset(dx, 0, dz));
        if (!n) continue;
        const nl = waterLevel(n);
        const score = nl == null ? (n.boundingBox === 'empty' ? 9 : -1) : nl; // flows toward weaker water or open space
        if (score > lv && (!best || score > best.score)) best = { score, dx, dz };
    }
    return best ? `a current flows ${directionName(best.dx, best.dz)} and pushes you that way` : 'flowing water';
}

export function describeRadar(bot, places = []) {
    // A few short lines: underground or on the surface, in water and the way out, dangers next to
    // you, and remembered places with distance and direction.
    const p = bot.entity.position;
    const f = p.floored();
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z));
    const lines = [];
    const g = getGroundInfo(bot);
    const feetWet = isWet(at(f.x, f.y, f.z)), headWet = isWet(bot.blockAt(p.offset(0, 1.62, 0)));
    let where;
    if (feetWet || headWet || bot.entity.isInWater) {
        const w = describeWaterHere(bot);
        const spot = dryStandingSpots(bot, f, 32, f.y - 3, w.surface + 3, 1)[0];
        const air = bot.oxygenLevel;
        where = `IN WATER, ${headWet ? `head under water, air ${air ?? '?'} of 20${air != null ? ` (about ${Math.round(air * 0.75)} s before drowning starts)` : ''}` : 'head above the water'}. ` +
            `${w.text} ` +
            (spot ? `Nearest dry ground (${spot.x},${spot.y},${spot.z}), ${spot.x === f.x && spot.z === f.z ? 'straight above you' : `${Math.round(Math.hypot(spot.x - f.x, spot.z - f.z))} ${directionName(spot.x - f.x, spot.z - f.z)}`}` +
                (spot.y > w.surface + 1 ? `, its top ${spot.y - w.surface - 1} block(s) above the water (a step is needed to climb out)` : '') + '.'
                : 'No dry ground within 32 blocks.') + ' !getOut gets you out.';
    } else if (g.depth >= 3 && g.roof != null && !g.nether) {
        where = `Underground, about ${g.depth} blocks below the ground (y=${g.land}). !getOut climbs out.`;
    } else if (g.depth >= 2 && g.low === 0) {
        where = `In a pit or shaft ${g.depth} deep (ground at y=${g.land}). !getOut climbs out.`;
    } else if (g.nether && g.depth >= 3) {
        where = `In a dip, ${g.depth} blocks below the ground around you (y=${g.land}).`;
    } else if (g.nether) {
        // No sky in the nether: what is over him is a ceiling or the roof, not ground to dig up to.
        where = g.roof != null && g.roof - f.y <= 8 ? `On the ground, under a ceiling (solid block at y=${g.roof}). The nether has no sky.`
            : `On open ground${g.roof != null ? ` (the nearest block above is at y=${g.roof})` : ''}. The nether has no sky.`;
    } else if (g.roof != null && g.roof - f.y <= 8) {
        where = `On the surface, under cover (solid block at y=${g.roof}).`;
    } else {
        where = 'On the surface, open sky above.';
    }
    lines.push(`- Radar: ${where}`);

    const dangers = [];
    const lava = getNearestBlocksWhere(bot, (b) => b && b.name === 'lava', 6, 1)[0];
    if (lava) {
        const d = lava.position.offset(0.5, 0, 0.5).minus(p);
        dangers.push(`lava ${Math.round(Math.hypot(d.x, d.z)) || '<1'} ${directionName(d.x, d.z)} at (${lava.position.x},${lava.position.y},${lava.position.z})`);
    }
    if (!feetWet) {
        let worst = null;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            for (let k = 1; k <= 2; k++) {
                const x = f.x + dx * k, z = f.z + dz * k;
                const feet = at(x, f.y, z), head = at(x, f.y + 1, z);
                if (!feet || !head || feet.boundingBox !== 'empty' || head.boundingBox !== 'empty') break; // a wall: no walking that way
                let fall = 0;
                while (fall < 24) {
                    const b = at(x, f.y - 1 - fall, z);
                    if (!b || b.boundingBox === 'block' || isWet(b)) break;
                    fall++;
                }
                if (fall >= 4 && (!worst || fall > worst.fall)) worst = { fall, k, dir: directionName(dx, dz), water: isWet(at(x, f.y - 1 - fall, z)) };
                if (fall > 0) break;
            }
        }
        if (worst) dangers.push(`a ${worst.fall >= 24 ? '24+' : worst.fall}-block drop${worst.water ? ' into water' : ''} ${worst.k} ${worst.dir}`);
    }
    if (!feetWet) {
        // Water beside or under the blocks around his feet: digging there lets it in (live 1 Dec 14:32 he dug
        // a pit beside a pond, calling the water "safe to fall into", and it flooded him to 5 of 20 air).
        let wet = null;
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1], [0, -2, 0]]) {
            const b = at(f.x + dx, f.y + dy, f.z + dz);
            if (b && b.name === 'water') { wet = b.position; break; }
        }
        if (wet) dangers.push(`water right beside or under you at (${wet.x},${wet.y},${wet.z}): a block dug next to it lets it flow in`);
    }
    if (dangers.length) lines.push(`- Danger: ${dangers.join('; ')}.`);

    const near = [];
    const seen = new Set();
    for (const pl of places) {
        if (!pl || !pl.name || seen.has(pl.name) || ![pl.x, pl.y, pl.z].every(Number.isFinite)) continue;
        seen.add(pl.name);
        const dx = pl.x - p.x, dz = pl.z - p.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= 300) near.push({ ...pl, dist, dir: directionName16(dx, dz) });
    }
    near.sort((a, b) => a.dist - b.dist);
    if (near.length) {
        lines.push('- Places: ' + near.slice(0, 4).map(pl =>
            `${pl.name} ${pl.dist < 2 ? 'here' : `${Math.round(pl.dist)} blocks ${pl.dir}`} (${Math.round(pl.x)},${Math.round(pl.y)},${Math.round(pl.z)})`).join('; '));
    }
    return lines.join('\n');
}

const NEIGHBORS_26 = [];
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++)
    if (dx || dy || dz) NEIGHBORS_26.push([dx, dy, dz]);

export function groupIntoVeins(positions) {
    // Group block positions into veins: blocks touching by a face, an edge or a corner are one vein.
    // Returns arrays of positions, largest vein first.
    const key = (p) => `${p.x},${p.y},${p.z}`;
    const byKey = new Map(positions.map(p => [key(p), p]));
    const seen = new Set();
    const veins = [];
    for (const p of positions) {
        if (seen.has(key(p))) continue;
        const vein = [];
        const stack = [p];
        seen.add(key(p));
        while (stack.length) {
            const q = stack.pop();
            vein.push(q);
            for (const [dx, dy, dz] of NEIGHBORS_26) {
                const k = `${q.x + dx},${q.y + dy},${q.z + dz}`;
                if (byKey.has(k) && !seen.has(k)) { seen.add(k); stack.push(byKey.get(k)); }
            }
        }
        veins.push(vein);
    }
    return veins.sort((a, b) => b.length - a.length);
}

export function connectedRemaining(bot, from, names, max = 64) {
    // Blocks named in `names` still in the world and connected (touching, corners too) to the
    // positions in `from` or to each other: the rest of a vein or a tree you started on.
    const key = (p) => `${p.x},${p.y},${p.z}`;
    const seen = new Set(from.map(key));
    const stack = [...from];
    const found = [];
    while (stack.length && found.length < max) {
        const q = stack.pop();
        for (const [dx, dy, dz] of NEIGHBORS_26) {
            const p = new Vec3(q.x + dx, q.y + dy, q.z + dz);
            const k = key(p);
            if (seen.has(k)) continue;
            seen.add(k);
            const b = bot.blockAt(p);
            if (b && names.includes(b.name)) { found.push(p); stack.push(p); }
        }
    }
    return found;
}
