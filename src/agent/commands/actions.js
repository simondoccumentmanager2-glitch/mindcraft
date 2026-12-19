import * as skills from '../library/skills.js';
import * as world from '../library/world.js';
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import settings from '../settings.js';
import convoManager from '../conversation.js';
import { looksFailed, repeatNote, repeatBlock, situation, failureKey } from '../learning.js';
import { clip, clipKeepingChecks } from '../experience.js';
import { rememberModeChoice } from '../modes.js';
import { otherDimensionText } from '../way_back.js';


function runAsAction (actionFn, resume = false, timeout = -1) {
    let actionLabel = null;  // Will be set on first use
    
    const wrappedAction = async function (agent, ...args) {
        // Set actionLabel only once, when the action is first created
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // Remove the ! prefix
        }

        // The command as the AI writes it, for example !collectBlocks("oak_log", 10).
        const command = `!${actionLabel}(${args.map(arg => JSON.stringify(arg)).join(', ')})`;
        const actions = agent.actions;
        const running = actions.currentCommand;
        if (actions.executing && running && running.label === actions.currentActionLabel
            && running.label === `action:${actionLabel}` && running.text === command) {
            // Starting the same command again would throw away its progress and start it over,
            // which the AI tends to do whenever someone chats while it works. Leave it running.
            // The AI is told once; a repeat within a minute just ends its turn, so it can't loop.
            const now = Date.now();
            if (actions.repeat_notice === command && now - actions.repeat_notice_time < 60000)
                return;
            actions.repeat_notice = command;
            actions.repeat_notice_time = now;
            // The note goes into the history and the turn ends here. Returning it would ask the AI
            // for another reply, and it answers the player's message a second time.
            await agent.history.add('system', `${command} is already running, so it was left running instead of starting over. To start it over, use !stop first.`);
            return;
        }
        // A command that keeps failing the same way is not run again while nothing has changed
        // (Learning's repeatBlock): he is told why and what to do instead.
        const no_repeat = repeatBlock(agent.coder?.recent_runs, command, situation(agent.bot), agent.last_player_message?.time || 0);
        if (no_repeat) {
            console.log(`[learning] did not run ${command}: ${no_repeat.replace(/^Not run: /, '')}`);
            return no_repeat;
        }

        const actionFnWithAgent = async () => {
            actions.currentCommand = { label: `action:${actionLabel}`, text: command };
            actions.repeat_notice = null;
            await actionFn(agent, ...args);
        };
        const started = Date.now();
        const spend0 = agent.experience?.spendNow();
        const code_return = await agent.actions.runAction(`action:${actionLabel}`, actionFnWithAgent, { timeout, resume });
        if (agent.experience) {
            const spend1 = agent.experience.spendNow();
            agent.experience.record('command', {
                label: actionLabel,
                command: clip(command, 500),
                ok: !code_return.interrupted && !looksFailed(code_return.message),
                interrupted: !!code_return.interrupted,
                // who stopped it (a mode, another command, !stop), for his look-back
                stopped_by: code_return.interrupted ? code_return.stopped_by || null : null,
                timedout: !!code_return.timedout,
                ms: Date.now() - started,
                cost_usd: spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null,
                output: clipKeepingChecks(code_return.message, 1500),
            });
        }
        // Whether each tool worked on this code, for his notes from before an update (code_updates.js).
        if (!code_return.interrupted)
            agent.updates?.noteRun(actionLabel, command, !looksFailed(code_return.message));
        if (code_return.interrupted && !code_return.timedout) {
            // Stopped (by !stop, another command or a mode): record what got done before the stop,
            // so Yosi knows without re-scanning. History only; no extra AI turn.
            // The caller still logs "got: undefined"; this line shows what Yosi was told.
            // A mode stops a command without being asked, so it is always named (at 14:39 unstuck
            // stopped !goToSurface, and what it did next is in the behavior log).
            const by = code_return.stopped_by?.startsWith('mode:') ? ` by the ${code_return.stopped_by.slice(5)} mode` : '';
            const done = code_return.message || 'Nothing was done yet.';
            console.log(`[action] ${command} was stopped partway${by}. ${done.replace(/\n/g, ' | ')}`);
            if (code_return.message || by)
                await agent.history.add('system', `${command} was stopped partway${by}. ${done}`);
            return;
        }
        // Feeds the lesson check in !saveLesson: did this command fail or work?
        if (actionLabel !== 'runSkill')
            agent.coder?.noteRun(!looksFailed(code_return.message), actionLabel, `Command: ${command}\n${code_return.message}`);
        // The same command failing the same way again and again is said plainly (!runSkill notes its
        // own run, so only a run from this command counts).
        const runs = agent.coder?.recent_runs || [];
        const newest = runs[runs.length - 1];
        // Where he was and what he held after a failure, so a retry can tell whether anything changed.
        if (newest && newest.time >= started && !newest.ok) newest.at = situation(agent.bot);
        const again = newest && newest.time >= started ? repeatNote(runs) : '';
        // The third failure the same way in a row: he steps back to think it through (a new problem 3
        // minutes after the last step back, the same one 10, while today's budget has room), and
        // the plan comes with the result.
        let plan = '';
        if (again && agent.thinker) {
            try {
                plan = await agent.thinker.stepBack(`The same command keeps failing the same way.${again.replace(/^\n/, ' ')}\nThe last try:\n${clip(newest.output, 1500)}`, { auto: true, key: failureKey(runs) });
            } catch (err) {
                console.warn('[think]', err.message);
            }
        }
        // A friend's order to do something after this action (replant after chopping) comes up now,
        // each time (standing_orders.js dutyAfter).
        const duty = agent.orders?.dutyAfter?.(actionLabel, command, code_return.message) || '';
        return again || duty ? (code_return.message || '') + again + plan + duty : code_return.message;
    }

    return wrappedAction;
}

export const actionsList = [
    {
        name: '!newAction',
        description: 'Perform new and unknown custom behaviors that are not available as a command.', 
        params: {
            'prompt': { type: 'string', description: 'A natural language prompt to guide code generation. Make a detailed step-by-step plan.' }
        },
        perform: async function(agent, prompt) {
            // just ignore prompt - it is now in context in chat history
            if (!settings.allow_insecure_coding) { 
                agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
                return "newAction not allowed! Code writing is disabled in settings. Notify the user.";
            }
            let result = "";
            const actionFn = async () => {
                // The command as written, like the other commands record it (a restart note names it).
                agent.actions.currentCommand = { label: 'action:newAction', text: `!newAction(${JSON.stringify(clip(prompt, 120))})` };
                try {
                    result = await agent.coder.generateCode(agent.history);
                } catch (e) {
                    result = 'Error generating code: ' + e.toString();
                }
            };
            const started = Date.now();
            const spend0 = agent.experience?.spendNow();
            const ret = await agent.actions.runAction('action:newAction', actionFn, {timeout: settings.code_timeout_mins});
            if (agent.experience) {
                const spend1 = agent.experience.spendNow();
                agent.experience.record('command', {
                    label: 'newAction',
                    command: clip(prompt, 500),
                    ok: !ret.interrupted && !!result && !looksFailed(result) && !/NOT done|failed after|would not write code/.test(result),
                    interrupted: !!ret.interrupted,
                    stopped_by: ret.interrupted ? ret.stopped_by || null : null,
                    timedout: !!ret.timedout,
                    ms: Date.now() - started,
                    cost_usd: spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null,
                    // Stopped partway, the code's own result is empty: what it got done is in ret
                    // (live on 1 Dec at 14:33:01 the shaft dug beside water left an empty line).
                    output: clipKeepingChecks((ret.interrupted && !result ? ret.message : result) || '', 1500),
                });
            }
            // Code can do any action: an order's duty after it comes up when what changed names it.
            if (!ret.interrupted) result = (result || '') + (agent.orders?.dutyAfter?.('newAction', '', result) || '');
            return result;
        }
    },
    {
        name: '!stop',
        description: 'Force stop all actions and commands that are currently executing.',
        perform: async function (agent) {
            await agent.actions.stop();
            agent.clearBotLogs();
            agent.actions.cancelResume();
            agent.bot.emit('idle');
            let msg = 'Agent stopped.';
            if (agent.self_prompter.isActive())
                msg += ' Self-prompting still active.';
            return msg;
        }
    },
    {
        name: '!stfu',
        description: 'Stop all chatting and self prompting, but continue current action.',
        perform: async function (agent) {
            agent.openChat('Shutting up.');
            agent.shutUp();
            return;
        }
    },
    {
        name: '!restart',
        description: 'Restart the agent process.',
        perform: async function (agent) {
            agent.cleanKill();
        }
    },
    {
        name: '!clearChat',
        description: 'Clear the chat history.',
        perform: async function (agent) {
            agent.history.clear();
            return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
        }
    },
    {
        name: '!goToPlayer',
        description: 'Go to the given player.',
        params: {
            'player_name': {type: 'string', description: 'The name of the player to go to.'},
            'closeness': {type: 'float', description: 'How close to get to the player.', domain: [0, Infinity]}
        },
        perform: runAsAction(async (agent, player_name, closeness) => {
            await skills.goToPlayer(agent.bot, player_name, closeness);
        })
    },
    {
        name: '!followPlayer',
        description: 'Endlessly follow the given player.',
        params: {
            'player_name': {type: 'string', description: 'name of the player to follow.'},
            'follow_dist': {type: 'float', description: 'The distance to follow from.', domain: [0, Infinity]}
        },
        perform: runAsAction(async (agent, player_name, follow_dist) => {
            await skills.followPlayer(agent.bot, player_name, follow_dist);
        }, true)
    },
    {
        name: '!goToCoordinates',
        description: 'Go to the given x, y, z location.',
        params: {
            'x': {type: 'float', description: 'The x coordinate.', domain: [-Infinity, Infinity]},
            'y': {type: 'float', description: 'The y coordinate.', domain: [-64, 320]},
            'z': {type: 'float', description: 'The z coordinate.', domain: [-Infinity, Infinity]},
            'closeness': {type: 'float', description: 'How close to get to the location.', domain: [0, Infinity]}
        },
        perform: runAsAction(async (agent, x, y, z, closeness) => {
            await skills.goToCoordinates(agent.bot, x, y, z, closeness);
        })
    },
    {
        name: '!searchForBlock',
        description: 'Find and go to the nearest block of a given type in a given range.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to go to.' },
            'search_range': { type: 'float', description: 'The range to search for the block. Minimum 32.', domain: [10, 512] }
        },
        perform: runAsAction(async (agent, block_type, range) => {
            if (range < 32) {
                skills.log(agent.bot, `Minimum search range is 32.`);
                range = 32;
            }
            await skills.goToNearestBlock(agent.bot, block_type, 4, range);
        })
    },
    {
        name: '!searchForEntity',
        description: 'Find and go to the nearest entity of a given type in a given range. It goes to ones you have not worked with (led, fed, gone to) first, so it finds you another one.',
        params: {
            'type': { type: 'string', description: 'The type of entity to go to.' },
            'search_range': { type: 'float', description: 'The range to search for the entity, in blocks (4 to 512).', domain: [4, 512] }
        },
        perform: runAsAction(async (agent, entity_type, range) => {
            await skills.goToNearestEntity(agent.bot, entity_type, 4, range);
        })
    },
    {
        name: '!explore',
        description: 'Walk on foot (no digging) into places you have not seen, remembering what comes into view. Stops once it sees lookFor: a block, creature or biome name, "village" or "cave"; or use "anything". Try !whereSeen first.',
        params: {
            'lookFor': { type: 'string', description: 'What to look for, such as "lava", "village", "birch_log" or "desert", or "anything".' },
            'distance': { type: 'int', description: 'How far to walk in total, in blocks.', domain: [16, 2000] }
        },
        perform: runAsAction(async (agent, lookFor, distance) => {
            await skills.explore(agent.bot, lookFor, distance);
        }, false, 15) // 15 minute timeout
    },
    {
        name: '!moveAway',
        description: 'Move away from the current location in any direction by a given distance.',
        params: {'distance': { type: 'float', description: 'The distance to move away.', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!rememberHere',
        description: 'Save the current location with a given name.',
        params: {'name': { type: 'string', description: 'The name to remember the location as.' }},
        perform: async function (agent, name) {
            const pos = agent.bot.entity.position;
            agent.memory_bank.rememberPlace(name, pos.x, pos.y, pos.z, agent.bot.game?.dimension);
            return `Location saved as "${name}".`;
        }
    },
    {
        name: '!goToRememberedPlace',
        description: 'Go to a saved location.',
        params: {'name': { type: 'string', description: 'The name of the location to go to.' }},
        perform: runAsAction(async (agent, name) => {
            const pos = agent.memory_bank.recallPlace(name);
            if (!pos) {
            skills.log(agent.bot, `No location named "${name}" saved.`);
            return;
            }
            const elsewhere = otherDimensionText(name, pos, agent.memory_bank, agent.bot.game?.dimension);
            if (elsewhere) {
                skills.log(agent.bot, elsewhere);
                return;
            }
            await skills.goToPosition(agent.bot, pos[0], pos[1], pos[2], 1);
        })
    },
    {
        name: '!givePlayer',
        description: 'Give the specified item to the given player.',
        params: { 
            'player_name': { type: 'string', description: 'The name of the player to give the item to.' }, 
            'item_name': { type: 'ItemName', description: 'The name of the item to give.' },
            'num': { type: 'int', description: 'The number of items to give.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, player_name, item_name, num) => {
            await skills.giveToPlayer(agent.bot, item_name, player_name, num);
        })
    },
    {
        name: '!consume',
        description: 'Eat/drink the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to consume.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: 'Equip the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to equip.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: 'Put the given item in the nearest chest.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to put in the chest.' },
            'num': { type: 'int', description: 'The number of items to put in the chest.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            await skills.putInChest(agent.bot, item_name, num);
        })
    },
    {
        name: '!takeFromChest',
        description: 'Take the given items from the nearest chest.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to take.' },
            'num': { type: 'int', description: 'The number of items to take.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            await skills.takeFromChest(agent.bot, item_name, num);
        })
    },
    {
        name: '!viewChest',
        description: 'View the items/counts of the nearest chest.',
        params: { },
        perform: runAsAction(async (agent) => {
            await skills.viewChest(agent.bot);
        })
    },
    {
        name: '!discard',
        description: 'Discard the given item from the inventory.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to discard.' },
            'num': { type: 'int', description: 'The number of items to discard.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            const bot = agent.bot;
            const start_loc = bot.entity.position.clone();
            // Step away first so the items aren't picked straight back up, and not onto an earlier
            // pile (walking over items picks them up); in a tight spot drop in place.
            const piles = (bot.discard_piles || []).filter(p => (!p.dim || p.dim === bot.game?.dimension) && p.distanceTo(start_loc) < 16);
            const awayGoal = (d) => {
                const goals = [new pf.goals.GoalInvert(new pf.goals.GoalNear(start_loc.x, start_loc.y, start_loc.z, d))];
                for (const p of piles) goals.push(new pf.goals.GoalInvert(new pf.goals.GoalNear(p.x, p.y, p.z, 2)));
                return goals.length === 1 ? goals[0] : new pf.goals.GoalCompositeAll(goals);
            };
            // Walking only: stepping away used to pillar up or bridge, using up the very blocks being
            // discarded (14:58: 5 of 6 dirt went into a pillar).
            let moved = false;
            for (const d of [5, 3]) {
                await skills.walkToGoal(bot, awayGoal(d), 20000);
                if (bot.interrupt_code) return;
                if (bot.entity.position.distanceTo(start_loc) >= d - 0.5) { moved = true; break; }
            }
            const fmt = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
            if (!moved) skills.log(bot, `No room to move away from ${fmt(start_loc)}; dropping where you stand.`);
            // Throw toward open space. Thrown against a wall, items land at his feet and are picked
            // straight back up (14:52 in a cave: 11 discards in a row came back). Onto a floor at his
            // level, away from where he was working and from earlier piles (world.getOpenDirection).
            const open = world.getOpenDirection(bot, [start_loc, ...piles]);
            if (open.run >= 2) {
                const me = bot.entity.position;
                await bot.lookAt(new Vec3(me.x + open.dx * 3, me.y + 2.2, me.z + open.dz * 3));
            }
            else skills.log(bot, `There is no open space 2 blocks away on any side of you to throw them into, so they will land at your feet.`);
            const count = () => world.getInventoryCounts(bot)[item_name] || 0;
            const had = count();
            const ok = await skills.discard(bot, item_name, num);
            if (!ok) return;
            const tossed = had - count();
            // Step off where they land before the 2 s pickup delay ends: standing there picks them
            // straight back up (they came back while he stood on the drop spot).
            {
                const me = bot.entity.position;
                const land = open.run >= 2 ? me.offset(open.dx * 2, 0, open.dz * 2) : me.clone();
                await skills.walkToGoal(bot, new pf.goals.GoalInvert(new pf.goals.GoalNear(land.x, land.y, land.z, 3)), 3000);
                if (bot.interrupt_code) return;
            }
            await new Promise(r => setTimeout(r, 2500)); // dropped items can be picked up after 2 s
            // Where the items landed. Item collecting leaves them alone from now on.
            const droppedName = (e) => { try { return e.getDroppedItem?.()?.name; } catch (err) { return undefined; } };
            const drops = Object.values(bot.entities).filter(e => e.name === 'item'
                && e.position.distanceTo(bot.entity.position) < 8
                && [undefined, item_name].includes(droppedName(e)));
            if (!bot.discarded_items || bot.discarded_items.size > 1000) bot.discarded_items = new Set();
            for (const e of drops) bot.discarded_items.add(e.id);
            const me = bot.entity.position;
            const pile = drops.length ? drops.map(e => e.position).sort((p, q) => p.distanceTo(me) - q.distanceTo(me))[0] : null;
            if (pile) {
                skills.log(bot, `The dropped ${item_name} lie at ${fmt(pile)}.`);
                const mark = pile.clone();
                mark.t = Date.now(); // paths avoid it for 5 minutes
                mark.dim = bot.game?.dimension; // and only in this dimension
                bot.discard_piles = [...(bot.discard_piles || []), mark].slice(-20);
            }
            let back = count() - (had - tossed);
            if (moved && back <= 0) {
                const flat = (p, q) => Math.hypot(p.x - q.x, p.z - q.z);
                const portal = [0, 1].map(dy => bot.blockAt(start_loc.floored().offset(0, dy, 0))?.name).find(n => /^(nether_portal|end_portal|end_gateway)$/.test(n || ''));
                if (pile && flat(pile, start_loc) < 2.5)
                    skills.log(bot, `Not walking back to ${fmt(start_loc)}: the dropped items lie there, and walking onto them picks them up.`);
                else if (portal)
                    // Live on 1 Dec at 15:14:11 this walked him back into the portal he had come through,
                    // and he was in the overworld 6 s later without knowing it.
                    skills.log(bot, `Not walking back to ${fmt(start_loc)}: it is inside a ${portal}, and standing in one for 4 seconds takes you through it.`);
                else {
                    try { await skills.goToPosition(bot, start_loc.x, start_loc.y, start_loc.z, 0); } catch (err) { /* stay here */ }
                    back = count() - (had - tossed);
                }
            }
            if (back > 0) skills.log(bot, (back > tossed
                    ? `All ${tossed} ${item_name} came back into your inventory, plus ${back - tossed} more that were already on the ground.`
                    : `${back} of the ${tossed} ${item_name} came back into your inventory.`)
                + (back >= tossed ? ` Dropping does not get rid of items in this spot${open.run < 2 ? ': there is no open space around you to throw them into' : ''}.` : ''));
        })
    },
    {
        name: '!collectBlocks',
        description: 'Collect the nearest blocks of a given type.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to collect.' },
            'num': { type: 'int', description: 'The number of blocks to collect.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, type, num) => {
            await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 minute timeout
    },
    {
        name: '!craftRecipe',
        description: 'Craft the given recipe a given number of times. If it needs a crafting table and none is within 16 blocks, it puts down one from your inventory and picks it back up after, so you don\'t need to place one first.',
        params: {
            'recipe_name': { type: 'ItemName', description: 'The name of the output item to craft.' },
            'num': { type: 'int', description: 'The number of times to craft the recipe. This is NOT the number of output items, as it may craft many more items depending on the recipe.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: 'Smelt the given item the given number of times. If no furnace is within 16 blocks, it puts down one from your inventory and picks it back up after (with a pickaxe), so you don\'t need to place one first.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the input item to smelt.' },
            'num': { type: 'int', description: 'The number of times to smelt the item.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            let success = await skills.smeltItem(agent.bot, item_name, num);
            // smeltItem reloads the inventory from the server after using the furnace and says
            // whether the server confirmed it. Only an unconfirmed reload still needs the restart
            // upstream did after every successful smelt.
            if (success && agent.bot._smelt_inventory_confirmed !== true) {
                setTimeout(() => {
                    agent.cleanKill('Safely restarting to update inventory.');
                }, 500);
            }
        })
    },
    {
        name: '!enchantOptions',
        description: 'See what the nearest enchanting table offers for an item, without enchanting it: for each of the 3 options, one enchantment it gives (the item can get more), the XP level it asks for, and the lapis and levels it takes.',
        params: {
            'item_name': { type: 'ItemName', description: 'The item to enchant, e.g. diamond_sword or book.' }
        },
        perform: runAsAction(async (agent, item_name) => {
            await skills.enchantOptions(agent.bot, item_name);
        })
    },
    {
        name: '!enchant',
        description: 'Enchant an item at the nearest enchanting table with option 1, 2 or 3 (see !enchantOptions). Needs lapis_lazuli and the XP level the option asks for. Says what the item really got.',
        params: {
            'item_name': { type: 'ItemName', description: 'The item to enchant, e.g. diamond_sword or book.' },
            'option': { type: 'int', description: 'The option to take: 1, 2 or 3.', domain: [1, 3, '[]'] }
        },
        perform: runAsAction(async (agent, item_name, option) => {
            await skills.enchantItem(agent.bot, item_name, option);
        })
    },
    {
        name: '!clearFurnace',
        description: 'Take all items out of the nearest furnace.',
        params: { },
        perform: runAsAction(async (agent) => {
            await skills.clearNearestFurnace(agent.bot);
        })
    },
        {
        name: '!placeHere',
        description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
        params: {'type': { type: 'BlockOrItemName', description: 'The block type to place.' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!fillBox',
        description: 'Fill EVERY empty spot of a SOLID box with one block type, and check the result. For floors, flat layers, single blocks (same corner twice), clearing (air), trenches (air), water, tilling (farmland) and planting (wheat, carrots, potatoes or beetroots at the y above the farmland). Spots that already hold another block are left alone (to remove only certain types, such as leaves, use !clearBlocks). The result is always a solid box or flat layer. For walls use !fillWalls; for a single gap use the same corner twice. Run again to continue a job that stopped.',
        params: {
            'block': { type: 'string', description: 'Block for every spot: a block name, air, water or farmland.' },
            'x1': { type: 'int', description: 'First corner x.', domain: [-Infinity, Infinity] },
            'y1': { type: 'int', description: 'First corner y.', domain: [-64, 320] },
            'z1': { type: 'int', description: 'First corner z.', domain: [-Infinity, Infinity] },
            'x2': { type: 'int', description: 'Opposite corner x.', domain: [-Infinity, Infinity] },
            'y2': { type: 'int', description: 'Opposite corner y.', domain: [-64, 320] },
            'z2': { type: 'int', description: 'Opposite corner z.', domain: [-Infinity, Infinity] },
        },
        perform: runAsAction(async (agent, block, x1, y1, z1, x2, y2, z2) => {
            const plan = skills.planBox(x1, y1, z1, x2, y2, z2, block);
            const gap = skills.gapBelow(agent.bot, plan);
            if (gap !== 0) {
                const what = gap < 0 ? 'nothing within 8 blocks below it' : `${gap} empty level${gap === 1 ? '' : 's'} between it and the nearest blocks below`;
                skills.log(agent.bot, `Note: the lowest layer of this box (y${Math.min(y1, y2)}) has ${what}.`);
            }
            await skills.buildPlan(agent.bot, plan, 600, true);
        })
    },
    {
        name: '!clearBlocks',
        description: 'Remove only the listed block types inside a box (for example leaves, logs or dirt), leaving every other block alone, and check the result. !fillBox with air removes every block in the box.',
        params: {
            'blockTypes': { type: 'string', description: 'Block types to remove, separated by commas, for example "birch_leaves,birch_log".' },
            'x1': { type: 'int', description: 'First corner x.', domain: [-Infinity, Infinity] },
            'y1': { type: 'int', description: 'First corner y.', domain: [-64, 320] },
            'z1': { type: 'int', description: 'First corner z.', domain: [-Infinity, Infinity] },
            'x2': { type: 'int', description: 'Opposite corner x.', domain: [-Infinity, Infinity] },
            'y2': { type: 'int', description: 'Opposite corner y.', domain: [-64, 320] },
            'z2': { type: 'int', description: 'Opposite corner z.', domain: [-Infinity, Infinity] },
        },
        perform: runAsAction(async (agent, blockTypes, x1, y1, z1, x2, y2, z2) => {
            const types = String(blockTypes).split(',').map(t => t.trim().toLowerCase().replace(/^minecraft:/, '')).filter(Boolean);
            const plan = skills.planBox(x1, y1, z1, x2, y2, z2, 'air').filter(p => {
                const b = agent.bot.blockAt(Vec3(p.x, p.y, p.z));
                return b && types.includes(b.name);
            });
            if (plan.length === 0) { skills.log(agent.bot, `No ${types.join(' or ')} in that box; nothing to clear.`); return; }
            await skills.buildPlan(agent.bot, plan, 600, false);
        })
    },
    {
        name: '!fillWalls',
        description: 'Fill only the four outer sides of a box (the walls, no floor, no inside, no roof) with one block type, leaving blocks already there alone, and check the result. Use it to build or patch the walls of a house: give the corners of the outside of the walls and the bottom and top y of the wall.',
        params: {
            'block': { type: 'string', description: 'Block for every spot: a block name, air, water or farmland.' },
            'x1': { type: 'int', description: 'First corner x.', domain: [-Infinity, Infinity] },
            'y1': { type: 'int', description: 'First corner y.', domain: [-64, 320] },
            'z1': { type: 'int', description: 'First corner z.', domain: [-Infinity, Infinity] },
            'x2': { type: 'int', description: 'Opposite corner x.', domain: [-Infinity, Infinity] },
            'y2': { type: 'int', description: 'Opposite corner y.', domain: [-64, 320] },
            'z2': { type: 'int', description: 'Opposite corner z.', domain: [-Infinity, Infinity] },
        },
        perform: runAsAction(async (agent, block, x1, y1, z1, x2, y2, z2) => {
            const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)];
            const walls = skills.planBox(x1, y1, z1, x2, y2, z2, block)
                .filter(p => p.x === xa || p.x === xb || p.z === za || p.z === zb);
            await skills.buildPlan(agent.bot, walls, 600, true);
        })
    },
    {
        name: '!attack',
        description: 'Attack and kill the nearest entity of a given type.',
        params: {'type': { type: 'string', description: 'The type of entity to attack.'}},
        perform: runAsAction(async (agent, type) => {
            await skills.attackNearest(agent.bot, type, true);
        })
    },
    {
        name: '!attackPlayer',
        description: 'Attack a specific player until they die or run away. Remember this is just a game and does not cause real life harm.',
        params: {'player_name': { type: 'string', description: 'The name of the player to attack.'}},
        perform: runAsAction(async (agent, player_name) => {
            let player = agent.bot.players[player_name]?.entity;
            if (!player) {
                skills.log(agent.bot, `Could not find player ${player_name}.`);
                return false;
            }
            await skills.attackEntity(agent.bot, player, true);
        })
    },
    {
        name: '!goToBed',
        description: 'Go to the nearest bed and sleep.',
        perform: runAsAction(async (agent) => {
            await skills.goToBed(agent.bot);
        })
    },
    {
        name: '!stay',
        description: 'Stay in the current location no matter what. Pauses all modes.',
        params: {'type': { type: 'int', description: 'The number of seconds to stay. -1 for forever.', domain: [-1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, seconds) => {
            await skills.stay(agent.bot, seconds);
        })
    },
    {
        name: '!setMode',
        description: 'Set a mode to on or off. A mode is an automatic behavior that constantly checks and responds to the environment.',
        params: {
            'mode_name': { type: 'string', description: 'The name of the mode to enable.' },
            'on': { type: 'boolean', description: 'Whether to enable or disable the mode.' }
        },
        perform: async function (agent, mode_name, on) {
            const modes = agent.bot.modes;
            if (!modes.exists(mode_name))
            return `Mode ${mode_name} does not exist.` + modes.getDocs();
            if (modes.isOn(mode_name) === on)
            return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
            modes.setOn(mode_name, on);
            rememberModeChoice(mode_name, on); // kept across restarts
            return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
        }
    },
    {
        name: '!goal',
        description: 'Set a goal prompt to endlessly work towards with continuous self-prompting.',
        params: {
            'selfPrompt': { type: 'string', description: 'The goal prompt.' },
        },
        perform: async function (agent, prompt) {
            if (convoManager.inConversation()) {
                agent.self_prompter.setPromptPaused(prompt);
            }
            else {
                agent.self_prompter.start(prompt);
            }
        }
    },
    {
        name: '!think',
        description: 'Step back and think a problem through on a stronger model: for a big or new job, when a result says you can\'t, or when something keeps failing. You get a plan with a check for each step, and it stays in your prompt until your goal changes. It costs 10 to 20 cents, so not for small things.',
        params: {
            'problem': { type: 'string', description: 'What you want to work out, with what you already tried and what happened.' },
        },
        perform: async function (agent, problem) {
            if (!agent.thinker) return 'Thinking ahead is not available.';
            return await agent.thinker.stepBack(problem, { auto: false });
        }
    },
    {
        name: '!research',
        description: 'Research how something in Minecraft works, on trusted sites (the Minecraft wiki and others): mechanics, numbers, conditions, what is different in this version. The first time costs a few cents; a saved answer is free. For recipes, drops and tools use !lookup first.',
        params: {
            'question': { type: 'string', description: 'The question, in plain words.' },
        },
        perform: async function (agent, question) {
            if (!agent.research) return 'Research is not available.';
            const started = Date.now();
            const spend0 = agent.experience?.spendNow();
            const out = await agent.research.ask(question);
            if (agent.experience) {
                const spend1 = agent.experience.spendNow();
                agent.experience.record('command', {
                    label: 'research',
                    command: clip(`!research(${JSON.stringify(question)})`, 500),
                    ok: !/^Research failed|^A lookup is already running/.test(out),
                    ms: Date.now() - started,
                    cost_usd: spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null,
                    output: clip(out, 1500),
                });
            }
            return out;
        }
    },
    {
        name: '!endGoal',
        description: 'Call when you have accomplished your goal. It will stop self-prompting and the current action. ',
        perform: async function (agent) {
            // Waits for the goal to stop, so the save after this command writes it as ended. Live on
            // 30 Nov at 19:18:05 a player froze him and he ended his goal, but the save right after
            // came while the stop still waited for his !stay(-1), wrote the goal as running, and the
            // restart at 19:47 started it again by itself.
            await agent.self_prompter.stop();
            return 'Self-prompting stopped.';
        }
    },
    {
        name: '!showVillagerTrades',
        description: 'Show trades of a specified villager.',
        params: {'id': { type: 'int', description: 'The id number of the villager that you want to trade with.' }},
        perform: runAsAction(async (agent, id) => {
            await skills.showVillagerTrades(agent.bot, id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: 'Trade with a specified villager.',
        params: {
            'id': { type: 'int', description: 'The id number of the villager that you want to trade with.' },
            'index': { type: 'int', description: 'The index of the trade you want executed (1-indexed).', domain: [1, Number.MAX_SAFE_INTEGER] },
            'count': { type: 'int', description: 'How many times that trade should be executed.', domain: [1, Number.MAX_SAFE_INTEGER] },
        },
        perform: runAsAction(async (agent, id, index, count) => {
            await skills.tradeWithVillager(agent.bot, id, index, count);
        })
    },
    {
        name: '!startConversation',
        description: 'Start a conversation with a bot. (FOR OTHER BOTS ONLY)',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to send the message to.' },
            'message': { type: 'string', description: 'The message to send.' },
        },
        perform: async function (agent, player_name, message) {
            // To a player (not a bot) the words go out in chat, which is how players are talked to:
            // live on 19 Dec his plans wrote !startConversation("Backcraft_", ...) four times, and each
            // time it said "is not a bot" and nothing reached him.
            if (!convoManager.isOtherAgent(player_name)) {
                const online = !!agent.bot?.players?.[player_name];
                const text = String(message ?? '').trim();
                if (!online || !text) return player_name + ' is not a bot, cannot start conversation' + (online ? '.' : ', and no player of that name is online.');
                await agent.routeResponse(player_name, text);
                return `Said in chat (${player_name} is a player, not a bot: players read the chat, so a line in your reply reaches them too): "${text.length > 200 ? text.slice(0, 200) + '…' : text}"`;
            }
            if (convoManager.inConversation() && !convoManager.inConversation(player_name)) 
                convoManager.forceEndCurrentConversation();
            else if (convoManager.inConversation(player_name))
                agent.history.add('system', 'You are already in conversation with ' + player_name + '. Don\'t use this command to talk to them.');
            convoManager.startConversation(player_name, message);
        }
    },
    {
        name: '!endConversation',
        description: 'End the conversation with the given bot. (FOR OTHER BOTS ONLY)',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to end the conversation with.' }
        },
        perform: async function (agent, player_name) {
            if (!convoManager.inConversation(player_name))
                return `Not in conversation with ${player_name}.`;
            convoManager.endConversation(player_name);
            return `Converstaion with ${player_name} ended.`;
        }
    },
    {
        name: '!lookAtPlayer',
        description: 'Look at a player or look in the same direction as the player.',
        params: {
            'player_name': { type: 'string', description: 'Name of the target player' },
            'direction': {
                type: 'string',
                description: 'How to look ("at": look at the player, "with": look in the same direction as the player)',
            }
        },
        perform: async function(agent, player_name, direction) {
            if (direction !== 'at' && direction !== 'with') {
                return "Invalid direction. Use 'at' or 'with'.";
            }
            let result = "";
            const actionFn = async () => {
                result = await agent.vision_interpreter.lookAtPlayer(player_name, direction);
            };
            await agent.actions.runAction('action:lookAtPlayer', actionFn);
            return result;
        }
    },
    {
        name: '!lookAtPosition',
        description: 'Look at specified coordinates.',
        params: {
            'x': { type: 'int', description: 'x coordinate' },
            'y': { type: 'int', description: 'y coordinate' },
            'z': { type: 'int', description: 'z coordinate' }
        },
        perform: async function(agent, x, y, z) {
            let result = "";
            const actionFn = async () => {
                result = await agent.vision_interpreter.lookAtPosition(x, y, z);
            };
            await agent.actions.runAction('action:lookAtPosition', actionFn);
            return result;
        }
    },
    {
        name: '!lookAtArea',
        description: 'Take real pictures of an area (a build, a farm, a spot) from outside, from four sides and above, and ask a question about them, such as "does this look like a cozy house? what looks plain or unfinished?" or "is the roof even?". Pictures show what text cannot: proportions, style, colors, what looks wrong. You do not need to walk there. About half a cent per look, a few dozen looks a day.',
        params: {
            'x1': { type: 'int', description: 'First corner x.' },
            'y1': { type: 'int', description: 'First corner y.' },
            'z1': { type: 'int', description: 'First corner z.' },
            'x2': { type: 'int', description: 'Opposite corner x.' },
            'y2': { type: 'int', description: 'Opposite corner y.' },
            'z2': { type: 'int', description: 'Opposite corner z.' },
            'question': { type: 'string', description: 'What you want to know about how it looks.' },
        },
        perform: async function(agent, x1, y1, z1, x2, y2, z2, question) {
            if (!agent.vision_interpreter) return 'Vision is not ready yet.';
            let result = '';
            const started = Date.now();
            const spend0 = agent.experience?.spendNow();
            const actionFn = async () => {
                result = await agent.vision_interpreter.lookAtArea(x1, y1, z1, x2, y2, z2, question);
            };
            await agent.actions.runAction('action:lookAtArea', actionFn);
            if (agent.experience) {
                const spend1 = agent.experience.spendNow();
                agent.experience.record('command', {
                    label: 'lookAtArea',
                    command: clip(`!lookAtArea(${x1}, ${y1}, ${z1}, ${x2}, ${y2}, ${z2}, ${JSON.stringify(question)})`, 500),
                    ok: /^LOOK at/.test(result),
                    ms: Date.now() - started,
                    cost_usd: spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e5) / 1e5 : null,
                    output: clip(result, 1500),
                });
            }
            return result;
        }
    },
    {
        name: '!digDown',
        description: 'Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.',
        params: {'distance': { type: 'int', description: 'Distance to dig down', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.digDown(agent.bot, distance)
        })
    },
    {
        name: '!goToSurface',
        description: 'Go up to open ground: the nearest spot nearby where you stand under the open sky. From a cave, a hole or a shaft under a building, this is the ground outside.',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.goToSurface(agent.bot);
        })
    },
    {
        name: '!getOut',
        description: 'Get out of water, a hole, a shaft or a cave onto dry open ground nearby. Swims to the nearest dry ground (coming up for air first), digs a step out of a steep bank, or climbs out by pillaring up or digging steps.',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.getOut(agent.bot);
        })
    },
    {
        name: '!useOn',
        description: 'Use (right click) the given tool on the nearest target of the given type.',
        params: {
            'tool_name': { type: 'string', description: 'Name of the tool to use, or "hand" for no tool.' },
            'target': { type: 'string', description: 'The target as an entity type, block type, or "nothing" for no target.' }
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            await skills.useToolOn(agent.bot, tool_name, target);
        })
    },
    {
        name: '!runSkill',
        description: 'Run one of your saved skills directly, with no new code. Settings go in one string as key=value pairs separated by spaces. Example: !runSkill("placeRow", "block=oak_planks x1=-575 y1=66 z1=-748 x2=-570 y2=66 z2=-748")',
        params: {
            'skill_name': { type: 'string', description: 'The saved skill to run.' },
            'settings': { type: 'string', description: 'key=value pairs separated by spaces, or "" if the skill has no settings.' }
        },
        perform: runAsAction(async (agent, skill_name, settings_text) => {
            const learning = agent.learning;
            const s = learning.skills[skill_name];
            if (!s || skill_name.startsWith('_')) {
                skills.log(agent.bot, `No saved skill called ${skill_name}. Saved skills: ${learning.skillNames().join(', ') || 'none'}.`);
                return;
            }
            const { args, errors } = learning.parseArgs(s, settings_text);
            if (errors.length) {
                skills.log(agent.bot, `Settings problem for ${skill_name}: ${errors.join('; ')}. It takes: ${learning.skillSignature(s)}`);
                return;
            }
            try {
                await learning.callable()[skill_name](agent.bot, args);
                const ran = `Command: !runSkill(${JSON.stringify(skill_name)}, ${JSON.stringify(settings_text || '')})\n`;
                const worked = !looksFailed(agent.bot.output);
                agent.coder.noteRun(worked, 'skill ' + skill_name, ran + agent.bot.output);
                learning.noteSkillRun?.(skill_name, worked, agent.bot.output); // for the skill check before its next run
                agent.coder.last_action = { type: 'skill', name: skill_name, time: Date.now() };
            } catch (e) {
                agent.coder.noteRun(false, 'skill ' + skill_name, `Command: !runSkill(${JSON.stringify(skill_name)}, ${JSON.stringify(settings_text || '')})\n` + agent.bot.output + '\n' + e);
                learning.noteSkillRun?.(skill_name, false, agent.bot.output + '\n' + e);
                throw e;
            }
        })
    },
    {
        name: '!saveSkill',
        description: 'Save the code from your last !newAction that worked as a reusable skill, so next time you can use !runSkill instead of writing code. Only use it after checking the output shows the job was really done.',
        params: {
            'skill_name': { type: 'string', description: 'camelCase name, e.g. buildWallRow.' },
            'description': { type: 'string', description: 'What it does and when to use it, in one sentence.' }
        },
        perform: async function (agent, skill_name, description) {
            const last = agent.coder.last_success;
            if (!last || Date.now() - last.time > 30 * 60 * 1000)
                return 'There is no code that worked in the last 30 minutes to save. Use !newAction first.';
            if (agent.learning.skills[skill_name] && !agent.learning.skills[skill_name].starter
                && agent.learning.skills[skill_name].uses > agent.learning.skills[skill_name].fails)
                return `A working skill called ${skill_name} already exists. Pick another name, or !deleteSkill it first if the new one is better.`;
            const r = await agent.learning.generalizeAndSave(last, skill_name, description);
            if (r.error) return `Could not save the skill: ${r.error}`;
            const s = agent.learning.skills[skill_name];
            return `Saved skill ${agent.learning.skillSignature(s)}. Next time use !runSkill("${skill_name}", "...") or call learned.${skill_name}(bot, {...}) in code.`;
        }
    },
    {
        name: '!deleteSkill',
        description: 'Delete a saved skill that does not work or is no longer useful.',
        params: { 'skill_name': { type: 'string', description: 'The saved skill to delete.' } },
        perform: function (agent, skill_name) {
            return agent.learning.deleteSkill(skill_name) ? `Deleted skill ${skill_name}.` : `No saved skill called ${skill_name}.`;
        }
    },
    {
        name: '!saveLesson',
        description: 'Write down a lesson after something failed and a retry fixed it (what went wrong and what worked instead), or after a friend praised how a job went (the method that worked). Short and specific. Only works within 15 minutes of such a retry or praise, so lessons are proven, not guesses.',
        params: { 'lesson': { type: 'string', description: 'The lesson, under 200 characters.' } },
        perform: function (agent, lesson) {
            const retry = agent.coder.retryProven();
            const praise = !retry && agent.learning.praisedRecently?.();
            if (!retry && !praise)
                return 'Not saved: a lesson needs proof from the last 15 minutes: a retry that worked, or a friend praising how it went. If you are not sure it is true, test it first.';
            const err = agent.learning.addLesson(lesson);
            if (err) return err;
            if (retry) agent.coder.recent_runs = [];
            else agent.learning.last_praise = null; // one lesson for each praise
            const cut = agent.learning.last_cut;
            return cut ? `Lesson saved, cut to whole sentences under 200 characters: "${cut.kept}"` : 'Lesson saved.';
        }
    },
    {
        name: '!protectArea',
        description: 'Protect a box around one of your builds so !collectBlocks never mines blocks there. Cover the whole build, foundation to roof, plus paths and docks.',
        params: {
            'name': { type: 'string', description: 'Short name, e.g. cottage.' },
            'x1': { type: 'int', description: 'first corner x', domain: [-30000000, 30000000] },
            'y1': { type: 'int', description: 'first corner y', domain: [-64, 320] },
            'z1': { type: 'int', description: 'first corner z', domain: [-30000000, 30000000] },
            'x2': { type: 'int', description: 'opposite corner x', domain: [-30000000, 30000000] },
            'y2': { type: 'int', description: 'opposite corner y', domain: [-64, 320] },
            'z2': { type: 'int', description: 'opposite corner z', domain: [-30000000, 30000000] }
        },
        perform: function (agent, name, x1, y1, z1, x2, y2, z2) {
            const err = agent.learning.protectArea(name, x1, y1, z1, x2, y2, z2);
            return err || `Protected ${name}. !collectBlocks will not mine there.`;
        }
    },
    {
        name: '!unprotectArea',
        description: 'Remove a protected area, e.g. when a build is torn down on purpose.',
        params: { 'name': { type: 'string', description: 'The protected area name.' } },
        perform: function (agent, name) {
            return agent.learning.unprotectArea(name) ? `${name} is no longer protected.` : `No protected area called ${name}.`;
        }
    },
    {
        name: '!forgetLesson',
        description: 'Delete a lesson that turned out to be wrong. Use its number from your lessons list.',
        params: { 'number': { type: 'int', description: 'The lesson number.', domain: [1, 1000] } },
        perform: function (agent, number) {
            return agent.learning.forgetLesson(number) ? `Forgot lesson ${number}.` : `There is no lesson ${number}.`;
        }
    },
    {
        name: '!reflect',
        description: 'Think back over your recent play now: learn lessons from failures, drop wrong lessons, spot failing skills. It also happens on its own every so often.',
        params: {},
        perform: async function (agent) {
            const r = await agent.reflection.reflect('asked');
            if (r.skipped) return `Did not reflect: ${r.skipped}.`;
            return `Reflected. ${r.summary} New lessons: ${r.added.length}, dropped: ${r.forgot.length}, skills hidden: ${r.hidden.length}.`
                + (r.practice?.length ? ` Worth practising: ${r.practice.join('; ')}.` : '');
        }
    },
];
