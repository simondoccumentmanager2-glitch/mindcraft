// Enchanting at an enchanting table, checked against what the server says at every step.
//
// What the table offers comes from the server, as window properties of the enchanting window, in the
// order of EnchantmentMenu's data slots (the same order mineflayer's enchantment_table.js reads):
//   0-2: the XP level each option asks for (0 = nothing offered)     3: the enchantment seed
//   4-6: the enchantment shown for each option, as an id in the server's enchantment registry (-1 = none)
//   7-9: the level of that enchantment
// Rules, from Paper 1.21.11's EnchantmentMenu (github.com/PaperMC/Paper, branch ver/1.21.11,
// paper-server/patches/sources/net/minecraft/world/inventory/EnchantmentMenu.java.patch) and the
// Minecraft Wiki's "Enchanting Table" page: the offers depend only on the item in the table, not on the
// lapis (slotsChanged reads slot 0 only). Option 1, 2 or 3 needs at least the level it shows, and takes
// 1, 2 or 3 levels and as many lapis lazuli ("the player must have at least 30 levels, while paying only
// 3 levels and 3 lapis lazuli"). The enchantment shown is one of those the item gets; it can get more.
// A book becomes an enchanted book.
//
// Every click carries state id -1, so the server answers with the whole window, and a statistics
// request tells when the server has handled it (crafting.js explains why). Closing the table makes the
// server put the item and the lapis back into the inventory, which is then reloaded from the server.

import * as mc from '../../utils/mcdata.js';
import { canConfirmClicks, confirmedSync, fullWindowCount, resyncInventory, serverCaughtUp } from './crafting.js';

const OPEN_TIMEOUT_MS = 5000;
const XP_WAIT_MS = 1500;

class EnchantStop extends Error {}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function properties(bot) {
    // the enchanting window's properties, as the server last sent them, by window id
    if (!bot._tableProperties) {
        bot._tableProperties = new Map();
        bot._client.on('craft_progress_bar', (packet) => {
            if (!(packet.property >= 0 && packet.property < 10)) return;
            let values = bot._tableProperties.get(packet.windowId);
            if (!values) bot._tableProperties.set(packet.windowId, values = new Array(10).fill(null));
            values[packet.property] = packet.value;
        });
    }
    return bot._tableProperties;
}

function readOffers(bot, window) {
    const values = properties(bot).get(window.id) || [];
    const offers = [];
    for (let j = 0; j < 3; j++) {
        const cost = values[j] ?? 0;
        const clue = values[4 + j] ?? -1;
        const clueLevel = values[7 + j] ?? -1;
        offers.push({
            option: j + 1,
            cost,
            hint: clue >= 0 ? { name: mc.enchantmentName(bot, clue) ?? `enchantment ${clue}`, lvl: clueLevel } : null,
            // an option with a cost but no enchantment shown does nothing when clicked (Paper returns
            // when the hinted enchantment isn't in the registry)
            available: cost > 0 && clue >= 0
        });
    }
    return offers;
}

async function click(bot, window, slot) {
    // shift-click (mode 1) a slot of the open table, confirmed
    if (bot.interrupt_code) throw new EnchantStop('Stopped');
    const before = fullWindowCount(bot, window.id);
    bot._client.write('window_click', {
        windowId: window.id, stateId: -1, slot, mouseButton: 0, mode: 1, changedSlots: [], cursorItem: undefined
    });
    if (!await serverCaughtUp(bot)) throw new EnchantStop('the server didn\'t answer within 5 seconds');
    if (fullWindowCount(bot, window.id) === before) throw new EnchantStop('the server ignored a click in the enchanting table');
}

async function openTable(bot, tableBlock) {
    properties(bot).clear(); // window ids are reused; the server sends every property again when the table opens
    let timer;
    const window = await Promise.race([
        bot.openBlock(tableBlock),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new EnchantStop(`the enchanting table didn't open within ${OPEN_TIMEOUT_MS / 1000} seconds`)), OPEN_TIMEOUT_MS); })
    ]).finally(() => clearTimeout(timer));
    if (!String(window.type || '').startsWith('minecraft:enchant')) {
        bot.closeWindow(window);
        throw new EnchantStop(`the block at ${tableBlock.position} opened a ${window.type} window, not an enchanting table`);
    }
    return window;
}

function pickItem(bot, window, itemName) {
    // the stack to put in the table: one without enchantments first, as the table offers nothing for an enchanted item
    const items = window.items().filter(it => it.name === itemName);
    return items.find(it => mc.describeEnchants(it) === '') || items[0] || null;
}

async function putItem(bot, window, itemName) {
    // a shift-click moves one item into the table's item slot; the server then sends the whole window
    // back, with the offers
    const item = pickItem(bot, window, itemName);
    if (!item) throw new EnchantStop(`there is no ${itemName} in your inventory`);
    await click(bot, window, item.slot);
    const inTable = window.slots[0];
    if (!inTable || inTable.name !== itemName) throw new EnchantStop(`the ${itemName} didn't go into the enchanting table`);
    return inTable;
}

async function putLapis(bot, window, needed) {
    for (let tries = 0; tries < 4; tries++) {
        const have = window.slots[1]?.name === 'lapis_lazuli' ? window.slots[1].count : 0;
        if (have >= needed) return have;
        const stack = window.items().filter(it => it.name === 'lapis_lazuli').sort((a, b) => b.count - a.count)[0];
        if (!stack) break;
        await click(bot, window, stack.slot); // a shift-click moves lapis into the lapis slot
    }
    return window.slots[1]?.name === 'lapis_lazuli' ? window.slots[1].count : 0;
}

function missingItemReason(bot, itemName) {
    // the enchanting window has the table's 2 slots and the 36 inventory slots, not the armor slots or the off hand
    if ([5, 6, 7, 8].some(s => bot.inventory.slots[s]?.name === itemName))
        return `You are wearing the ${itemName}. Take it off first: the enchanting table only takes items from your inventory.`;
    if (bot.inventory.slots[45]?.name === itemName)
        return `The ${itemName} is in your off hand. Move it into your inventory first: the enchanting table only takes items from your inventory.`;
    return `You have no ${itemName}.`;
}

function lapisCount(bot) {
    return bot.inventory.items().filter(it => it.name === 'lapis_lazuli').reduce((n, it) => n + it.count, 0);
}

function level(bot) {
    return bot.experience?.level ?? 0;
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

async function closeTable(bot, window, when) {
    if (window && bot.currentWindow === window) bot.closeWindow(window);
    // the server puts the item and the lapis back into the inventory; reload it, confirmed
    return await resyncInventory(bot, when);
}

/**
 * Reads what the enchanting table offers for an item: puts the item in, reads the three options and
 * closes the table (the server puts the item back). Changes nothing.
 * @returns {Promise<{offers: Array, enchants: string}|{error: string}>} the 3 options and the
 * enchantments the item already has ('' for none), or why they couldn't be read.
 */
export async function readTableOffers(bot, tableBlock, itemName) {
    if (!canConfirmClicks(bot)) return { error: 'Enchanting needs a server on Minecraft 1.17.1 or newer.' };
    if (!bot.inventory.items().some(it => it.name === itemName)) return { error: missingItemReason(bot, itemName) };
    let window = null;
    try {
        window = await openTable(bot, tableBlock);
        const inTable = await putItem(bot, window, itemName);
        return { offers: readOffers(bot, window), enchants: mc.describeEnchants(inTable) };
    } catch (err) {
        if (err instanceof EnchantStop) return { error: err.message === 'Stopped' ? 'Stopped before reading the offers.' : `Couldn't read the offers: ${err.message}.` };
        throw err;
    } finally {
        await closeTable(bot, window, `after reading the enchanting offers for ${itemName}`);
    }
}

/**
 * Enchants an item with option 1, 2 or 3 at the given table, and says what the item really got.
 * @returns {Promise<{ok: boolean, message: string}>}
 */
export async function enchantAtTable(bot, tableBlock, itemName, option) {
    if (!canConfirmClicks(bot)) return { ok: false, message: 'Enchanting needs a server on Minecraft 1.17.1 or newer.' };
    if (!bot.inventory.items().some(it => it.name === itemName)) return { ok: false, message: missingItemReason(bot, itemName) };
    const levelBefore = level(bot);
    const lapisBefore = lapisCount(bot);
    if (lapisBefore < option) return { ok: false, message: `Not enchanted: option ${option} takes ${option} lapis_lazuli and you have ${lapisBefore}.` };
    let window = null;
    let result = null;
    try {
        window = await openTable(bot, tableBlock);
        const inTable = await putItem(bot, window, itemName);
        const before = mc.describeEnchants(inTable);
        const offer = readOffers(bot, window)[option - 1];
        if (!offer.available) {
            const already = before ? ` (it already has ${before})` : '';
            return { ok: false, message: `The enchanting table offers nothing as option ${option} for this ${itemName}${already}.` };
        }
        const shown = `option ${option} showed ${offer.hint.name} ${offer.hint.lvl} and asked for level ${offer.cost}`;
        if (levelBefore < offer.cost) return { ok: false, message: `Not enchanted: ${shown}, and you have level ${levelBefore}.` };
        const lapisIn = await putLapis(bot, window, option);
        if (lapisIn < option) return { ok: false, message: `Not enchanted: option ${option} takes ${option} lapis_lazuli and only ${lapisIn} went into the table.` };

        if (bot.interrupt_code) return { ok: false, message: 'Stopped before enchanting.' };
        bot._client.write('enchant_item', { windowId: window.id, enchantment: option - 1 });
        if (!await serverCaughtUp(bot)) return { ok: false, message: `Not sure it was enchanted: the server didn't answer within 5 seconds. Check the ${itemName} with !inventory.` };
        if (!await confirmedSync(bot, window)) return { ok: false, message: `Not sure it was enchanted: the server didn't send the table's slots back. Check the ${itemName} with !inventory.` };
        const now = window.slots[0];
        const after = mc.describeEnchants(now);
        if (!now || (now.name === itemName && after === before)) { // a book that was enchanted is an enchanted_book now
            return { ok: false, message: `The server didn't enchant it (${shown}): the ${itemName} is unchanged. You have level ${level(bot)} and ${lapisIn} lapis_lazuli was in the table.` };
        }
        result = { name: now.name, enchants: after, shown };
    } catch (err) {
        if (err instanceof EnchantStop) return { ok: false, message: err.message === 'Stopped' ? 'Stopped before enchanting.' : `Not enchanted: ${err.message}.` };
        throw err;
    } finally {
        await closeTable(bot, window, `after enchanting ${itemName}`);
    }

    // the level drops on the server's next tick, which sends the experience packet
    const start = Date.now();
    while (level(bot) === levelBefore && Date.now() - start < XP_WAIT_MS) await sleep(100);
    const levelAfter = level(bot);
    const lapisAfter = lapisCount(bot);
    const back = bot.inventory.items().some(it => it.name === result.name && mc.describeEnchants(it) === result.enchants);
    let message = `Enchanted ${itemName}${result.name !== itemName ? ` (it is now an ${result.name})` : ''} with option ${option} (${result.shown}): `
        + `it now has ${result.enchants}. Used ${lapisBefore - lapisAfter} lapis_lazuli (${lapisBefore} -> ${lapisAfter}) `
        + `and ${plural(levelBefore - levelAfter, 'level')} (${levelBefore} -> ${levelAfter}).`;
    if (!back) message += ` But the enchanted ${result.name} isn't in your inventory after closing the table.`;
    return { ok: back, message };
}
