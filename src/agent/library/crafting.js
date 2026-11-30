// Crafting that the server confirms one click at a time.
//
// Why: mineflayer's bot.craft guesses what each click does and sends the next click before the
// server's answer to the last one has arrived. Paper answers a click in several packets (the result
// slot again after every change to the grid, and the whole window after a click on the result, which
// raises CraftItemEvent, or after a click with an old state id). When those arrive in separate reads,
// a late one replaces the bot's newer guesses with an older picture, and the next clicks land on the
// wrong items. On Yosi's server (Paper 1.21.11, 29 Nov 2026) crafts went missing and a plank became a
// button. Source: ServerGamePacketListenerImpl.handleContainerClick in Paper's 1.21.11 patches
// (github.com/PaperMC/Paper, branch ver/1.21.11).
//
// How: every click carries state id -1, which makes the server send the whole window back once it has
// handled the click (handleContainerClick: stateId mismatch -> broadcastFullState). Then the bot asks
// for its statistics. The server handles both packets on its main thread in the order they arrive, so
// the statistics come back only after everything the click caused. From then on the bot's copy of the
// window is the server's own, and each step is checked against it. Crafting stops at the first step
// that didn't do what it should, with a plain reason, and the crafting window is closed so the server
// puts anything left in the grid or on the cursor back into the inventory.

const ANSWER_TIMEOUT_MS = 5000;
const OPEN_TIMEOUT_MS = 5000;

class CraftStop extends Error {}

export function canConfirmClicks(bot) {
    // state ids exist since Minecraft 1.17.1; older servers keep mineflayer's own crafting
    return typeof bot.supportFeature === 'function' && bot.supportFeature('stateIdUsed');
}

function tracker(bot) {
    if (!bot._craftConfirm) {
        const t = { asked: 0, answered: 0, waiting: [], fullWindows: new Map(), broken: false, lastAnswerAt: 0 };
        bot._client.on('statistics', () => {
            t.answered++;
            t.lastAnswerAt = Date.now();
            t.waiting = t.waiting.filter(w => {
                if (t.answered >= w.n) { w.finish(true); return false; }
                return true;
            });
        });
        bot._client.on('window_items', (packet) => {
            t.fullWindows.set(packet.windowId, (t.fullWindows.get(packet.windowId) || 0) + 1);
        });
        bot._craftConfirm = t;
    }
    return bot._craftConfirm;
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function realign(t) {
    // After an unanswered request the counts can be off by one. Wait for late answers to stop, then
    // start counting afresh, so an old answer is never taken for a new one.
    const start = Date.now();
    while (Date.now() - start < 3000 && Date.now() - t.lastAnswerAt < 1000) await sleep(100);
    t.asked = t.answered;
    t.broken = false;
}

export async function serverCaughtUp(bot, timeout_ms = ANSWER_TIMEOUT_MS) {
    // true once the server has handled everything this bot sent before the call
    const t = tracker(bot);
    if (t.broken) await realign(t);
    const n = ++t.asked;
    bot._client.write('client_command', bot.supportFeature('respawnIsPayload') ? { payload: 1 } : { actionId: 1 }); // 1 = request stats
    return await new Promise(resolve => {
        const w = { n };
        const timer = setTimeout(() => {
            t.waiting = t.waiting.filter(x => x !== w);
            t.broken = true;
            resolve(false);
        }, timeout_ms);
        w.finish = (ok) => { clearTimeout(timer); resolve(ok); };
        t.waiting.push(w);
    });
}

export function fullWindowCount(bot, windowId) {
    // how many times the server has sent this window whole (window_items) since the bot started
    return tracker(bot).fullWindows.get(windowId) || 0;
}

async function confirmedClick(bot, window, slot, button, mode) {
    if (bot.interrupt_code) throw new CraftStop('interrupted');
    const t = tracker(bot);
    const before = t.fullWindows.get(window.id) || 0;
    bot._client.write('window_click', {
        windowId: window.id,
        stateId: -1, // never the server's: it sends the whole window back after the click
        slot,
        mouseButton: button,
        mode,
        changedSlots: [],
        cursorItem: undefined
    });
    if (!await serverCaughtUp(bot)) throw new CraftStop(`the server didn't answer within ${ANSWER_TIMEOUT_MS / 1000} seconds`);
    if ((t.fullWindows.get(window.id) || 0) === before) throw new CraftStop('the server ignored a click in the crafting window');
}

export async function confirmedSync(bot, window) {
    // ask for the whole window again: a drag that ends without starting does nothing, but state id -1
    // makes the server resend everything
    const t = tracker(bot);
    const before = t.fullWindows.get(window.id) || 0;
    bot._client.write('window_click', { windowId: window.id, stateId: -1, slot: -999, mouseButton: 2, mode: 5, changedSlots: [], cursorItem: undefined });
    return await serverCaughtUp(bot) && (t.fullWindows.get(window.id) || 0) > before;
}

export async function resyncInventory(bot, when) {
    /**
     * Close any open window, let the server put back what was left in a crafting grid or on the
     * cursor, and reload the whole inventory from the server, confirmed.
     * @returns {Promise<boolean>} true if the server sent the inventory and confirmed it.
     **/
    const counts = countAll(bot.inventory);
    let ok = false;
    try {
        if (bot.currentWindow) {
            console.log(`closing a leftover ${bot.currentWindow.type} window ${when}`);
            bot.closeWindow(bot.currentWindow);
        }
        bot._client.write('close_window', { windowId: 0 }); // closes whatever the server still has open
        if (canConfirmClicks(bot)) {
            ok = await confirmedSync(bot, bot.inventory);
        } else if (typeof bot._syncWindow === 'function') {
            ok = await Promise.race([bot._syncWindow(bot.inventory).then(() => true, () => false), sleep(3000).then(() => false)]);
        }
    } catch (err) {
        console.log(`couldn't resync the inventory ${when}: ${err.message}`);
    }
    if (!ok) console.log(`the server didn't confirm the inventory ${when}`);
    const now = countAll(bot.inventory);
    const changed = [...new Set([...Object.keys(counts), ...Object.keys(now)])]
        .filter(name => (counts[name] || 0) !== (now[name] || 0))
        .map(name => `${name} ${counts[name] || 0}->${now[name] || 0}`);
    if (changed.length > 0) console.log(`inventory corrected ${when}: ${changed.join(', ')}`);
    return ok;
}

function countAll(window) {
    const counts = {};
    for (const item of window.slots) if (item) counts[item.name] = (counts[item.name] || 0) + item.count;
    return counts;
}

function countInInventory(window, type) {
    let n = 0;
    for (let s = window.inventoryStart; s < window.inventoryEnd; s++) {
        const item = window.slots[s];
        if (item && item.type === type) n += item.count;
    }
    return n;
}

function itemName(bot, id) {
    return bot.registry?.items?.[id]?.name || `item ${id}`;
}

function matches(item, want) {
    return !!item && item.type === want.id && (want.metadata == null || item.metadata === want.metadata);
}

function gridPlan(recipe, w) {
    // where each ingredient of one craft goes: [{ slot, id, metadata }]
    const plan = [];
    if (recipe.inShape) {
        if (recipe.inShape.length > w || recipe.inShape.some(row => row.length > w)) return null;
        recipe.inShape.forEach((row, y) => row.forEach((ing, x) => {
            if (ing && ing.id != null && ing.id !== -1) plan.push({ slot: 1 + x + w * y, id: ing.id, metadata: ing.metadata });
        }));
    }
    if (recipe.ingredients) {
        const used = new Set(plan.map(p => p.slot));
        const free = [];
        for (let s = 1; s <= w * w; s++) if (!used.has(s)) free.push(s);
        const ingredients = recipe.ingredients.filter(ing => ing && ing.id != null && ing.id !== -1);
        if (ingredients.length > free.length) return null;
        ingredients.forEach((ing, i) => plan.push({ slot: free[i], id: ing.id, metadata: ing.metadata }));
    }
    return plan;
}

function describeGrid(bot, window, w) {
    const cells = [];
    for (let s = 1; s <= w * w; s++) cells.push(window.slots[s] ? `${window.slots[s].name}x${window.slots[s].count}` : '-');
    return cells.join(' ');
}

async function putCursorAway(bot, window, preferred) {
    const tried = new Set();
    while (window.selectedItem) {
        const held = window.selectedItem;
        let dest = null;
        if (preferred != null && !tried.has(preferred) && !window.slots[preferred]) dest = preferred;
        for (let s = window.inventoryStart; dest === null && s < window.inventoryEnd; s++) {
            const it = window.slots[s];
            if (!tried.has(s) && it && it.type === held.type && it.count < it.stackSize) dest = s;
        }
        for (let s = window.inventoryStart; dest === null && s < window.inventoryEnd; s++) {
            if (!tried.has(s) && !window.slots[s]) dest = s;
        }
        if (dest === null) throw new CraftStop(`I have no room to put the ${held.name} back`);
        tried.add(dest);
        await confirmedClick(bot, window, dest, 0, 0);
    }
}

async function clearGrid(bot, window, w) {
    if (window.selectedItem) await putCursorAway(bot, window, null);
    for (let s = 1; s <= w * w; s++) {
        if (window.slots[s]) await confirmedClick(bot, window, s, 0, 1); // shift-click it into the inventory
        if (window.slots[s]) throw new CraftStop(`I couldn't clear ${window.slots[s].name} out of the crafting grid`);
    }
}

async function placeIngredients(bot, window, recipe, w) {
    const plan = gridPlan(recipe, w);
    if (!plan || plan.length === 0) throw new CraftStop(`the recipe doesn't fit a ${w}x${w} crafting grid`);
    const groups = new Map();
    for (const p of plan) {
        const key = `${p.id}:${p.metadata ?? ''}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
    }
    for (const group of groups.values()) {
        let source = null;
        for (const p of group) {
            if (!matches(window.selectedItem, p)) {
                if (window.selectedItem) await putCursorAway(bot, window, source);
                source = null;
                let best = 0;
                for (let s = window.inventoryStart; s < window.inventoryEnd; s++) {
                    const it = window.slots[s];
                    if (matches(it, p) && it.count > best) { source = s; best = it.count; }
                }
                if (source === null) throw new CraftStop(`I ran out of ${itemName(bot, p.id)}`);
                await confirmedClick(bot, window, source, 0, 0); // pick up the stack
                if (!matches(window.selectedItem, p)) throw new CraftStop(`picking up the ${itemName(bot, p.id)} didn't work`);
            }
            await confirmedClick(bot, window, p.slot, 1, 0); // right-click: put one in the grid
            const placed = window.slots[p.slot];
            if (!matches(placed, p) || placed.count !== 1) {
                throw new CraftStop(`putting ${itemName(bot, p.id)} into the crafting grid didn't work (grid: ${describeGrid(bot, window, w)})`);
            }
        }
        if (window.selectedItem) await putCursorAway(bot, window, source);
    }
}

async function openCraftingTable(bot, block) {
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
    let timer;
    let onOpen;
    const opened = new Promise(resolve => {
        onOpen = (win) => { clearTimeout(timer); resolve(win); };
        timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); resolve(null); }, OPEN_TIMEOUT_MS);
        bot.once('windowOpen', onOpen);
    });
    await bot.activateBlock(block);
    const win = await opened;
    if (!win) throw new CraftStop(`the crafting table didn't open within ${OPEN_TIMEOUT_MS / 1000} seconds`);
    if (!win.type.startsWith('minecraft:crafting')) throw new CraftStop(`the table opened a ${win.type} window instead of a crafting table`);
    if (!await serverCaughtUp(bot)) throw new CraftStop(`the server didn't answer within ${ANSWER_TIMEOUT_MS / 1000} seconds`);
    return win;
}

export async function craftConfirmed(bot, recipe, times, craftingTable = null) {
    /**
     * Craft `recipe` up to `times` times, checking every click against the server.
     * @returns {Promise<{crafted: number, reason: string|null, dropped: number}>} how many crafts went
     * through, why it stopped early (null if it didn't), and how many results the server dropped on
     * the ground because the inventory was full.
     **/
    const out = { crafted: 0, reason: null, dropped: 0 };
    const w = craftingTable ? 3 : 2;
    const resultName = itemName(bot, recipe.result.id);
    const started = Date.now();
    let window = bot.inventory;
    try {
        if (craftingTable) window = await openCraftingTable(bot, craftingTable);
        else if (!await confirmedSync(bot, window)) throw new CraftStop('the server didn\'t confirm my inventory'); // no answer in time, or an answer without the inventory
        for (let i = 0; i < times; i++) {
            if (bot.interrupt_code) throw new CraftStop('interrupted');
            await clearGrid(bot, window, w);
            await placeIngredients(bot, window, recipe, w);
            const shown = window.slots[0];
            if (!shown || shown.type !== recipe.result.id) {
                throw new CraftStop(`after I put in the ingredients, the crafting result showed ${shown ? shown.name : 'nothing'} instead of ${resultName} (grid: ${describeGrid(bot, window, w)})`);
            }
            const expected = shown.count;
            const before = countInInventory(window, recipe.result.id);
            await confirmedClick(bot, window, 0, 0, 1); // shift-click the result: craft it into the inventory
            const gained = countInInventory(window, recipe.result.id) - before;
            if (gained <= 0) throw new CraftStop(`my inventory has no room for the ${resultName}`);
            out.crafted++;
            if (gained < expected) {
                out.dropped += expected - gained;
                throw new CraftStop(`my inventory is full, so ${expected - gained} ${resultName} dropped on the ground`);
            }
        }
    } catch (err) {
        out.reason = err.message || String(err);
        if (!(err instanceof CraftStop)) console.log(`crafting ${resultName} hit an unexpected error: ${err.stack || err}`);
    } finally {
        if (window !== bot.inventory && bot.currentWindow === window) {
            try { bot.closeWindow(window); } catch (err) { console.log(`closing the crafting table failed: ${err.message}`); }
        }
        await resyncInventory(bot, `after crafting ${resultName}`);
    }
    console.log(`[craft] ${resultName} x${times}: ${out.crafted} done in ${((Date.now() - started) / 1000).toFixed(1)} s${out.reason ? `, stopped: ${out.reason}` : ''}`);
    return out;
}
