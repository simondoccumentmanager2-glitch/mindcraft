import pf from 'mineflayer-pathfinder';
import { safeMovements } from './movement_rules.js';
import * as mc from '../../utils/mcdata.js';
import { Vec3 } from 'vec3';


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
        const layer = (xb - xa + 1) * (zb - za + 1);
        if (layer > maxBlocks)
            return `That box is ${volume} blocks; scan at most ${maxBlocks} at a time. One y level of it is already ${layer} blocks (${xb - xa + 1} x ${zb - za + 1}), so split it along x or z as well.`;
        const layers = Math.max(1, Math.floor(maxBlocks / layer));
        return `That box is ${volume} blocks; scan at most ${maxBlocks} at a time.` + (layers <= yb - ya
            ? ` This area fits ${layers} y level${layers === 1 ? '' : 's'} per scan: start with y${ya}..y${Math.min(yb, ya + layers - 1)}.`
            : ' Split the area into smaller boxes.');
    }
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
            const l = (x === fx && z === fz) ? '@' : (s.name === 'deep' ? '_' : letterFor(s.name));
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
        if (!seen.has(key)) seen.set(key, { pos: b.position, n: 0 });
        seen.get(key).n++;
    }
    if (seen.size) {
        const items = [...seen.entries()].slice(0, 14).map(([name, v]) =>
            `${name} x${v.n} nearest (${v.pos.x},${v.pos.y},${v.pos.z})`);
        lines.push('Useful blocks within 16: ' + items.join('; '));
    }
    return lines.join('\n');
}

// The horizontal direction with the most open space (feet and head level), up to 4 blocks.
export function getOpenDirection(bot) {
    const me = bot.entity.position.floored();
    const clear = (b) => b != null && b.boundingBox === 'empty';
    let best = { dx: 0, dz: 0, run: 0 };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        let run = 0;
        for (let k = 1; k <= 4; k++) {
            if (!clear(bot.blockAt(me.offset(dx * k, 0, dz * k))) || !clear(bot.blockAt(me.offset(dx * k, 1, dz * k)))) break;
            run = k;
        }
        if (run > best.run) best = { dx, dz, run };
    }
    return best;
}
