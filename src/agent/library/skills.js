import { protectedAreaAt } from './protected_areas.js';
import { craftConfirmed, canConfirmClicks, resyncInventory } from './crafting.js';
import * as enchanting from './enchanting.js';
import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import * as ledger from "./ledger.js";
import { parseSpec, specText, blockProps, propMismatches, badProps } from "./block_spec.js";
import fs from "fs";
import * as sightings from "./sightings.js";
import * as creatures from "./creatures.js";
import * as containers from "./containers.js";
import pf from 'mineflayer-pathfinder';
import { safeMovements, nearlyBroken, keepLavaShut, lavaBesideOpening } from './movement_rules.js';
import Vec3 from 'vec3';
import settings from "../../../settings.js";
import { discardHold } from "../discard_check.js";

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;

// Every argument, the way console.log prints them: live on 19 Dec at 11:47:57 his code's
// log(bot, 'Stopped:', reason, 'pos', x, y, z) printed only "Stopped:".
export function log(bot, message, ...more) {
    const show = (v) => typeof v === 'string' ? v : v instanceof Error ? (v.message || String(v))
        : (v && typeof v === 'object' && !Array.isArray(v) && typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number' && Object.keys(v).length <= 4)
            ? `(${[v.x, v.y, v.z].map(n => Number.isInteger(n) ? n : n.toFixed(1)).join(', ')})`
            : (() => { try { return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v); } catch { return String(v); } })();
    bot.output += (more.length ? [message, ...more].map(show).join(' ') : message) + '\n';
}

async function autoLight(bot) {
    if (world.shouldPlaceTorch(bot)) {
        try {
            const pos = world.getPosition(bot);
            return await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
        } catch (err) {return false;}
    }
    return false;
}

async function equipHighestAttack(bot) {
    let weapons = bot.inventory.items().filter(item => item.name.includes('sword') || (item.name.includes('axe') && !item.name.includes('pickaxe')));
    if (weapons.length === 0)
        weapons = bot.inventory.items().filter(item => item.name.includes('pickaxe') || item.name.includes('shovel'));
    if (weapons.length === 0)
        return;
    weapons.sort((a, b) => b.attackDamage - a.attackDamage);
    let weapon = weapons[0];
    if (weapon)
        await bot.equip(weapon, 'hand');
}

// ---- The crafting table and furnace that craftRecipe and smeltItem put down for a job ----
// They used to be taken back with collectBlock(name), which goes for the nearest such block it may
// break within 64 blocks and leaves blocks in protected areas alone. On 30 Nov 2026 Yosi put a
// table down inside the protected cottage, crafted, logged "Collected 1 crafting_table", and the
// table he had put down was still there. Now the exact block put down is taken back, and checked.

// A block on farmland turns it back to dirt, and a chest with a block on top can't be opened.
const NO_TEMP_BLOCK_ON = new Set(['farmland', 'chest', 'trapped_chest', 'ender_chest']);
const BLOCKS_PLACING = new Set(['player', 'mob', 'animal', 'living', 'ambient', 'hostile', 'passive']);
const PICKUP_MS = 6000;

function entityInBlock(bot, spot) {
    // a player or mob standing in that block: the server refuses to place a block there
    for (const e of Object.values(bot.entities)) {
        if (!e || !e.position || !BLOCKS_PLACING.has(e.type)) continue;
        const w = (e.width ?? 0.6) / 2, h = e.height ?? 1.8, p = e.position;
        if (p.x + w > spot.x && p.x - w < spot.x + 1 && p.y + h > spot.y && p.y < spot.y + 1
                && p.z + w > spot.z && p.z - w < spot.z + 1)
            return true;
    }
    return false;
}

function inView(bot, target) {
    // nothing solid between Yosi's eyes and target (so not through a wall)
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const d = target.minus(eye);
    const len = d.norm();
    return len === 0 || !bot.world.raycast(eye, d.scaled(1 / len), len);
}

export function spotForTempBlock(bot, distance) {
    // The nearest free spot on solid ground. Preferred: one outside the protected areas that Yosi
    // can use from where he stands, so that he doesn't walk to put it down, craft or take it back
    // (placeBlock steps away from a spot closer than 1.1, and the others walk beyond 4).
    // Otherwise the nearest free spot, as before.
    // A spot at the level of his feet first: its drop lands where he can walk to it. Live on 1 Dec at
    // 14:02 the table went on a pit's rim above him, and when it was broken he couldn't get to it.
    const feet = bot.entity.position;
    const spots = bot.findBlocks({ matching: b => b && b.name === 'air', maxDistance: distance, count: 1000 });
    let nearest = null, usable = null;
    for (const spot of spots) {
        const below = bot.blockAt(spot.offset(0, -1, 0));
        if (!below || below.boundingBox !== 'block' || !below.diggable || below.drops.length === 0
                || NO_TEMP_BLOCK_ON.has(below.name) || entityInBlock(bot, spot))
            continue;
        if (!nearest) nearest = spot;
        const d = spot.distanceTo(feet);
        if (protectedAreaAt(spot) || d > 4 || d < 1.1 || spot.distanceTo(feet.offset(0, 1, 0)) < 1.1
                || !inView(bot, spot.offset(0.5, 0.05, 0.5)))
            continue;
        if (spot.y === Math.floor(feet.y + 0.2)) return spot;
        if (!usable) usable = spot;
    }
    return usable ?? nearest;
}

async function putDownTempBlock(bot, name, distance, job) {
    // Puts a crafting table or furnace from the inventory down for a job. Returns where, or null.
    const pos = spotForTempBlock(bot, distance);
    if (!pos) {
        log(bot, `${job} needs a ${name}, and there is no free spot within ${distance} blocks to put mine down.`);
        return null;
    }
    if (!await placeBlock(bot, name, pos.x, pos.y, pos.z)) {
        log(bot, `${job} needs a ${name}, and I couldn't put mine down at (${pos.x}, ${pos.y}, ${pos.z}).`);
        return null;
    }
    return pos;
}

async function pickUpDropsAt(bot, pos, known, name, before) {
    // Walks onto the items that dropped from the block at pos (items not in `known`) until none are
    // left. Says whether the inventory now has more `name` than `before`.
    const center = pos.offset(0.5, 0.5, 0.5);
    const gotIt = () => (world.getInventoryCounts(bot)[name] || 0) > before;
    const drops = () => Object.values(bot.entities).filter(e =>
        e.name === 'item' && !known.has(e.id) && e.position.distanceTo(center) <= 3);
    const walkOnly = safeMovements(bot);
    walkOnly.canDig = false; // nothing broken or built on the way
    walkOnly.allow1by1towers = false;
    walkOnly.scafoldingBlocks = [];
    bot.pathfinder.setMovements(walkOnly);
    const start = Date.now();
    let target = null, goalAt = null;
    try {
        while (Date.now() - start < PICKUP_MS && !bot.interrupt_code) {
            const left = drops();
            if (left.length === 0 && (gotIt() || Date.now() - start > 1500)) break;
            if (left.length > 0) {
                if (!left.includes(target)) {
                    const me = bot.entity.position;
                    target = left.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0];
                }
                // Stand in the item's own block. Not GoalFollow: mineflayer adds up the server's moves,
                // so an item lying on a block can be a hair below its top, and flooring that gives
                // the block underneath (collectBlock dug it up to get there).
                const p = target.position;
                const cell = `${Math.floor(p.x)},${Math.floor(p.y + 0.5)},${Math.floor(p.z)}`;
                if (cell !== goalAt) {
                    goalAt = cell;
                    bot.pathfinder.setGoal(new pf.goals.GoalBlock(Math.floor(p.x), Math.floor(p.y + 0.5), Math.floor(p.z)));
                }
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    } finally {
        if (goalAt) bot.pathfinder.setGoal(null);
    }
    return gotIt();
}

export async function takeBackTempBlock(bot, pos, name) {
    // Breaks the block put down at pos and picks it up. Returns true if it is back in the inventory.
    const where = `(${pos.x}, ${pos.y}, ${pos.z})`;
    const stillThere = (why) => {
        log(bot, `${why} The ${name} I put down is still at ${where}.`);
        ledger.record(bot, 'failed', `take back the ${name} I put down`, pos, why);
        return false;
    };
    if (bot.interrupt_code) return stillThere('Stopped before taking it back.');
    const block = bot.blockAt(pos);
    if (!block || block.name !== name) {
        log(bot, `The ${name} I put down at ${where} is already gone (${block ? block.name : 'not loaded'} there now).`);
        return false;
    }
    // With no room for it, breaking it would leave it on the ground, where items vanish after 5 minutes.
    // One free slot is no room either with other items lying near it: walking there picks them up
    // first. Live on 1 Dec at 14:02 a table was broken and left on the ground, and he spent turns
    // chasing it. Left standing it is no failure, so no FAILED line: it is there to take back.
    if (bot.game.gameMode !== 'creative' && !bot.modes.isOn('cheat')
            && !bot.inventory.items().some(it => it.name === name && it.count < it.stackSize)) {
        const free = bot.inventory.emptySlotCount();
        const center = pos.offset(0.5, 0.5, 0.5);
        const litter = Object.values(bot.entities || {}).filter(e => e?.name === 'item' && e.position?.distanceTo(center) <= 4).length;
        if (free === 0 || (free === 1 && litter > 0)) {
            log(bot, `Left the ${name} I put down standing at ${where}: ${free === 0 ? 'your inventory is full'
                : `your inventory has 1 free slot, and ${litter} other item${litter === 1 ? ' lies' : 's lie'} on the ground near it, which walking there would pick up first`}, so breaking it now would leave it on the ground. It stays there to take back when you have room.`);
            return false;
        }
    }
    const before = world.getInventoryCounts(bot)[name] || 0;
    const known = new Set(Object.values(bot.entities).filter(e => e.name === 'item').map(e => e.id));
    try {
        await breakBlockAt(bot, pos.x, pos.y, pos.z);
    } catch (err) { // a path or dig that was cut off: what counts is whether the block is gone
        console.log(`taking back the ${name} at ${where}: ${err.message}`);
    }
    if (bot.blockAt(pos)?.name === name)
        return stillThere(bot.interrupt_code ? 'Stopped before taking it back.' : `Couldn't break it.`);
    if (bot.modes.isOn('cheat') || bot.game.gameMode === 'creative') {
        log(bot, `Removed the ${name} I put down at ${where}.`); // nothing drops, and none was used up
        return true;
    }
    if (await pickUpDropsAt(bot, pos, known, name, before)) {
        log(bot, `Took back the ${name} I put down at ${where}.`);
        return true;
    }
    const why = bot.interrupt_code ? 'stopped before picking it up' : `couldn't pick it up within ${PICKUP_MS / 1000} seconds`;
    log(bot, `Broke the ${name} I put down at ${where}, but ${why}; it is on the ground there.`);
    ledger.record(bot, 'failed', `pick up the ${name} I put down`, pos, why);
    return false;
}

async function craftRecipeRaw(bot, itemName, num=1) {
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/

    let placedTable = null; // where I put down my own table, to take that one back afterwards

    if (mc.getItemCraftingRecipes(itemName).length == 0) {
        log(bot, `${itemName} is either not an item, or it does not have a crafting recipe!`);
        return false;
    }

    // Start from the server's own inventory with no window left open (see crafting.js).
    if (!await resyncInventory(bot, `before crafting ${itemName}`) && canConfirmClicks(bot)) {
        log(bot, `Crafting ${itemName} failed: the server didn't confirm my inventory, so I didn't try. You have ${world.getInventoryCounts(bot)[itemName] || 0} ${itemName}.`);
        return false;
    }

    // get recipes that don't require a crafting table
    let recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, null); 
    let craftingTable = null;
    const craftingTableRange = 16;
    placeTable: if (!recipes || recipes.length === 0) {
        recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, true);
        if(!recipes || recipes.length === 0) break placeTable; //Don't bother going to the table if we don't have the required resources.

        // Look for crafting table
        craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
        if (craftingTable === null){

            // Try to place crafting table
            let hasTable = world.getInventoryCounts(bot)['crafting_table'] > 0;
            if (hasTable) {
                placedTable = await putDownTempBlock(bot, 'crafting_table', 6, `Crafting ${itemName}`);
                if (!placedTable) return false;
                craftingTable = bot.blockAt(placedTable);
                recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
            }
            else {
                log(bot, `Crafting ${itemName} requires a crafting table, and there is none within ${craftingTableRange} blocks and none in your inventory. Craft one, then run !craftRecipe again: it puts your table down for the job and picks it back up after.`)
                return false;
            }
        }
        else {
            recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
        }
    }
    if (!recipes || recipes.length === 0) {
        if (placedTable) await takeBackTempBlock(bot, placedTable, 'crafting_table');
        // last, so the reason is the last line, which the result check quotes
        log(bot, `You do not have the resources to craft a ${itemName}. It requires: ${Object.entries(mc.getItemCraftingRecipes(itemName)[0][0]).map(([key, value]) => `${key}: ${value}`).join(', ')}.`);
        return false;
    }
    
    if (craftingTable && bot.entity.position.distanceTo(craftingTable.position) > 4) {
        try {
            await goToNearestBlock(bot, 'crafting_table', 4, craftingTableRange);
        } catch (err) {
            if (placedTable) await takeBackTempBlock(bot, placedTable, 'crafting_table');
            throw err;
        }
    }

    let recipe = recipes[0];
    console.log('crafting...');
    //Check that the agent has sufficient items to use the recipe `num` times.
    const inventory = world.getInventoryCounts(bot); //Items in the agents inventory
    const requiredIngredients = mc.ingredientsFromPrismarineRecipe(recipe); //Items required to use the recipe once.
    const craftLimit = mc.calculateLimitingResource(inventory, requiredIngredients);
    
    // Mineflayer's bot.craft lost crafts and put wrong items in the grid on Paper 1.21.11 (Yosi's logs,
    // 29 Nov 2026), so craft with every click confirmed by the server (crafting.js). The counts below
    // come from the inventory the server sent and confirmed after crafting.
    const before = world.getInventoryCounts(bot)[itemName] || 0;
    const times = Math.min(craftLimit.num, num);
    let crafted = 0;
    let reason = null;
    if (canConfirmClicks(bot)) {
        const result = await craftConfirmed(bot, recipe, times, craftingTable);
        crafted = result.crafted;
        reason = result.reason;
    } else {
        // servers older than 1.17.1 have no state ids; keep mineflayer's own crafting there
        try {
            await bot.craft(recipe, times, craftingTable);
            crafted = times;
        } catch (err) {
            reason = err.message;
        }
        await resyncInventory(bot, `after crafting ${itemName}`);
    }
    // Take my table back before the result line, so the result stays the last line (the result
    // check quotes the last line as the reason when a craft fails).
    if (placedTable) await takeBackTempBlock(bot, placedTable, 'crafting_table');
    const have = world.getInventoryCounts(bot)[itemName] || 0;
    if (crafted === times && times < num)
        log(bot, `Not enough ${craftLimit.limitingResource} to craft ${num}, crafted ${times}. You now have ${have} ${itemName}.`);
    else if (crafted === times)
        log(bot, `Successfully crafted ${itemName}, you now have ${have} ${itemName}.`);
    else if (reason === 'interrupted')
        log(bot, `Crafting ${itemName} was interrupted after ${crafted} of ${times} crafts. You now have ${have} ${itemName}.`);
    else if (crafted > 0)
        log(bot, `Crafted ${itemName} ${crafted} of ${times} times, then stopped because ${reason}. You now have ${have} ${itemName}.`);
    else
        log(bot, `Crafting ${itemName} failed because ${reason}. You have ${have} ${itemName}.`);
    if (crafted > 0 && have <= before)
        console.log(`crafting ${itemName}: ${crafted} crafts reported but the count went ${before}->${have}`);

    //Equip any armor the bot may have crafted.
    //There is probablly a more efficient method than checking the entire inventory but this is all mineflayer-armor-manager provides. :P
    bot.armorManager.equipAll(); 

    return crafted > 0;
}

export async function wait(bot, milliseconds) {
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

async function reloadInventoryAfterSmelting(bot, itemName) {
    // Reload the whole inventory from the server, confirmed, after using a furnace, so what comes
    // next (taking back a furnace I put down, the result, the next command) reads the server's
    // inventory. Upstream's !smeltItem restarted the whole bot after every successful smelt instead
    // ("Safely restarting to update inventory."); it still does when this reload isn't confirmed,
    // and on servers older than 1.17.1, where the server can't be asked to confirm it.
    let confirmed = false;
    try {
        confirmed = await resyncInventory(bot, `after smelting ${itemName}`) && canConfirmClicks(bot);
    } catch (err) {
        console.log(`couldn't reload the inventory after smelting ${itemName}: ${err.message}`);
    }
    bot._smelt_inventory_confirmed = confirmed;
    return confirmed;
}

const SMELT_START_MS = 6000;
async function smeltItemRaw(bot, itemName, num=1) {
    /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to smelt as it is in your inventory, like raw_iron, ancient_debris, oak_log or sand.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/
    // No list of names decides what may go in: the furnace does. Live on 1 Dec at 15:24:10 and
    // 15:31:41 a fixed list refused ancient_debris ("make sure you are smelting the 'raw' item"), and
    // he blamed the furnace spot, while his own furnace code smelted the same debris at 15:25:55.

    bot._smelt_inventory_confirmed = null; // set below once the inventory is reloaded after using the furnace
    let placedFurnace = null; // where I put down my own furnace, to take that one back afterwards
    let furnaceBlock = undefined;
    const furnaceRange = 16;
    furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
    if (!furnaceBlock){
        // Try to place furnace
        let hasFurnace = world.getInventoryCounts(bot)['furnace'] > 0;
        if (hasFurnace) {
            placedFurnace = await putDownTempBlock(bot, 'furnace', furnaceRange, `Smelting ${itemName}`);
            if (!placedFurnace) return false;
            furnaceBlock = bot.blockAt(placedFurnace);
        }
    }
    if (!furnaceBlock){
        log(bot, `There is no furnace within ${furnaceRange} blocks and you have no furnace. Craft one, then run !smeltItem again: it puts your furnace down for the job and picks it back up after if you have a pickaxe.`)
        return false;
    }
    let furnace;
    try {
        if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
            await goToNearestBlock(bot, 'furnace', 4, furnaceRange);
        }
        bot.modes.pause('unstuck');
        await bot.lookAt(furnaceBlock.position);

        console.log('smelting...');
        furnace = await bot.openFurnace(furnaceBlock);
    } catch (err) {
        if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
        throw err;
    }
    // Close the furnace window on every way out: while it stays open, mineflayer sends all
    // inventory clicks (crafting, equipping, eating) into the furnace's slots.
    const closeFurnace = () => { if (bot.currentWindow === furnace) bot.closeWindow(furnace); };
    let total = 0; // declared outside the try: the report after it reads them
    let smelted_item = null;
    let not_started = 0; // seconds the furnace sat with the item and did not start on it
    try {
    // check if the furnace is already smelting something
    let input_item = furnace.inputItem();
    if (input_item && input_item.type !== mc.getItemId(itemName) && input_item.count > 0) {
        // TODO: check if furnace is currently burning fuel. furnace.fuel is always null, I think there is a bug.
        // This only checks if the furnace has an input item, but it may not be smelting it and should be cleared.
        closeFurnace();
        if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
        log(bot, `The furnace is currently smelting ${mc.getItemName(input_item.type)}.`);
        return false;
    }
    // check if the bot has enough items to smelt
    let inv_counts = world.getInventoryCounts(bot);
    if (!inv_counts[itemName] || inv_counts[itemName] < num) {
        closeFurnace();
        if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
        log(bot, `You do not have enough ${itemName} to smelt.`);
        return false;
    }

    // fuel the furnace
    if (!furnace.fuelItem()) {
        let fuel = mc.getSmeltingFuel(bot);
        if (!fuel) {
            closeFurnace();
            if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
            log(bot, `You have no fuel to smelt ${itemName}, you need coal, charcoal, or wood.`);
            return false;
        }
        log(bot, `Using ${fuel.name} as fuel.`);

        const put_fuel = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));

        if (fuel.count < put_fuel) {
            closeFurnace();
            if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
            log(bot, `You don't have enough ${fuel.name} to smelt ${num} ${itemName}; you need ${put_fuel}.`);
            return false;
        }
        await furnace.putFuel(fuel.type, null, put_fuel);
        log(bot, `Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`);
        console.log(`Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`)
    }
    // put the items in the furnace
    await furnace.putInput(mc.getItemId(itemName), null, num);
    // wait for the items to smelt
    await new Promise(resolve => setTimeout(resolve, 200));
    let last_collected = Date.now();
    // A furnace starts at once on an item a smelting recipe takes: its fuel burns and its progress
    // moves. Neither within a few seconds is what it does with an item no recipe takes.
    const fuel_before = furnace.fuelItem()?.count ?? 0;
    const put_at = Date.now();
    let started = false;
    while (total < num) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if ((furnace.progress ?? 0) > 0 || (furnace.fuelItem()?.count ?? 0) < fuel_before) started = true;
        if (furnace.outputItem()) {
            started = true;
            smelted_item = await furnace.takeOutput();
            if (smelted_item) {
                total += smelted_item.count;
                last_collected = Date.now();
            }
        }
        if (!started && Date.now() - put_at >= SMELT_START_MS) {
            not_started = Math.round((Date.now() - put_at) / 1000);
            break;
        }
        if (Date.now() - last_collected > 11000) {
            break; // if nothing has been collected in 11 seconds, stop
        }
        if (bot.interrupt_code) {
            break;
        }
    }
    // take all remaining in input/fuel slots
    if (furnace.inputItem()) {
        await furnace.takeInput();
    }
    if (furnace.fuelItem()) {
        await furnace.takeFuel();
    }

    await bot.closeWindow(furnace);
    } catch (err) {
        closeFurnace();
        await reloadInventoryAfterSmelting(bot, itemName);
        if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
        throw err;
    } finally {
        closeFurnace();
    }

    await reloadInventoryAfterSmelting(bot, itemName);
    if (placedFurnace) await takeBackTempBlock(bot, placedFurnace, 'furnace');
    if (not_started) {
        log(bot, `The furnace did not start on ${itemName}: in ${not_started} s with it in the furnace, no fuel burned and nothing cooked, which is what a furnace does with an item no smelting recipe takes. The ${itemName} and the fuel are back in your inventory.`);
        return false;
    }
    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}.`);
        return false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smelted_item.type)}.`);
        return false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smelted_item.type)}.`);
    return true;
}

export async function clearNearestFurnace(bot) {
    /**
     * Clears the nearest furnace of all items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the furnace was cleared, false otherwise.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    let furnaceBlock = world.getNearestBlock(bot, 'furnace', 32);
    if (!furnaceBlock) {
        log(bot, `No furnace nearby to clear.`);
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        await goToNearestBlock(bot, 'furnace', 4, 32);
    }

    console.log('clearing furnace...');
    const furnace = await bot.openFurnace(furnaceBlock);
    console.log('opened furnace...')
    // take the items out of the furnace
    let smelted_item, intput_item, fuel_item;
    try {
        if (furnace.outputItem())
            smelted_item = await furnace.takeOutput();
        if (furnace.inputItem())
            intput_item = await furnace.takeInput();
        if (furnace.fuelItem())
            fuel_item = await furnace.takeFuel();
    } finally {
        // this used to leave the furnace window open, which sends later inventory clicks into it
        if (bot.currentWindow === furnace) bot.closeWindow(furnace);
    }
    console.log(smelted_item, intput_item, fuel_item)
    let smelted_name = smelted_item ? `${smelted_item.count} ${smelted_item.name}` : `0 smelted items`;
    let input_name = intput_item ? `${intput_item.count} ${intput_item.name}` : `0 input items`;
    let fuel_name = fuel_item ? `${fuel_item.count} ${fuel_item.name}` : `0 fuel items`;
    log(bot, `Cleared furnace, received ${smelted_name}, ${input_name}, and ${fuel_name}.`);
    return true;

}


export async function attackNearest(bot, mobType, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    bot.modes.pause('cowardice');
    if (mobType === 'drowned' || mobType === 'cod' || mobType === 'salmon' || mobType === 'tropical_fish' || mobType === 'squid')
        bot.modes.pause('self_preservation'); // so it can go underwater. TODO: have an drowning mode so we don't turn off all self_preservation
    const mob = world.getNearbyEntities(bot, 24).find(entity => entity.name === mobType);
    if (mob) {
        return await attackEntity(bot, mob, kill);
    }
    log(bot, 'Could not find any '+mobType+' to attack.');
    return false;
}

export async function attackEntity(bot, entity, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            await goToPosition(bot, pos.x, pos.y, pos.z);
        }
        console.log('attacking mob...')
        await bot.attack(entity);
    }
    else {
        bot.pvp.attack(entity);
        while (world.getNearbyEntities(bot, 24).includes(entity)) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            if (bot.interrupt_code) {
                bot.pvp.stop();
                return false;
            }
        }
        log(bot, `Successfully killed ${entity.name}.`);
        await pickupNearbyItems(bot);
        return true;
    }
}

export async function defendSelf(bot, range=9) {
    /**
     * Defend yourself from all nearby hostile mobs until there are no more.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range to look for mobs. Defaults to 8.
     * @returns {Promise<boolean>} true if the bot found any enemies and has killed them, false if no entities were found.
     * @example
     * await skills.defendSelf(bot);
     * **/
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let attacked = false;
    let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), range);
    while (enemy) {
        await equipHighestAttack(bot);
        if (bot.entity.position.distanceTo(enemy.position) >= 4 && enemy.name !== 'creeper' && enemy.name !== 'phantom') {
            try {
                bot.pathfinder.setMovements(walkingMovements(bot)); // chase on foot, never dig after it
                await bot.pathfinder.goto(new pf.goals.GoalFollow(enemy, 3.5), true);
            } catch (err) {/* might error if entity dies, ignore */}
        }
        if (bot.entity.position.distanceTo(enemy.position) <= 2) {
            try {
                bot.pathfinder.setMovements(walkingMovements(bot));
                let inverted_goal = new pf.goals.GoalInvert(new pf.goals.GoalFollow(enemy, 2));
                await bot.pathfinder.goto(inverted_goal, true);
            } catch (err) {/* might error if entity dies, ignore */}
        }
        bot.pvp.attack(enemy);
        attacked = true;
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), range);
        if (bot.interrupt_code) {
            bot.pvp.stop();
            return false;
        }
    }
    bot.pvp.stop();
    if (attacked)
        log(bot, `Successfully defended self.`);
    else
        log(bot, `No enemies nearby to defend self from.`);
    return attacked;
}



// Collecting passes over blocks inside protected areas; say which, so a skipped block that was the
// one meant isn't reported as done.
function reportProtectedSkips(bot, blockType, skipped, collectingAt) {
    const me = bot.entity.position;
    let list = [...skipped.values()].sort((a, b) => me.distanceTo(a) - me.distanceTo(b));
    if (collectingAt) list = list.filter(p => me.distanceTo(p) < me.distanceTo(collectingAt));
    if (list.length === 0) return;
    const names = [...new Set(list.map(p => protectedAreaAt(p)?.name).filter(Boolean))].join(', ');
    const where = list.slice(0, 4).map(p => `(${p.x},${p.y},${p.z})`).join(' ') + (list.length > 4 ? ` +${list.length - 4} more` : '');
    log(bot, `Passed over ${list.length} ${blockType} inside the protected area ${names} at ${where}` +
        (collectingAt ? `; collecting from (${collectingAt.x},${collectingAt.y},${collectingAt.z}) instead.` : '.') +
        ' Collecting never takes blocks from protected areas; tools that take exact coordinates (!clearBlocks, !fillBox with air, skills.breakBlockAt) can.');
}

// Every long step stops when he is told to stop. Live on 1 Dec at 13:23:33 !collectBlocks did not
// stop within 10 s when the unstuck mode asked, and his process was restarted: a stop rejected the
// plugin's walk, and the loop went on to the next block; and the plugin waits for a drop to be picked
// up with no stop of its own. 'done', 'stopped' (told to stop) or 'timeout'; a rejection is thrown.
const COLLECT_ONE_MS = 60000;
async function untilStopped(bot, p, ms) {
    let timer = null, limit = null;
    const watch = new Promise(resolve => {
        timer = setInterval(() => { if (bot.interrupt_code) resolve('stopped'); }, 200);
        if (ms) limit = setTimeout(() => resolve('timeout'), ms);
    });
    try {
        return await Promise.race([p.then(() => 'done'), watch]);
    } finally {
        clearInterval(timer);
        clearTimeout(limit);
        p.catch(() => {}); // a late failure of an abandoned step is not news
    }
}

async function collectBlockRaw(bot, blockType, num=1, exclude=null) {
    /**
     * Collect one of the given block type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to collect.
     * @param {number} num, the number of blocks to collect. Defaults to 1.
     * @param {list} exclude, a list of positions to exclude from the search. Defaults to null.
     * @returns {Promise<boolean>} true if the block was collected, false if the block type was not found.
     * @example
     * await skills.collectBlock(bot, "oak_log");
     **/

    if (num < 1) {
        log(bot, `Invalid number of blocks to collect: ${num}.`);
        return false;
    }
    let blocktypes = [blockType];
    if (blockType === 'coal' || blockType === 'diamond' || blockType === 'emerald' || blockType === 'iron' || blockType === 'gold' || blockType === 'lapis_lazuli' || blockType === 'redstone')
        blocktypes.push(blockType+'_ore');
    if (blockType.endsWith('ore'))
        blocktypes.push('deepslate_'+blockType);
    if (blockType === 'dirt')
        blocktypes.push('grass_block');
    if (blockType === 'cobblestone')
        blocktypes.push('stone');
    const isLiquid = blockType === 'lava' || blockType === 'water';

    let collected = 0;
    const minedAt = []; // where the collected blocks were, to find the rest of their vein afterwards

    // Only for choosing targets. The asked-for crop gets past the rule that keeps paths off fields:
    // that rule stopped every harvest ("No wheat nearby to collect." beside a ripe field, 20:34).
    const movements = safeMovements(bot, { breakCrops: true });
    movements.dontMineUnderFallingBlock = false;
    movements.dontCreateFlow = true;

    // Blocks to ignore safety for, usually next to lava/water
    const unsafeBlocks = ['obsidian'];
    // Crops are taken only when ripe: a young one gives back little more than its seed.
    const RIPE = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, nether_wart: 3, cocoa: 2 };
    const ageOf = (block) => { try { return block.getProperties?.().age; } catch (err) { return undefined; } };
    const skipped_unripe = new Map(); // key -> growth stage of each crop not ripe yet
    const skipped_unsafe = new Map(); // key -> position of each block not safe to break
    const skipped_protected = new Map(); // key -> position of each protected block passed over
    const skipped_mine = new Map(); // key -> position of each block he put down himself, passed over
    let mineReported = false;
    const reportMine = () => {
        if (mineReported || !skipped_mine.size) return;
        mineReported = true;
        const list = [...skipped_mine.values()].slice(0, 6).map(p => `(${p.x}, ${p.y}, ${p.z})`).join(', ');
        log(bot, `Left ${skipped_mine.size} ${blockType} that you put down yourself (${list}${skipped_mine.size > 6 ? ', ...' : ''}): collecting doesn't take blocks you placed. To take one of those, use !clearBlocks with its coordinates.`);
    };

    for (let i=0; i<num; i++) {
        if (bot.interrupt_code) break;
        let blocks = world.getNearestBlocksWhere(bot, block => {
            if (!blocktypes.includes(block.name)) {
                return false;
            }
            // Never strip blocks out of the bot's own builds (this mined the cottage foundation once).
            if (block.position && protectedAreaAt(block.position)) {
                skipped_protected.set(`${block.position.x},${block.position.y},${block.position.z}`, block.position);
                return false;
            }
            // Nor a block he put down himself: the nearest one is often part of what he built (it took a
            // bookshelf from around his enchanting table instead of the misplaced one). !clearBlocks
            // with coordinates takes a chosen one.
            if (block.position) {
                const key = `${block.position.x},${block.position.y},${block.position.z}`;
                if (bot.placed_by_me?.get(key) === block.name) { skipped_mine.set(key, block.position); return false; }
            }
            if (exclude) {
                for (let position of exclude) {
                    if (block.position.x === position.x && block.position.y === position.y && block.position.z === position.z) {
                        return false;
                    }
                }
            }
            if (isLiquid) {
                // collect only source blocks
                return block.metadata === 0;
            }
            // findBlocks first asks about each kind in a chunk section, with no position: look inside.
            if (!block.position) return true;
            const key = `${block.position.x},${block.position.y},${block.position.z}`;
            if (RIPE[block.name] !== undefined) {
                const age = ageOf(block);
                if (age !== undefined && age < RIPE[block.name]) { skipped_unripe.set(key, age); return false; }
            }
            if (movements.safeToBreak(block) || unsafeBlocks.includes(block.name)) return true;
            skipped_unsafe.set(key, block.position);
            return false;
        }, 64, 1);

        if (blocks.length === 0) {
            if (skipped_protected.size > 0) reportProtectedSkips(bot, blockType, skipped_protected, null);
            reportMine();
            // Say what was there and why it was left: "No wheat nearby" beside a field sent him guessing.
            const notes = [];
            if (skipped_unripe.size) {
                const ages = [...skipped_unripe.values()];
                const ripeAt = RIPE[blockType] ?? Math.max(...Object.values(RIPE));
                notes.push(`${skipped_unripe.size} ${blockType} within 64 blocks ${skipped_unripe.size === 1 ? 'is' : 'are'} not ripe yet (growth ${Math.min(...ages)}${Math.max(...ages) > Math.min(...ages) ? ` to ${Math.max(...ages)}` : ''} of ${ripeAt})`);
            }
            if (skipped_unsafe.size)
                notes.push(`${skipped_unsafe.size} ${skipped_unsafe.size === 1 ? 'was' : 'were'} left because breaking ${skipped_unsafe.size === 1 ? 'it' : 'them'} isn't safe (next to water or lava, or holding up something placed)`);
            const why = notes.length ? `: ${notes.join('; ')}` : '';
            if (collected === 0)
                log(bot, `No ${blockType} nearby to collect${why}.`);
            else
                log(bot, `No more ${blockType} nearby to collect${why}.`);
            break;
        }
        const block = blocks[0];
        // Which one it goes for, when it has to go there: live on 1 Dec at 15:22:51, meant to pick up a
        // drop at his feet, a collect tunneled 17 blocks through rock to another ancient debris.
        const far = bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5));
        if (far > 4.5) log(bot, `The nearest ${block.name} to collect is at (${block.position.x}, ${block.position.y}, ${block.position.z}), ${Math.round(far)} blocks away: going to it.`);
        if (skipped_protected.size > 0 && i === 0) reportProtectedSkips(bot, blockType, skipped_protected, block.position);
        if (i === 0) reportMine();
        await bot.tool.equipForBlock(block);
        if (isLiquid) {
            const bucket = bot.inventory.findInventoryItem('bucket');
            if (!bucket) {
                log(bot, `Don't have bucket to harvest ${blockType}.`);
                return false;
            }
            await bot.equip(bucket, 'hand');
        }
        const itemId = bot.heldItem ? bot.heldItem.type : null
        if (!block.canHarvest(itemId)) {
            log(bot, `Don't have right tools to harvest ${blockType}.`);
            return false;
        }
        try {
            let success = false;
            if (isLiquid) {
                success = await useToolOnBlock(bot, 'bucket', block);
            }
            else if (mc.mustCollectManually(blockType)) {
                await goToPosition(bot, block.position.x, block.position.y, block.position.z, 2);
                const had = world.getInventoryCounts(bot);
                await bot.dig(block);
                await waitForDrop(bot, block.position, had);
                await pickupNearbyItems(bot);
                success = true;
            }
            else if (digFromHere(bot, block)) {
                // Already in reach with nothing in between: dig it from where he stands. The plugin
                // searches a path first even then, and standing in a fence gate that search timed out
                // twice for the gate itself (11:51 on 1 Dec), while his own bot.dig broke it at once.
                const had = world.getInventoryCounts(bot);
                await bot.dig(block);
                await waitForDrop(bot, block.position, had);
                await pickupNearbyItems(bot);
                success = true;
            }
            else {
                // Walk to it the way walks go, around rather than through: the plugin's own rules dug
                // at 1 per block, so it tunnelled whenever that was a little shorter.
                const m = safeMovements(bot);
                m.digCost = 10;
                m.placeCost = 10;
                bot.collectBlock.movements = m;
                const how = await untilStopped(bot, bot.collectBlock.collect(block), COLLECT_ONE_MS);
                if (how !== 'done') {
                    // The plugin has no stop of its own while it waits for a drop to be picked up: drop
                    // its task, or the next collect waits for it forever.
                    try { bot.collectBlock.targets?.clear?.(); } catch { /* nothing queued */ }
                    try { bot.pathfinder.setGoal(null); } catch { /* not walking */ }
                    if (how === 'stopped') break;
                    log(bot, `Gave up on the ${block.name} at (${block.position.x},${block.position.y},${block.position.z}): getting it and its drop took over ${COLLECT_ONE_MS / 1000} s.`);
                    break;
                }
                success = true;
            }
            // collect() also returns when its walk was stopped; count only blocks really gone.
            if (success && !isLiquid) {
                const now = bot.blockAt(block.position);
                if (now && now.name === block.name) {
                    success = false;
                    log(bot, `The ${block.name} at (${block.position.x},${block.position.y},${block.position.z}) is still there.`);
                }
            }
            if (success) {
                collected++;
                minedAt.push(block.position.clone());
            }
            await autoLight(bot);
        }
        catch (err) {
            if (err.name === 'NoChests') {
                // The plugin throws this when the bag has no free slot, often right after it broke
                // the block, whose drops then stay on the floor (14:56 lapis_ore, "Collected 0").
                const p = block.position;
                const now = bot.blockAt(p);
                if (now && now.name !== block.name) {
                    const drops = Object.values(bot.entities || {}).filter(e => e.name === 'item' && e.position.distanceTo(p.offset(0.5, 0.5, 0.5)) < 3);
                    log(bot, `The ${block.name} at (${p.x},${p.y},${p.z}) was broken, but collecting stopped there: your inventory has no free slot.`
                        + (drops.length ? ` Its drops were not picked up and lie on the ground there.` : ''));
                }
                else
                    log(bot, `Stopped collecting ${blockType}: your inventory has no free slot.`);
                break;
            }
            else {
                if (bot.interrupt_code) break; // a stop rejects the walk: stop here, don't start the next block
                // The way there can open it up and still end in a failed search: live on 1 Dec at
                // 15:40:55 the walk dug the two netherrack in front of an ancient debris one block from
                // him, then "came no closer (about 1 blocks from it)", and his own code dug the debris at
                // once. In reach and in view now: dig it from here.
                const now = bot.blockAt(block.position);
                if (now?.name === block.name && digFromHere(bot, now)) {
                    try {
                        const had = world.getInventoryCounts(bot);
                        await bot.dig(now);
                        await waitForDrop(bot, block.position, had);
                        await pickupNearbyItems(bot);
                    } catch { /* said below, as before */ }
                    if (bot.blockAt(block.position)?.name !== block.name) {
                        collected++;
                        minedAt.push(block.position.clone());
                        continue;
                    }
                }
                log(bot, `Failed to collect ${blockType}: ${walkWhy(err)}.`);
                continue;
            }
        }
        
        if (bot.interrupt_code)
            break;  
    }
    log(bot, `Collected ${collected} ${blockType}.`);
    bot._collect_dug = { n: collected, at: minedAt.map(p => p.clone()), types: blocktypes };
    // Ores and logs come in veins and trees: say what is left of the ones you started on, so they get
    // finished instead of half left behind.
    if (minedAt.length && blocktypes.some(n => /_ore$|_log$|_stem$|ancient_debris/.test(n))) {
        const rest = world.connectedRemaining(bot, minedAt, blocktypes, 64).filter(q => !protectedAreaAt(q));
        if (rest.length) {
            const me = bot.entity.position;
            rest.sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
            const what = blocktypes.some(n => /_ore$|ancient_debris/.test(n)) ? 'vein' : 'tree';
            log(bot, `${rest.length}${rest.length >= 64 ? '+' : ''} more ${blockType} left in the same ${what}: ` +
                rest.slice(0, 4).map(q => `(${q.x},${q.y},${q.z})`).join(' ') + (rest.length > 4 ? ' ...' : '') + '.');
        }
    }
    return collected > 0;
}

// A block he can break from where he stands: within 4.5 blocks of his eyes, nothing in the way
// (mineflayer's canSeeBlock), and a free bag slot for what drops (a full bag goes the plugin's way,
// which says so).
function digFromHere(bot, block) {
    if (!block?.position || !bot.entity?.position) return false;
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    if (eye.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) return false;
    if (typeof bot.inventory?.emptySlotCount === 'function' && bot.inventory.emptySlotCount() === 0) return false;
    try { if (typeof bot.canSeeBlock !== 'function' || bot.canSeeBlock(block)) return true; } catch { /* look at its faces */ }
    return faceInView(bot, block, eye);
}

// Whether any face of the block that is open to air can be seen from his eyes. canSeeBlock looks only
// at the middle of the block, which a corner hides: live on 1 Dec at 15:19:45 ancient debris one
// block diagonal from him in a tunnel went to a path search that "came no closer (about 1 blocks)",
// and his code then mined it at once.
function faceInView(bot, block, eye) {
    if (typeof bot.world?.raycast !== 'function') return false;
    const c = block.position.offset(0.5, 0.5, 0.5);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const next = bot.blockAt(block.position.offset(dx, dy, dz));
        if (!next || next.boundingBox !== 'empty') continue; // that face is against a block
        const aim = c.offset(dx * 0.49, dy * 0.49, dz * 0.49);
        const dir = aim.minus(eye);
        const range = dir.norm();
        if (range > 4.5) continue;
        try {
            const hit = bot.world.raycast(eye, dir.normalize(), range + 0.3);
            if (hit?.position?.equals(block.position)) return true;
        } catch { /* try the next face */ }
    }
    return false;
}

// A block's drop shows up a moment after the block breaks: wait for it to show (or to reach the bag)
// before looking for drops to pick up. Live on 1 Dec at 15:02:10 the look right after the dig said
// "No dropped items within 8 blocks to pick up.", and the obsidian reached his bag a second later.
async function waitForDrop(bot, pos, had, ms = 1200) {
    const c = pos.offset(0.5, 0.5, 0.5);
    const t0 = Date.now();
    while (Date.now() - t0 < ms && !bot.interrupt_code) {
        const now = world.getInventoryCounts(bot);
        if (Object.entries(now).some(([n, k]) => k > (had[n] || 0))) return 'bag';
        if (Object.values(bot.entities || {}).some(e => e?.name === 'item' && e.position?.distanceTo?.(c) < 2.5 && !ledger.isPileItem(bot, e)))
            return 'ground';
        await new Promise(r => setTimeout(r, 100));
    }
    return null;
}

// A walk inside another skill that fails says so in one line, as !goToCoordinates does, and the
// skill goes on or stops cleanly. Live on 1 Dec at 13:15:50 picking up items ended in "!!Code threw
// exception!! Error: Error: no way closer to the goal was found from here", and !collectBlocks said
// "Failed to collect oak_log: Timeout: Took to long to decide path to goal!".
export function walkWhy(err) {
    const m = String(err?.message ?? err).replace(/^(Error|Timeout|NoPath|GoalChanged|PathStopped): /, '').replace(/[.!\s]+$/, '');
    if (/took to long to decide path/i.test(m)) return 'no way there was found in time';
    if (/goal was changed/i.test(m)) return 'the walk was stopped';
    return m;
}

async function walkWithin(bot, goal, what) {
    try {
        await goToGoal(bot, goal);
        return true;
    } catch (err) {
        if (bot.interrupt_code) log(bot, `Stopped on the way to ${what}: you were told to stop.`);
        else log(bot, `Could not get to ${what}: ${walkWhy(err)}. You are at ${creatures.fmtPos(bot.entity.position)}.`);
        return false;
    }
}

export async function pickupNearbyItems(bot) {
    /**
     * Pick up all nearby items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the items were picked up, false otherwise.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    const distance = 8;
    const getNearestItem = bot => bot.nearestEntity(entity => entity.name === 'item' && !ledger.isPileItem(bot, entity) && bot.entity.position.distanceTo(entity.position) < distance);
    const before = world.getInventoryCounts(bot);
    let nearestItem = getNearestItem(bot);
    const seen = nearestItem != null;
    let left = null;
    while (nearestItem) {
        let movements = safeMovements(bot);
        movements.canDig = false;
        bot.pathfinder.setMovements(movements);
        const p = nearestItem.position;
        if (!await walkWithin(bot, new pf.goals.GoalFollow(nearestItem, 1), `the dropped item at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`)) {
            left = nearestItem;
            break;
        }
        // A drop can be picked up only half a second after it fell: wait (up to 1 s) for it to go.
        await new Promise(resolve => setTimeout(resolve, 200));
        for (let w = 0; w < 8 && bot.entities?.[nearestItem.id] && !bot.interrupt_code; w++)
            await new Promise(resolve => setTimeout(resolve, 100));
        let prev = nearestItem;
        nearestItem = getNearestItem(bot);
        if (prev === nearestItem) {
            left = prev;
            break;
        }
    }
    // Say what this step really got. It used to count items walked to, and said "Picked up 0 items."
    // next to "+2 leather, +3 beef" that had come in during the fight.
    const after = world.getInventoryCounts(bot);
    const gained = Object.entries(after).filter(([n, c]) => c > (before[n] || 0)).map(([n, c]) => `${c - (before[n] || 0)} ${n}`);
    if (gained.length) log(bot, `Picked up ${gained.join(', ')}.`);
    else if (!seen) log(bot, `No dropped items within ${distance} blocks to pick up.`);
    else if (!left) log(bot, `Picked up nothing: the dropped items nearby are gone.`);
    if (left) {
        let name = 'item';
        try { name = left.getDroppedItem?.()?.name || name; } catch (err) { /* unknown item */ }
        const p = left.position;
        const full = typeof bot.inventory?.emptySlotCount === 'function' && bot.inventory.emptySlotCount() === 0;
        log(bot, `A dropped ${name} at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}) was not picked up${full ? ': your inventory is full (0 free slots)' : ''}.`);
    }
    return true;
}


// Why breaking the block at p would let lava at him, or null. Lava right above it or on a side flows
// into the space opened (the rule collectBlock keeps too, and as there, obsidian is left out of it:
// it forms where lava met water, so taking it beside lava is how it is mined). Breaking the floor
// under his feet drops him, so the floor he would land on counts for every block. On 1 Dec he dug
// beside the lava pool for obsidian (15:01) and at 15:15 started a staircase down to y15 in the
// nether for ancient debris.
export function lavaAgainst(bot, p) {
    const lavaAt = (dx, dy, dz) => {
        const b = bot.blockAt(p.offset(dx, dy, dz));
        return b && b.name === 'lava' ? b.position : null;
    };
    const fmt = (q) => `(${q.x}, ${q.y}, ${q.z})`;
    const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    let q;
    if (bot.blockAt(p)?.name !== 'obsidian') {
        if ((q = lavaAt(0, 1, 0))) return `lava at ${fmt(q)} is right above it and would pour in`;
        for (const [dx, dz] of SIDES) if ((q = lavaAt(dx, 0, dz))) return `lava at ${fmt(q)} is right beside it and would flow in`;
    }
    const feet = bot.entity?.position?.floored?.();
    if (feet && p.x === feet.x && p.z === feet.z && p.y === feet.y - 1) {
        // His floor: down through open space to where he would land.
        for (let dy = -1; dy > -6; dy--) {
            const b = bot.blockAt(p.offset(0, dy, 0));
            if (!b || b.boundingBox !== 'empty') break;
            if (b.name === 'lava') return `it is the floor under you, and you would fall into lava at ${fmt(b.position)}`;
            for (const [dx, dz] of SIDES)
                if ((q = lavaAt(dx, dy, dz) || lavaAt(dx, dy - 1, dz))) return `it is the floor under you, and you would land beside lava at ${fmt(q)}`;
        }
    }
    return null;
}

async function breakBlockAtRaw(bot, x, y, z) {
    /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.x);
     **/

    if (x == null || y == null || z == null) throw new Error('Invalid position to break block at.');
    let block = bot.blockAt(Vec3(x, y, z));
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        if (bot.entity.position.distanceTo(block.position) > 4.5) {
            let pos = block.position;
            let movements = safeMovements(bot);
            movements.canPlaceOn = false;
            movements.allow1by1towers = false;
            bot.pathfinder.setMovements(movements);
            if (!await walkWithin(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4), `the ${block.name} at (${pos.x}, ${pos.y}, ${pos.z})`)) return false;
        }
        const lava = lavaAgainst(bot, block.position);
        if (lava) {
            log(bot, `Not breaking the ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${lava}.`);
            return false;
        }
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                log(bot, `Don't have right tools to break ${block.name}.`);
                return false;
            }
        }
        await bot.dig(block, true);
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else {
        log(bot, `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
        return false;
    }
    return true;
}


// ---- Placing a block in a given state (which way it faces, upper or lower half, lying along an axis).
// The game decides a placed block's state from how the player clicks: which way the player looks,
// which face of which neighbour is clicked, and where on that face. This code knows no block's rule.
// It tries a way that should work, reads the state the server gave the block, and keeps what it saw
// per block type (bots/<name>/learned/placement.json), so a wrong guess is made once and fixed.
const DIRS = {
    north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0),
    west: new Vec3(-1, 0, 0), up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0),
};
const dirName = (v) => Object.keys(DIRS).find(k => DIRS[k].equals(v));
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east', up: 'down', down: 'up' };
// The ways a "facing" can follow from the click: the way the player looks, the other way, the face
// clicked (pointing out of the neighbour clicked), or the other way from that.
const FACING_RULES = {
    look: (o) => o.look,
    look_back: (o) => OPPOSITE[o.look],
    face: (o) => o.face,
    face_back: (o) => OPPOSITE[o.face],
};
const PLACEMENT_FILE = (bot) => `./bots/${bot.username}/learned/placement.json`;

function placementMemory(bot) {
    if (!bot._placement_memory) {
        bot._placement_memory = {};
        try {
            const f = PLACEMENT_FILE(bot);
            if (fs.existsSync(f)) bot._placement_memory = JSON.parse(fs.readFileSync(f, 'utf8')) || {};
        } catch { bot._placement_memory = {}; }
    }
    return bot._placement_memory;
}

function rememberPlacement(bot, name, obs) {
    const mem = placementMemory(bot);
    const list = (mem[name] ||= []);
    list.push(obs);
    if (list.length > 12) list.splice(0, list.length - 12);
    try {
        const f = PLACEMENT_FILE(bot);
        fs.mkdirSync(f.replace(/\/[^/]+$/, ''), { recursive: true });
        fs.writeFileSync(f, JSON.stringify(mem, null, 1));
    } catch { /* memory only */ }
}

// The facing rules still possible for a block type, given what was seen when placing it before.
function facingRulesFor(bot, name) {
    const seen = (placementMemory(bot)[name] || []).filter(o => o.facing);
    const ok = Object.keys(FACING_RULES).filter(r => seen.every(o => FACING_RULES[r](o) === o.facing));
    return ok.length ? ok : Object.keys(FACING_RULES); // nothing fits (the game's rule is odd): start over
}

// Ways to click for a wanted state, best first: [{ ref, face (Vec3 out of ref), look (dir name), half }].
function placementOptions(bot, name, props, dest) {
    const rules = facingRulesFor(bot, name);
    const out = [];
    for (const [fname, d] of Object.entries(DIRS)) {
        const ref = bot.blockAt(dest.minus(d));
        if (!ref || ledger.isEmptyBlock(ref.name)) continue;
        const face = fname; // the face clicked points from ref toward dest
        let score = 0;
        // Facing: the look direction is free, the face is not. Count the rules this click satisfies.
        let look = null;
        if (props.facing && DIRS[props.facing]) {
            const want = props.facing;
            const looks = Object.keys(DIRS);
            let best = -1;
            // Rules still possible, the commoner ones weighing a little more when nothing is known yet.
            const prior = { look: 1, look_back: 0.9, face: 0.8, face_back: 0.7 };
            const total = rules.reduce((a, r) => a + prior[r], 0);
            for (const l of looks) {
                if ((l === 'up' || l === 'down') && want !== 'up' && want !== 'down') continue;
                const n = rules.filter(r => FACING_RULES[r]({ look: l, face }) === want).reduce((a, r) => a + prior[r], 0);
                if (n > best) { best = n; look = l; }
            }
            score += best * 10 / total;
        }
        // Axis: a log lies along the axis of the face clicked.
        if (props.axis) score += (props.axis === 'y' ? fname === 'up' || fname === 'down' : props.axis === 'x' ? fname === 'east' || fname === 'west' : fname === 'north' || fname === 'south') ? 10 : 0;
        // Upper or lower half: from the face clicked, or where on a side face.
        const halfWant = props.half === 'top' || props.type === 'top' ? 'top' : props.half === 'bottom' || props.type === 'bottom' ? 'bottom' : null;
        let half;
        if (halfWant) {
            if (fname === 'up') score += halfWant === 'bottom' ? 6 : -10;      // clicked the top of the block below
            else if (fname === 'down') score += halfWant === 'top' ? 6 : -10;  // clicked the underside of the block above
            else { half = halfWant; score += 5; }
        }
        if (!look) look = fname === 'up' || fname === 'down' ? null : fname; // default: look the way of placing
        out.push({ ref, face: d, faceName: fname, look, half, score });
    }
    return out.sort((a, b) => b.score - a.score);
}

async function clickToPlace(bot, block_item, opt, dest) {
    await bot.equip(block_item, 'hand');
    if (opt.look) {
        const eye = bot.entity.position.offset(0, bot.entity.height, 0);
        await bot.lookAt(eye.plus(DIRS[opt.look].scaled(5)), true);
    } else {
        await bot.lookAt(opt.ref.position.offset(0.5, 0.5, 0.5), true);
    }
    await new Promise(r => setTimeout(r, 120)); // let the look reach the server before the click
    const interactable = /crafting_table|chest|barrel|furnace|smoker|anvil|table|door|gate|trapdoor|bed|lever|button|shulker|hopper|dispenser|dropper|loom|grindstone|stonecutter|cartography|smithing|enchanting|brewing|beacon|note_block|repeater|comparator|bell|cake|composter|lectern/.test(opt.ref.name);
    if (interactable) bot.setControlState('sneak', true);
    try {
        await bot._placeBlockWithOptions(opt.ref, opt.face, { half: opt.half, forceLook: 'ignore', swingArm: 'right' });
    } finally {
        if (interactable) bot.setControlState('sneak', false);
    }
    await new Promise(r => setTimeout(r, 200));
    return bot.blockAt(dest);
}

// Places name at dest so that it gets props. Returns true when the block there has them.
async function placeInState(bot, name, props, dest, block_item) {
    const want = specText(name, props);
    for (let attempt = 0; attempt < 2; attempt++) {
        const opts = placementOptions(bot, name, props, dest);
        if (!opts.length) {
            log(bot, `Cannot place ${want} at ${dest}: nothing to place on.`);
            return false;
        }
        const opt = opts[0];
        let now;
        try {
            now = await clickToPlace(bot, block_item, opt, dest);
        } catch (err) {
            now = bot.blockAt(dest);
            if (!now || now.name !== name) {
                log(bot, `Failed to place ${want} at ${dest}${now && !ledger.isEmptyBlock(now.name) ? `: ${now.name} is there now` : ''}.`);
                return false;
            }
        }
        if (!now || now.name !== name) {
            log(bot, `Failed to place ${want} at ${dest}: ${now?.name ?? 'nothing'} is there.`);
            return false;
        }
        const got = blockProps(now);
        if (props.facing && got.facing && opt.look) rememberPlacement(bot, name, { look: opt.look, face: opt.faceName, facing: got.facing });
        const wrong = propMismatches(now, props);
        if (!wrong.length) {
            log(bot, `Placed ${want} at ${dest}.`);
            return true;
        }
        const says = wrong.map(w => `${w.key} ${w.now} (wanted ${w.want})`).join(', ');
        // Only what the click decides is worth a second try; the rest (stairs' shape, a door's hinge,
        // fences' links) follows from the neighbours.
        const fixable = wrong.some(w => ['facing', 'half', 'type', 'axis'].includes(w.key));
        const haveMore = (world.getInventoryCounts(bot)[block_item.name] || 0) > 0;
        if (attempt === 0 && fixable && haveMore && await breakBlockAt(bot, dest.x, dest.y, dest.z)) {
            log(bot, `Placed ${name} at ${dest} but it came out ${says}; took it down to place it again.`);
            await new Promise(r => setTimeout(r, 250));
            continue;
        }
        log(bot, `Placed ${name} at ${dest}, but it is ${says}.` + (fixable ? '' : ' That part follows from the blocks next to it, not from how it is placed.'));
        return false;
    }
    return false;
}

async function placeBlockRaw(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false) {
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     **/

    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (blockType === 'air') {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }
    // A block in a given state: "oak_stairs[facing=east,half=top]".
    const spec = parseSpec(blockType);
    const wantProps = spec.props;
    const hasState = Object.keys(wantProps).length > 0;
    if (hasState) {
        const bad = badProps(bot.registry, spec.name, wantProps);
        if (bad.length) {
            log(bot, `Cannot place ${blockType}: ${bad.join('; ')}.`);
            return false;
        }
        if (bot.modes.isOn('cheat') && !dontCheat) {
            bot.chat(`/setblock ${target_dest.x} ${target_dest.y} ${target_dest.z} ${specText(spec.name, wantProps)}`);
            log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
            return true;
        }
        blockType = spec.name;
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {
        if (bot.restrict_to_inventory) {
            let block = bot.inventory.findInventoryItem(blockType);
            if (!block) {
                log(bot, `Cannot place ${blockType}, you are restricted to your current inventory.`);
                return false;
            }
        }

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        if (blockType.includes('torch') && placeOn !== 'bottom') {
            // insert wall_ before torch
            blockType = blockType.replace('torch', 'wall_torch');
            if (placeOn !== 'side' && placeOn !== 'top') {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType.includes('button') || blockType === 'lever') {
            if (placeOn === 'top') {
                blockType += `[face=ceiling]`;
            }
            else if (placeOn === 'bottom') {
                blockType += `[face=floor]`;
            }
            else {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
            blockType += `[facing=${face}]`;
        }
        if (blockType.includes('stairs')) {
            blockType += `[facing=${face}]`;
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.includes('door'))
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + blockType + '[half=upper]');
        if (blockType.includes('bed'))
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z-1) + ' ' + blockType + '[part=head]');
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    let item_name = blockType;
    if (item_name == "redstone_wire")
        item_name = "redstone";
    else if (item_name === 'water') {
        item_name = 'water_bucket';
    }
    else if (item_name === 'lava') {
        item_name = 'lava_bucket';
    }
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative' && !bot.restrict_to_inventory) {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        log(bot, `Don't have any ${item_name} to place.`);
        return false;
    }

    const targetBlock = bot.blockAt(target_dest);
    if ((targetBlock.name === blockType && (!hasState || propMismatches(targetBlock, wantProps).length === 0)) || (targetBlock.name === 'grass_block' && blockType === 'dirt')) {
        log(bot, `${blockType} already at ${targetBlock.position}.`);
        return false;
    }
    // Air, liquids, and the game's replaceable blocks (grass, leaf litter, snow layers...): a placed
    // block goes into their spot, so they are no block in the way and nothing to place against.
    const empty_blocks = { includes: (name) => ledger.isEmptyBlock(name) };
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));

    let soft = null; // a replaceable block next to the spot: placing against it would put the block in its place
    for (let d of dirs) {
        const block = bot.blockAt(target_dest.plus(d));
        if (!block) continue;
        if (!empty_blocks.includes(block.name)) {
            buildOffBlock = block;
            faceVec = new Vec3(-d.x, -d.y, -d.z); // invert
            break;
        }
        if (!soft && ledger.isSoftBlock(block.name)) soft = block;
    }
    if (!buildOffBlock) {
        const p = soft?.position;
        log(bot, `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on` + (soft
            ? ` (the ${soft.name} at (${p.x}, ${p.y}, ${p.z}) holds nothing up: a block placed against it goes into its spot).` : '.'));
        return false;
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        const tp = targetBlock.position;
        const from = bot.entity.position.clone();
        let goal = new pf.goals.GoalNear(tp.x, tp.y, tp.z, 2);
        let inverted_goal = new pf.goals.GoalInvert(goal);
        // Out of the way, never by digging down: live on 1 Dec at 15:45:24 a fillBox over his own
        // cells in a 1x1 shaft in the nether dug the 3 blocks under him to step aside, and at 15:45:31
        // two more, and nothing in the result said he had moved.
        const aside = keepLavaShut(bot, safeMovements(bot));
        const floorY = Math.floor(from.y);
        aside.exclusionAreasBreak.push((b) => (b?.position && b.position.y < floorY) ? 100 : 0);
        bot.pathfinder.setMovements(aside);
        try {
            await bot.pathfinder.goto(inverted_goal);
        } catch (err) {
            if (bot.interrupt_code) throw err;
            log(bot, `Cannot place ${blockType} at (${tp.x}, ${tp.y}, ${tp.z}): you stand there, and no way out of the way was found without digging down (${walkWhy(err)}).`);
            return false;
        }
        const to = bot.entity.position;
        if (to.distanceTo(from) > 0.5)
            log(bot, `Moved you out of the way of (${tp.x}, ${tp.y}, ${tp.z}): from (${from.x.toFixed(1)}, ${from.y.toFixed(1)}, ${from.z.toFixed(1)}) to (${to.x.toFixed(1)}, ${to.y.toFixed(1)}, ${to.z.toFixed(1)}).`);
        // In a 1x1 shaft the only way out is up, and the pathfinder builds up under him, which
        // fills the target (14:57: "Failed to place granite", and he thought blocks went missing).
        const now = bot.blockAt(target_dest);
        if (now && !empty_blocks.includes(now.name)) {
            if (ledger.placedNameMatches(blockType, now.name)) {
                log(bot, `Placed ${blockType} at ${target_dest} while moving you out of the way.`);
                return true;
            }
            log(bot, `Cannot place ${blockType} at ${target_dest}: moving you out of the way put ${now.name} there.`);
            return false;
        }
    }
    if (bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
        // too far
        let pos = targetBlock.position;
        let movements = safeMovements(bot);
        bot.pathfinder.setMovements(movements);
        if (!await walkWithin(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4), `within reach of (${pos.x}, ${pos.y}, ${pos.z}) to place ${blockType}`)) return false;
    }

    if (hasState) return await placeInState(bot, blockType, wantProps, target_dest, block_item);

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            await useToolOnBlock(bot, item_name, buildOffBlock);
        }
        else {
            await bot.equip(block_item, 'hand');
            await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            // Clicking a crafting table, chest, furnace, door... opens or toggles it instead of
            // placing against it, unless the player sneaks (seen live at the cottage).
            const interactable = /crafting_table|chest|barrel|furnace|smoker|anvil|table|door|gate|trapdoor|bed|lever|button|shulker|hopper|dispenser|dropper|loom|grindstone|stonecutter|cartography|smithing|enchanting|brewing|beacon|note_block|repeater|comparator|bell|cake|composter|lectern/.test(buildOffBlock.name);
            if (interactable) bot.setControlState('sneak', true);
            try {
                await bot.placeBlock(buildOffBlock, faceVec);
            } finally {
                if (interactable) bot.setControlState('sneak', false);
            }
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        const now = bot.blockAt(target_dest);
        const there = now && !empty_blocks.includes(now.name) ? `: ${now.name} is there now` : '';
        log(bot, `Failed to place ${blockType} at ${target_dest}${there}.`);
        return false;
    }
}

export async function equip(bot, itemName) {
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            log(bot, `You do not have any ${itemName} to equip.`);
            return false;
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

export async function discard(bot, itemName, num=-1) {
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    // Food and fuel are kept the first time, with why; a second call throws them away (discard_check.js).
    const keep = discardHold(bot, itemName, num);
    if (keep) {
        log(bot, keep);
        return false;
    }
    let discarded = 0;
    while (true) {
        let item = bot.inventory.findInventoryItem(itemName);
        if (!item) {
            break;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.toss(item.type, null, to_discard);
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    if (discarded === 0) {
        log(bot, `You do not have any ${itemName} to discard.`);
        return false;
    }
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

export async function putInChest(bot, itemName, num=-1) {
    /**
     * Put the given item in the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to put in the chest.
     * @param {number} num, the number of items to put in the chest. Defaults to -1, which puts all items.
     * @returns {Promise<boolean>} true if the item was put in the chest, false otherwise.
     * @example
     * await skills.putInChest(bot, "oak_log");
     **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item) {
        log(bot, `You do not have any ${itemName} to put in the chest.`);
        return false;
    }
    let to_put = num === -1 ? item.count : Math.min(num, item.count);
    await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
    const chestContainer = await bot.openContainer(chest);
    try {
        await chestContainer.deposit(item.type, null, to_put);
        containers.noteOpened(bot, chest, chestContainer);
    } finally {
        // also close it when deposit throws (a full chest), or later clicks go into the chest
        if (bot.currentWindow === chestContainer) chestContainer.close();
    }
    log(bot, `Successfully put ${to_put} ${itemName} in the chest at ${chestAt(chest)}.`);
    return true;
}

export async function takeFromChest(bot, itemName, num=-1) {
    /**
     * Take the given item from the nearest chest, potentially from multiple slots.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to take from the chest.
     * @param {number} num, the number of items to take from the chest. Defaults to -1, which takes all items.
     * @returns {Promise<boolean>} true if the item was taken from the chest, false otherwise.
     * @example
     * await skills.takeFromChest(bot, "oak_log");
     * **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
    const chestContainer = await bot.openContainer(chest);
    
    // Find all matching items in the chest
    let matchingItems = chestContainer.containerItems().filter(item => item.name === itemName);
    if (matchingItems.length === 0) {
        containers.noteOpened(bot, chest, chestContainer);
        log(bot, `Could not find any ${itemName} in the chest at ${chestAt(chest)} (it has: ${containers.contentsText(chestContainer.containerItems())}).`);
        await chestContainer.close();
        return false;
    }
    
    let totalAvailable = matchingItems.reduce((sum, item) => sum + item.count, 0);
    let remaining = num === -1 ? totalAvailable : Math.min(num, totalAvailable);
    let totalTaken = 0;
    
    // Take items from each slot until we've taken enough or run out
    try {
        for (const item of matchingItems) {
            if (remaining <= 0) break;

            let toTakeFromSlot = Math.min(remaining, item.count);
            await chestContainer.withdraw(item.type, null, toTakeFromSlot);

            totalTaken += toTakeFromSlot;
            remaining -= toTakeFromSlot;
        }
    } finally {
        try { containers.noteOpened(bot, chest, chestContainer); } catch { /* best effort */ }
        // also close it when withdraw throws (a full inventory), or later clicks go into the chest
        if (bot.currentWindow === chestContainer) chestContainer.close();
    }
    log(bot, `Successfully took ${totalTaken} ${itemName} from the chest at ${chestAt(chest)}.`);
    return totalTaken > 0;
}

const chestAt = (chest) => `(${chest.position.x}, ${chest.position.y}, ${chest.position.z})`;

export async function viewChest(bot) {
    /**
     * View the contents of the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the chest was viewed, false otherwise.
     * @example
     * await skills.viewChest(bot);
     * **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
    const before = containers.openedBeforeWords(bot, chest.position);
    const chestContainer = await bot.openContainer(chest);
    let items = chestContainer.containerItems();
    containers.noteOpened(bot, chest, chestContainer);
    // Which chest: the nearest one is opened, and in a place with several he could not tell which
    // he had searched (live on 19 Dec at 11:10:38 he opened a searched bastion chest again).
    if (items.length === 0) {
        log(bot, `The chest at ${chestAt(chest)} is empty.`);
    }
    else {
        log(bot, `The chest at ${chestAt(chest)} contains:`);
        for (let item of items) {
            log(bot, `${item.count} ${item.name}`);
        }
    }
    if (before) log(bot, before);
    await chestContainer.close();
    const others = containers.unopenedNearText(bot, 32);
    log(bot, others ? `Chests near you that you have not opened: ${others}. !viewChest opens the nearest chest, so go next to one first.` : 'You have opened every chest within 32 blocks.');
    return true;
}

export async function consume(bot, itemName="") {
    /**
     * Eat/drink the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.eat(bot, "apple");
     **/
    let item, name;
    if (itemName) {
        item = bot.inventory.findInventoryItem(itemName);
        name = itemName;
    }
    if (!item) {
        log(bot, `You do not have any ${name} to eat.`);
        return false;
    }
    await bot.equip(item, 'hand');
    try {
        await bot.consume();
    } catch (err) {
        if (/food is full/i.test(err.message)) {
            log(bot, `Not eaten: your food bar is full (${bot.food ?? 20}/20), and ${item.name} can only be eaten when you are hungry.`);
            return false;
        }
        throw err;
    }
    log(bot, `Consumed ${item.name}.`);
    return true;
}


export async function giveToPlayer(bot, itemType, username, num=1) {
    /**
     * Give one of the specified item to the specified player
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was given, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    if (bot.username === username) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    let player = bot.players[username]?.entity;
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }
    const what = `give ${num} ${itemType} to ${username}`;
    await goToPlayer(bot, username, 3);
    // if we are 2 below the player
    if (bot.entity.position.y < player.position.y - 1) {
        await goToPlayer(bot, username, 1);
    }
    // Very close: step back a little so the throw clears him, then throw anyway. It used to refuse
    // with "too close" (twice at 15:06 in a cave, with Simon standing there asking for it).
    if (bot.entity.position.distanceTo(player.position) < 2) {
        let timer;
        await Promise.race([
            moveAwayFromEntity(bot, player, 3).catch(() => {}),
            new Promise(resolve => { timer = setTimeout(resolve, 3000); }),
        ]);
        clearTimeout(timer);
        bot.pathfinder.setGoal(null);
        if (bot.interrupt_code) return false;
    }

    await bot.lookAt(player.position.offset(0, 1, 0));
    // Listen for the player's pickup the whole time. A once() listener was used up by any pickup,
    // including his own, and then "it was never received" was reported for items that were.
    const countOf = () => world.getInventoryCounts(bot)[itemType] || 0;
    const droppedName = (e) => { try { return e.getDroppedItem?.()?.name; } catch (err) { return undefined; } };
    let given = false;
    const onCollect = (collector, collected) => {
        if (collector?.username === username && [undefined, itemType].includes(droppedName(collected))) given = true;
    };
    bot.on('playerCollect', onCollect);
    try {
        const had = countOf();
        if (!(await discard(bot, itemType, num))) return false;
        const tossed = had - countOf();
        // Thrown items can be picked up only after 2 s.
        const start = Date.now();
        while (!given && !bot.interrupt_code && Date.now() - start < 5000)
            await new Promise(resolve => setTimeout(resolve, 250));
        // The outcome goes into the result check too, which is kept when the command is stopped
        // (15:07: Simon caught 64 cobbled_deepslate, and Yosi, told nothing, said the throw failed).
        if (given) {
            log(bot, `${username} received ${itemType}.`);
            ledger.record(bot, 'ok', what);
            return true;
        }
        const back = countOf() - (had - tossed);
        const drops = Object.values(bot.entities).filter(e => e.name === 'item'
            && e.position.distanceTo(bot.entity.position) < 12 && [undefined, itemType].includes(droppedName(e)));
        const early = bot.interrupt_code ? `stopped before ${username} was seen picking it up` : 'it was not picked up within 5 s';
        let why;
        if (back >= tossed)
            why = `${early}, and it came back into your inventory`;
        else if (drops.length) {
            // Left for the player: item collecting won't take it back.
            if (!bot.discarded_items || bot.discarded_items.size > 1000) bot.discarded_items = new Set();
            for (const e of drops) bot.discarded_items.add(e.id);
            const p = drops[0].position;
            const target = bot.players[username]?.entity;
            const away = target ? `, ${Math.round(p.distanceTo(target.position))} blocks from ${username}` : '';
            why = `${early}. It lies on the ground at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})${away}${back > 0 ? `; ${back} came back into your inventory` : ''}`;
        }
        else
            why = `${early}, and it is not on the ground near you any more`;
        log(bot, `Failed to give ${itemType} to ${username}: ${why}.`);
        ledger.record(bot, 'failed', what, null, why);
        return false;
    } finally {
        bot.removeListener('playerCollect', onCollect);
    }
}

export function walkingMovements(bot) {
    // Walking only: no digging and no blocks placed (no pillars, no bridges).
    const m = safeMovements(bot);
    m.canDig = false;
    m.allow1by1towers = false;
    m.scafoldingBlocks = [];
    return m;
}

// A walk never drowns him. Live on 1 Dec at 13:00:49 a hop to a spot over a lake left him on the lake
// floor under it for 20 s, until his air was down to 5 of 20 and a mode pulled him out. Walks now plan
// his air: a way under water is taken only with the air to swim it (the pathfinder counts it), and
// is planned again from his real air at each new search. This is the backstop: when his air is down
// to AIR_LOW on a planned dive (12 s at most), or to AIR_SINKING when he sank where the walk did not
// mean to go under (7 s at most), the walk stops, he comes up and walks onto dry ground nearby, and
// then the walk says what happened.
const AIR_LOW = 6; // of 20: about 4 s of air left, on a dive the walk planned
const AIR_SINKING = 15; // of 20: sinking where the walk did not mean to go under (or 7 s of it)
function headUnderWater(bot) {
    try { return world.isWet(bot.blockAt(bot.entity.position.offset(0, 1.62, 0))); } catch { return false; }
}

function watchUnderwater(bot, onSunk) {
    let since = 0;
    const timer = setInterval(() => {
        try {
            if (!headUnderWater(bot)) { since = 0; return; }
            since ||= Date.now();
            const air = bot.oxygenLevel;
            const planned = bot.pathfinder?.swimmingUnder === true;
            const low = planned ? AIR_LOW : AIR_SINKING;
            if ((air != null && air <= low) || Date.now() - since > (planned ? 12000 : 7000)) {
                clearInterval(timer);
                onSunk({ air: air ?? null, at: bot.entity.position.clone(), secs: Math.max(1, Math.round((Date.now() - since) / 1000)) });
                try { bot.pathfinder.setGoal(null); } catch { /* not walking */ } // a gentle stop never comes while sinking
            }
        } catch { /* ignore */ }
    }, 250);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
}

// Up for air, then onto dry ground within 16 blocks on foot (no digging). Says what happened.
async function outOfWater(bot) {
    let up = await surfaceForAir(bot);
    const p0 = bot.entity.position.floored();
    let surf = p0.y;
    while (surf < p0.y + 24 && world.isWet(bot.blockAt(new Vec3(p0.x, surf + 1, p0.z)))) surf++;
    const spots = world.dryStandingSpots(bot, p0, 16, surf - 2, surf + 4, 24);
    if (spots.length && !bot.interrupt_code) {
        const goal = new pf.goals.GoalCompositeAny(spots.slice(0, 24).map(s => new pf.goals.GoalBlock(s.x, s.y, s.z)));
        const why = await racePath(bot, goal, walkingMovements(bot), 15000);
        if (!why && !bot.entity.isInWater) return `you came up and walked onto dry ground at ${creatures.fmtPos(bot.entity.position)}`;
        if (headUnderWater(bot)) up = await surfaceForAir(bot);
        return `${up ? 'you came up for air' : 'you could not get your head above the water'}, and could not get onto dry ground (${why || 'still in water'}); you are at ${creatures.fmtPos(bot.entity.position)}`;
    }
    return up ? `you came up for air at ${creatures.fmtPos(bot.entity.position)}; there is no dry ground within 16 blocks`
        : `there is no open air straight above you at ${creatures.fmtPos(bot.entity.position)} (air ${bot.oxygenLevel ?? '?'} of 20)`;
}

// A walk ends with his head out of the water, unless the spot asked for is itself under water (to dig
// or pick something up there): then he stays, and the result says how much air he has.
async function endOfWalkInWater(bot, goal) {
    if (!headUnderWater(bot)) return;
    try {
        // Stay under only if no spot higher up in this column, with the head out, would do as well.
        const p = bot.entity.position.floored();
        let stay = goal?.isEnd?.(p);
        for (let dy = 1; stay && dy <= 6; dy++) {
            const q = p.offset(0, dy, 0);
            if (!goal.isEnd(q)) break;
            if (!world.isWet(bot.blockAt(q.offset(0, 1, 0)))) stay = false;
        }
        if (stay) return;
    } catch { /* not a block goal */ }
    await surfaceForAir(bot);
}

function sunkWords(sunk) {
    return `your head was under water for ${sunk.secs} s at ${creatures.fmtPos(sunk.at)}${sunk.air != null ? ` (air ${sunk.air} of 20)` : ''}, so the walk stopped`;
}

export async function walkToGoal(bot, goal, timeoutMs = 60000, opts = {}) {
    /**
     * Walk to a goal without digging or placing blocks. Gives up after timeoutMs, or once he has
     * stood still on the way for opts.stillMs (walkLimits.stillMs by default).
     * opts.avoid: a stepAvoider whose steps the way goes round; the step a walk stood still on is added.
     * opts.onStill(why): told why, when the walk ended for standing still.
     * @returns {Promise<boolean>} true if the goal was reached.
     **/
    // It had no end but the time limit: live on 19 Dec at 12:10-12:13 and 12:14-12:17 two !explore runs
    // at a swamp pond each stood still for the whole 180 s of their three legs ("Walked 0 blocks").
    // A creature following him (on his lead, or after the food in his hand) sets the pace here too,
    // as in goToGoal: live on 1 Dec at 12:48 an !explore of 30 blocks walked 40 in 11 s and left the
    // cow 40 blocks behind.
    const movements = walkingMovements(bot);
    opts.avoid?.on(movements);
    const tow = creatures.followers(bot, { near: 6 });
    if (tow.length) movements.allowSprinting = false;
    bot.pathfinder.setMovements(movements);
    const t0 = Date.now();
    let waits = 0, wetSkips = 0, sunk = null, still = null;
    const air = watchUnderwater(bot, (x) => { sunk = x; });
    try {
        for (;;) {
            if (sunk && !bot.interrupt_code) {
                log(bot, `Stopped: ${sunkWords(sunk)}; ${await outOfWater(bot)}.`);
                return false;
            }
            let timer = null, timedOut = false, behind = null;
            const towWatch = tow.length ? creatures.watchFollowers(bot, tow, (b) => { behind = b; }) : null;
            const stillWatch = watchWalkProgress(bot, goal, (why, next) => {
                if (still) return;
                still = { why, next };
                bot.pathfinder.setGoal(null);
            }, { stillMs: opts.stillMs, noCloserMs: Infinity });
            try {
                await Promise.race([
                    bot.pathfinder.goto(goal),
                    new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error('timed out')); }, Math.max(1000, timeoutMs - (Date.now() - t0))); }),
                ]);
                await endOfWalkInWater(bot, goal);
                return true;
            } catch (err) {
                if (timedOut) bot.pathfinder.setGoal(null);
                if (sunk && !bot.interrupt_code) {
                    log(bot, `Stopped: ${sunkWords(sunk)}; ${await outOfWater(bot)}.`);
                    return false;
                }
                if (still && !bot.interrupt_code) {
                    opts.avoid?.add(still.next);
                    opts.onStill?.(still.why);
                    return false;
                }
                if (behind && !timedOut && !bot.interrupt_code) {
                    if (bot.entity.isInWater && wetSkips++ < 30) continue; // never waits in water: on to dry ground first
                    if (waits++ === 0) log(bot, `Waiting for the ${behind.name} following you: it fell ${behind.d} blocks behind.`);
                    if (waits <= 30 && await creatures.waitForFollower(bot, behind.e) && Date.now() - t0 < timeoutMs) continue;
                    const at = bot.entities?.[behind.e.id]?.position;
                    log(bot, `Stopped at ${creatures.fmtPos(bot.entity.position)}: the ${behind.name} following you fell ${behind.d} blocks behind and did not catch up`
                        + (at ? `; it is at ${creatures.fmtPos(at)}.` : '; it is out of view.'));
                }
                return false;
            } finally {
                clearTimeout(timer);
                towWatch?.stop();
                stillWatch.stop();
            }
        }
    } finally {
        air.stop();
    }
}

export async function goToGoal(bot, goal) {
    /**
     * Navigate to the given goal on foot: no digging and no blocks placed, so it goes around hills and
     * the long way over gaps. It digs or places blocks only while nothing walkable leads anywhere (shut
     * in a pit or a sealed cave), and walks again as soon as a way on foot opens. When the goal can't
     * be reached on foot, it gets as close as walking allows and says so.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     **/
    // Walks dug through hills and bridged dips with dirt whenever that was a little shorter, even
    // after he was told many times to go around (2026-11-30). Digging now needs a reason: no way out.
    // Steps the walk stood still on, planned around for the rest of it (below).
    const avoid = stepAvoider();
    const onFoot = avoid.on(walkingMovements(bot));
    // A creature following him (on his lead, or after the food in his hand) is walked at its pace: no
    // sprinting, and the walk waits when it falls behind. Live on 1 Dec he walked 330 blocks with a cow
    // on a lead that broke on the way, and twice more lost a cow by going too fast ("you're going too
    // fast again").
    const tow = creatures.followers(bot, { near: 6 });
    if (tow.length) onFoot.allowSprinting = false;
    let behind = null, waits = 0, wetSkips = 0, towWatch = null, pitRetries = 0, sunk = null, stuckWatch = null;
    let digNext = false, digTried = false; // on foot it stood still: dig or build out once (below)
    let shook = false; // it stood still on a way it had found: step away once, then walk again (below)
    let stillMs = walkLimits.stillMs, stuckNext = null; // shorter once it has stood still (below)
    const doorCheckInterval = startDoorInterval(bot);
    const air = watchUnderwater(bot, (x) => { sunk = x; });
    let watch = null;
    try {
        for (let attempt = 0; ; attempt++) {
            const found = await searchPath(bot, onFoot, goal, 1500);
            if (bot.interrupt_code) throw new Error('you were told to stop');
            if (sunk) throw new Error(`${sunkWords(sunk)}; ${await outOfWater(bot)}`);
            let movements = onFoot;
            if (found?.status === 'noPath' || digNext) {
                movements = avoid.on(digOutMovements(bot));
                if (tow.length) movements.allowSprinting = false;
                if (digNext) log(bot, `On foot the walk got no closer (in a place this big the search runs out of time before it can tell there is no way). Digging or placing blocks only to get out, then walking again.`);
                else log(bot, `No way on foot from here: ${found.visitedNodes > 1 ? `all ${found.visitedNodes} spots you can walk to were searched, and none leads there` : 'there is nowhere to walk from this spot'}. Digging or placing blocks only to get out, then walking again.`);
                // After standing still on foot, only a whole way on foot ends the digging: a part of
                // one led nowhere already. Otherwise a part of a way counts only from a walkable place
                // bigger than the closed one just searched. When one opens the walk goes on foot again,
                // and a dead end there is searched again from where it stands (below), not called a
                // dead end for digging.
                watch = watchForWayOnFoot(bot, goal, onFoot, { whole: digNext, avoid, closed: found?.status === 'noPath' ? found.visitedNodes : 0,
                    onOpen: () => { movements = onFoot; } });
                digNext = false;
            }
            else if (attempt === 0) {
                if (found?.status === 'success') log(bot, `Found a way on foot (no digging or building).`);
                else log(bot, `No whole way on foot found in 1.5 s; walking the best part found, still without digging or building, and looking further on the way.`);
            }
            bot.pathfinder.setMovements(movements);
            if (tow.length) towWatch = creatures.watchFollowers(bot, tow, (b) => { behind = b; });
            let nowhere = null;
            stuckWatch = watchWalkProgress(bot, goal, (why, next) => {
                if (nowhere) return;
                nowhere = why;
                stuckNext = next;
                bot.pathfinder.setGoal(null);
            }, { stillMs });
            try {
                await bot.pathfinder.goto(goal);
                await endOfWalkInWater(bot, goal);
                return true;
            } catch (err) {
                // A stop ends the walk with the pathfinder's "goal was changed" or "path was stopped".
                if (bot.interrupt_code) throw new Error('you were told to stop');
                const stood = Math.round(stillMs / 1000);
                if (nowhere) stillMs = Math.max(walkLimits.everyMs * 2, Math.round(walkLimits.stillMs / 2));
                // It stood still on a way it had found: plan again around the step it stood still on (it
                // costs like a 1000-block detour, so another way is taken when there is one), at most two
                // steps a walk. Live on 19 Dec from 12:06 to 12:17 at a swamp pond eight walks in a row found a
                // way and stood still on it, all toward goals past the water beside him, while a walk 6 blocks
                // west over the grass he stood on went at once.
                if (nowhere && stuckNext && avoid.size() < 2 && avoid.add(stuckNext)) {
                    stuckWatch?.stop?.(); stuckWatch = null;
                    log(bot, `The walk stood still for ${stood} s on the way it found${nowhere.match(/\. Its next step was .*$/)?.[0] || ''}. Planning it again around that step.`);
                    continue;
                }
                // On foot it stood still: in a big cave the 1.5 s search times out instead of finding
                // there is no way on foot, so it never dug out. Live on 19 Dec at 11:41-11:44, 68 blocks
                // down, three walks to the surface each stood still for 30 s. Once, dig or build out.
                if (nowhere && movements === onFoot && !digTried && !tow.length) {
                    digTried = true; digNext = true;
                    stuckWatch?.stop?.(); stuckWatch = null;
                    continue;
                }
                // It stood still on a way it had found, digging allowed or not: what holds him is where he
                // stands (a bank out of water, a vine, a block at his head), not the way. Once, step off
                // the spot (out of the water first) and walk again. Live on 19 Dec from 12:06 to 12:12 at
                // a swamp pond five walks stood still there in turn, with the unstuck mode off.
                if (nowhere && !shook && !tow.length) {
                    shook = true;
                    stuckWatch?.stop?.(); stuckWatch = null;
                    const from = bot.entity.position.clone();
                    const wet = !!bot.entity.isInWater;
                    log(bot, `The walk had a way but you stood still on it for ${stood} s${nowhere.match(/\. Its next step was .*$/)?.[0] || ''}. Stepping off this spot first${wet ? ' (out of the water)' : ''}, then walking again.`);
                    try {
                        if (wet) await getOut(bot, 20000);
                        else await moveAway(bot, 4, 10000);
                    } catch (e) { /* said below */ }
                    if (bot.interrupt_code) throw new Error('you were told to stop');
                    const moved = bot.entity.position.distanceTo(from);
                    if (moved >= 1.5) {
                        log(bot, `Stepped ${moved.toFixed(1)} blocks off it; walking on.`);
                        bot.pathfinder.setMovements(onFoot);
                        continue;
                    }
                    log(bot, `Could not step off it either (moved ${moved.toFixed(1)} blocks).`);
                }
                if (nowhere) throw new Error(nowhere);
                if (sunk) throw new Error(`${sunkWords(sunk)}; ${await outOfWater(bot)}`);
                if (behind) {
                    const b = behind;
                    behind = null;
                    if (bot.entity.isInWater && wetSkips++ < 30) continue; // never waits in water: on to dry ground first
                    if (waits++ === 0) log(bot, `Waiting for the ${b.name} following you: it fell ${b.d} blocks behind.`);
                    if (waits <= 30 && await creatures.waitForFollower(bot, b.e)) continue;
                    if (bot.interrupt_code) throw new Error('you were told to stop');
                    const at = bot.entities?.[b.e.id]?.position;
                    throw new Error(`stopped at ${creatures.fmtPos(bot.entity.position)}: the ${b.name} following you fell ${b.d} blocks behind and `
                        + (waits > 30 ? 'kept falling behind (waited for it 30 times)' : `did not catch up in ${creatures.WAIT_MS / 1000} s`)
                        + (at ? `; it is at ${creatures.fmtPos(at)}` : '; it is out of view')
                        + (b.leashed ? '' : b.item ? ` (it follows only while you hold ${b.item}, within 10 blocks)` : ''));
                }
                // A walk on foot can drop into a pit with no way out on foot: search again from there,
                // which digs out if it must.
                // (Counted apart from the waits for a follower, which also go round this loop.)
                if (err?.name === 'NoPath' && movements === onFoot && pitRetries++ < 2) continue;
                const why = ' (walks go on foot: they dig or place blocks only to get out of a closed-in spot)';
                const closer = /came no closer \(about (\d+) blocks/.exec(err?.message || '');
                if (closer) throw new Error(`no way closer than about ${closer[1]} blocks from the goal was found from here${why}`);
                if (err?.name === 'Timeout') throw new Error(`no way closer to the goal was found from here${why}`);
                if (err?.name === 'NoPath') throw new Error(movements === onFoot ? `no way on foot leads there from here${why}` : ('no way there, even digging and placing blocks.' + protectedHoldWords(bot) + lavaHoldWords(bot)).replace(/\.+$/, ''));
                throw err;
            } finally {
                watch?.stop();
                watch = null;
                towWatch?.stop();
                towWatch = null;
                stuckWatch?.stop();
                stuckWatch = null;
            }
        }
    } finally {
        clearInterval(doorCheckInterval);
        air.stop();
    }
}

// A walk that gets nowhere is ended, saying where and for how long: 30 s within 2 blocks of one spot
// (digging on the way counts as getting somewhere), or 90 s without getting a block closer to the
// goal. Live on 1 Dec from 14:42 to 14:45 a walk in his code jumped on one spot for 3 minutes (the
// unstuck mode waits while code runs) until Simon asked why he was jumping up and down.
export const walkLimits = { stillMs: 30000, noCloserMs: 90000, everyMs: 1000 };
export function watchWalkProgress(bot, goal, onStuck, opts = {}) {
    const { everyMs } = walkLimits;
    const stillMs = opts.stillMs ?? walkLimits.stillMs, noCloserMs = opts.noCloserMs ?? walkLimits.noCloserMs;
    const away = (p) => {
        try {
            const h = goal.heuristic(p.floored());
            return Number.isFinite(h) ? h : null;
        } catch { return null; }
    };
    // The straight distance to the goal's spot, for the words (the heuristic counts diagonals long:
    // live on 19 Dec at 12:07:06 one result said "about 1093 blocks from the goal" and "stopped 1051
    // blocks away").
    const straight = (p, h) => Number.isFinite(goal?.x) && Number.isFinite(goal?.z)
        ? Math.hypot(goal.x + 0.5 - p.x, Number.isFinite(goal.y) ? goal.y - p.y : 0, goal.z + 0.5 - p.z) : h;
    // The path the walk is on, to say what its next step was when he stood still.
    let path = null;
    const onPath = (r) => { if (r?.path?.length) path = r.path; };
    bot.on?.('path_update', onPath);
    const t0 = Date.now();
    let anchor = bot.entity.position.clone(), anchorAt = t0, anchorH = away(anchor);
    let best = away(bot.entity.position), bestAt = t0;
    const timer = setInterval(() => {
        try {
            const now = Date.now(), p = bot.entity.position;
            const h = away(p);
            // Moving on means 2 blocks across, or 2 blocks nearer the goal (a climb or a dig down):
            // bobbing up and down in place is standing still. Live on 19 Dec from 13:05:19 a walk in a
            // swamp stayed at x -795, z -1590 for over 4 minutes while his height went between 63 and 66,
            // and each change of height started the 30 s over.
            if (bot.targetDigBlock || Math.hypot(p.x - anchor.x, p.z - anchor.z) >= 2 || (h != null && anchorH != null && h <= anchorH - 2)) {
                anchor = p.clone(); anchorAt = now; anchorH = h;
            }
            if (h != null && (best == null || h <= best - 1)) { best = h; bestAt = now; }
            // No parentheses: the ledger's copy of the reason takes them out (live on 19 Dec at 12:08:20
            // its RESULT CHECK said "within 2 blocks of, about 107 blocks from the goal").
            const where = `${Math.floor(anchor.x)}, ${Math.floor(anchor.y)}, ${Math.floor(anchor.z)}`;
            const dist = h != null ? straight(p, h) : null;
            const left = dist != null && dist > 0 ? `, about ${Math.round(dist)} blocks from the goal` : '';
            if (now - anchorAt >= stillMs)
                onStuck(`for ${Math.round(stillMs / 1000)} s you stayed within 2 blocks of ${where}${left}: the walk got nowhere from there, so it was ended${nextStepWords(bot, path)}`, nextStepNode(bot, path));
            else if (best != null && now - bestAt >= noCloserMs)
                onStuck(`in ${Math.round(noCloserMs / 1000)} s the walk brought you no closer to the goal than about ${Math.round(best)} blocks, so it was ended`);
        } catch { /* must never break the walk */ }
    }, everyMs);
    return { stop: () => { clearInterval(timer); bot.removeListener?.('path_update', onPath); } };
}

// What the walk's next step was, read from the world, for a walk that stood still: where it wanted
// him to go and what is there, so he can see what holds him (a block over his head, a step up out of
// water). Live on 19 Dec from 12:06 to 12:12 at a swamp pond, five walks in a row each "found a way
// on foot" and stood still for 30 s, and nothing said why.
export function nextStepNode(bot, path) {
    try {
        const me = bot.entity.position;
        const n = (path || []).find(q => Math.abs(q.x + 0.5 - me.x) + Math.abs(q.z + 0.5 - me.z) >= 0.9 || Math.abs(q.y - me.y) >= 0.9);
        return n ? { x: Math.floor(n.x), y: Math.floor(n.y), z: Math.floor(n.z) } : null;
    } catch { return null; }
}

// Steps a walk stood still on, for the walk to plan around: each costs like a 1000-block detour (the
// pathfinder's step exclusion), so the way goes round it whenever another way leads on.
export function stepAvoider() {
    const keys = new Set();
    const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const cost = (b) => (b?.position && keys.has(key(b.position)) ? 1000 : 0);
    return {
        size: () => keys.size,
        add: (p) => { if (!p || keys.has(key(p))) return false; keys.add(key(p)); return true; },
        has: (p) => !!p && keys.has(key(p)),
        passes: (path) => (path || []).some(n => keys.has(key(n))),
        on: (movements) => {
            if (movements && Array.isArray(movements.exclusionAreasStep) && !movements.exclusionAreasStep.includes(cost)) movements.exclusionAreasStep.push(cost);
            return movements;
        },
    };
}

export function nextStepWords(bot, path) {
    try {
        const n = nextStepNode(bot, path);
        if (!n) return '';
        const me = bot.entity.position;
        const at = (x, y, z) => bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))?.name || 'unloaded';
        const feet = at(n.x, n.y, n.z), head = at(n.x, n.y + 1, n.z), under = at(n.x, n.y - 1, n.z);
        const up = Math.floor(n.y) - Math.floor(me.y);
        const move = up > 0 ? `${up} up` : up < 0 ? `${-up} down` : 'level';
        const over = at(me.x, me.y + 2, me.z);
        return `. Its next step was to ${Math.floor(n.x)}, ${Math.floor(n.y)}, ${Math.floor(n.z)} (${move}): ${feet} at feet height, ${head} at head height, ${under} under it; over your own head is ${over}${bot.entity.isInWater ? ', and you are in water' : ''}`;
    } catch { return ''; }
}

// The protected area he is in or right beside, when a walk or a climb out finds no way: walks never
// dig or place blocks inside one, so it can be what keeps him in. Live on 1 Dec at 14:25 he started
// in his protected well, a block below its rim; getOut said only "No path to the goal" and a walk
// "no way there, even digging and placing blocks", and he had nothing to go on.
// Why a walk that may dig to get out found no way: it never opens a block beside lava
// (movement_rules.keepLavaShut). Empty when no lava is within 6 blocks.
export function lavaHoldWords(bot) {
    try {
        const id = bot.registry?.blocksByName?.lava?.id;
        if (id == null || typeof bot.findBlocks !== 'function') return '';
        const me = bot.entity.position;
        const near = bot.findBlocks({ matching: id, maxDistance: 6, count: 64 })
            .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
        if (!near.length) return '';
        const p = near[0], d = Math.max(1, Math.round(me.distanceTo(p.offset(0.5, 0.5, 0.5))));
        return ` Walks never dig open a block beside lava, and there is lava at (${p.x}, ${p.y}, ${p.z}), ${d} block${d === 1 ? '' : 's'} from you.`;
    } catch (e) { return ''; }
}

export function protectedHoldWords(bot) {
    const p = bot.entity?.position?.floored?.();
    if (!p) return '';
    let a = null;
    for (const [dx, dy, dz] of [[0, 0, 0], [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
        [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1]]) {
        a = protectedAreaAt(p.offset(dx, dy, dz));
        if (a) break;
    }
    if (!a) return '';
    const box = [a.x1, a.y1, a.z1, a.x2, a.y2, a.z2];
    return ` You are in the protected area ${a.name} (x${a.x1}..${a.x2} y${a.y1}..${a.y2} z${a.z1}..${a.z2}), and walks never dig or place blocks inside one, so that may be what keeps you in.`
        + ` To get out that way: !unprotectArea("${a.name}"), and once you are out, !protectArea("${a.name}", ${box.join(', ')}) to protect it again.`;
}

function digOutMovements(bot) {
    // For a bot shut in: digging and placing allowed, each block costing like a 10-block detour times
    // how slow the block is to break, so it digs as little as it can.
    const m = keepLavaShut(bot, safeMovements(bot)); // and never opens a block beside lava
    for (const name of ['glass', 'glass_pane']) m.blocksCantBreak.add(mc.getBlockId(name));
    m.digCost = 10;
    m.placeCost = 10;
    return m;
}

// Whether an on-foot search from where he is now shows a way opened while digging out: a whole way, or
// (whole false) a search that ran out of time in a walkable place bigger than the closed one searched
// before (closed: how many spots that had). Live on 19 Dec at 12:58:27, 12:58:42 and 12:59:03 three
// nether walks found "all 2632 spots you can walk to" closed, then a search from the same closed place
// ran out of time while he moved, "a way on foot opened", and the walk on foot ended in the same dead
// end, reported as "no way there, even digging and placing blocks".
export function wayOnFootOpened(r, { whole = false, closed = 0 } = {}) {
    if (!r) return false;
    if (r.status === 'success') return true;
    if (whole || r.status === 'noPath') return false;
    // The blocks dug on the way add a few spots to the closed place: it has to be clearly bigger.
    return !closed || (r.visitedNodes || 0) > closed + Math.max(200, closed / 4);
}

function watchForWayOnFoot(bot, goal, onFoot, { whole = false, avoid = null, closed = 0, onOpen = null } = {}) {
    // While digging out, look every 1.5 s for a way on foot from where he is now, and walk again
    // (no more digging or building) as soon as one opens. A way through a step a walk stood still on
    // is not one: live on 19 Dec at 12:08-12:18 at a swamp pond, the way he had stood still on "opened"
    // at once each time, from the same spot, and he stood still on it again.
    let stopped = false, busy = false;
    const timer = setInterval(async () => {
        if (stopped || busy || bot.targetDigBlock || !bot.entity.onGround) return;
        busy = true;
        try {
            const r = await searchPath(bot, onFoot, goal, 1500);
            if (!stopped && wayOnFootOpened(r, { whole, closed }) && !avoid?.passes(r.path) && !bot.interrupt_code) {
                stopped = true;
                clearInterval(timer);
                log(bot, `A way on foot opened at ${bot.entity.position.floored()}; walking on from there without digging or building.`);
                onOpen?.();
                bot.pathfinder.setMovements(onFoot);
            }
        } catch (err) { /* the next check tries again */ }
        finally { busy = false; }
    }, 1500);
    return { stop() { stopped = true; clearInterval(timer); } };
}

async function searchPath(bot, movements, goal, budgetMs) {
    /**
     * Search for a path without moving, for up to budgetMs, in 40 ms slices so the bot stays responsive.
     * @returns {Promise<object|undefined>} the pathfinder's result: status 'success', 'noPath' or 'timeout'.
     **/
    movements.updateLavaAvoidance?.();
    const search = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout: budgetMs });
    let result = search.next().value?.result;
    while (result?.status === 'partial') {
        await new Promise(resolve => setTimeout(resolve, 0));
        result = search.next().value?.result;
    }
    return result;
}

let _doorInterval = null;
function startDoorInterval(bot) {
    /**
     * Start helper interval that opens nearby doors if the bot is stuck.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {number} the interval id.
     **/
    if (_doorInterval) {
        clearInterval(_doorInterval);
    }
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    bot.activateBlock(block);
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    _doorInterval = doorCheckInterval;
    return doorCheckInterval;
}

// Where a walk ends up off the ground, on leaves or logs: say so, and how high above the ground.
// Live on 1 Dec, 12:41-12:45, he ended up on the canopy 11 times in 4 minutes and found out each
// time from his own next look.
const TREE_FOOTING = /(_leaves|_log|_wood|_stem|_hyphae)$/;
function footingNote(bot) {
    try {
        const p = bot.entity.position.floored();
        const under = bot.blockAt(p.offset(0, -1, 0));
        if (!under || !TREE_FOOTING.test(under.name)) return '';
        for (let dy = 2; dy <= 40; dy++) {
            const b = bot.blockAt(p.offset(0, -dy, 0));
            if (!b) break;
            if ((b.boundingBox === 'block' && !TREE_FOOTING.test(b.name)) || b.name === 'water')
                return ` You are standing on ${under.name}, ${dy - 1} block${dy - 1 === 1 ? '' : 's'} above the ground (${b.name} at y=${p.y - dy}).`;
        }
        return ` You are standing on ${under.name}, up in a tree.`;
    } catch { return ''; }
}

// Doors and fence gates, but not iron ones: walks go through them. An open one has nothing to bump
// into, and a walk opens a closed one. Live on 1 Dec at 13:36 a hop to an open gate's tile said it
// was "inside the ground (oak_fence_gate)" and went for the top of the gate, where no one can stand,
// so the hop failed; he then saved "don't go to a gate tile" to his memory.
function passage(b) {
    return !!b?.name && /(_door|_fence_gate)$/.test(b.name) && !b.name.startsWith('iron_');
}

// Nothing to bump into: air, plants, an open gate (whose block is a full one in the block data).
function noCollision(b) {
    return !!b && (b.boundingBox === 'empty' || (Array.isArray(b.shapes) && b.shapes.length === 0));
}

function insideGroundNote(bot, x, y, z) {
    // When the spot asked for is inside solid ground, say so and where the open space above it
    // starts: walks don't dig, so they stop near it (spots guessed at y=66 were 7 blocks into a hill).
    try {
        const p = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
        const b = bot.blockAt(p);
        if (!b || b.boundingBox !== 'block' || noCollision(b) || passage(b)) return '';
        for (let dy = 1; dy <= 64; dy++) {
            const here = bot.blockAt(p.offset(0, dy, 0));
            if (!here) break;
            // The bedrock roof of the nether: nothing above it is ground (live on 19 Dec this said "the
            // first open space above it is at y=128" for a spot in a bastion).
            if (here.name === 'bedrock' && p.y + dy >= 120) return ` (${p.x}, ${p.y}, ${p.z}) is inside the ground (${b.name}), solid up to the bedrock roof at y=${p.y + dy}.`;
            const above = bot.blockAt(p.offset(0, dy + 1, 0));
            if (here.boundingBox === 'empty' && (!above || above.boundingBox === 'empty'))
                return ` (${p.x}, ${p.y}, ${p.z}) is inside the ground (${b.name}); the first open space above it is at y=${p.y + dy}${here.name === 'water' ? ', in water' : ''}.`;
        }
        return ` (${p.x}, ${p.y}, ${p.z}) is inside the ground (${b.name}).`;
    } catch (err) { return ''; }
}

export const __insideGroundNoteForTest = insideGroundNote;

// The point coordinates name: the middle of the block for whole numbers, where one stands on it.
// Measured from the block's corner, hops that ended right next to the spot said "Stopped 1.6 blocks
// from (...), not on that spot" (live on 1 Dec, 13:02 to 13:04, 15 of 20 hops), and a lesson was
// made from one of them as if it had failed.
const REACH_SLACK = 0.75; // a walk "near" a block ends anywhere in a block that near: up to this much farther
function spotPoint(x, y, z) {
    return new Vec3(Number.isInteger(x) ? x + 0.5 : x, y, Number.isInteger(z) ? z + 0.5 : z);
}
function spotWords(x, y, z) {
    const f = (v) => Number.isInteger(v) ? String(v) : v.toFixed(1);
    return `${f(x)}, ${f(y)}, ${f(z)}`;
}

// Where a walk ends in water: say so, so it isn't taken for dry ground.
function wadingNote(bot) {
    try {
        if (!bot.entity.isInWater && !world.isWet(bot.blockAt(bot.entity.position.floored()))) return '';
        return headUnderWater(bot) ? ` Your head is under water here (air ${bot.oxygenLevel ?? '?'} of 20${bot.oxygenLevel != null ? `, about ${Math.round(bot.oxygenLevel * 0.75)} s before you start drowning` : ''}).`
            : ' You are in water here: !getOut gets you onto dry ground.';
    } catch { return ''; }
}

// A walk "near" a spot on the shore can end in the water beside it (closeness 2 or 3): live on 19 Dec
// at 13:12-13:13 in a swamp two legs ended "1.8 blocks from (...) ... You are in water here", and each
// cost a !getOut. When the spot itself is not in water and dry ground to stand on is within the
// closeness of it, he wades out onto that, on foot (a few seconds at most). Returns true if he did.
export async function wadeOutNear(bot, x, y, z, min_distance) {
    try {
        const here = bot.entity.position.floored();
        if (!bot.entity.isInWater && !world.isWet(bot.blockAt(here))) return false;
        const c = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
        const block = bot.blockAt(c);
        if (!block || world.isWet(block)) return false;
        const target = spotPoint(x, y, z);
        const R = Math.max(1, Math.ceil(min_distance));
        const spots = world.dryStandingSpots(bot, c, R, c.y - R - 1, c.y + R + 1)
            .filter(s => new Vec3(s.x + 0.5, s.y, s.z + 0.5).distanceTo(target) <= min_distance + REACH_SLACK);
        if (!spots.length) return false;
        const keys = new Set(spots.map(s => `${s.x},${s.y},${s.z}`));
        const goal = {
            heuristic: (n) => {
                let best = Infinity;
                for (const s of spots) best = Math.min(best, Math.hypot(s.x - n.x, s.z - n.z) + Math.abs(s.y - n.y));
                return best;
            },
            isEnd: (n) => keys.has(`${n.x},${n.y},${n.z}`),
            hasChanged: () => false, isValid: () => true,
        };
        return !(await planAndGo(bot, goal, walkingMovements(bot), 8000));
    } catch { return false; }
}

async function goToPositionRaw(bot, x, y, z, min_distance=2) {
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/

    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }
    
    const checkDigProgress = () => {
        const target = bot.targetDigBlock;
        if (!target || target.canHarvest(bot.heldItem ? bot.heldItem.type : null)) return;
        // The thing in hand does not get this block: the tool held just broke, or the walk spares the
        // only one that would. This looked only at the hand and said "Cannot break stone with current
        // tools" with an iron pickaxe in the bag.
        if (bot.inventory.items().some(it => it.maxDurability && !nearlyBroken(it) && target.canHarvest(it.type))) {
            bot.stopDigging(); // dug again with a tool from the bag
            return;
        }
        const secs = bot.digTime(target) / 1000;
        if (secs > 15) {
            log(bot, `Pathfinding stopped: breaking ${target.name} at ${target.position} without a tool that fits would take ${Math.round(secs)} s, and no tool in your inventory fits (tools with their last uses are spared on walks).`);
            bot.pathfinder.stop();
            bot.stopDigging();
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    
    try {
        await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance));
        clearInterval(progressInterval);
        // A walk can end in mid-air, dropping onto the spot: measure where he lands (it said "unable to reach").
        for (let i = 0; i < 20 && !bot.entity.onGround && !bot.entity.isInWater; i++) await new Promise(r => setTimeout(r, 50));
        if (min_distance >= 1 && !bot.interrupt_code && bot.entity.position.distanceTo(spotPoint(x, y, z)) <= min_distance + 1.5)
            await wadeOutNear(bot, x, y, z, min_distance);
        const distance = bot.entity.position.distanceTo(spotPoint(x, y, z));
        const named = spotWords(x, y, z);
        const p = bot.entity.position;
        const at = `(${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`;
        if (distance <= min_distance + REACH_SLACK) {
            if (distance < 1) log(bot, `You have reached ${named}.${footingNote(bot)}${wadingNote(bot)}`);
            // A walk counts the closeness from the block he stands in, so the middle of him can be a
            // little farther (live on 19 Dec at 11:56:33 "3.2 blocks ... within the closeness asked (3)").
            else if (distance <= min_distance + 0.05) log(bot, `You are ${distance.toFixed(1)} blocks from (${named}), within the closeness asked (${min_distance}), at ${at}.${footingNote(bot)}${wadingNote(bot)}`);
            else log(bot, `You are ${distance.toFixed(1)} blocks from (${named}), at ${at}: close enough for the closeness asked (${min_distance}), which the walk counts from the block you stand in.${footingNote(bot)}${wadingNote(bot)}`);
            return true;
        }
        if (distance <= min_distance + 1.5) {
            log(bot, `Stopped ${distance.toFixed(1)} blocks from ${named} (closeness asked: ${min_distance}); you are at ${at}, not on that spot.${footingNote(bot)}${wadingNote(bot)}`);
            return true;
        }
        log(bot, `Unable to reach ${named}, you are ${Math.round(distance)} blocks away.${insideGroundNote(bot, x, y, z)}${wadingNote(bot)}`);
        return false;
    } catch (err) {
        log(bot, `Pathfinding stopped: ${err.message}.${err.message === 'you were told to stop' ? '' : insideGroundNote(bot, x, y, z)}`);
        clearInterval(progressInterval);
        return false;
    }
}

// When a search finds nothing in range, the memory of places may still know one farther away.
function seenBeforeNote(bot, what) {
    try {
        const all = sightings.find(bot, what);
        // Creatures wander off: a creature spot older than 20 minutes is not worth walking to (he
        // walked to 7 cow spots 2 hours old, all empty).
        const list = all.filter(o => !o.mob || Date.now() - (o.t || 0) < 20 * 60000);
        if (!list.length) return all.length ? ` The ${what} you saw before were all seen over 20 minutes ago, and creatures wander off, so !explore("${what}") finds where they are now.` : '';
        return ` You have seen ${what} before: ${sightings.describeOne(list[0])}. (!whereSeen("${what}") lists more.)`;
    } catch (err) { return ''; }
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 64, 2);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else {
        block = world.getNearestBlock(bot, blockType, range);
    }
    if (!block) {
        log(bot, `Could not find any ${blockType} in ${range} blocks.` + seenBeforeNote(bot, blockType));
        return false;
    }
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
    return true;
}

function compassName(dx, dz) {
    const deg = (Math.atan2(dz, dx) * 180 / Math.PI + 360) % 360; // 0 = east (+x), 90 = south (+z)
    return ['east', 'southeast', 'south', 'southwest', 'west', 'northwest', 'north', 'northeast'][Math.round(deg / 45) % 8];
}

const EXPLORE_AGAIN_MS = 3 * 60 * 1000; // the same !explore again this soon after "Not exploring": another one, farther
export async function explore(bot, lookFor = 'anything', distance = 200) {
    /**
     * Walk out into places not seen yet, on foot only (no digging, no placing), and remember what
     * comes into view: kinds of blocks, creatures, biomes and caves, with coordinates.
     * Stops early once lookFor is seen: a block, creature or biome name, or "village" or "cave".
     * Use "anything" to just explore.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} lookFor, what to look for, or "anything".
     * @param {number} distance, how far to walk in total, in blocks.
     * @returns {Promise<boolean>} true if lookFor was found (or nothing was asked for and it explored).
     **/
    const target = String(lookFor || '').trim().toLowerCase();
    const wants = target && !['anything', 'nothing', 'none', 'everything', 'any'].includes(target);
    if (!bot.sightings) {
        log(bot, 'The memory of places is not running, so there is nothing to explore with.');
        return false;
    }
    if (wants) {
        // A name nothing in the game has can never come into view: said at once, not after a walk.
        const can = sightings.canMatch(bot, target);
        if (!can.ok) {
            log(bot, `Not exploring: "${target}" is not the name of a block, creature or biome, so exploring can't tell when it is in view. Look for something it is made of or found with, by its block, creature or biome name (or "village" or "cave").`);
            return false;
        }
        const dim = String(bot.game?.dimension || '').replace(/^minecraft:/, '').replace(/^the_/, '');
        if (can.biomeDims?.length && dim && !can.biomeDims.some(d => String(d).replace(/^the_/, '') === dim)) {
            log(bot, `Not exploring: "${target}" is a biome of the ${can.biomeDims.join(' or ')}, and you are in the ${dim}.`);
            return false;
        }
    }
    await sightings.catchUp(bot, 5000);
    // Asked again for what it said is in range: he wants another one, farther away. Live on 19 Dec at
    // 12:32 five !explore runs in 16 s were refused, each pointing at the bastion he stood in.
    const refused = (bot._explore_refused ||= {});
    const again = wants && Date.now() - (refused[target] || 0) < EXPLORE_AGAIN_MS;
    let farFrom = null, farR = 0;
    if (again) {
        delete refused[target];
        farFrom = bot.entity.position.clone(); farR = Math.max(distance, 64);
        log(bot, `Exploring for another ${target}, farther than ${farR} blocks from here, as you asked again.`);
    }
    if (wants && !again) {
        const range = Math.max(distance, 64);
        const askAgain = ` To look for another one farther away, send the same !explore again within ${EXPLORE_AGAIN_MS / 60000} minutes.`;
        // Blocks and biomes stay where they were seen: one already seen within range is a fact.
        // A chest he has opened is not what he looks for when he looks for chests: live on 19 Dec at
        // 11:20:58 "Not exploring: you have already seen chest within 64 blocks" sent him back to the
        // bastion chests he had searched.
        const opened = containers.CONTAINER_NAMES.includes(target)
            ? (o) => !!containers.openedRecord(bot, new Vec3(Math.floor(o.x), Math.floor(o.y), Math.floor(o.z))) : () => false;
        const known = sightings.find(bot, target).filter(o => o.dist <= range && !opened(o));
        const still = known.find(o => !o.mob);
        if (still) {
            refused[target] = Date.now();
            log(bot, `Not exploring: you have already seen ${target} within ${range} blocks. Nearest: ${sightings.describeOne(still)}. (!whereSeen("${target}") lists more.)${askAgain}`);
            return true;
        }
        // A creature wanders off, so only one in view now is a fact; his own (creatures.isMine) are
        // not what he is looking for. Live on 1 Dec at 12:26 and 12:28, after "get another cow", it
        // refused twice on the cow he had just penned, once on where it had stood 4 minutes before.
        const me = bot.entity.position;
        const inView = Object.values(bot.entities || {})
            .filter(e => e !== bot.entity && e.position && sightings.creatureMatches(bot, target, e.name) && !creatures.isMine(bot, e))
            .map(e => ({ e, d: e.position.distanceTo(me) })).filter(x => x.d <= range).sort((a, b) => a.d - b.d);
        if (inView.length) {
            const { e, d } = inView[0];
            refused[target] = Date.now();
            log(bot, `Not exploring: a ${e.name} is in view now, ${Math.round(d)} blocks ${compassName(e.position.x - me.x, e.position.z - me.z)} at ${creatures.fmtPos(e.position)}`
                + `${inView.length > 1 ? ` (${inView.length} of them in view)` : ''}. Go to it with !searchForEntity("${e.name}", ${Math.min(512, Math.ceil(d) + 8)}).${askAgain}`);
            return true;
        }
        const recent = known.filter(o => o.mob && Date.now() - (o.t || 0) < 10 * 60000);
        if (recent.length)
            log(bot, `You saw ${target} not long ago (${sightings.describeOne(recent[0])}), but none is in view now and creatures wander, so exploring.`);
    }
    const start = bot.entity.position.clone();
    const t0 = Date.now();
    const chunksBefore = sightings.rememberedCount(bot);
    const tow = creatures.followers(bot, { near: 6 }); // walks go at their pace (walkToGoal)
    let leftBehind = null;
    const LEG = 40;
    let walked = 0, heading = null, fails = 0, legs = 0, found = null;
    const blockedUntil = new Map();
    // A leg he stands still on ends after walkLimits.stillMs, the next one (another way, round the
    // step he stood still on) after half that, and two such legs in a row end the exploring: live on 19
    // Dec two runs at a swamp pond stood still for all 180 s of their three legs.
    const avoid = stepAvoider();
    let stillLegs = 0, lastStill = null;
    while (walked < distance && fails < 3 && stillLegs < 2 && !bot.interrupt_code) {
        const me = bot.entity.position.clone();
        let best = null;
        for (let h = 0; h < 16; h++) {
            if ((blockedUntil.get(h) || 0) > legs) continue;
            const a = h * Math.PI / 8;
            // Unseen chunks ahead in that direction, near and far, so it heads for new ground even
            // when everything within view is already known.
            let score = 0;
            for (const d of [64, 128, 192, 256]) score += sightings.unseenAround(bot, me.x + Math.cos(a) * d, me.z + Math.sin(a) * d, 2);
            if (heading !== null) score += 6 * Math.cos(a - heading * Math.PI / 8); // keep going roughly straight
            const awayX = me.x + Math.cos(a) * LEG - start.x, awayZ = me.z + Math.sin(a) * LEG - start.z;
            score += 0.02 * Math.hypot(awayX, awayZ); // and away from where it started
            if (!best || score > best.score) best = { h, a, score };
        }
        if (!best) break;
        const tx = Math.round(me.x + Math.cos(best.a) * LEG), tz = Math.round(me.z + Math.sin(best.a) * LEG);
        // Out in the overworld, to the ground of that spot when it is in view, so a leg doesn't take
        // a cave down instead (live on 19 Dec at 11:37 one leg took him from y79 to y8 and stalled).
        // What is underground loads into his sightings from up there too.
        let legGoal = new pf.goals.GoalNearXZ(tx, tz, 3);
        if (!world.inNether(bot)) {
            const ground = world.getSurfaceY(bot, tx, tz);
            if (ground && ground.name !== 'deep' && ground.name !== 'water' && ground.name !== 'lava') legGoal = new pf.goals.GoalNear(tx, ground.y + 1, tz, 3);
        }
        let legStill = null;
        await walkToGoal(bot, legGoal, 60000, {
            avoid, onStill: (why) => { legStill = why; },
            stillMs: stillLegs ? Math.max(walkLimits.everyMs * 2, Math.round(walkLimits.stillMs / 2)) : undefined,
        });
        if (legStill) { stillLegs++; lastStill = legStill; } else stillLegs = 0;
        const moved = Math.hypot(bot.entity.position.x - me.x, bot.entity.position.z - me.z);
        // A creature following him that fell behind and didn't catch up ends the exploring.
        leftBehind = tow.map(f => ({ name: f.e.name, at: bot.entities?.[f.e.id]?.position }))
            .find(f => !f.at || f.at.distanceTo(bot.entity.position) > creatures.FALL_BEHIND) || null;
        if (leftBehind) { walked += moved; break; }
        walked += moved;
        legs++;
        if (moved < 8) { fails++; blockedUntil.set(best.h, legs + 4); }
        else { fails = 0; heading = best.h; }
        await sightings.catchUp(bot, 3000);
        if (wants) {
            const seen = sightings.find(bot, target, { since: t0 })
                .filter(o => !farFrom || Math.hypot(o.x - farFrom.x, o.z - farFrom.z) > farR);
            if (seen.length) { found = seen[0]; break; }
        }
    }
    const end = bot.entity.position;
    const fmt = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
    const dx = end.x - start.x, dz = end.z - start.z;
    const newChunks = sightings.rememberedCount(bot) - chunksBefore;
    let text = `Walked ${Math.round(walked)} blocks in ${Math.round((Date.now() - t0) / 1000)} s, from ${fmt(start)} to ${fmt(end)}`
        + (Math.hypot(dx, dz) >= 10 ? ` (${Math.round(Math.hypot(dx, dz))} blocks ${compassName(dx, dz)} of the start)` : '')
        + `; ${newChunks} new chunk${newChunks === 1 ? '' : 's'} came into view.`;
    if (stillLegs >= 2) text += ` It stopped early: on its last 2 legs you stood still (the last one: ${lastStill}).`;
    else if (fails >= 3) text += ' It stopped because it could not walk any further from there on foot (it does not dig or place blocks).';
    if (leftBehind) text += ` It stopped because the ${leftBehind.name} following you fell behind and did not catch up`
        + (leftBehind.at ? `: it is ${Math.round(leftBehind.at.distanceTo(end))} blocks away at ${creatures.fmtPos(leftBehind.at)}.` : ': it is out of view.');
    log(bot, text);
    if (wants && found) {
        log(bot, `Found ${target}: ${sightings.describeOne(found)}.`);
        return true;
    }
    if (wants) log(bot, `Did not see any ${target}.`);
    // What showed up that was not seen anywhere before.
    const oldKinds = new Set(), fresh = new Map();
    for (const rec of bot.sightings.chunks.values()) {
        const isNew = (rec.t || 0) >= t0;
        for (const k of Object.keys(rec.k || {})) if (!isNew) oldKinds.add(k);
    }
    for (const rec of bot.sightings.chunks.values()) {
        if ((rec.t || 0) < t0) continue;
        for (const k of Object.keys(rec.k || {})) if (!oldKinds.has(k) && !fresh.has(k)) fresh.set(k, true);
        if (rec.b && !fresh.has(rec.b + ' biome')) fresh.set(rec.b + ' biome', true);
    }
    const firsts = [...fresh.keys()].filter(k => !k.endsWith(' biome') || ![...bot.sightings.chunks.values()].some(r => (r.t || 0) < t0 && r.b + ' biome' === k));
    if (firsts.length) log(bot, `Seen for the first time: ${firsts.slice(0, 20).join(', ')}${firsts.length > 20 ? ` and ${firsts.length - 20} more` : ''}. (!whereSeen gives where.)`);
    return !wants;
}

const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    // Ones he hasn't worked with first (creatures.isMine: led, fed, gone to): live on 1 Dec at 12:27,
    // asked to get another cow, the search walked him back to the cow he had just penned.
    let entity = world.getNearestEntityWhere(bot, e => e.name === entityType && !creatures.isMine(bot, e), range);
    const own = world.getNearestEntityWhere(bot, e => e.name === entityType && creatures.isMine(bot, e), range);
    if (!entity) entity = own;
    // The one he was leading, lost from view: said first, and the first search doesn't walk him to a
    // different one. Live on 1 Dec at 13:17:47 a search for "cow" walked him 56 blocks to a cow in a
    // pit while the cow he was leading was out of view 89 blocks the other way; he learned where it
    // was only after the walk.
    const lost = creatures.lostLead(bot, entityType);
    const lostNote = lost ? ` ${cap(creatures.lostWords(bot, lost))}.` : '';
    if (lost && !lost.searchHeld && entity) {
        lost.searchHeld = true;
        log(bot, `Not going to a different ${entityType} yet: ${creatures.lostWords(bot, lost)}. Go to where it was last seen to find it, or search again to go to another ${entityType}`
            + ` (the nearest other one is ${Math.round(bot.entity.position.distanceTo(entity.position))} blocks away at ${creatures.fmtPos(entity.position)}).`);
        return false;
    }
    if (!entity) {
        // The server sends creatures only within its tracking range, so "none in 100 blocks" overstated it.
        const seen = sightings.creatureRange(bot);
        log(bot, (range > seen
            ? `Could not find any ${entityType} within about ${seen} blocks, as far as creatures can be seen from here (the server doesn't show them farther away, so there may be some beyond that).` + seenBeforeNote(bot, entityType)
            : `Could not find any ${entityType} in ${range} blocks.` + seenBeforeNote(bot, entityType)) + lostNote);
        return false;
    }
    if (lost) log(bot, `${cap(creatures.lostWords(bot, lost))}; going to another ${entityType}, as you searched again.`);
    let distance = bot.entity.position.distanceTo(entity.position);
    // The result says which one it went to, that it walked him, how far, and where the creature is
    // now: live on 1 Dec at 12:14 it said only "Found cow 6.0 blocks away", and he worked out from his
    // position that "the search walked me back east toward the cow".
    const from = bot.entity.position.clone();
    const whose = entity === own ? `: ${creatures.mineWords(bot, entity)} (no other ${entityType} within ${range} blocks)`
        : own ? ` (not ${creatures.mineWords(bot, own)}, ${Math.round(bot.entity.position.distanceTo(own.position))} blocks away at ${creatures.fmtPos(own.position)}: the search goes to ones you haven't worked with first)` : '';
    creatures.noteInPlay(bot, entity); // the one he went for: the action's CREATURES line follows it
    log(bot, `Found ${entityType} ${Math.round(distance)} blocks away at ${creatures.fmtPos(entity.position)}${whose}`
        + (distance > min_distance ? `; walking to within ${min_distance} blocks of it.` : `, already within ${min_distance} blocks: not moving.`));
    if (distance <= min_distance) return true;
    let ok = false;
    try {
        ok = await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
    } finally {
        const me = bot.entity.position;
        const at = bot.entities?.[entity.id]?.position;
        log(bot, `Walked ${Math.round(from.distanceTo(me))} blocks, from ${creatures.fmtPos(from)} to ${creatures.fmtPos(me)}. The ${entityType} `
            + (at ? `is ${Math.round(at.distanceTo(me))} blocks from you now, at ${creatures.fmtPos(at)}.` : 'is out of view now.'));
    }
    return ok;
}

export async function goToPlayer(bot, username, distance=3) {
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let player = bot.players[username].entity
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    if (!await walkWithin(bot, goal, username)) return false;

    log(bot, `You have reached ${username}.`);
    return true;
}


export async function followPlayer(bot, username, distance=4) {
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    let player = bot.players[username].entity
    if (!player)
        return false;

    // On foot: where a player walked there is a way on foot (following used to dig after him).
    bot.pathfinder.setMovements(walkingMovements(bot));
    let doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
    log(bot, `You are now actively following player ${username}.`);


    while (!bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        // in cheat mode, if the distance is too far, teleport to the player
        const distance_from_player = bot.entity.position.distanceTo(player.position);

        const teleport_distance = 100;
        const ignore_modes_distance = 30; 
        const nearby_distance = distance + 2;

        if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, username);
        }
        else if (distance_from_player > ignore_modes_distance) {
            // these modes slow down the bot, and we want to catch up
            bot.modes.pause('item_collecting');
            bot.modes.pause('hunting');
            bot.modes.pause('torch_placing');
        }
        else if (distance_from_player <= ignore_modes_distance) {
            bot.modes.unpause('item_collecting');
            bot.modes.unpause('hunting');
            bot.modes.unpause('torch_placing');
        }

        if (distance_from_player <= nearby_distance) {
            clearInterval(doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
    }
    clearInterval(doorCheckInterval);
    return true;
}


export async function moveAway(bot, distance, timeLimitMs = 30000) {
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @param {number} timeLimitMs, how long it may take. Defaults to 30 s.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position.clone();
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(safeMovements(bot));

    if (bot.modes.isOn('cheat')) {
        const move = safeMovements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    // On foot first, then digging if it must, but never below his feet: digging straight down is
    // the cheapest way to get N blocks away, and it took him down 5 and 7 blocks beside lava (15:06).
    const started = Date.now();
    let reached = await walkToGoal(bot, inverted_goal, Math.round(timeLimitMs * 0.6));
    if (!reached && !bot.interrupt_code) {
        const dig = keepLavaShut(bot, safeMovements(bot));
        const floorY = Math.floor(pos.y);
        dig.exclusionAreasBreak.push((b) => (b && b.position && b.position.y < floorY) ? 100 : 0);
        dig.allow1by1towers = false;
        bot.pathfinder.setMovements(dig);
        let timer = null;
        try {
            await Promise.race([
                bot.pathfinder.goto(inverted_goal),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), Math.max(1000, timeLimitMs - (Date.now() - started))); }),
            ]);
        } catch (err) {
            bot.pathfinder.setGoal(null);
        } finally {
            clearTimeout(timer);
        }
    }
    let new_pos = bot.entity.position;
    const moved = new_pos.distanceTo(pos);
    if (moved >= distance - 0.5) {
        log(bot, `Moved away from ${pos.floored()} to ${new_pos.floored()}.`);
        return true;
    }
    log(bot, `Could only get ${moved.toFixed(1)} of ${distance} blocks away from ${pos.floored()} (on foot, or digging but never down); you are at ${new_pos.floored()}.`);
    return false;
}

export async function moveAwayFromEntity(bot, entity, distance=16) {
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    let goal = new pf.goals.GoalFollow(entity, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(walkingMovements(bot)); // run on foot; digging while fleeing is slow
    await bot.pathfinder.goto(inverted_goal);
    return true;
}

export async function avoidEnemies(bot, distance=16) {
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    bot.modes.pause('self_preservation'); // prevents damage-on-low-health from interrupting the bot
    let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
    while (enemy) {
        const follow = new pf.goals.GoalFollow(enemy, distance+1); // move a little further away
        const inverted_goal = new pf.goals.GoalInvert(follow);
        bot.pathfinder.setMovements(walkingMovements(bot));
        bot.pathfinder.setGoal(inverted_goal, true);
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        if (bot.interrupt_code) {
            break;
        }
        if (enemy && bot.entity.position.distanceTo(enemy.position) < 3) {
            await attackEntity(bot, enemy, false);
        }
    }
    bot.pathfinder.stop();
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30) {
    /**
     * Stay in the current position until interrupted. Disables all modes.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     **/
    bot.modes.pause('self_preservation');
    bot.modes.pause('unstuck');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    let start = Date.now();
    const dim0 = bot.game?.dimension;
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds.${portalStayNote(bot, dim0)}`);
    return true;
}

// After a stay by a nether portal that took him nowhere, why: live on 19 Dec at 12:58:00 he stayed 10 s
// in the portal he had come through without stepping out of it (a portal takes a player through only
// after they have been out of it), and at 12:53 he stayed in the frame one block from the portal blocks.
export function portalStayNote(bot, dim0) {
    try {
        if (!bot?.entity?.position || bot.game?.dimension !== dim0) return '';
        const id = bot.registry?.blocksByName?.nether_portal?.id;
        if (id == null) return '';
        const p = bot.entity.position;
        if ([0, 1].some(dy => bot.blockAt(p.offset(0, dy, 0))?.name === 'nether_portal'))
            return ' You were in the portal and it did not take you through: a portal takes you through only after you have been out of it, so if you came through this one and have not stepped out since, step out of it and back in.';
        const near = typeof bot.findBlock === 'function' ? bot.findBlock({ matching: id, maxDistance: 3 }) : null;
        if (!near) return '';
        const c = near.position;
        const d = Math.hypot(c.x + 0.5 - p.x, c.z + 0.5 - p.z).toFixed(1);
        return ` You are not in the portal: its nearest block is at (${c.x}, ${c.y}, ${c.z}), ${d} blocks from you; stand in that block to go through.`;
    } catch { return ''; }
}

export async function useDoor(bot, door_pos=null) {
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!door_pos) {
        for (let door_type of ['oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door',
                               'mangrove_door', 'cherry_door', 'bamboo_door', 'crimson_door', 'warped_door']) {
            door_pos = world.getNearestBlock(bot, door_type, 16).position;
            if (door_pos) break;
        }
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, `Could not find a door to use.`);
        return false;
    }

    bot.pathfinder.setGoal(new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    while (bot.pathfinder.isMoving()) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    
    let door_block = bot.blockAt(door_pos);
    await bot.lookAt(door_pos);
    if (!door_block._properties.open)
        await bot.activateBlock(door_block);
    
    bot.setControlState("forward", true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    bot.setControlState("forward", false);
    await bot.activateBlock(door_block);

    log(bot, `Used door at ${door_pos}.`);
    return true;
}

export async function goToBed(bot) {
    /**
     * Sleep in the nearest bed.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bed was found, false otherwise.
     * @example
     * await skills.goToBed(bot);
     **/
    const beds = bot.findBlocks({
        matching: (block) => {
            return block.name.includes('bed');
        },
        maxDistance: 32,
        count: 1
    });
    if (beds.length === 0) {
        log(bot, `Could not find a bed to sleep in.`);
        return false;
    }
    let loc = beds[0];
    await goToPosition(bot, loc.x, loc.y, loc.z);
    const bed = bot.blockAt(loc);
    await bot.sleep(bed);
    log(bot, `You are in bed.`);
    bot.modes.pause('unstuck');
    while (bot.isSleeping) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `You have woken up.`);
    return true;
}

async function tillAndSowRaw(bot, x, y, z, seedType=null) {
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if the ground was tilled, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.x, "wheat");
     **/

    let pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    log(bot, `Planting ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        let to_remove = ['_seed', '_seeds'];
        for (let remove of to_remove) {
            if (seedType.endsWith(remove)) {
                seedType = seedType.replace(remove, '');
            }
        }
        placeBlock(bot, 'farmland', x, y, z);
        placeBlock(bot, seedType, x, y+1, z);
        return true;
    }

    if (block.name !== 'grass_block' && block.name !== 'dirt' && block.name !== 'farmland') {
        log(bot, `Cannot till ${block.name}, must be grass_block or dirt.`);
        return false;
    }
    let above = bot.blockAt(new Vec3(x, y+1, z));
    if (above.name !== 'air') {
        if (block.name === 'farmland') {
            log(bot, `Land is already farmed with ${above.name}.`);
            return true;
        }
        let broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            log(bot, `Cannot cannot break above block to till.`);
            return false;
        }
    }
    // if distance is too far, move to the block
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(safeMovements(bot));
        if (!await walkWithin(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4), `the ${block.name} at (${pos.x}, ${pos.y}, ${pos.z})`)) return false;
    }
    if (block.name !== 'farmland') {
        let hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        let to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            log(bot, `Cannot till, no hoes.`);
            return false;
        }
        await bot.activateBlock(block);
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    
    if (seedType) {
        if (seedType.endsWith('seed') && !seedType.endsWith('seeds'))
            seedType += 's'; // fixes common mistake
        let equipped_seeds = await equip(bot, seedType);
        if (!equipped_seeds) {
            log(bot, `No ${seedType} to plant.`);
            return false;
        }

        await bot.activateBlock(block);
        log(bot, `Planted ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

export async function activateNearestBlock(bot, type) {
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = world.getNearestBlock(bot, type, 16);
    if (!block) {
        log(bot, `Could not find any ${type} to activate.`);
        return false;
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(safeMovements(bot));
        if (!await walkWithin(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4), `the ${type} at (${pos.x}, ${pos.y}, ${pos.z})`)) return false;
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = bot.entities[id];
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === 1) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            log(bot, "No villagers found nearby.");
            return null;
        }
        log(bot, villager_list);
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        log(bot, 'Entity is not a villager');
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === 1) {
        log(bot, 'This is either a baby villager or a villager with no job - neither can trade');
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            bot.modes.pause('unstuck');
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            log(bot, 'Failed to reach villager - pathfinding error or villager moved');
            console.log(err);
            return null;
        } finally {
            bot.modes.unpause('unstuck');
        }
    }
    
    return entity;
}

/**
 * Show available trades for a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to show trades for
 * @returns {Promise<boolean>} true if trades were shown successfully, false otherwise
 * @example
 * await skills.showVillagerTrades(bot, "123");
 */
export async function showVillagerTrades(bot, id) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        villager.close();
        return true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return false;
    }
}

/**
 * Trade with a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to trade with
 * @param {number} index - the index (1-based) of the trade to execute
 * @param {number} count - how many times to execute the trade (optional)
 * @returns {Promise<boolean>} true if trade was successful, false otherwise
 * @example
 * await skills.tradeWithVillager(bot, "123", "1", "2");
 */
export async function tradeWithVillager(bot, id, index, count) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            log(bot, `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
            villager.close();
            return false;
        }
        
        if (trade.disabled) {
            log(bot, `Trade ${index} is currently disabled`);
            villager.close();
            return false;
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            log(bot, `Trade ${index} has been used to its maximum limit`);
            villager.close();
            return false;
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            log(bot, `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
            villager.close();
            return false;
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            log(bot, `Successfully traded ${actualCount} time(s)`);
            villager.close();
            return true;
        } catch (tradeErr) {
            log(bot, 'An error occurred while trying to execute the trade');
            console.log('Trade execution error:', tradeErr.message);
            villager.close();
            return false;
        }
    } catch (err) {
        log(bot, 'Failed to open villager trading interface');
        console.log('Villager interface error:', err.message);
        return false;
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return (mc.enchantmentName(bot, id) ?? id) + ' ' + lvl;
            }).join(' ')}`;
        }
    } else if (mc.describeEnchants(item)) { // 1.20.5+: enchantments are an item component
        text += ` enchanted with ${mc.describeEnchants(item)}`;
    }
    return text;
}

export async function digDown(bot, distance = 10) {
    /**
     * Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {int} distance, distance to dig down.
     * @returns {Promise<boolean>} true if successfully dug all the way down.
     * @example
     * await skills.digDown(bot, 10);
     **/

    let start_block_pos = bot.blockAt(bot.entity.position).position;
    for (let i = 1; i <= distance; i++) {
        const targetBlock = bot.blockAt(start_block_pos.offset(0, -i, 0));
        let belowBlock = bot.blockAt(start_block_pos.offset(0, -i-1, 0));

        if (!targetBlock || !belowBlock) {
            log(bot, `Dug down ${i-1} blocks, but reached the end of the world.`);
            return true;
        }

        // Check for lava, water
        if (targetBlock.name === 'lava' || targetBlock.name === 'water' || 
            belowBlock.name === 'lava' || belowBlock.name === 'water') {
            log(bot, `Dug down ${i-1} blocks, but reached ${belowBlock ? belowBlock.name : '(lava/water)'}`)
            return false;
        }

        const MAX_FALL_BLOCKS = 2;
        let num_fall_blocks = 0;
        for (let j = 0; j <= MAX_FALL_BLOCKS; j++) {
            if (!belowBlock || (belowBlock.name !== 'air' && belowBlock.name !== 'cave_air')) {
                break;
            }
            num_fall_blocks++;
            belowBlock = bot.blockAt(belowBlock.position.offset(0, -1, 0));
        }
        if (num_fall_blocks > MAX_FALL_BLOCKS) {
            log(bot, `Dug down ${i-1} blocks, but reached a drop below the next block.`);
            return false;
        }

        if (targetBlock.name === 'air' || targetBlock.name === 'cave_air') {
            log(bot, 'Skipping air block');
            console.log(targetBlock.position);
            continue;
        }

        let dug = await breakBlockAt(bot, targetBlock.position.x, targetBlock.position.y, targetBlock.position.z);
        if (!dug) {
            log(bot, 'Failed to dig block at position:' + targetBlock.position);
            return false;
        }
    }
    log(bot, `Dug down ${distance} blocks.`);
    return true;
}

export async function goToSurface(bot) {
    /**
     * Go up to open ground: the nearest spot around you where you stand under the open sky at the
     * level of the land around it. From a cave, a hole, a mine shaft or a building this is the
     * ground outside, not the bottom of a shaft, the top of a roof or a tree.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if you got there, false otherwise.
     **/
    return ledger.tracked(bot, async (top) => {
        const me = bot.entity.position;
        const fx = Math.floor(me.x), fy = Math.floor(me.y), fz = Math.floor(me.z);
        const AIRLIKE = (b) => b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air'
            || (b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'lava');
        const TREE = /(_leaves|_log|_wood)$/;
        const R = 12, N = 2;
        // The top block of each column (looking down from the sky), cached. In the nether, where every
        // column ends at the bedrock roof, its first floor from 3 below your feet up (world.floorUp):
        // live on 19 Dec at 11:12 this sent him toward "open ground" at y=128, above the roof.
        const nether = world.inNether(bot);
        const tops = new Map();
        const topOf = (x, z) => {
            const k = x + ',' + z;
            if (tops.has(k)) return tops.get(k);
            let found = null;
            if (nether) {
                const y = world.floorUp(bot, x, z, fy - 3, Math.min(fy + 12, 125));
                if (y != null) found = { y: y - 1, b: bot.blockAt(new Vec3(x, y - 1, z)) };
            } else for (let y = 319; y >= Math.min(fy - 1, 300); y--) {
                const b = bot.blockAt(new Vec3(x, y, z));
                if (!b) break; // not loaded
                if (!AIRLIKE(b) && !TREE.test(b.name)) { found = { y, b }; break; }
            }
            tops.set(k, found);
            return found;
        };
        // The level of the land around a column: the median top of its neighbours. A spot far
        // below it is a hole or a shaft, even if the sky shows straight up.
        const landLevel = (x, z) => {
            const ys = [];
            for (let dx = -N; dx <= N; dx++) for (let dz = -N; dz <= N; dz++) {
                if (!dx && !dz) continue;
                const t = topOf(x + dx, z + dz);
                if (t) ys.push(t.y);
            }
            if (!ys.length) return null;
            ys.sort((a, b) => a - b);
            return ys[Math.floor(ys.length / 2)];
        };
        const own = topOf(fx, fz);
        const ownLand = landLevel(fx, fz);
        if (own && own.y <= fy - 1 && ownLand != null && fy - 1 >= ownLand - 2 && bot.entity.onGround !== false) {
            log(bot, `You are already on open ground at (${fx}, ${fy}, ${fz}).`);
            if (top) ledger.record(bot, 'already', 'go to the surface', me);
            return true;
        }
        const cands = [];
        for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
            const x = fx + dx, z = fz + dz;
            const t = topOf(x, z);
            if (!t) continue;
            const b = t.b;
            if (b.boundingBox !== 'block' || b.name === 'water' || b.name === 'lava' || protectedAreaAt(b.position)) continue;
            const land = landLevel(x, z);
            if (land == null || t.y < land - 2) continue; // a pit or a shaft, not the land
            cands.push({ x, y: t.y + 1, z, horiz: Math.hypot(dx, dz) });
        }
        if (cands.length === 0) {
            log(bot, `Found no open ground within ${R} blocks (every spot nearby is covered, under water, in a pit, or in a protected area).`);
            if (top) ledger.record(bot, 'failed', 'go to the surface', me, `no open ground within ${R} blocks`);
            return false;
        }
        // Prefer the lowest open ground nearby over climbing onto anything tall.
        const lowest = Math.min(...cands.map(c => c.y));
        cands.sort((a, b) => (a.horiz + 2 * (a.y - lowest)) - (b.horiz + 2 * (b.y - lowest)));
        const tried = [];
        for (const c of cands.slice(0, 3)) {
            if (bot.interrupt_code) break;
            log(bot, `Going up to open ground at (${c.x}, ${c.y}, ${c.z}), ${c.y - fy} blocks ${c.y >= fy ? 'up' : 'down'}.`);
            tried.push(`(${c.x}, ${c.y}, ${c.z})`);
            const was = bot.entity.position.clone();
            await goToPosition(bot, c.x + 0.5, c.y, c.z + 0.5, 1);
            // A walk that got nowhere: the next spots, near this one, go the same way. Live on 19 Dec at
            // 11:41 three walks from a cave 68 blocks down each stood still for 30 s.
            if (bot.entity.position.distanceTo(was) < 2 && Math.abs(c.y - fy) > 8) {
                const q = bot.entity.position;
                if (Math.hypot(q.x - (c.x + 0.5), q.z - (c.z + 0.5)) > 2 || q.y < c.y - 0.5) break;
            }
            // Up on it, not beside it below its edge: live on 1 Dec at 12:59 this said "Reached open
            // ground at (-574, 62, -587)" with him 1.2 blocks lower, still in the pit.
            const q = bot.entity.position;
            if (Math.hypot(q.x - (c.x + 0.5), q.z - (c.z + 0.5)) <= 2 && q.y >= c.y - 0.5) {
                log(bot, `Reached open ground at (${c.x}, ${c.y}, ${c.z}).`);
                if (top) ledger.record(bot, 'ok', 'go to the surface', new Vec3(c.x, c.y, c.z));
                return true;
            }
        }
        const p = bot.entity.position;
        log(bot, `Could not reach open ground; tried ${tried.join(' ')}. You are at (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}).`);
        if (top) ledger.record(bot, 'failed', 'go to the surface', p, `none of ${tried.length} open spots reached, stopped`);
        return false;
    });
}

export async function useToolOn(bot, toolName, targetName) {
    /**
     * Equip a tool and use it on the nearest target, then put back what was in hand before.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @returns {Promise<boolean>} true if action succeeded
     */
    // A use is one use: what he held goes back in his hand. Live on 1 Dec at 13:33
    // !useOn("hand", "oak_fence_gate") emptied his hand; the wheat the cow he was leading follows was
    // out of it, so the cow stopped following, and the other cow walked out of the open gate.
    const held = bot.heldItem?.name || null;
    try {
        return await useToolOnce(bot, toolName, targetName);
    } finally {
        await putBackInHand(bot, held);
    }
}

async function putBackInHand(bot, name) {
    if (!name || bot.heldItem?.name === name) return;
    const item = bot.inventory.items().find(i => i.name === name);
    if (!item) { log(bot, `You have no ${name} left to put back in your hand; you hold ${bot.heldItem?.name || 'nothing'}.`); return; }
    try {
        await bot.equip(item, 'hand');
        log(bot, `Put the ${name} back in your hand.`);
    } catch (err) { log(bot, `Could not put the ${name} back in your hand: ${err.message}.`); }
}

async function useToolOnce(bot, toolName, targetName) {
    if (!bot.inventory.slots.find(slot => slot && slot.name === toolName) && !bot.game.gameMode === 'creative') {
        log(bot, `You do not have any ${toolName} to use.`);
        return false;
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (world.isEntityType(targetName)) {
        const entity = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
        if (!entity) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z);
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.useOn(entity);
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            // A bucket taking one leaves protected areas alone, as collecting does. Live on 1 Dec at
            // 13:58 he scooped the only water of the garden he had protected at 13:56.
            const taking = toolName === 'bucket';
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, taking ? 64 : 1);
            const passed = taking ? blocks.filter(b => protectedAreaAt(b.position)) : [];
            if (passed.length) {
                blocks = blocks.filter(b => !protectedAreaAt(b.position));
                const me = bot.entity.position, q = passed[0].position;
                if (!blocks.length || q.distanceTo(me) < blocks[0].position.distanceTo(me))
                    log(bot, `Passed over the ${targetName} at (${q.x}, ${q.y}, ${q.z}) inside the protected area ${protectedAreaAt(q).name}: a bucket doesn't take it from there.`);
            }
            if (blocks.length === 0) {
                log(bot, `Could not find any source ${targetName}${passed.length ? ' outside protected areas' : ''}.`);
                return false;
            }
            block = blocks[0];
        }
        else if (SEED_ITEMS.has(toolName) || toolName.endsWith('_hoe')) {
            // Planting or tilling needs an empty spot above: skip farmland that already has a
            // crop (the nearest one usually does), and soil under a block.
            const ids = new Set([bot.registry.blocksByName[targetName]?.id].filter(id => id != null));
            const positions = ids.size ? bot.findBlocks({ maxDistance: 64, count: 50, useExtraInfo: true,
                matching: (b) => ids.has(b.type) && (bot.blockAt(b.position.offset(0, 1, 0))?.name || 'air') === 'air' }) : [];
            block = positions.length ? bot.blockAt(positions[0]) : null;
            if (!block) {
                log(bot, `Could not find any ${targetName} with free space above it within 64 blocks.`);
                return false;
            }
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        // Say which one it picked when it has to walk there (14:59: he meant the lava next to him;
        // the nearest source lava was 25 blocks away, and he only found out after walking).
        const dist = bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5));
        if (dist > 4.5)
            log(bot, `The nearest ${targetName === 'water' || targetName === 'lava' ? 'source ' : ''}${targetName} is at (${block.position.x}, ${block.position.y}, ${block.position.z}), ${Math.round(dist)} blocks away; going there.`);
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

// How far from his eyes the middle of a block may be for a use from where he stands. The game
// reaches 4.5 to the face it hits, and a bucket's aim goes through a liquid to the block behind it,
// so a little less.
const USE_REACH = 4;

 export async function useToolOnBlock(bot, toolName, block) {
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    const center = block.position.offset(0.5, 0.5, 0.5);
    const eye = () => bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        return blockInView && 
            !blockInView.position.equals(block.position) && 
            blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    // In reach and in view: used from where he stands, no walk. Live on 1 Dec at 15:01:46 the lava
    // was in view 3 blocks below him, and the walk to within 2 of it had nowhere to go from the
    // bottom of his shaft, so it dug out the floor under him and dropped him beside the lava pool.
    // A full bucket aims through a liquid to the block behind it, which is farther than the middle.
    const reach = /_bucket$/.test(toolName) && ['water', 'lava'].includes(block.name) ? USE_REACH - 0.5 : USE_REACH;
    let walk = true;
    if (eye().distanceTo(center) <= reach) {
        await bot.lookAt(center);
        walk = !!viewBlocked();
    }
    if (walk) {
        const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
        await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance);
        await bot.lookAt(center);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            log(bot, `Block ${blockInView.name} is in the way, not using ${toolName}.`);
            return false;
        }
    }

    // Out of reach after the walk: say so, instead of using it on whatever is in front of him and
    // saying it was used on the target.
    const far = eye().distanceTo(center);
    if (far > reach + 0.5) {
        log(bot, `The ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}) is ${far.toFixed(1)} blocks from your eyes, out of reach (about ${reach + 0.5}): not using the ${toolName}.`);
        return false;
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        log(bot, `Could not equip ${toolName}.`);
        return false;
    }
    const area = toolName === 'bucket' ? protectedAreaAt(block.position) : null;
    if (area) log(bot, `The ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}) is inside the protected area ${area.name}: taking it takes it out of that area.`);
    if (toolName.includes('bucket')) {
        await bot.activateItem();
    }
    else {
        await bot.activateBlock(block);
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }

// ---------------------------------------------------------------------------------------------
// Checked versions of the world-changing skills. Each one runs the original (the ...Raw function
// above), then reads the world or the inventory to see whether it really worked, and writes the
// result to the ledger (ledger.js). The ledger is printed under every action's output, so a
// failed placement can't pass as done even when the calling code ignores the return value.
// ---------------------------------------------------------------------------------------------

// Crop blocks and the item that plants them.
const CROP_SEED = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds',
    melon_stem: 'melon_seeds', pumpkin_stem: 'pumpkin_seeds' };
const SEED_ITEMS = new Set(Object.values(CROP_SEED));

export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false) {
        /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name. It can
     *   name the state the block must end up in, the way the game writes it: "oak_stairs[facing=east,half=top]",
     *   "oak_log[axis=x]", "oak_slab[type=top]". Then it is only placed (true) when it has that state.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     * await skills.placeBlock(bot, "oak_stairs[facing=north,half=bottom]", p.x, p.y, p.z + 3);
     **/
    // Planting: a crop is placed as its seed item, and on top of farmland, never in its place.
    // The old code broke the farmland "in the way" when asked to put seeds at the soil's spot.
    if (CROP_SEED[blockType]) blockType = CROP_SEED[blockType];
    if (SEED_ITEMS.has(blockType) && bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))?.name === 'farmland') {
        log(bot, `Planting ${blockType} on the farmland at y=${Math.floor(y)}, so the seed goes at y=${Math.floor(y) + 1}.`);
        y = Math.floor(y) + 1;
    }
    return ledger.tracked(bot, async (top, reasonOf) => {
        const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
        const what = blockType === 'air' ? 'clear block' : `place ${blockType}`;
        const before = bot.blockAt(pos)?.name;
        const wanted = (b) => blockType === 'air' ? ledger.isEmptyBlock(b.name)
            : ledger.placedNameMatches(blockType, b.name) || (b.name !== before && !ledger.isEmptyBlock(b.name));
        let ret;
        try {
            ret = await placeBlockRaw(bot, blockType, x, y, z, placeOn, dontCheat);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', what, pos, err.message);
            throw err;
        }
        const reason = reasonOf();
        if (!ret && /already at/i.test(reason)) {
            if (top) ledger.record(bot, 'already', what, pos);
            return false;
        }
        const cheat = bot.modes.isOn('cheat') && !dontCheat;
        const seen = await ledger.waitForBlock(bot, pos, wanted, ret || cheat || ret === undefined ? 1200 : 100);
        // When the placing code says it did not place it, a different block that showed up there
        // came from something else (14:57: a pillar built while stepping aside was confirmed as
        // the granite he asked for), so then only the block's own name counts.
        const own = (b) => blockType === 'air' ? ledger.isEmptyBlock(b.name) : ledger.placedNameMatches(blockType, b.name);
        if (seen.ok && (ret || ret === undefined || cheat || (before !== seen.block.name && own(seen.block)))) {
            // A block asked for in a given state passes only in that state.
            const wrongState = blockType === 'air' ? [] : propMismatches(seen.block, parseSpec(blockType).props);
            if (wrongState.length) {
                const why = `it is there but ${wrongState.map(w => `${w.key} is ${w.now}, not ${w.want}`).join(', ')}`;
                if (top) ledger.record(bot, 'failed', what, pos, why);
                return false;
            }
            if (top) ledger.record(bot, 'ok', what, pos);
            return true;
        }
        let why = ret ? `the click was sent, but the world shows ${seen.block?.name ?? 'an unloaded chunk'} there`
            : reason || 'not placed';
        if (/^Failed to place/i.test(why)) // mineflayer gave up waiting for the server to confirm
            why = `the server did not accept it (still ${seen.block?.name ?? 'unknown'} there): a protected area, something in the way, or lag`;
        if (top) ledger.record(bot, 'failed', what, pos, why);
        if (why !== reason) log(bot, `Not placed: ${why}.`); // the last line is the reason buildPlan reports
        return false;
    });
}

export async function breakBlockAt(bot, x, y, z) {
        /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.x);
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
        const before = bot.blockAt(pos)?.name;
        const what = `break ${before ?? 'block'}`;
        if (before && ledger.isEmptyBlock(before) && !ledger.isSoftBlock(before)) {
            await breakBlockAtRaw(bot, x, y, z); // keeps its "Skipping" message
            if (top) ledger.record(bot, 'already', what, pos);
            return false;
        }
        let ret;
        try {
            ret = await breakBlockAtRaw(bot, x, y, z);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', what, pos, err.message);
            throw err;
        }
        const reason = reasonOf();
        const seen = await ledger.waitForBlock(bot, pos, b => b.name !== before && (ledger.isEmptyBlock(b.name) || b.name === 'air'),
            ret ? 1200 : 100);
        if (seen.ok) {
            if (top) ledger.record(bot, 'ok', what, pos);
            return true;
        }
        if (top) ledger.record(bot, 'failed', what, pos, ret
            ? `dug, but ${seen.block?.name ?? 'the block'} is still there`
            : reason || 'not broken');
        if (ret) log(bot, `Checked: ${before} at ${pos} is still there.`);
        return false;
    });
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
        /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if the ground was tilled, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.x, "wheat");
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
        let seed = seedType;
        if (seed && seed.endsWith('seed') && !seed.endsWith('seeds')) seed += 's';
        const what = seed ? `till and plant ${seed}` : 'till';
        let ret;
        try {
            ret = await tillAndSowRaw(bot, x, y, z, seedType);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', what, pos, err.message);
            throw err;
        }
        const reason = reasonOf();
        const soil = await ledger.waitForBlock(bot, pos, b => b.name === 'farmland', ret ? 1200 : 100);
        let crop = { ok: true };
        if (soil.ok && seed)
            crop = await ledger.waitForBlock(bot, pos.offset(0, 1, 0),
                b => ledger.placedNameMatches(seed, b.name) || b.name === seed.replace(/_seeds?$/, ''), 1200);
        if (soil.ok && crop.ok) {
            if (top) ledger.record(bot, 'ok', what, pos);
            return true;
        }
        let why = !soil.ok
            ? (ret ? `the ground is ${soil.block?.name ?? 'unknown'}, not farmland` : reason || 'not tilled')
            : `tilled, but nothing planted on top (${crop.block?.name ?? 'unknown'}); bare farmland turns back to dirt`;
        if (top) ledger.record(bot, 'failed', what, pos, why);
        return false;
    });
}

// The items the given blocks drop, by name, with the blocks themselves; null when not known.
const EXTRA_DROPS = { gravel: ['flint'], wheat: ['wheat'], beetroots: ['beetroot'], potatoes: ['potato', 'poisonous_potato'], carrots: ['carrot'],
    water: ['water_bucket'], lava: ['lava_bucket'] };
function dropNames(bot, types) {
    const names = new Set();
    let known = false;
    for (const t of types) {
        names.add(t);
        for (const e of EXTRA_DROPS[t] || []) names.add(e);
        if (/_leaves$/.test(t)) { names.add('stick'); names.add('apple'); }
        const drops = bot.registry?.blocksByName?.[t]?.drops;
        if (!Array.isArray(drops)) continue;
        known = true;
        for (const d of drops) {
            const name = bot.registry.items?.[typeof d === 'object' ? d.drop : d]?.name;
            if (name) names.add(name);
        }
    }
    return known ? names : null;
}

export async function collectBlock(bot, blockType, num=1, exclude=null) {
        /**
     * Collect one of the given block type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to collect.
     * @param {number} num, the number of blocks to collect. Defaults to 1.
     * @param {list} exclude, a list of positions to exclude from the search. Defaults to null.
     * @returns {Promise<boolean>} true if the block was collected, false if the block type was not found.
     * @example
     * await skills.collectBlock(bot, "oak_log");
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        let ret;
        const before = world.getInventoryCounts(bot);
        const out0 = (bot.output || '').length;
        try {
            ret = await collectBlockRaw(bot, blockType, num, exclude);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', `collect ${num} ${blockType}`, null, err.message);
            throw err;
        }
        // "Collected" means dug; say what really reached the inventory (a full bag leaves drops on the ground).
        let why = '';
        // Why it failed: the last line before the closing "Collected N ..." count.
        const failReason = ret ? '' : (bot.output || '').slice(out0).split('\n').map(l => l.trim())
            .filter(l => l && !/^Collected \d+ /.test(l)).pop() || '';
        const dug = bot._collect_dug || { n: 0, at: [], types: [blockType] };
        bot._collect_dug = null;
        // What the dug blocks drop (obsidian, cobblestone for stone, flint or gravel for gravel), so a
        // pile of his own that came back on the way isn't taken for them.
        const ours = dropNames(bot, dug.types?.length ? dug.types : [blockType]);
        const gainedNow = () => {
            const after = world.getInventoryCounts(bot);
            return Object.entries(after).filter(([n, c]) => c > (before[n] || 0)).map(([n, c]) => ({ n, k: c - (before[n] || 0) }));
        };
        const words = (list) => list.map(g => `${g.k} ${g.n}`).join(', ');
        let gained = gainedNow();
        // Drops reach the bag a moment after the dig (they can be picked up half a second after they
        // fall): wait for them before counting. Live on 1 Dec at 15:02:10 "Collected 1 obsidian." came
        // with "Nothing new reached your inventory." and "1 confirmed", and the obsidian reached his
        // bag a second later, so the count came early.
        const reached = () => ours ? gained.filter(g => ours.has(g.n)) : gained;
        for (let w = 0; ret && dug.n > 0 && !reached().length && w < 15 && !bot.interrupt_code; w++) {
            await new Promise(r => setTimeout(r, 100));
            gained = gainedNow();
        }
        if (!ret && gained.length) log(bot, `Into your inventory: ${words(gained)}.`);
        if (ret) {
            const free = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : null;
            const got = reached();
            if (got.length) log(bot, `Into your inventory: ${words(gained)}.`);
            else if (free === 0) {
                why = 'dug, but nothing reached your inventory: it is full (0 free slots), so the drops are still on the ground';
                log(bot, `Nothing reached your inventory: it is full (0 free slots), so the drops are still on the ground.`);
                ret = false;
            }
            else if (dug.n > 0) {
                // Dug, and none of it reached the bag: not collected. Say where its drop is, if it is in sight.
                const near = Object.values(bot.entities || {}).filter(e => e?.name === 'item' && !ledger.isPileItem(bot, e)
                    && (dug.at || []).some(p => e.position?.distanceTo?.(p.offset(0.5, 0.5, 0.5)) < 4));
                const drop = near[0]?.position;
                // (No parentheses around the spot: the ledger takes those out of a reason.)
                const where = drop ? `its drop lies on the ground at ${Math.floor(drop.x)}, ${Math.floor(drop.y)}, ${Math.floor(drop.z)}`
                    : 'no drop of it is in sight (lava burns drops, water carries them off, and some blocks drop nothing without the right tool)';
                why = `dug ${dug.n}, but none of it reached your inventory: ${where}`;
                log(bot, `None of the ${dug.n} ${blockType} dug reached your inventory${gained.length ? ` (what came in: ${words(gained)})` : ''}: ${where}.`);
                ret = false;
            }
            else log(bot, 'Nothing new reached your inventory.');
        }
        if (top) ledger.record(bot, ret ? 'ok' : 'failed', `collect ${num} ${blockType}`, null, ret ? '' : (why || failReason || reasonOf()));
        return ret;
    });
}

export async function craftRecipe(bot, itemName, num=1) {
        /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        const before = world.getInventoryCounts(bot)[itemName] || 0;
        let ret;
        try {
            ret = await craftRecipeRaw(bot, itemName, num);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', `craft ${itemName}`, null, err.message);
            throw err;
        }
        const after = world.getInventoryCounts(bot)[itemName] || 0;
        const ok = after > before;
        if (top) ledger.record(bot, ok ? 'ok' : 'failed', `craft ${itemName}`, null,
            ok ? '' : `inventory still has ${after} ${itemName}. ${reasonOf()}`);
        return ok ? (ret === undefined ? true : ret) : false;
    });
}

export async function smeltItem(bot, itemName, num=1) {
        /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to smelt as it is in your inventory, like raw_iron, ancient_debris, oak_log or sand.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        let ret;
        try {
            ret = await smeltItemRaw(bot, itemName, num);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', `smelt ${itemName}`, null, err.message);
            throw err;
        }
        if (top) ledger.record(bot, ret ? 'ok' : 'failed', `smelt ${itemName}`, null, ret ? '' : reasonOf());
        return ret;
    });
}

const ENCHANTING_TABLE_RANGE = 32;

async function goToEnchantingTable(bot) {
    // the nearest enchanting table within 32 blocks, walked to until it is within reach
    const near = (b) => b && bot.entity.position.distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= 4;
    let table = world.getNearestBlock(bot, 'enchanting_table', ENCHANTING_TABLE_RANGE);
    if (!table) {
        log(bot, `There is no enchanting table within ${ENCHANTING_TABLE_RANGE} blocks.` + seenBeforeNote(bot, 'enchanting_table'));
        return null;
    }
    if (!near(table)) {
        await goToNearestBlock(bot, 'enchanting_table', 3, ENCHANTING_TABLE_RANGE);
        table = world.getNearestBlock(bot, 'enchanting_table', ENCHANTING_TABLE_RANGE);
        if (!near(table)) {
            log(bot, `Couldn't get within reach of the enchanting table${table ? ` at ${table.position}` : ''}.`);
            return null;
        }
    }
    return table;
}

export async function enchantOptions(bot, itemName) {
    /**
     * Read what the nearest enchanting table offers for an item, without enchanting it. For each of
     * the 3 options: one enchantment it gives (the item can get more), the XP level it asks for, and
     * the lapis lazuli and levels it takes (1, 2 or 3). Walks to the table if it is within 32 blocks.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to enchant, e.g. "diamond_sword" or "book".
     * @returns {Promise<Array|null>} the 3 options as [{option, cost, hint: {name, lvl}, available}], or null if they couldn't be read.
     * @example
     * let offers = await skills.enchantOptions(bot, "diamond_pickaxe");
     **/
    return await ledger.tracked(bot, async (top, reasonOf) => {
        const what = `read the enchanting offers for ${itemName}`;
        const table = await goToEnchantingTable(bot);
        if (!table) { if (top) ledger.record(bot, 'failed', what, null, reasonOf()); return null; }
        const res = await enchanting.readTableOffers(bot, table, itemName);
        if (res.error) {
            log(bot, res.error);
            if (top) ledger.record(bot, 'failed', what, table.position, res.error);
            return null;
        }
        const has = res.enchants ? ` (it already has ${res.enchants})` : '';
        const level = bot.experience?.level ?? 0;
        const lapis = world.getInventoryCounts(bot)['lapis_lazuli'] || 0;
        const you = `You have level ${level} and ${lapis} lapis_lazuli.`;
        if (!res.offers.some(o => o.available)) {
            log(bot, `The enchanting table at ${table.position} offers nothing for this ${itemName}${has}. ${you}`);
        } else {
            const lines = res.offers.map(o => !o.available ? `- option ${o.option}: nothing`
                : `- option ${o.option}: ${o.hint.name} ${o.hint.lvl}, asks for level ${o.cost}, takes ${o.option} lapis_lazuli and ${o.option} level${o.option === 1 ? '' : 's'}`);
            log(bot, `The enchanting table at ${table.position} offers for ${itemName}${has}:\n${lines.join('\n')}\n`
                + `Each option shows one enchantment the item will get; it can get more. ${you} `
                + `To take one: !enchant("${itemName}", 1, 2 or 3).`);
        }
        if (top) ledger.record(bot, 'ok', what, table.position);
        return res.offers;
    });
}

export async function enchantItem(bot, itemName, option) {
    /**
     * Enchant an item at the nearest enchanting table with option 1, 2 or 3 (see enchantOptions). It
     * needs at least the XP level the option asks for, and takes 1, 2 or 3 levels and as many lapis
     * lazuli. Says what the item really got. Walks to the table if it is within 32 blocks.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to enchant, e.g. "diamond_sword" or "book".
     * @param {number} option, the option to take: 1, 2 or 3.
     * @returns {Promise<boolean>} true if the server enchanted the item.
     * @example
     * await skills.enchantItem(bot, "diamond_sword", 3);
     **/
    return await ledger.tracked(bot, async (top, reasonOf) => {
        const what = `enchant ${itemName}`;
        if (![1, 2, 3].includes(option)) {
            log(bot, `The option must be 1, 2 or 3, not ${option}.`);
            if (top) ledger.record(bot, 'failed', what, null, reasonOf());
            return false;
        }
        const table = await goToEnchantingTable(bot);
        if (!table) { if (top) ledger.record(bot, 'failed', what, null, reasonOf()); return false; }
        const res = await enchanting.enchantAtTable(bot, table, itemName, option);
        log(bot, res.message);
        if (top) ledger.record(bot, res.ok ? 'ok' : 'failed', what, table.position, res.ok ? '' : res.message);
        return res.ok;
    });
}

export function standingSpot(bot, x, y, z, closeness = 2) {
    /**
     * Where to stand for coordinates whose height may be a guess: the spot itself when it is open and
     * near the ground; the open ground above it when it is inside the ground (up to 24 blocks), or the
     * open spot beside it (within 2 blocks) when that is nearer, as in the wall of a tunnel; the
     * ground under it when it hangs in the air higher than the closeness allows (up to 24 blocks); the
     * nearest dry ground (within 8 blocks) when it is in or over water.
     * @returns {{y: number, x?: number, z?: number, note: string}|null} null when that column is not loaded yet.
     **/
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    const at = (yy) => bot.blockAt(new Vec3(fx, yy, fz));
    const feet = at(fy);
    if (!feet) return null;
    const solid = (b) => b && b.boundingBox === 'block' && !noCollision(b) && !passage(b);
    const open = (b) => b && (noCollision(b) || passage(b)) && !['water', 'lava', 'bubble_column'].includes(b.name);
    const tree = (b) => b && /(_leaves|_log|_wood|_stem|_hyphae|mangrove_roots)$/.test(b.name);
    const here = `(${fx}, ${fy}, ${fz})`;
    // A door or a gate: its own tile, where one stands in the doorway (a door's lower half). A walk
    // opens a closed one to get in, and leaves it open, which matters for a pen.
    if (passage(feet)) {
        const yy = /_door$/.test(feet.name) && passage(at(fy - 1)) ? fy - 1 : fy;
        const b = at(yy);
        return { y: yy, note: world.blockStateWords(b) === 'closed'
            ? `(${fx}, ${yy}, ${fz}) is a closed ${b.name}: the walk opens it to get there, and it stays open.` : '' };
    }
    // In or over water: the nearest dry ground instead. Live on 1 Dec at 13:00 a hop to a spot over a
    // lake took him to the lake floor under it until his air was down to 5 of 20.
    // Water a block deep is waded through, head out: left alone.
    const wet = (b) => b && world.isWet(b) && b.name !== 'lava' && b.boundingBox !== 'block';
    const depthAt = (top) => {
        let floor = top;
        while (floor > top - 64 && wet(at(floor - 1))) floor--;
        return top - floor + 1;
    };
    const overWater = (top) => {
        const depth = depthAt(top);
        const where = wet(feet) ? 'in water' : 'over water';
        const spots = world.dryStandingSpots(bot, new Vec3(fx, top + 1, fz), 8, top, top + 4, 4);
        if (!spots.length)
            return { y: top + 1, note: `${here} is ${where} (${depth} block${depth === 1 ? '' : 's'} deep) and no dry ground is within 8 blocks of it; going to the water's surface at y=${top + 1}, so you will be swimming.` };
        const s = spots[0];
        const d = Math.round(Math.hypot(s.x - fx, s.z - fz));
        const way = d === 0 ? 'right above it' : `${d} block${d === 1 ? '' : 's'} ${world.directionName16(s.x - fx, s.z - fz)} of it`;
        return { x: s.x, y: s.y, z: s.z, note: `${here} is ${where} (${depth} block${depth === 1 ? '' : 's'} deep); going to the nearest dry ground instead, at (${s.x}, ${s.y}, ${s.z}), ${way}.` };
    };
    if (wet(feet)) {
        let top = fy;
        while (top < fy + 64 && wet(at(top + 1))) top++;
        // A spot below the surface is asked for on purpose (something on the floor of a pond): he swims
        // down to it. Live on 1 Dec at 14:54 a flint 3 blocks down could be reached only by code, since
        // walks always went to the shore. Walks plan his air under water. The surface block itself, as
        // a guessed height for a hop over a lake, still goes to the shore.
        if (top > fy) {
            const below = top - fy;
            return { y: fy, note: `${here} is under water, ${below} block${below === 1 ? '' : 's'} below the surface (y=${top}): swimming down to it.` };
        }
        if (depthAt(top) >= 2) return overWater(top);
    }
    if (solid(feet) && !tree(feet)) {
        let up = null;
        // Up to 24 blocks, as for a spot up in the air: live on 19 Dec at 12:23:22 a leg to (-975, 70,
        // -1780) on a hill whose ground was at y=83 went to the stone 13 blocks under it, and the walk
        // stopped 11 blocks away.
        for (let yy = fy + 1; yy <= fy + 24; yy++) {
            const f = at(yy);
            if (!f) break;
            // A tree standing on the ground there: the ground beside it, not the top of the tree. Live on
            // 1 Dec at 12:42 and 12:43 this went "to the open ground above it" at y=71 and y=75, on the
            // canopy, and he spent a turn getting down each of 11 times in 4 minutes.
            if (tree(f)) return { y: yy, note: `${here} is inside the ground (${feet.name}) under a tree (${f.name} at y=${yy}); going to the ground beside the tree at y=${yy} instead.` };
            if (open(f) && (open(at(yy + 1)) || !at(yy + 1))) { up = yy; break; }
        }
        // An open spot right beside it, when that is nearer than the open ground above: a spot in the
        // wall of a cave or a tunnel he is in. Live on 1 Dec at 15:01:12 a walk to the stone one block
        // east of the bottom of his shaft went "to the open ground above it at y=64", 9 blocks up,
        // and built his shaft full of dirt to get there.
        const beside = world.dryStandingSpots(bot, new Vec3(fx, fy, fz), 2, fy - 2, fy + 2, 6)
            .map(s => ({ ...s, e: Math.hypot(s.x - fx, s.y - fy, s.z - fz) }))
            .sort((a, b) => a.e - b.e)[0];
        if (beside && (up == null || beside.e < up - fy)) {
            const d = Math.max(1, Math.round(beside.e));
            return { x: beside.x, y: beside.y, z: beside.z, note: `${here} is inside the ground (${feet.name}); going to the nearest open spot beside it instead, at (${beside.x}, ${beside.y}, ${beside.z}), ${d} block${d === 1 ? '' : 's'} from it. A walk doesn't dig: to stand in it, dig it out.` };
        }
        if (up != null) return { y: up, note: `${here} is inside the ground (${feet.name}); going to the open ground above it at y=${up} instead.` };
        return { y: fy, note: '' };
    }
    if (solid(feet) || open(feet)) { // in a tree, or in the air: the ground under it
        for (let yy = fy - 1; yy >= fy - 24; yy--) {
            const b = at(yy);
            if (!b || b.name === 'lava') break;
            if (wet(b) && !tree(feet) && depthAt(yy) >= 2) return overWater(yy);
            if ((solid(b) && !tree(b)) || b.name === 'water') {
                const ground = yy + 1;
                if (tree(feet)) return { y: ground, note: `${here} is in a tree (${feet.name}); going to the ground under it at y=${ground} instead.` };
                if (fy - ground > closeness + 1) return { y: ground, note: `${here} is ${fy - ground} blocks up in the air; going to the ground under it at y=${ground} instead.` };
                break;
            }
        }
    }
    return { y: fy, note: '' };
}

export async function goToCoordinates(bot, x, y, z, closeness = 2) {
    /**
     * Go to coordinates whose height may be a guess: a height inside the ground or up in the air is
     * moved to where one can stand in that column, and said so. Far away, where that column is not
     * loaded yet, it first walks to within 16 blocks of it, then picks the height.
     * @returns {Promise<boolean>} true if the spot was reached.
     **/
    // Hop targets guessed at y=64..68 on hills were inside the ground, so getting within the closeness
    // meant digging down to them (2026-11-30, 19:12-19:17).
    if (x == null || y == null || z == null || bot.modes.isOn('cheat')) return await goToPosition(bot, x, y, z, closeness);
    return ledger.tracked(bot, async (top, reasonOf) => {
        const start = bot.entity.position.clone();
        let spot = standingSpot(bot, x, y, z, closeness);
        if (!spot) {
            try {
                await goToGoal(bot, new pf.goals.GoalNearXZ(x, z, 16));
            } catch (err) {
                if (bot.interrupt_code) { log(bot, 'Pathfinding stopped: you were told to stop.'); return false; }
            }
            spot = standingSpot(bot, x, y, z, closeness);
        }
        if (spot?.note) log(bot, spot.note);
        const tx = spot?.x ?? x, ty = spot ? spot.y : y, tz = spot?.z ?? z;
        let ok;
        try {
            ok = await goToPosition(bot, tx, ty, tz, closeness);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', 'go to', new Vec3(x, y, z), err.message);
            throw err;
        }
        if (!top) return ok;
        // Checked against the spot asked for too, not only the one walked to. Live on 1 Dec at
        // 15:01:12 a walk to a spot one block from him went 9 blocks up to the surface instead, and its
        // RESULT CHECK said "1 action: 1 confirmed".
        const end = bot.entity.position, asked = spotPoint(x, y, z);
        const from = start.distanceTo(asked), to = end.distanceTo(asked);
        if (ok && to > from + 1.5 && to > closeness + 1.5) {
            // (The reason keeps the walked-to spot out of parentheses: the ledger takes those out.)
            ledger.record(bot, 'failed', 'go to', new Vec3(x, y, z),
                `you started ${Math.round(from)} blocks from it and ended ${Math.round(to)} blocks away: the walk went to ${spotWords(tx, ty, tz)} instead of the spot asked`);
            return false;
        }
        const dist = end.distanceTo(spotPoint(tx, ty, tz));
        ledger.record(bot, ok ? 'ok' : 'failed', 'go to', new Vec3(tx, ty, tz), ok ? '' : `stopped ${Math.round(dist)} blocks away. ${reasonOf()}`);
        return ok;
    });
}

export async function goToPosition(bot, x, y, z, min_distance=2) {
        /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/
    return ledger.tracked(bot, async (top, reasonOf) => {
        // A goal given as the floor block (e.g. y=63 for a floor you stand on at y=64) is moved up
        // to the space above it, so the pathfinder doesn't dig into the floor to get there.
        if (x != null && y != null && z != null && min_distance <= 1) {
            const t = bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)));
            const up = t && bot.blockAt(t.position.offset(0, 1, 0));
            if (t && t.boundingBox === 'block' && up && up.boundingBox === 'empty') {
                log(bot, `(${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)}) is ${t.name}; going to stand on it at y=${Math.floor(y) + 1}.`);
                y = Math.floor(y) + 1;
            }
        }
        let ret;
        try {
            ret = await goToPositionRaw(bot, x, y, z, min_distance);
        } catch (err) {
            if (top) ledger.record(bot, 'failed', 'go to', new Vec3(x, y, z), err.message);
            throw err;
        }
        if (x == null || y == null || z == null) return ret;
        const dist = bot.entity.position.distanceTo(spotPoint(x, y, z));
        const ok = dist <= min_distance + 1.5;
        if (top) ledger.record(bot, ok ? 'ok' : 'failed', 'go to', new Vec3(x, y, z),
            ok ? '' : `stopped ${Math.round(dist)} blocks away. ${reasonOf()}`);
        return ok;
    });
}

export function check(bot, label, passed, detail='') {
    /**
     * Record a goal check: whether the job you were asked to do is really done, judged from the
     * world or the inventory. End every task's code with one or more checks. Only a PASS lets you
     * say the job is done. checkBlocks and checkInventory do the common checks for you.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} label, what was checked, e.g. "roof covers x-640..-630".
     * @param {boolean} passed, true if the goal is met.
     * @param {string} detail, optional short detail, e.g. "38 of 40 placed".
     * @returns {boolean} passed.
     * @example
     * const n = world.getInventoryCounts(bot)['torch'] || 0;
     * skills.check(bot, 'have 8 torches', n >= 8, `have ${n}`);
     **/
    ledger.recordCheck(bot, label, !!passed, detail); // printed with the RESULT CHECK at the end
    return !!passed;
}

export async function checkBlocks(bot, blockName, x1, y1, z1, x2, y2, z2) {
    /**
     * Goal check that every block in a box is blockName (use 'air' for cleared, 'water', 'farmland',
     * or 'any' for any solid block). Reads the world, records PASS or FAIL with the wrong spots, and
     * returns the list of wrong positions so you can fix just those.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockName, the block every spot should be.
     * @param {number} x1, y1, z1, one corner of the box.
     * @param {number} x2, y2, z2, the opposite corner.
     * @returns {Promise<Vec3[]>} positions that are not blockName yet (empty when the check passed).
     * @example
     * const wrong = await skills.checkBlocks(bot, 'oak_planks', -640, 70, -780, -630, 70, -770);
     * for (const p of wrong) await skills.placeBlock(bot, 'oak_planks', p.x, p.y, p.z);
     **/
    await new Promise(r => setTimeout(r, 300)); // let the last block updates arrive
    const { wrong, total, found } = world.scanBox(bot, blockName, x1, y1, z1, x2, y2, z2);
    const label = `${blockName} at every spot from (${x1},${y1},${z1}) to (${x2},${y2},${z2})`;
    let detail = `${total - wrong.length} of ${total}`;
    if (wrong.length) detail += `; wrong: ${wrong.slice(0, 4).map(p => `(${p.x},${p.y},${p.z})=${found[`${p.x},${p.y},${p.z}`]}`).join(' ')}${wrong.length > 4 ? ` +${wrong.length - 4} more` : ''}`;
    check(bot, label, wrong.length === 0 && total > 0, detail);
    return wrong;
}

export function checkInventory(bot, itemName, atLeast=1) {
    /**
     * Goal check that you hold at least atLeast of itemName. Records PASS or FAIL.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item, e.g. "torch".
     * @param {number} atLeast, how many you need. Defaults to 1.
     * @returns {boolean} true if you have enough.
     * @example
     * skills.checkInventory(bot, 'stone_pickaxe', 1);
     **/
    const have = world.getInventoryCounts(bot)[itemName] || 0;
    return check(bot, `have ${atLeast} ${itemName}`, have >= atLeast, `have ${have}`);
}

function planMatches(target, name) {
    if (!name) return false;
    if (target === 'air') return name === 'air' || name === 'cave_air' || name === 'void_air';
    return name === target || ledger.placedNameMatches(target, name);
}

export function planBox(x1, y1, z1, x2, y2, z2, block, hollow=false) {
    /**
     * Make a plan (a list of {x, y, z, block}) for every spot in a box, for skills.buildPlan.
     * Use 'air' to clear, 'farmland' to till, 'water' to fill with water. hollow=true gives only
     * the outer shell (walls, floor and ceiling of the box). Combine plans with concat.
     * @param {number} x1, y1, z1, one corner.
     * @param {number} x2, y2, z2, the opposite corner.
     * @param {string} block, the block for every spot.
     * @param {boolean} hollow, only the shell. Defaults to false.
     * @returns {Object[]} the plan.
     * @example
     * // 4 walls of a 7x7 hut, 3 high, without floor or roof:
     * const walls = skills.planBox(0, 64, 0, 6, 66, 6, 'oak_planks', true).filter(p => p.x === 0 || p.x === 6 || p.z === 0 || p.z === 6);
     * await skills.buildPlan(bot, walls);
     **/
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)].map(Math.floor);
    const [ya, yb] = [Math.min(y1, y2), Math.max(y1, y2)].map(Math.floor);
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)].map(Math.floor);
    const plan = [];
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) for (let z = za; z <= zb; z++) {
        if (hollow && x > xa && x < xb && y > ya && y < yb && z > za && z < zb) continue;
        plan.push({ x, y, z, block });
    }
    return plan;
}

export function gapBelow(bot, plan, maxDepth=8) {
    /**
     * For a plan, how many empty blocks lie between its lowest layer and the nearest block below
     * (0 = it rests on something). Returns -1 when nothing is found within maxDepth.
     **/
    const solid = plan.filter(p => !['air', 'cave_air', 'water'].includes(p.block));
    if (solid.length === 0) return 0;
    const yMin = Math.min(...solid.map(p => p.y));
    let best = -1;
    for (const p of solid.filter(p => p.y === yMin)) {
        for (let d = 1; d <= maxDepth; d++) {
            const b = bot.blockAt(Vec3(p.x, yMin - d, p.z));
            if (b && !ledger.isEmptyBlock(b.name)) { if (best < 0 || d - 1 < best) best = d - 1; break; }
        }
        if (best === 0) break;
    }
    return best;
}

export async function buildPlan(bot, plan, timeLimitSeconds=600, onlyEmpty=false) {
    /**
     * Make the world match a plan: a list of {x, y, z, block}. The general way to build, dig,
     * clear, till or fill anything. It skips spots that are already right, clears wrong blocks top
     * down, places bottom up so blocks have support, retries spots that had nothing to place on once
     * their neighbours exist, walks or towers up to reach, and checks every spot at the end with a
     * goal check. Block 'air' clears a spot, 'farmland' tills it, 'water' pours water. Calling it
     * again with the same plan continues where it stopped. Up to 2000 spots per call.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Object[]} plan, the spots: [{x, y, z, block}, ...]. skills.planBox makes boxes. A block
     *   can name its state the way the game writes it, and the spot is right only in that state:
     *   'oak_stairs[facing=east,half=top]', 'spruce_log[axis=x]', 'stone_brick_slab[type=top]'.
     * @param {number} timeLimitSeconds, stop after this long and report what is left. Defaults to 600.
     * @param {boolean} onlyEmpty, true to fill only empty spots (air, water, grass) and leave any
     *   other block that is already there alone. Defaults to false (wrong blocks are replaced).
     * @returns {Promise<{done:boolean, total:number, left:Object[], missing:Object}>} left lists the spots
     *   still wrong with the reason; missing lists items you need more of.
     * @example
     * // a 1-deep trench filled with water along x, at ground level y=63:
     * const line = skills.planBox(-647, 63, -772, -637, 63, -772, 'air');
     * await skills.buildPlan(bot, line);
     * await skills.buildPlan(bot, line.map(p => ({ ...p, block: 'water' })));
     **/
    if (!Array.isArray(plan) || plan.length === 0) {
        log(bot, 'buildPlan needs a list of {x, y, z, block}.');
        return { done: false, total: 0, left: [], missing: {} };
    }
    const spots = new Map();
    for (const p of plan) {
        if (p == null || p.x == null || p.y == null || p.z == null || !p.block) continue;
        const s = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), block: String(p.block) };
        spots.set(`${s.x},${s.y},${s.z}`, s);
    }
    const all = [...spots.values()];
    // States the game doesn't have ("oak_stairs[facing=up]") would fail on every spot: say so once.
    const badSpecs = [...new Set(all.map(s => s.block))].flatMap(b => { const sp = parseSpec(b); return badProps(bot.registry, sp.name, sp.props); });
    if (badSpecs.length) {
        log(bot, `buildPlan: the plan asks for states that don't exist: ${badSpecs.slice(0, 5).join('; ')}. Nothing was built.`);
        return { done: false, total: all.length, left: all, missing: {} };
    }
    if (all.length > 2000) {
        log(bot, `Plan has ${all.length} spots; split it into parts of at most 2000.`);
        return { done: false, total: all.length, left: all, missing: {} };
    }
    const nameAt = (s) => bot.blockAt(new Vec3(s.x, s.y, s.z))?.name;
    let kept = [];
    if (onlyEmpty) {
        // Leave existing blocks alone: a fill must not flatten a roof or wall that has a shape.
        const fillable = (n) => !n || ledger.isEmptyBlock(n);
        const isTill = (b) => b === 'farmland' || b === 'air' || CROP_SEED[b];
        kept = all.filter(s => !isTill(s.block) && !planMatches(s.block, nameAt(s)) && !fillable(nameAt(s)));
        if (kept.length) {
            const keptKeys = new Set(kept.map(s => `${s.x},${s.y},${s.z}`));
            all.splice(0, all.length, ...all.filter(s => !keptKeys.has(`${s.x},${s.y},${s.z}`)));
        }
    }
    // A spot asked for in a given state ("oak_stairs[facing=east]") is right only in that state.
    const isRight = (s) => {
        if (!planMatches(s.block, nameAt(s))) return false;
        const props = parseSpec(s.block).props;
        return !Object.keys(props).length || propMismatches(bot.blockAt(new Vec3(s.x, s.y, s.z)), props).length === 0;
    };

    // Materials: say upfront what's short, then build what we can.
    const need = {};
    for (const s of all) {
        if (isRight(s) || s.block === 'air') continue;
        const base = parseSpec(s.block).name;
        const item = base === 'farmland' ? null : base === 'water' ? 'water_bucket'
            : base === 'redstone_wire' ? 'redstone' : CROP_SEED[base] || base;
        if (item && item !== 'water_bucket') need[item] = (need[item] || 0) + 1;
    }
    const have = world.getInventoryCounts(bot);
    const missing = {};
    if (bot.game.gameMode !== 'creative' && !bot.modes.isOn('cheat')) {
        for (const [item, n] of Object.entries(need))
            if ((have[item] || 0) < n) missing[item] = n - (have[item] || 0);
    }
    const outStart = bot.output.length;
    const rightAtStart = new Set(all.filter(isRight));
    const todo0 = all.length - rightAtStart.size;
    if (kept.length) {
        const byKind = {};
        for (const k of kept) (byKind[nameAt(k)] ??= []).push(k);
        const where = (l) => l.length <= 6 ? 'at ' + l.map(p => `(${p.x},${p.y},${p.z})`).join(' ') : `in ${['x', 'y', 'z'].map(a => { const v = l.map(p => p[a]); const lo = Math.min(...v), hi = Math.max(...v); return lo === hi ? a + lo : `${a}${lo}..${hi}`; }).join(' ')}`;
        log(bot, `Left ${kept.length} spots alone that already hold other blocks (this fill only fills empty spots): ${Object.entries(byKind).map(([n, l]) => `${l.length} ${n} ${where(l)}`).join('; ')}.`);
    }
    log(bot, `Plan: ${all.length} spots, ${all.length - todo0} already right, ${todo0} to do.` +
        (Object.keys(missing).length ? ` Short of: ${Object.entries(missing).map(([i, n]) => `${n} ${i}`).join(', ')}.` : ''));

    if (all.length === 0) {
        // Every spot holds another block: none got what was asked for, so this is no pass. Live on
        // 1 Dec at 13:55 "GOAL CHECK PASS: nothing to fill" came with no fence placed.
        if (kept.length) check(bot, `none of the ${kept.length} spots got ${[...new Set(kept.map(k => k.block))].join(', ')}: each already holds another block, and this fill only fills empty spots`, false, `${kept.length} kept`);
        else check(bot, 'nothing to fill: the plan has no spots', true, '0 spots');
        return { done: kept.length === 0, total: 0, left: [], missing, kept };
    }
    const deadline = Date.now() + timeLimitSeconds * 1000;
    const lastReason = new Map();
    let timedOut = false;
    for (let pass = 0; pass < 6; pass++) {
        const todo = all.filter(s => !isRight(s));
        if (todo.length === 0) break;
        // Clear first (top down), then fill (bottom up, nearest first).
        const me = bot.entity.position;
        const clears = todo.filter(s => s.block === 'air').sort((a, b) => b.y - a.y);
        const fills = todo.filter(s => s.block !== 'air').sort((a, b) => (a.y - b.y)
            || (me.distanceTo(new Vec3(a.x, a.y, a.z)) - me.distanceTo(new Vec3(b.x, b.y, b.z))));
        let progress = 0;
        for (const s of [...clears, ...fills]) {
            if (bot.interrupt_code) { log(bot, 'buildPlan interrupted.'); break; }
            if (Date.now() > deadline) { timedOut = true; break; }
            if (isRight(s)) continue;
            const item = CROP_SEED[parseSpec(s.block).name] || parseSpec(s.block).name;
            if (missing[item] && !(world.getInventoryCounts(bot)[item] > 0)) {
                lastReason.set(s, `no ${item} left`);
                continue;
            }
            const outBefore = bot.output.length;
            let ok = false;
            try {
                ok = await ledger.tracked(bot, async () => {
                    if (s.block === 'air') return await breakBlockAt(bot, s.x, s.y, s.z);
                    if (s.block === 'farmland') return await tillAndSow(bot, s.x, s.y, s.z);
                    return await placeBlock(bot, s.block, s.x, s.y, s.z);
                });
            } catch (err) {
                lastReason.set(s, err.message);
            }
            await new Promise(r => setTimeout(r, 50));
            if (isRight(s)) { progress++; ledger.markProgress(bot); lastReason.delete(s); }
            else if (!lastReason.has(s) || !ok) {
                const lines = bot.output.slice(outBefore).split('\n').map(l => l.trim()).filter(Boolean);
                lastReason.set(s, lines.length ? lines[lines.length - 1] : `still ${nameAt(s)}`);
            }
        }
        // Keep the output short: the per-block messages are replaced by the summary below.
        if (bot.interrupt_code || timedOut || progress === 0) break;
    }

    const left = all.filter(s => !isRight(s)).map(s => ({ ...s, now: nameAt(s), reason: lastReason.get(s) || (timedOut ? 'time ran out' : bot.interrupt_code ? 'stopped before it got there' : 'not reached') }));
    // Per-block messages would fill the output; the ledger lists every spot's result instead.
    const headline = bot.output.slice(outStart).split('\n')[0];
    bot.output = bot.output.slice(0, outStart) + headline + '\n';
    const leftKeys = new Set(left.map(l => `${l.x},${l.y},${l.z}`));
    const label = (b) => b === 'air' ? 'clear' : b === 'farmland' ? 'till' : 'place ' + b;
    for (const s of all) {
        if (leftKeys.has(`${s.x},${s.y},${s.z}`)) continue;
        ledger.record(bot, rightAtStart.has(s) ? 'already' : 'ok', label(s.block), s);
    }
    for (const l of left) ledger.record(bot, 'failed', label(l.block), l, l.reason);
    const doneCount = all.length - left.length;
    // Name the box the check covered, so a pass on 2 spots can't be read as "the whole farm".
    const span = (k) => { const v = all.map(p => p[k]); const a = Math.min(...v), b = Math.max(...v); return a === b ? `${k}=${a}` : `${k}=${a}..${b}`; };
    check(bot, `plan of ${all.length} spots (${span('x')} ${span('y')} ${span('z')}) matches the world; this check covers only these spots`, left.length === 0, `${doneCount} of ${all.length} right` + (timedOut ? ', time ran out; run again to continue' : ''));
    return { done: left.length === 0, total: all.length, left, missing, kept };
}

function straightUpOpen(bot) {
    // Air over the water straight above him, within 24 blocks.
    const p = bot.entity.position.floored();
    for (let y = p.y + 1; y <= p.y + 25; y++) {
        const b = bot.blockAt(new Vec3(p.x, y, p.z));
        if (!b) return false;
        if (!world.isWet(b)) return b.boundingBox === 'empty';
    }
    return false;
}

async function racePath(bot, goal, movements, timeoutMs) {
    // Walk to a goal with the given movements, giving up after timeoutMs. Returns '' when the goal
    // was reached, otherwise why not.
    bot.pathfinder.setMovements(movements);
    let timer = null;
    try {
        await Promise.race([
            bot.pathfinder.goto(goal),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('took too long')), timeoutMs); }),
        ]);
        return '';
    } catch (err) {
        try { bot.pathfinder.setGoal(null); } catch (e) { /* already stopped */ }
        if (bot.interrupt_code) return 'you were told to stop';
        return String(err?.message || err).replace(/!$/, '');
    } finally {
        clearTimeout(timer);
    }
}

async function surfaceForAir(bot, maxMs = 5000, orSwim = true) {
    // Swim straight up until your head is out of the water, if there is air above within 24 blocks;
    // if not (a roof over the water), swim to the nearest spot with air. Returns true when your head is out.
    const eye = () => bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
    if (!world.isWet(eye())) return true;
    if (orSwim && !straightUpOpen(bot)) return !(await breathe(bot, maxMs + 5000));
    if (!straightUpOpen(bot)) return false;
    bot.setControlState('jump', true);
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs && world.isWet(eye()) && !bot.interrupt_code) await new Promise(r => setTimeout(r, 100));
    bot.setControlState('jump', false);
    return !world.isWet(eye());
}

// Goals for getting out of water. Each node is a spot for his feet.
function breathGoal(bot) {
    // His eyes are in the block above his feet: out of the water there, he breathes.
    return {
        heuristic: () => 0,
        // (A node's blocks are passable once the path has dug them, so only water counts here.)
        isEnd: (n) => { const h = bot.blockAt(new Vec3(n.x, n.y + 1, n.z)); return !!h && !world.isWet(h); },
        hasChanged: () => false, isValid: () => true,
    };
}

function dryGoal(bot, spots, minPatch = 0) {
    // Any dry spot to stand on: a dry solid floor, feet and head out of water. Guided to the nearest
    // dry spots seen, but any dry spot on the way counts (24 nearest spots used to be the only goals,
    // and getOut "took too long" when those were up a steep bank).
    // (Feet and head blocks are passable once the path has dug them: a spot in the bank counts.)
    // minPatch: only a spot in a dry patch at least this big (world.dryPatchSize) counts.
    const dry = (b) => !!b && !world.isWet(b) && !/lava|fire/.test(b.name);
    const patch = new Map();
    const bigEnough = (n) => {
        if (!minPatch) return true;
        const k = `${n.x},${n.y},${n.z}`;
        if (!patch.has(k)) patch.set(k, world.dryPatchSize(bot, n, minPatch) >= minPatch);
        return patch.get(k);
    };
    return {
        heuristic: (n) => {
            let best = Infinity;
            for (const sp of spots) best = Math.min(best, Math.hypot(sp.x - n.x, sp.z - n.z) + Math.abs(sp.y - n.y));
            return best === Infinity ? 0 : best;
        },
        isEnd: (n) => {
            const floor = bot.blockAt(new Vec3(n.x, n.y - 1, n.z));
            return !!floor && floor.boundingBox === 'block' && !world.isWet(floor) && floor.name !== 'magma_block'
                && dry(bot.blockAt(new Vec3(n.x, n.y, n.z))) && dry(bot.blockAt(new Vec3(n.x, n.y + 1, n.z))) && bigEnough(n);
        },
        hasChanged: () => false, isValid: () => true,
    };
}

// Land that goes on first, not an islet: live on 19 Dec at 13:12:08 in a swamp "Got out of the water
// onto dry ground at (-740,63,-1568)" was a one-block sand bar, and at 13:12:59 another spot was a
// tiny grass patch; both times the next leg was back in the water. A dry patch of world.DRY_LAND_MIN
// blocks or more is swum to first, when it is at most this much farther than the nearest dry spot.
const LAND_DETOUR = 24;
export function landFirstSpots(spots) {
    if (!spots.length) return [];
    const sizes = world.dryPatchSizes(spots);
    const land = spots.filter(s => sizes.get(`${s.x},${s.y},${s.z}`) >= world.DRY_LAND_MIN);
    return land.length && land[0].d <= spots[0].d + LAND_DETOUR ? land : [];
}

// What he got out onto, when it is only a small patch: the next walk from there may be in water.
export function isletNote(bot) {
    try {
        const n = world.dryPatchSize(bot, bot.entity.position, world.DRY_LAND_MIN);
        if (!n || n >= world.DRY_LAND_MIN) return '';
        return ` It is a patch of only ${n} dry block${n === 1 ? '' : 's'} to stand on (an islet or a ledge), so a walk on from here may be in the water again.`;
    } catch { return ''; }
}

// Walk a goal: search first (so "no way" comes back in a second, not after a long timeout), then go.
// Returns '' when reached, else why not.
async function planAndGo(bot, goal, movements, ms) {
    const found = await searchPath(bot, movements, goal, Math.min(3000, ms));
    if (bot.interrupt_code) return 'you were told to stop';
    if (!found || found.status === 'noPath') return 'no way found';
    if (found.status === 'success' && found.path.length === 0) return '';
    return await racePath(bot, goal, movements, ms);
}

// Get his head above water: straight up if that is open, else the nearest spot with air he can swim
// to on the air he has, else digging up through what is over him. Live on 1 Dec at 14:36 surfacing
// looked only straight up, and under a roof of dirt his air ran to 0.
async function breathe(bot, ms = 15000) {
    if (!headUnderWater(bot)) return '';
    if (await surfaceForAir(bot, 4000, false)) return '';
    const goal = breathGoal(bot);
    let why = await planAndGo(bot, goal, walkingMovements(bot), ms);
    if (why && !bot.interrupt_code && headUnderWater(bot)) why = await planAndGo(bot, goal, safeMovements(bot), ms);
    if (!why && headUnderWater(bot)) await surfaceForAir(bot, 3000, false); // at the spot: up the last bit
    if (!headUnderWater(bot)) return '';
    return why || 'head still under water';
}

// getOut from water. Breathe first when the head is under; then onto dry ground: swimming (on the
// surface or under water, on the air he has), then by putting a block into the water to climb onto
// or digging a step into the bank. His air is watched on the way: low, he breathes again first.
async function outOfWaterPlanned(bot, start, left, top) {
    const where = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
    const fp = start.floored();
    if (headUnderWater(bot)) {
        const air = bot.oxygenLevel;
        const why = await breathe(bot, Math.min(left(), 15000));
        log(bot, why ? `Could not come up for air (${why}; air ${bot.oxygenLevel ?? '?'} of 20).` : `Came up for air${air != null ? ` (air was ${air} of 20)` : ''}.`);
        if (bot.interrupt_code) return false;
    }
    let surf = fp.y;
    while (surf < fp.y + 24 && world.isWet(bot.blockAt(new Vec3(fp.x, surf + 1, fp.z)))) surf++;
    // As far as he can see: the loaded world around him (a 16-block search gave up in a lake with
    // land 35 blocks away).
    const spots = world.dryStandingSpots(bot, fp, 64, fp.y - 8, surf + 4, 400).slice(0, 400);
    const goal = dryGoal(bot, spots);
    const land = landFirstSpots(spots);
    const plans = [[goal, walkingMovements(bot), 'swimming'], [goal, safeMovements(bot), 'with a block placed or dug']];
    if (land.length) plans.unshift([dryGoal(bot, land, world.DRY_LAND_MIN), walkingMovements(bot), 'swimming']);
    let why = '', how = '';
    for (const [goal, m, label] of plans) {
        for (let tries = 0; tries < 3 && !bot.interrupt_code; tries++) {
            let sunk = null;
            const watch = watchUnderwater(bot, (x) => { sunk = x; });
            try {
                why = await planAndGo(bot, goal, m, Math.min(left(), 30000));
            } finally {
                watch.stop();
            }
            if (!why) { how = label; break; }
            if (!sunk) break;
            const b = await breathe(bot, Math.min(left(), 10000)); // low on air on the way: breathe, then on
            log(bot, `Air was down to ${sunk.air ?? '?'} of 20 at ${where(sunk.at)}; ` + (b ? `could not come up for air (${b}).` : 'came up for air.'));
        }
        if (!why || bot.interrupt_code || why === 'you were told to stop') break;
    }
    const p = bot.entity.position;
    if (!why) {
        log(bot, `Got out of the water onto dry ground at ${where(p)}, ${Math.round(p.distanceTo(start))} blocks from ${where(start)}${how === 'swimming' ? '' : ` (${how})`}.${isletNote(bot)}`);
        if (top) ledger.record(bot, 'ok', 'get out of the water', p.floored());
        return true;
    }
    if (headUnderWater(bot)) await surfaceForAir(bot);
    const head = headUnderWater(bot) ? `, head under water, air ${bot.oxygenLevel ?? '?'} of 20` : ', head above the water';
    const dd = spots.length ? Math.round(Math.hypot(spots[0].x - fp.x, spots[0].z - fp.z)) : 0;
    const seen = spots.length ? `the nearest dry ground seen is ${dd === 0 ? 'straight above you' : `${dd} block${dd === 1 ? '' : 's'} away`} at (${spots[0].x}, ${spots[0].y}, ${spots[0].z})` : 'no dry ground within 64 blocks';
    log(bot, `Could not get out of the water (${why}). You are at ${where(p)}${head}; ${seen}.${protectedHoldWords(bot)}`);
    if (top) ledger.record(bot, 'failed', 'get out of the water', p.floored(), why);
    return false;
}

export async function getOut(bot, timeLimitMs = 60000) {
    /**
     * Get out of water, a hole, a shaft or a cave onto dry open ground nearby. In water: comes up for
     * air first when your head is under (straight up, or swimming to the nearest air, or digging up
     * through a roof over the water), then swims to dry ground it can reach, under water too when it
     * has the air for it, and if the bank is too high it puts a block into the water to climb onto or
     * digs a step into the bank. It watches your air on the way. In a hole, a shaft or a cave: goes up to open ground,
     * pillaring up with blocks you carry or digging steps.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} timeLimitMs, how long it may take. Defaults to 60 s.
     * @returns {Promise<boolean>} true if you got out.
     * @example
     * await skills.getOut(bot);
     **/
    // One escape at a time: the unstuck mode leaves a running getOut alone (live it stopped getOut
    // partway 6 times on 30 Nov and 1 Dec, each time only to start it again).
    bot.escaping = (bot.escaping || 0) + 1;
    try {
        // Deep down, a climb out takes minutes of digging: 60 s ran out partway (19 Dec, 68 blocks down).
        try {
            const g = world.getGroundInfo(bot);
            if (g.depth > 16) timeLimitMs = Math.max(timeLimitMs, 60000 + g.depth * 3000);
        } catch { /* the default stays */ }
        return await getOutRaw(bot, timeLimitMs);
    } finally {
        bot.escaping--;
    }
}

async function getOutRaw(bot, timeLimitMs) {
    return await ledger.tracked(bot, async (top) => {
        const t0 = Date.now();
        const left = () => Math.max(2000, timeLimitMs - (Date.now() - t0));
        const start = bot.entity.position.clone();
        const fp = start.floored();
        const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z));
        const where = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
        // Bobbing at the surface counts: live on 1 Dec at 12:59 a swim stroke had lifted him out of the
        // pond for a moment, and this went the way of a hole instead.
        const inWater = () => {
            const q = bot.entity.position.floored();
            return bot.entity.isInWater || world.isWet(at(q.x, q.y, q.z)) || world.isWet(at(q.x, q.y + 1, q.z))
                || (bot.entity.onGround === false && world.isWet(at(q.x, q.y - 1, q.z)));
        };

        if (inWater()) return await outOfWaterPlanned(bot, start, left, top);

        // A hole, a shaft or a cave: open ground nearby first, without and then with digging. That walk
        // has no time limit, so a short call (a mode getting you unstuck) only climbs straight up.
        // A walk "near" a spot can end one block short, in the trench or shaft it just dug: step up.
        const lastStep = async () => {
            const g = world.getGroundInfo(bot);
            if (g.land != null && g.depth >= 1 && g.depth <= 2 && !bot.interrupt_code)
                await racePath(bot, new pf.goals.GoalY(g.land), safeMovements(bot), 8000);
        };
        if (timeLimitMs >= 30000 && await goToSurface(bot)) {
            // Only after a walk: already on open ground (a slope, say) it climbed a pillar anyway, and
            // said "You are already on open ground" and "Got out to open ground" (1 Dec, 12:34).
            const walked = bot.entity.position.distanceTo(start) > 1.5;
            if (walked) await lastStep();
            const p = bot.entity.position;
            if (p.distanceTo(start) > 1.5) log(bot, `Got out to open ground at ${where(p)}.`);
            if (top) ledger.record(bot, walked ? 'ok' : 'already', 'get out', p.floored());
            return true;
        }
        if (bot.interrupt_code) return false;
        // Nothing open nearby: straight up to the level of the ground above, pillaring or digging steps.
        const ground = world.getGroundInfo(bot);
        if (ground.land == null) {
            log(bot, `Could not tell where the ground is above ${where(start)} (the area is not loaded).`);
            if (top) ledger.record(bot, 'failed', 'get out', start, 'ground level unknown');
            return false;
        }
        let targetY = Math.max(ground.land, fp.y + 1);
        // Deeper than one climb: up in legs of at most LEG blocks, reading the ground again after each
        // (it is read only 48 blocks up). Live on 19 Dec at 11:41 he was 68 blocks down in a cave, and
        // this said "too far to climb in one go" and gave up.
        const LEG = 40;
        for (let leg = 0; targetY - Math.floor(bot.entity.position.y) > LEG && leg < 4 && !bot.interrupt_code; leg++) {
            const y0 = Math.floor(bot.entity.position.y);
            log(bot, `Open ground is more than ${LEG} blocks above you; climbing ${LEG} blocks first, to y=${y0 + LEG}.`);
            const w = await racePath(bot, new pf.goals.GoalY(y0 + LEG), safeMovements(bot), left());
            if (w || bot.entity.position.y < y0 + LEG - 0.5) {
                const p = bot.entity.position;
                log(bot, `Could not climb on (${w || 'stopped short'}). You are at ${where(p)}.${protectedHoldWords(bot)}`);
                if (top) ledger.record(bot, 'failed', 'get out', p.floored(), w || 'stopped short');
                return false;
            }
            const again = world.getGroundInfo(bot);
            if (again.land == null) break;
            targetY = Math.max(again.land, Math.floor(bot.entity.position.y) + 1);
        }
        if (targetY - Math.floor(bot.entity.position.y) > LEG) {
            log(bot, `Open ground is ${targetY - Math.floor(bot.entity.position.y)} blocks above you; too far to climb. You are at ${where(bot.entity.position)}.`);
            if (top) ledger.record(bot, 'failed', 'get out', bot.entity.position.floored(), 'open ground too far above');
            return false;
        }
        log(bot, `No open ground to walk to; climbing straight up ${targetY - Math.floor(bot.entity.position.y)} blocks to y=${targetY}.`);
        const why = await racePath(bot, new pf.goals.GoalY(targetY), safeMovements(bot), left());
        if (!why && !bot.interrupt_code && timeLimitMs >= 30000) await goToSurface(bot);
        if (!why) await lastStep();
        const p = bot.entity.position;
        if (p.y >= targetY - 0.5) {
            log(bot, `Climbed up to ${where(p)}.`);
            if (top) ledger.record(bot, 'ok', 'get out', p.floored());
            return true;
        }
        log(bot, `Could not climb out (${why || 'stopped short'}). You are at ${where(p)}, ${Math.round(targetY - p.y)} blocks below the ground.${protectedHoldWords(bot)}`);
        if (top) ledger.record(bot, 'failed', 'get out', p.floored(), why || 'stopped short');
        return false;
    });
}
