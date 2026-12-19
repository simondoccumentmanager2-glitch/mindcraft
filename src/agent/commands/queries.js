import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import * as sightings from '../library/sightings.js';
import * as creatures from '../library/creatures.js';
import { getProtectedAreas } from '../library/protected_areas.js';
import { getCommandDocs } from './index.js';
import convoManager from '../conversation.js';
import { checkLevelBlueprint, checkBlueprint } from '../tasks/construction_tasks.js';
import { load } from 'cheerio';
import { whenText } from '../learning.js';
import { gameFactsText } from '../game_facts.js';
import { wayBackLine, dimName } from '../way_back.js';

const pad = (str) => {
    return '\n' + str + '\n';
}

// queries are commands that just return strings and don't affect anything in the world
export const queryList = [
    {
        name: "!stats",
        description: "Get your bot's location, health, hunger, and time of day.", 
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'STATS';
            let pos = bot.entity.position;
            // display position to 2 decimal places
            res += `\n- Position: x: ${pos.x.toFixed(2)}, y: ${pos.y.toFixed(2)}, z: ${pos.z.toFixed(2)}`;
            // Which world the coordinates are in: the biome alone left him unsure (15:14:20 on 1 Dec).
            if (bot.game?.dimension) res += `\n- Dimension: ${dimName(bot.game.dimension)}`;
            try {
                // Only the places in this dimension: the same numbers are another spot in the nether.
                const here = bot.game?.dimension;
                const places = Object.entries(agent.memory_bank?.getJson?.() || {})
                    .filter(([, p]) => !p?.[3] || !here || p[3] === here)
                    .map(([name, p]) => ({ name, x: p?.[0], y: p?.[1], z: p?.[2] }))
                    .concat(getProtectedAreas().map(a => ({ name: a.name, x: (a.x1 + a.x2) / 2, y: a.y1, z: (a.z1 + a.z2) / 2 })));
                res += '\n' + world.describeRadar(bot, places);
                const back = wayBackLine(bot, agent.memory_bank, world.directionName16);
                if (back) res += '\n' + back;
                const spots = world.describeGoalSpots(bot, [agent.self_prompter?.prompt, agent.thinker?.plan?.text].filter(Boolean).join('\n'),
                    { memory: agent.history?.memory || '' });
                if (spots) res += '\n' + spots;
            } catch (err) { console.log('radar failed:', err.message); }
            // Gameplay
            res += `\n- Gamemode: ${bot.game.gameMode}`;
            res += `\n- Health: ${Math.round(bot.health)} / 20`;
            res += `\n- Hunger: ${Math.round(bot.food)} / 20`;
            res += `\n- Biome: ${world.getBiomeName(bot)}`;
            let weather = "Clear";
            if (bot.rainState > 0)
                weather = "Rain";
            if (bot.thunderState > 0)
                weather = "Thunderstorm";
            res += `\n- Weather: ${weather}`;
            // let block = bot.blockAt(pos);
            // res += `\n- Artficial light: ${block.skyLight}`;
            // res += `\n- Sky light: ${block.light}`;
            // light properties are bugged, they are not accurate


            const xp = bot.experience;
            if (xp && Number.isFinite(xp.level))
                res += `\n- XP: level ${xp.level} (${xp.points ?? 0} points in all, ${Math.round((xp.progress ?? 0) * 100)}% of the way to level ${xp.level + 1})`;

            if (bot.time.timeOfDay < 6000) {
                res += '\n- Time: Morning';
            } else if (bot.time.timeOfDay < 12000) {
                res += '\n- Time: Afternoon';
            } else {
                res += '\n- Time: Night';
            }

            // get the bot's current action, as the command that started it when there is one
            let action = agent.actions.currentActionLabel;
            const command = agent.actions.currentCommand;
            if (agent.isIdle())
                action = 'Idle';
            else if (command && command.label === action)
                action = command.text;
            if (!agent.isIdle()) action += agent.actions.describeProgress();
            res += `\n- Current Action: ${action}`;


            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            res += '\n- Nearby Human Players: ' + (players.length > 0 ? players.join(', ') : 'None.');
            res += '\n- Nearby Bot Players: ' + (bots.length > 0 ? bots.join(', ') : 'None.');

            res += '\n' + agent.bot.modes.getMiniDocs() + '\n';
            return pad(res);
        }
    },
    {
        name: "!inventory",
        description: "Get your bot's inventory.",
        perform: function (agent) {
            let bot = agent.bot;
            let inventory = world.getInventoryCounts(bot);
            const uses = {}; // tools and armor wear out; show how many uses each has left
            const enchanted = {}; // enchantments by name, one entry per item of that kind
            try {
                for (const it of bot.inventory.items()) {
                    if (it?.maxDurability) (uses[it.name] ??= []).push(it.maxDurability - (it.durabilityUsed || 0));
                    (enchanted[it.name] ??= []).push(mc.describeEnchants(it) || 'none');
                }
            } catch (e) { /* durability unknown */ }
            for (const name in enchanted) if (enchanted[name].every(e => e === 'none')) delete enchanted[name];
            let res = 'INVENTORY';
            for (const item in inventory) {
                if (inventory[item] && inventory[item] > 0)
                    res += `\n- ${item}: ${inventory[item]}` + (uses[item] ? ` (uses left: ${uses[item].join(', ')})` : '')
                        + (enchanted[item] ? ` (enchanted: ${enchanted[item].join('; ')})` : '');
            }
            if (res === 'INVENTORY') {
                res += ': Nothing';
            }
            else if (agent.bot.game.gameMode === 'creative') {
                res += '\n(You have infinite items in creative mode. You do not need to gather resources!!)';
            }
            // The room left, seen every turn, not only once a pickup has failed: live on 1 Dec his
            // inventory was full from about 13:56, and a door, a crafting table and iron were lost.
            try {
                const free = bot.inventory.emptySlotCount();
                if (Number.isInteger(free))
                    res += `\nFREE INVENTORY SLOTS: ${free} of 36${free === 0 ? ' (full: anything picked up now is lost or left on the ground)' : ''}`;
            } catch (e) { /* room unknown */ }

            let helmet = bot.inventory.slots[5];
            let chestplate = bot.inventory.slots[6];
            let leggings = bot.inventory.slots[7];
            let boots = bot.inventory.slots[8];
            res += '\nWEARING: ';
            const worn = (it) => it.name + (mc.describeEnchants(it) ? ` (enchanted: ${mc.describeEnchants(it)})` : '');
            if (helmet)
                res += `\nHead: ${worn(helmet)}`;
            if (chestplate)
                res += `\nTorso: ${worn(chestplate)}`;
            if (leggings)
                res += `\nLegs: ${worn(leggings)}`;
            if (boots)
                res += `\nFeet: ${worn(boots)}`;
            if (!helmet && !chestplate && !leggings && !boots)
                res += 'Nothing';

            return pad(res);
        }
    },
    {
        name: "!nearbyBlocks",
        description: "Get a map of the ground around you with heights and the nearest useful blocks with coordinates.",
        perform: function (agent) {
            let bot = agent.bot;
            let res = world.getLocalMap(bot);
            let names = new Set();
            for (let block of world.getNearestBlocks(bot, null, 8, 3000)) {
                let details = block.name;
                if (block.name === 'water' || block.name === 'lava')
                    details += block.metadata === 0 ? ' (source)' : ' (flowing)';
                names.add(details);
            }
            if (names.size > 0)
                res += '\nAll block types within 8: ' + [...names].join(', ');
            res += `\nFirst solid block above head: ${world.getFirstBlockAboveHead(bot, null, 32)}`;
            return pad(res);
        }
    },
    {
        name: "!whereSeen",
        description: "Where you have seen a block, creature, biome, \"village\" or \"cave\" before, nearest first. Covers everything that loaded around you, underground too. Creatures you have worked with (led, fed) are not sightings: !entities shows them.",
        params: {
            'name': { type: 'string', description: 'What to look up, such as "lava", "iron_ore", "villager", "village", "cave" or "desert".' }
        },
        perform: function (agent, name) {
            // A name no block, creature or biome has (a structure: "bastion", "nether_fortress") can't
            // be in what he saw: live on 19 Dec at 11:52:23 !whereSeen("bastion") said "You have not
            // seen any bastion" after he had looted one. Saved places with the word are named instead.
            const can = sightings.canMatch(agent.bot, name);
            if (!can.ok) {
                const word = String(name || '').toLowerCase().trim().replace(/\s+/g, '_');
                const mem = agent.memory_bank?.getJson?.() || {};
                const places = Object.entries(mem).filter(([k]) => word && k.toLowerCase().includes(word.replace(/s$/, '')))
                    .map(([k, v]) => `"${k}" at (${v.slice(0, 3).join(', ')})${v[3] ? ` in ${String(v[3]).replace(/^minecraft:/, '')}` : ''}`);
                return pad(`"${name}" is not the name of a block, creature or biome of this game, and only those are kept in what you have seen, so this can't tell whether you have seen one. Look it up by a block, creature or biome that is part of it.`
                    + (places.length ? ` Saved places with that word: ${places.slice(0, 6).join('; ')}.` : ' None of your saved places has that word in its name.') + ' Your memory notes may say where one is.');
            }
            return pad(sightings.describeFind(agent.bot, name));
        }
    },
    {
        name: "!scan",
        description: "Show every block in a box (at most 600 blocks) as a text map with a legend, without changing anything. Use it to check a build, a farm or a trench before and after working on it.",
        params: {
            'x1': { type: 'int', description: 'First corner x.', domain: [-Infinity, Infinity] },
            'y1': { type: 'int', description: 'First corner y.', domain: [-64, 320] },
            'z1': { type: 'int', description: 'First corner z.', domain: [-Infinity, Infinity] },
            'x2': { type: 'int', description: 'Opposite corner x.', domain: [-Infinity, Infinity] },
            'y2': { type: 'int', description: 'Opposite corner y.', domain: [-64, 320] },
            'z2': { type: 'int', description: 'Opposite corner z.', domain: [-Infinity, Infinity] },
        },
        perform: function (agent, x1, y1, z1, x2, y2, z2) {
            const map = world.renderBox(agent.bot, x1, y1, z1, x2, y2, z2);
            if (!map.startsWith('That box is')) // read by the "done" self-check: what did the last look cover?
                agent.bot.last_scan = { x1: Math.min(x1, x2), x2: Math.max(x1, x2), y1: Math.min(y1, y2), y2: Math.max(y1, y2), z1: Math.min(z1, z2), z2: Math.max(z1, z2), time: Date.now() };
            return pad('SCAN\n' + map);
        }
    },
    {
        name: "!viewArea",
        description: "See a build or an area the way a player walking around it does, for free: a view from above (with heights) and one from each side (north, south, east, west), each showing the nearest block from that side. Up to 40 blocks across and 32 high. Use it to judge how a build looks, not just whether blocks are there.",
        params: {
            'x1': { type: 'int', description: 'First corner x.', domain: [-Infinity, Infinity] },
            'y1': { type: 'int', description: 'First corner y.', domain: [-64, 320] },
            'z1': { type: 'int', description: 'First corner z.', domain: [-Infinity, Infinity] },
            'x2': { type: 'int', description: 'Opposite corner x.', domain: [-Infinity, Infinity] },
            'y2': { type: 'int', description: 'Opposite corner y.', domain: [-64, 320] },
            'z2': { type: 'int', description: 'Opposite corner z.', domain: [-Infinity, Infinity] },
        },
        perform: function (agent, x1, y1, z1, x2, y2, z2) {
            const out = world.viewArea(agent.bot, x1, y1, z1, x2, y2, z2);
            if (out.startsWith('VIEWS')) // a look counts for the "done" self-check, like !scan
                agent.bot.last_scan = { x1: Math.min(x1, x2), x2: Math.max(x1, x2), y1: Math.min(y1, y2), y2: Math.max(y1, y2), z1: Math.min(z1, z2), z2: Math.max(z1, z2), time: Date.now() };
            return pad(out);
        }
    },
    {
        name: "!craftable",
        description: "Get the craftable items with the bot's inventory.",
        perform: function (agent) {
            let craftable = world.getCraftableItems(agent.bot);
            let res = 'CRAFTABLE_ITEMS';
            for (const item of craftable) {
                res += `\n- ${item}`;
            }
            if (res == 'CRAFTABLE_ITEMS') {
                res += ': none';
            }
            return pad(res);
        }
    },
    {
        name: "!entities",
        description: "Get the nearby players, creatures and dropped items (within 32 blocks): distance, direction, position, and whether a creature is on your lead or following you.",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'NEARBY_ENTITIES';
            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            for (const player of players) {
                const pe = bot.players?.[player]?.entity, me = bot.entity?.position;
                const where = pe?.position && me ? ` ${Math.round(pe.position.distanceTo(me))} blocks ${creatures.compass(pe.position.x - me.x, pe.position.z - me.z)}` : '';
                res += `\n- Human player: ${player}${where}`;
            }
            for (const bot of bots) {
                res += `\n- Bot player: ${bot}`;
            }

            // One line per creature and dropped item, nearest first, with distance, direction, position
            // and state (on your lead, following you, baby), the rest as counts, and the creatures he
            // worked with that went out of view (creatures.js). It said only "1 cow(s)" before.
            const lines = creatures.radarLines(bot, { players: false, extra: (e) => {
                if (e.name !== 'villager') return null;
                if (e.metadata && (e.metadata[16] === 1 || e.metadata[16] === true)) return `id ${e.id}, a baby (cannot trade)`;
                return `id ${e.id}, ${world.getVillagerProfession(e)}`;
            } });
            for (const line of lines) res += `\n- ${line}`;

            if (res == 'NEARBY_ENTITIES') {
                res += ': none';
            }
            return pad(res);
        }
    },
    {
        name: "!modes",
        description: "Get all available modes and their docs and see which are on/off.",
        perform: function (agent) {
            return agent.bot.modes.getDocs();
        }
    },
    {
        name: '!savedPlaces',
        description: 'List all saved locations.',
        perform: async function (agent) {
            return "Saved place names: " + agent.memory_bank.getKeys();
        }
    }, 
    {
        name: '!checkBlueprintLevel',
        description: 'Check if the level is complete and what blocks still need to be placed for the blueprint',
        params: {
            'levelNum': { type: 'int', description: 'The level number to check.', domain: [0, Number.MAX_SAFE_INTEGER] }
        },
        perform: function (agent, levelNum) {
            let res = checkLevelBlueprint(agent, levelNum);
            console.log(res);
            return pad(res);
        }
    }, 
    {
        name: '!checkBlueprint',
        description: 'Check what blocks still need to be placed for the blueprint',
        perform: function (agent) {
            let res = checkBlueprint(agent);
            return pad(res);
        }
    }, 
    {
        name: '!getBlueprint',
        description: 'Get the blueprint for the building',
        perform: function (agent) {
            let res = agent.task.blueprint.explain();
            return pad(res);
        }
    }, 
    {
        name: '!getBlueprintLevel',
        description: 'Get the blueprint for the building',
        params: {
            'levelNum': { type: 'int', description: 'The level number to check.', domain: [0, Number.MAX_SAFE_INTEGER] }
        },
        perform: function (agent, levelNum) {
            let res = agent.task.blueprint.explainLevel(levelNum);
            console.log(res);
            return pad(res);
        }
    },
    {
        name: '!getCraftingPlan',
        description: "Provides a comprehensive crafting plan for a specified item. This includes a breakdown of required ingredients, the exact quantities needed, and an analysis of missing ingredients or extra items needed based on the bot's current inventory.",
        params: {
            targetItem: { 
                type: 'string', 
                description: 'The item that we are trying to craft' 
            },
            quantity: { 
                type: 'int',
                description: 'The quantity of the item that we are trying to craft',
                optional: true,
                domain: [1, Infinity, '[)'], // Quantity must be at least 1,
                default: 1
            }
        },
        perform: function (agent, targetItem, quantity = 1) {
            let bot = agent.bot;

            // Fetch the bot's inventory
            const curr_inventory = world.getInventoryCounts(bot); 
            const target_item = targetItem;
            let existingCount = curr_inventory[target_item] || 0;
            let prefixMessage = '';
            if (existingCount > 0) {
                curr_inventory[target_item] -= existingCount;
                prefixMessage = `You already have ${existingCount} ${target_item} in your inventory. If you need to craft more,\n`;
            }

            // Generate crafting plan
            try {
                let craftingPlan = mc.getDetailedCraftingPlan(target_item, quantity, curr_inventory);
                craftingPlan = prefixMessage + craftingPlan;
                return pad(craftingPlan);
            } catch (error) {
                console.error("Error generating crafting plan:", error);
                return `An error occurred while generating the crafting plan: ${error.message}`;
            }
            
            
        },
    },
    {
        name: '!searchWiki',
        description: 'Search the Minecraft Wiki for the given query.',
        params: {
            'query': { type: 'string', description: 'The query to search for.' }
        },
        perform: async function (agent, query) {
            const url = `https://minecraft.wiki/w/${query}`
            try {
                const response = await fetch(url);
                if (response.status === 404) {
                  return `${query} was not found on the Minecraft Wiki. Try adjusting your search term.`;
                }
                const html = await response.text();
                const $ = load(html);
            
                const parserOutput = $("div.mw-parser-output");
                
                parserOutput.find("table.navbox").remove();

                const divContent = parserOutput.text();
            
                return divContent.trim();
              } catch (error) {
                console.error("Error fetching or parsing HTML:", error);
                return `The following error occurred: ${error}`
              }
        }
    },
    {
        name: '!skills',
        description: 'List your saved skills with their settings and how often each worked.',
        perform: function (agent) {
            const l = agent.learning;
            const names = l.skillNames();
            if (!names.length) return 'You have no saved skills yet.';
            return pad('SAVED SKILLS\n' + names.map(n => l.skillDoc(l.skills[n]) + (l.isReliable(l.skills[n]) ? '' : '\n(unreliable, hidden from prompts)')).join('\n\n'));
        }
    },
    {
        name: '!lessons',
        description: 'List the lessons you have learned, with their numbers.',
        perform: function (agent) {
            const ls = agent.learning.lessons;
            if (!ls.length) return 'You have no lessons yet.';
            return pad('LESSONS\n' + ls.map((x, i) => `${i + 1}. ${x.text}` + [x.confirmed > 1 ? `confirmed ${x.confirmed}x` : '', whenText(x)].filter(Boolean).map(t => ` (${t})`).join('')).join('\n'));
        }
    },
    {
        name: '!lookup',
        description: "Look up the game's own data for this server's version, free and instant: recipes and whether they need a crafting table, where an item comes from, what a block drops and the tool it needs, stack size, durability, food, the enchantments an item takes, enchantment limits and conflicts, mobs and their drops, biomes and effects.",
        params: {
            'names': { type: 'string', description: 'One or a few names in plain words, like "bookshelf" or "mending, diamond pickaxe".' },
        },
        perform: function (agent, names) {
            const v = agent.bot?.version;
            if (!v) return 'The game version is not known yet.';
            const text = gameFactsText(v, names, { max: 4, maxChars: 3000 });
            return text ? pad(text) : `Nothing in the game data matches "${names}". Use the game's name for it (like "enchanting table" or "diamond_pickaxe"), or !research a question.`;
        }
    },
    {
        name: '!help',
        description: 'Lists all available commands and their descriptions.',
        perform: async function (agent) {
            return getCommandDocs(agent);
        }
    },
];
