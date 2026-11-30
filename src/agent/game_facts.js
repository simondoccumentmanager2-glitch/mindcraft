import minecraftData from 'minecraft-data';
import { getItemSmeltingIngredient } from '../utils/mcdata.js';

// Facts about the things a question names, read from minecraft-data for the server's own version:
// recipes, what a block drops and what mines it, stack sizes, durability, food, the enchantments
// an item takes and their limits, mobs and what they drop, biomes and effects. Nothing here says
// what to do with a fact; it is the reference he looks things up in (!lookup), and what !think
// and !research are given about the things a goal or question names. No AI call, so it is free.
//
// Some of minecraft-data is only approximate, so only the reliable parts are shown. Block drops:
// its chances are an artifact of how loot tables were read (gravel shows flint at 1/3 instead of
// 10%, a diamond ore 1-2 diamonds), so no chances and only fixed counts (a bookshelf's 3 books).

const datas = new Map();
function dataFor(version) {
    if (!datas.has(version)) {
        let d = null;
        try { d = minecraftData(version); } catch { d = null; }
        datas.set(version, d || null);
    }
    return datas.get(version);
}

const human = (name) => String(name || '').replace(/_/g, ' ');
// Effects are named like ids elsewhere: "MiningFatigue" is mining_fatigue.
const effectKey = (name) => String(name || '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
const roman = (n) => ROMAN[n] || String(n);

// The words of a name the way people write it: "enchanting table", "bookshelves", "Mending".
function singular(w) {
    if (/ves$/.test(w)) return [w.replace(/ves$/, 'f'), w.replace(/ves$/, 'fe')];
    if (/ies$/.test(w)) return [w.replace(/ies$/, 'y')];
    if (/(s|x|ch|sh)es$/.test(w)) return [w.replace(/es$/, '')];
    if (/s$/.test(w) && !/ss$/.test(w)) return [w.replace(/s$/, '')];
    return [];
}

function nameIndex(d) {
    if (d._facts_index) return d._facts_index;
    const idx = new Map(); // name -> Set of kinds
    const add = (name, kind) => {
        if (!name) return;
        const key = String(name).toLowerCase();
        if (!idx.has(key)) idx.set(key, new Set());
        idx.get(key).add(kind);
    };
    for (const i of d.itemsArray || []) add(i.name, 'item');
    for (const b of d.blocksArray || []) add(b.name, 'block');
    for (const e of d.entitiesArray || []) add(e.name, 'entity');
    for (const e of d.enchantmentsArray || []) add(e.name, 'enchantment');
    for (const b of d.biomesArray || []) add(b.name, 'biome');
    for (const e of d.effectsArray || []) add(effectKey(e.name), 'effect');
    // Display names that differ from the id: "Bottle o' Enchanting" is experience_bottle.
    const shown = new Map();
    for (const list of [d.itemsArray || [], d.blocksArray || [], d.entitiesArray || [], d.enchantmentsArray || []]) {
        for (const x of list) {
            const key = String(x.displayName || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
            if (key && !idx.has(key) && !shown.has(key)) shown.set(key, x.name);
        }
    }
    d._facts_index = { idx, shown };
    return d._facts_index;
}

// The names the text mentions, longest match first, in the order they appear (at most max).
export function findNames(version, text, max = 4) {
    const d = dataFor(version);
    if (!d) return [];
    const { idx, shown } = nameIndex(d);
    const words = String(text || '').toLowerCase().replace(/minecraft:/g, '').replace(/'/g, '')
        .split(/[^a-z0-9_]+/).filter(Boolean).flatMap(w => w.split('_'));
    const found = [];
    const known = (n) => idx.has(n) ? n : shown.has(n) ? shown.get(n) : null;
    for (let i = 0; i < words.length && found.length < max;) {
        let hit = null, len = 0;
        for (let n = Math.min(4, words.length - i); n >= 1 && !hit; n--) {
            const part = words.slice(i, i + n);
            const tries = [part.join('_'), ...singular(part[n - 1]).map(s => [...part.slice(0, -1), s].join('_'))];
            for (const t of tries) {
                const name = known(t);
                // One short word on its own (like "a", "on", "it") is never a name to look up.
                if (name && (n > 1 || t.length > 2) && !STOP.has(t)) { hit = name; len = n; break; }
            }
        }
        if (hit) {
            if (!found.includes(hit)) found.push(hit);
            i += len;
        } else i++;
    }
    return found;
}
// Common words that are also ids (the "air" block, the "light" block, the "end" of things...).
const STOP = new Set(['air', 'light', 'stone_age', 'the', 'and', 'for', 'get', 'how', 'what', 'many', 'much', 'make', 'need', 'use',
    'end', 'fire', 'water', 'lava', 'item', 'block', 'can', 'not', 'one', 'two', 'all', 'more', 'less', 'with', 'from', 'tool', 'tools']);

function itemName(d, id) { return d.items?.[id]?.name || null; }

// One recipe's ingredients as {name: count}, and whether it needs a crafting table.
function recipeParts(d, r) {
    const ids = r.ingredients ? r.ingredients : (r.inShape || []).flat();
    const counts = {};
    for (const id of ids) {
        if (id === null || id === undefined) continue;
        const n = itemName(d, id);
        if (n) counts[n] = (counts[n] || 0) + 1;
    }
    let table;
    if (r.inShape) {
        const rows = r.inShape.length, cols = Math.max(...r.inShape.map(row => row.length));
        table = rows > 2 || cols > 2;
    } else table = ids.length > 4;
    return { counts, table, out: r.result?.count || 1 };
}

// Recipes that differ only in one family of ingredients (12 bookshelf recipes, one per kind of
// planks) are told as one, with "any planks".
function recipesText(d, name) {
    const item = d.itemsByName?.[name];
    const list = item && d.recipes?.[item.id];
    if (!list?.length) return '';
    const parts = list.map(r => recipeParts(d, r));
    const common = Object.keys(parts[0].counts).filter(n => parts.every(p => p.counts[n] === parts[0].counts[n]));
    const rest = parts.map(p => Object.entries(p.counts).filter(([n]) => !common.includes(n)));
    let lines = [];
    const fmt = (counts, p) => `${Object.entries(counts).map(([n, c]) => `${c} ${human(n)}`).join(' + ')} -> ${p.out} ${human(name)} (${p.table ? 'needs a crafting table' : 'fits the 2x2 inventory grid'})`;
    if (parts.length > 1 && rest.every(r => r.length === 1 && r[0][1] === rest[0][0][1])) {
        const suffixes = rest.map(r => r[0][0].includes('_') ? r[0][0].split('_').pop() : '');
        if (suffixes.every(s => s && s === suffixes[0])) {
            const counts = { [`any_${suffixes[0]}`]: rest[0][0][1] };
            for (const n of common) counts[n] = parts[0].counts[n];
            lines.push(fmt(counts, parts[0]));
        }
    }
    if (!lines.length) {
        lines = parts.slice(0, 2).map(p => fmt(p.counts, p));
        if (parts.length > 2) lines.push(`${parts.length - 2} more recipe${parts.length > 3 ? 's' : ''}`);
    }
    return `Recipe: ${lines.join('; or ')}.`;
}

const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
// 16 dyed versions of one thing are told as one: "harness (any color)".
function collapseColors(names) {
    const out = [], seen = new Set();
    for (const n of names) {
        const color = COLORS.filter(c => n.startsWith(c + '_')).sort((a, b) => b.length - a.length)[0];
        const base = color ? n.slice(color.length + 1) : null;
        if (base && names.filter(m => COLORS.some(c => m === `${c}_${base}`)).length >= 3) {
            if (!seen.has(base)) { seen.add(base); out.push(`${base} (any color)`); }
        } else out.push(n);
    }
    return out;
}

function usedInText(d, name) {
    const item = d.itemsByName?.[name];
    if (!item || !d.recipes) return '';
    const out = new Set();
    for (const [rid, list] of Object.entries(d.recipes)) {
        for (const r of list) {
            const ids = r.ingredients ? r.ingredients : (r.inShape || []).flat();
            if (ids.includes(item.id)) { const n = itemName(d, Number(rid)); if (n && n !== name) out.add(n); break; }
        }
    }
    if (!out.size) return '';
    const all = collapseColors([...out]);
    return `Used to craft: ${all.slice(0, 10).map(human).join(', ')}${all.length > 10 ? ` and ${all.length - 10} more` : ''}.`;
}

function enchantsForItem(d, item) {
    const cats = item.enchantCategories || [];
    if (!cats.length) return '';
    const fits = (d.enchantmentsArray || []).filter(e => cats.includes(e.category));
    if (!fits.length) return '';
    return 'Enchantments it can take: ' + fits.map(e => `${e.displayName}${e.maxLevel > 1 ? ' ' + roman(e.maxLevel) : ''}`
        + (e.curse ? ' (curse)' : e.treasureOnly ? ' (treasure: never from the enchanting table)' : '')).join(', ') + '.';
}

function toolsText(d, block) {
    const tools = Object.keys(block.harvestTools || {}).map(id => itemName(d, Number(id))).filter(Boolean);
    const kinds = [...new Set(tools.map(t => t.split('_').pop()))];
    if (tools.length && kinds.length === 1) {
        const tiers = tools.map(t => t.split('_').slice(0, -1).join('_'));
        if (tiers.includes('wooden')) return `Needs a ${kinds[0]} (any kind) to drop anything; without one it drops nothing.`;
        return `Needs a ${kinds[0]} to drop anything: ${tiers.join(', ')} (others break it and drop nothing).`;
    }
    const mat = String(block.material || '').split(';').map(m => (m.match(/^mineable\/(\w+)/) || [])[1]).filter(Boolean);
    if (mat.length) return `Fastest with: ${mat.join(' or ')}; any tool or a hand drops it.`;
    return '';
}

function blockDropsText(d, name) {
    const loot = d.blockLoot?.[name];
    if (!loot?.drops?.length) return '';
    const silk = [...new Set(loot.drops.filter(x => x.silkTouch).map(x => x.item))];
    const plain = loot.drops.filter(x => !x.silkTouch);
    const items = [...new Set(plain.map(x => x.item))];
    const text = items.map(n => {
        const counts = plain.filter(x => x.item === n).map(x => x.stackSizeRange || [1, 1]);
        const fixed = counts.every(c => c[0] === c[1] && c[0] === counts[0][0]) ? counts[0][0] : null;
        const mine = plain.filter(x => x.item === n);
        const age = mine.every(x => x.blockAge !== undefined) ? mine[0] : null; // only when every drop of it needs that age
        return `${fixed && fixed > 1 ? fixed + ' ' : ''}${human(n)}${age ? ` (when grown, age ${age.blockAge})` : ''}`;
    });
    let out = '';
    if (items.length === 1 && items[0] === name && !silk.length) out = 'Breaking it drops itself.';
    else if (items.length) out = `Breaking it ${items.length > 1 ? 'can drop' : 'drops'}: ${text.join(', ')}${silk.length ? ' (without Silk Touch)' : ''}.`;
    if (silk.length) out += `${items.length ? '' : ' Breaking it drops nothing without Silk Touch.'} With Silk Touch: ${silk.map(human).join(', ')}.`;
    return out.trim();
}

// Where an item comes from besides crafting: the blocks that drop it when mined (not with Silk
// Touch, and not the block it is itself) and the mobs that drop it.
function comesFromText(d, name) {
    const blocks = Object.values(d.blockLoot || {})
        .filter(l => l.block !== name && (l.drops || []).some(x => x.item === name && !x.silkTouch))
        .map(l => l.block);
    const mobs = Object.values(d.entityLoot || {})
        .filter(l => (l.drops || []).some(x => x.item === name))
        .map(l => l.entity);
    const parts = [];
    if (blocks.length) parts.push(`mined from ${blocks.slice(0, 4).map(human).join(', ')}${blocks.length > 4 ? ` and ${blocks.length - 4} more blocks` : ''}`);
    if (mobs.length) parts.push(`dropped by ${mobs.slice(0, 5).map(human).join(', ')}${mobs.length > 5 ? ` and ${mobs.length - 5} more mobs` : ''}`);
    return parts.length ? `Comes from: ${parts.join('; ')}.` : '';
}

// A recipe that only unpacks a storage block (1 diamond block -> 9 diamonds) says nothing about
// how to get the item, so it is left out of the short facts.
function unpackOnly(d, name) {
    const item = d.itemsByName?.[name];
    const list = item && d.recipes?.[item.id];
    if (!list?.length) return false;
    return list.every(r => {
        const p = recipeParts(d, r);
        const names = Object.keys(p.counts);
        return names.length === 1 && p.counts[names[0]] === 1 && p.out === 9;
    });
}

function entityText(d, name) {
    const e = d.entitiesByName?.[name];
    if (!e) return '';
    let out = `${e.displayName}: ${e.type === 'hostile' ? 'hostile mob' : e.type === 'animal' || e.type === 'passive' ? 'passive mob' : e.type || 'entity'}`
        + (e.width ? `, ${e.width} x ${e.height} blocks` : '') + '.';
    const loot = d.entityLoot?.[name];
    if (loot?.drops?.length) {
        const drops = loot.drops.map(x => `${human(x.item)}${x.dropChance < 0.1 ? ' (rare)' : ''}${x.playerKill ? ' (only when a player kills it)' : ''}`);
        out += ` Drops: ${[...new Set(drops)].join(', ')}.`;
    }
    return out;
}

function enchantmentText(d, name) {
    const e = d.enchantmentsByName?.[name];
    if (!e) return '';
    const on = (d.itemsArray || []).filter(i => (i.enchantCategories || []).includes(e.category)).map(i => i.name);
    // One example of each kind of thing it goes on: "carrot on a stick", "iron helmet", "bow"...
    const kinds = new Map();
    for (const n of on) { const k = n.split('_').pop(); if (!kinds.has(k)) kinds.set(k, n); }
    const examples = [...kinds.values()].map(human);
    const parts = [`${e.displayName}: enchantment, max level ${roman(e.maxLevel)}`];
    if (examples.length) parts.push(`goes on ${examples.length > 12 ? examples.slice(0, 12).join(', ') + ` and ${examples.length - 12} more kinds` : examples.join(', ')}`);
    if (e.exclude?.length) parts.push(`can't be combined with ${e.exclude.map(human).join(', ')}`);
    if (e.curse) parts.push('a curse');
    if (e.treasureOnly) parts.push('treasure: never from the enchanting table (books from loot, fishing or villager trades)');
    if (e.tradeable === false) parts.push('villagers never sell it');
    if (typeof e.weight === 'number') parts.push(`rarity weight ${e.weight} (10 common, 1 very rare)`);
    return parts.join('; ') + '.';
}

function itemText(d, name) {
    const i = d.itemsByName?.[name];
    if (!i) return '';
    const parts = [`stacks to ${i.stackSize}`];
    if (i.maxDurability) parts.push(`durability ${i.maxDurability}`);
    if (i.repairWith?.length) parts.push(`repaired with ${i.repairWith.map(human).join(' or ')}`);
    const food = d.foodsByName?.[name];
    if (food) parts.push(`food: restores ${food.foodPoints} hunger points, saturation ${food.saturation / 10}`);
    return `${i.displayName}: ${parts.join(', ')}.`;
}

function blockText(d, name) {
    const b = d.blocksByName?.[name];
    if (!b) return '';
    const parts = [`hardness ${b.hardness}`];
    if (b.emitLight) parts.push(`gives light ${b.emitLight}`);
    if (b.transparent) parts.push('see-through');
    return `${b.displayName} (block): ${parts.join(', ')}.`;
}

// Everything known about one name, as short sentences.
export function factsFor(version, name) {
    const d = dataFor(version);
    if (!d) return '';
    const out = [];
    const ench = enchantmentText(d, name);
    if (ench) out.push(ench);
    const it = itemText(d, name);
    const bl = blockText(d, name);
    if (it) out.push(it);
    if (bl) out.push(bl.replace(/^[^:]+ \(block\): /, it ? 'As a block: ' : `${d.blocksByName[name].displayName} (block): `));
    const r = recipesText(d, name);
    if (r) out.push(r);
    let smelt = null;
    try { smelt = getItemSmeltingIngredient(name); } catch { smelt = null; }
    if (smelt) out.push(`Smelted from ${human(smelt)} in a furnace.`);
    else if (!r && d.itemsByName?.[name] && !d.blocksByName?.[name]?.diggable) out.push('No crafting recipe (smelting, loot, mobs or trading).');
    if (d.blocksByName?.[name]) {
        const tools = toolsText(d, d.blocksByName[name]);
        if (tools) out.push(tools);
        const drops = blockDropsText(d, name);
        if (drops) out.push(drops);
    }
    const from = comesFromText(d, name);
    if (from) out.push(from);
    const used = usedInText(d, name);
    if (used) out.push(used);
    const i = d.itemsByName?.[name];
    if (i) { const e = enchantsForItem(d, i); if (e) out.push(e); }
    const ent = entityText(d, name);
    if (ent) out.push(ent);
    const biome = d.biomesByName?.[name];
    if (biome) out.push(`${biome.displayName}: biome in the ${biome.dimension}, ${biome.category} type, temperature ${biome.temperature}, ${biome.has_precipitation ? 'rain or snow' : 'no rain'}.`);
    const effect = (d.effectsArray || []).find(e => effectKey(e.name) === name);
    if (effect) out.push(`${effect.displayName}: a ${effect.type === 'good' ? 'helpful' : 'harmful'} status effect.`);
    return out.join(' ');
}

// Only how to get each thing the text names: its recipe, what it is smelted from, what it needs
// to be mined and what it drops. Short enough for every prompt while a goal names them.
export function briefFactsText(version, text, { max = 6, maxChars = 700 } = {}) {
    const d = dataFor(version);
    if (!d) return '';
    const found = findNames(version, text, max);
    // One level down, right after the thing it goes into: an ingredient that is crafted too (a
    // bookshelf needs books, and a book is 3 paper + 1 leather).
    const names = [];
    for (const n of found) {
        if (!names.includes(n)) names.push(n);
        const item = d.itemsByName?.[n];
        const first = item && d.recipes?.[item.id]?.[0];
        if (!first || unpackOnly(d, n)) continue;
        for (const ing of Object.keys(recipeParts(d, first).counts)) {
            const it = d.itemsByName?.[ing];
            if (!names.includes(ing) && !found.includes(ing) && it && d.recipes?.[it.id]?.length && !unpackOnly(d, ing) && !/_planks$|^stick$/.test(ing)) names.push(ing);
        }
    }
    const lines = [];
    for (const n of names) {
        const parts = [];
        const r = unpackOnly(d, n) ? '' : recipesText(d, n);
        if (r) parts.push(r.replace(/^Recipe: /, '').replace(/\.$/, ''));
        const from = comesFromText(d, n);
        if (from) parts.push(from.replace(/^Comes from: /, '').replace(/\.$/, ''));
        let smelt = null;
        try { smelt = getItemSmeltingIngredient(n); } catch { smelt = null; }
        if (smelt) parts.push(`smelted from ${human(smelt)}`);
        if (d.blocksByName?.[n]) {
            const tools = toolsText(d, d.blocksByName[n]);
            if (/^Needs/.test(tools)) parts.push(tools.replace(/\.$/, '').replace(/^Needs/, 'needs'));
            const drops = blockDropsText(d, n);
            if (drops && !/drops itself/.test(drops)) parts.push(drops.replace(/\.$/, '').replace(/^Breaking it /, 'breaking it '));
        }
        const e = d.entitiesByName?.[n];
        if (e && d.entityLoot?.[n]?.drops?.length) parts.push(`drops ${[...new Set(d.entityLoot[n].drops.map(x => human(x.item)))].join(', ')}`);
        if (parts.length) lines.push(`- ${human(n)}: ${parts.join('; ')}.`);
    }
    if (!lines.length) return '';
    let out = `Game data for what your goal names (Minecraft ${version}):`;
    for (const l of lines) {
        if (out.length + l.length + 1 > maxChars) break;
        out += '\n' + l;
    }
    return out;
}

// The facts for every name the text mentions, as one block for a prompt or a command result.
export function gameFactsText(version, text, { max = 4, maxChars = 2400 } = {}) {
    const names = findNames(version, text, max);
    if (!names.length) return '';
    let out = `Game data for Minecraft ${version} (this server's version):`;
    for (const n of names) {
        const f = factsFor(version, n);
        if (!f) continue;
        const line = `\n- ${human(n)}: ${f}`;
        if (out.length + line.length > maxChars) { out += `\n- ${human(n)}: (left out for length; look it up on its own)`; continue; }
        out += line;
    }
    return out;
}
