// Before !discard throws something away for good: held once, with what it is for, when it is food or
// makes food, is fuel, or is something his goal or plan names or needs. Live on 1 Dec at 15:02:14 he
// threw away 70 coal, and at 15:18:15, in the nether at the start of a long trip, !discard("wheat", 78):
// food, 26 bread's worth, dropped in a shaft he then left. His lesson said to discard whole stacks of
// the most plentiful junk, and he took "most plentiful" for junk.
//
// reg is the game's data for the server's version (bot.registry, from minecraft-data): its foods, items
// and crafting recipes.

export const DISCARD_HOLD_MS = 20 * 60 * 1000;
// Fuel, and how many items one smelts.
const FUEL = { coal: 8, charcoal: 8, blaze_rod: 12, coal_block: 80, lava_bucket: 100, dried_kelp_block: 20 };

const spaced = (name) => String(name).replace(/_/g, ' ');

function ingredientIds(r) {
    return (r?.ingredients || (r?.inShape || []).flat())
        .map(x => (x && typeof x === 'object' ? x.id : x))
        .filter(x => Number.isInteger(x) && x >= 0);
}

// Foods that hurt more than they help: throwing them away loses nothing.
const POOR_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish']);

// The foods each item is an ingredient of: name -> [{ food, need, make, alone }] (crafting recipes;
// alone: it is the only ingredient, as wheat is of bread).
const FOODS_FROM = new WeakMap();
function foodsMadeFrom(reg, item) {
    let map = FOODS_FROM.get(reg);
    if (!map) {
        map = new Map();
        for (const food of Object.keys(reg?.foodsByName || {})) {
            const id = reg.itemsByName?.[food]?.id;
            for (const r of (id != null && reg.recipes?.[id]) || []) {
                const counts = {};
                for (const x of ingredientIds(r)) counts[x] = (counts[x] || 0) + 1;
                for (const [x, need] of Object.entries(counts)) {
                    const name = reg.items?.[x]?.name;
                    if (!name) continue;
                    if (!map.has(name)) map.set(name, []);
                    if (!map.get(name).some(m => m.food === food)) map.get(name).push({ food, need, make: r.result?.count || 1, alone: Object.keys(counts).length === 1 });
                }
            }
        }
        FOODS_FROM.set(reg, map);
    }
    return map.get(item) || [];
}

// Whether a recipe for target uses the item, up to depth steps down.
function madeWith(reg, target, id, depth, seen = new Set()) {
    if (seen.has(target)) return false;
    seen.add(target);
    for (const r of reg.recipes?.[target] || []) {
        const ids = ingredientIds(r);
        if (ids.includes(id)) return true;
        if (depth > 1 && ids.some(x => madeWith(reg, x, id, depth - 1, seen))) return true;
    }
    return false;
}

// The words of a goal or plan, for finding the items it names ("3 extra netherite ingots").
function namesIn(text) {
    const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
    return (name) => {
        const w = spaced(name);
        return t.includes(` ${w} `) || t.includes(` ${w}s `) || t.includes(` ${w}es `);
    };
}

// Why the item is worth keeping, as short phrases ([] when it is not): food, what it makes, fuel, the goal.
// weak: also "it goes into some food" (with other things), the weakest reason (the autopilot leaves it out).
export function keepReasons(reg, item, have, goal, { weak = true } = {}) {
    const out = [];
    const named = namesIn(goal);
    if (String(goal || '').trim()) {
        if (named(item)) out.push(`your goal or plan names ${item}`);
        else {
            const id = reg?.itemsByName?.[item]?.id;
            const via = id == null ? null : (reg.itemsArray || []).find(it => it.name !== item && named(it.name) && madeWith(reg, it.id, id, 2));
            if (via) out.push(`your goal or plan needs ${via.name}, which is made from ${item}`);
        }
    }
    if (FUEL[item]) out.push(`${item} is fuel: each one smelts ${FUEL[item]} items${have > 1 ? ` (your ${have} smelt ${have * FUEL[item]})` : ''}`);
    const food = reg?.foodsByName?.[item];
    if (food) {
        if (!POOR_FOOD.has(item)) out.push(`${item} is food (each fills ${food.foodPoints} hunger)`);
    } else {
        // What it is the only ingredient of (wheat: bread) says how much food it is; what it only goes
        // into with other things (gold: golden apples) counts when nothing else keeps it.
        const made = foodsMadeFrom(reg, item);
        const alone = made.filter(m => m.alone).sort((a, b) => a.need - b.need)[0];
        if (alone) out.push(`${item} makes food: ${alone.need} make ${alone.make} ${alone.food}${have >= alone.need ? ` (your ${have} make ${Math.floor(have / alone.need) * alone.make})` : ''}`);
        else if (weak && made.length && !out.length) out.push(`${item} goes into food (${made.slice(0, 3).map(m => m.food).join(', ')})`);
    }
    return out;
}

// What he could throw away instead: what he has the most of that none of the above keeps, and that is
// no tool, weapon or armor. items: [{ name, count }] (his inventory).
export function spareItems(reg, items, goal, except, n = 3) {
    const counts = {};
    for (const it of items || []) if (it?.name && it.name !== except) counts[it.name] = (counts[it.name] || 0) + (it.count || 0);
    return Object.entries(counts)
        .filter(([name]) => !reg?.itemsByName?.[name]?.maxDurability && !keepReasons(reg, name, 0, goal).length)
        .sort((a, b) => b[1] - a[1]).slice(0, n)
        .map(([name, c]) => `${c} ${name}`);
}

// The note that holds a !discard, or null. held: { item: time } of the items held already (each once
// per DISCARD_HOLD_MS: after the note, sending it again throws it away).
// weak: false for the autopilot (see keepReasons); its note then says how to throw it away anyway.
// planned: a plan's own step, which he wrote with the goal in view, so the goal naming the item is no
// reason to keep it (fuel and food still are). Live on 19 Dec at 12:28, 12:31 and 12:46:11 plans
// stopped at their own "!discard("netherrack", 60)" because the goal said "copying with netherrack".
export function discardNote({ reg, item, num, items, goal, held, now = Date.now(), weak = true, planned = false }) {
    item = String(item || '').trim();
    if (!item || !reg) return null;
    if (held && held[item] != null && now - held[item] < DISCARD_HOLD_MS) return null;
    const have = Number.isFinite(Number(num)) && Number(num) > 0
        ? Math.min(Number(num), (items || []).filter(i => i?.name === item).reduce((s, i) => s + (i.count || 0), 0) || Number(num))
        : (items || []).filter(i => i?.name === item).reduce((s, i) => s + (i.count || 0), 0);
    const reasons = keepReasons(reg, item, have, planned ? '' : goal, { weak });
    if (!reasons.length) return null;
    if (held) held[item] = now;
    const instead = spareItems(reg, items, goal, item);
    if (!weak) return `Discard check: ${reasons.join('; ')}. Thrown away, it is gone for good, so it was kept.`
        + (instead.length ? ` If you need room, nothing here needs these: ${instead.join(', ')}.` : '')
        + ' To throw it away anyway, send that !discard yourself: it is not held again.';
    return `Discard check (your command has not run yet, and your friend has not seen your message): ${reasons.join('; ')}. Thrown away, it is gone for good.`
        + (instead.length ? ` If you need room, nothing here needs these: ${instead.join(', ')}.` : '')
        + ' If you still mean to throw it away, reply with just SAME and it goes out as it was. If not, do something else. Don\'t mention this check: the player doesn\'t see it.';
}

// For skills.discard, which code and saved skills call and no command check sees: food and fuel are
// kept the first time in DISCARD_HOLD_MS, with why, and a second call throws them away. Live on 1 Dec
// at 15:46:34 his own code threw away 6 apples and 14 wheat seeds as junk with skills.discard. The
// !discard command's check (discardNote) marks what it held in the same list (bot.discard_held), so
// after SAME the command is not held again. Returns the line to log, or ''.
export function discardHold(bot, item, num, now = Date.now()) {
    const reg = bot?.registry;
    item = String(item || '').trim();
    if (!reg || !item) return '';
    const held = (bot.discard_held ||= {});
    if (held[item] != null && now - held[item] < DISCARD_HOLD_MS) return '';
    const items = bot.inventory?.items?.() || [];
    const mine = items.filter(i => i?.name === item).reduce((s, i) => s + (i.count || 0), 0);
    const have = Number(num) > 0 ? Math.min(Number(num), mine || Number(num)) : mine;
    const reasons = keepReasons(reg, item, have, '');
    if (!reasons.length) return '';
    held[item] = now;
    return `Kept the ${item}: ${reasons.join('; ')}. Thrown away, it is gone for good; if it really is junk, discard it again and it goes.`;
}
