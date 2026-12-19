import * as skills from './library/skills.js';
import * as world from './library/world.js';
import * as ledger from './library/ledger.js';
import * as mc from '../utils/mcdata.js';
import settings from './settings.js'
import convoManager from './conversation.js';
import { clipKeepingChecks } from './experience.js';
import { looksFailed } from './learning.js';
import { readFileSync, writeFileSync } from 'fs';

function inWater(bot) {
    const p = bot.entity.position.floored();
    return bot.entity.isInWater || world.isWet(bot.blockAt(p)) || world.isWet(bot.blockAt(p.offset(0, 1, 0)));
}
function belowGround(bot) {
    // How far your feet are below the open ground around you; 0 or less on open ground.
    const g = world.getGroundInfo(bot);
    return g.low === 0 ? g.depth : 0; // a slope or a dip with a low side is not a pit
}

async function say(agent, message) {
    agent.bot.modes.behavior_log += message + '\n';
    if (agent.shut_up || !settings.narrate_behavior) return;
    agent.openChat(message);
}

// a mode is a function that is called every tick to respond immediately to the world
// it has the following fields:
// on: whether 'update' is called every tick
// active: whether an action has been triggered by the mode and hasn't yet finished
// paused: whether the mode is paused by another action that overrides the behavior (eg followplayer implements its own self defense)
// update: the function that is called every tick (if on is true)
// when a mode is active, it will trigger an action to be performed but won't wait for it to return output

// the order of this list matters! first modes will be prioritized
// while update functions are async, they should *not* be awaited longer than ~100ms as it will block the update loop
// to perform longer actions, use the execute function which won't block the update loop
const modes_list = [
    {
        name: 'self_preservation',
        description: 'Respond to drowning, burning, and damage at low health. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        fall_blocks: ['sand', 'gravel', 'concrete_powder'], // includes matching substrings like 'sandstone' and 'red_sand'
        update: async function (agent) {
            const bot = agent.bot;
            let block = bot.blockAt(bot.entity.position);
            let blockAbove = bot.blockAt(bot.entity.position.offset(0, 1, 0));
            if (!block) block = {name: 'air'}; // hacky fix when blocks are not loaded
            if (!blockAbove) blockAbove = {name: 'air'};
            const underwater = blockAbove.name !== 'lava' && world.isWet(blockAbove.position ? blockAbove : null);
            // Walks plan his air under water (down to about 7 of 20): this steps in at 5 (about 4 s left).
            // Not while getOut runs: it comes up for air first and watches his air on the way, and
            // stopping it to start it again cost the seconds he had (a roofed pocket in the test world).
            const lowAir = bot.oxygenLevel != null && bot.oxygenLevel < 6;
            if (underwater && lowAir && !bot.escaping) {
                // Running out of air: come up and get out of the water, whatever the job.
                say(agent, 'I need air!');
                execute(this, agent, async () => {
                    await skills.getOut(bot, 15000);
                });
            }
            else if (underwater) {
                // does not call execute so does not interrupt other actions
                if (!bot.pathfinder.goal) {
                    bot.setControlState('jump', true);
                }
            }
            else if (this.fall_blocks.some(name => blockAbove.name.includes(name))) {
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 2);
                });
            }
            else if (block.name === 'lava' || block.name === 'fire' ||
                blockAbove.name === 'lava' || blockAbove.name === 'fire') {
                say(agent, 'I\'m on fire!');
                // if you have a water bucket, use it
                let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                if (waterBucket) {
                    execute(this, agent, async () => {
                        let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                        if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                    });
                }
                else {
                    execute(this, agent, async () => {
                        let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                        if (waterBucket) {
                            let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                            if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                            return;
                        }
                        let nearestWater = world.getNearestBlock(bot, 'water', 20);
                        if (nearestWater) {
                            const pos = nearestWater.position;
                            let success = await skills.goToPosition(bot, pos.x, pos.y, pos.z, 0.2);
                            if (success) say(agent, 'Found some water, ahhhh that\'s better!');
                            return;
                        }
                        await skills.moveAway(bot, 5);
                    });
                }
            }
            else if (Date.now() - bot.lastDamageTime < 3000 && (bot.health < 5 || bot.lastDamageTaken >= bot.health)) {
                say(agent, 'I\'m dying!');
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 20);
                });
            }
            else if (agent.isIdle()) {
                bot.clearControlStates(); // clear jump if not in danger or doing anything else
            }
        }
    },
    {
        name: 'unstuck',
        description: 'Attempt to get unstuck when in the same place for a while. Interrupts some actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        prev_location: null,
        distance: 2,
        stuck_time: 0,
        last_time: Date.now(),
        max_stuck_time: 20,
        prev_progress: 0,
        dig_bot: null,
        dug: new Set(), // blocks dug since he last got somewhere, by position
        dig_count: 0,
        prev_dig_count: 0,
        update: async function (agent) {
            if (agent.isIdle()) { 
                this.prev_location = null;
                this.stuck_time = 0;
                return; // don't get stuck when idle
            }
            const bot = agent.bot;
            if (this.dig_bot !== bot) {
                this.dig_bot = bot;
                bot.on('diggingCompleted', (block) => {
                    // A block he has not dug before here: a block dug again and again is a loop, not progress.
                    const key = block?.position?.toString();
                    if (key && !this.dug.has(key)) {
                        this.dug.add(key);
                        this.dig_count++;
                    }
                });
            }
            const pos = bot.entity.position;
            // Stuck means trying to get somewhere and not getting there. Mining or chopping from one spot,
            // crafting, smelting or waiting is not (this used to cut off such jobs after about 20 s).
            const goal = bot.pathfinder?.goal;
            const c = bot.controlState;
            const walking = (goal && !goal.isEnd(pos.floored())) || c.forward || c.back || c.left || c.right;
            const moved = !this.prev_location || this.prev_location.distanceTo(pos) >= this.distance;
            // Blocks dug or placed on the way, and other work done, are progress too (ledger.markProgress).
            const progressed = (bot.progress_tick || 0) !== this.prev_progress || this.dig_count !== this.prev_dig_count;
            this.prev_progress = bot.progress_tick || 0;
            this.prev_dig_count = this.dig_count;
            // getOut is an escape with its own time limit: stopping it to start it again helped nothing
            // (live 30 Nov 20:05-20:07 and 1 Dec 14:34-14:37, getOut was cut off this way 6 times).
            if (walking && !moved && !progressed && !bot.escaping) {
                this.stuck_time += (Date.now() - this.last_time) / 1000;
            }
            else {
                if (moved) this.dug.clear();
                this.prev_location = pos.clone();
                this.stuck_time = 0;
            }
            const max_stuck_time = bot.targetDigBlock?.name === 'obsidian' ? this.max_stuck_time * 2 : this.max_stuck_time;
            // Where an unstuck try already failed to move him, another one only cuts off his own way
            // out: live on 1 Dec 16:53-17:30 in a sealed nether pocket it fired again and again (41
            // interrupts that day), moved him 0.3 blocks each time and stopped every walk and block he
            // placed to get out. There, for 5 minutes, his action runs on and its own result says it
            // could not get through.
            const failed_here = this.failed_at && Date.now() - this.failed_at.time < 5 * 60 * 1000
                && this.failed_at.pos.distanceTo(pos) < 4;
            if (this.stuck_time > max_stuck_time && failed_here) {
                this.stuck_time = 0;
            }
            else if (this.stuck_time > max_stuck_time) {
                say(agent, 'I\'m stuck!');
                this.stuck_time = 0;
                execute(this, agent, async () => {
                    const crashTimeout = setTimeout(() => { agent.cleanKill("Got stuck and couldn't get unstuck") }, 35000);
                    const from = bot.entity.position.clone();
                    if (inWater(bot)) {
                        // Stuck in water: swim to dry ground, or dig a step out of the bank. Dry ground can be
                        // 30 or more blocks off in a lake: 15 s was too short for that swim.
                        await skills.getOut(bot, 25000);
                    } else {
                        await skills.moveAway(bot, 5, 8000);
                        // Could not move away and below the ground around: a pit or a shaft, so climb out.
                        if (!bot.interrupt_code && bot.entity.position.distanceTo(from) < 2 && belowGround(bot) >= 2)
                            await skills.getOut(bot, 10000);
                    }
                    clearTimeout(crashTimeout);
                    const freed = bot.entity.position.distanceTo(from) >= 2;
                    this.failed_at = freed ? null : { pos: from, time: Date.now() };
                    say(agent, freed ? 'I\'m free.' : 'Still stuck: I can\'t walk out of here.');
                });
            }
            this.last_time = Date.now();
        },
        unpause: function () {
            this.prev_location = null;
            this.stuck_time = 0;
        }
    },
    {
        name: 'cowardice',
        description: 'Run away from enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            const enemy = world.getNearestEntityWhere(agent.bot, entity => mc.isHostile(entity), 16);
            if (enemy && await world.isClearPath(agent.bot, enemy)) {
                say(agent, `Aaa! A ${enemy.name.replace("_", " ")}!`);
                execute(this, agent, async () => {
                    await skills.avoidEnemies(agent.bot, 24);
                });
            }
        }
    },
    {
        name: 'self_defense',
        description: 'Attack nearby enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            const enemy = world.getNearestEntityWhere(agent.bot, entity => mc.isHostile(entity), 8);
            if (enemy && await world.isClearPath(agent.bot, enemy)) {
                say(agent, `Fighting ${enemy.name}!`);
                execute(this, agent, async () => {
                    await skills.defendSelf(agent.bot, 8);
                });
            }
        }
    },
    {
        name: 'hunting',
        description: 'Hunt nearby animals when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        update: async function (agent) {
            const huntable = world.getNearestEntityWhere(agent.bot, entity => mc.isHuntable(entity), 8);
            if (huntable && await world.isClearPath(agent.bot, huntable)) {
                execute(this, agent, async () => {
                    say(agent, `Hunting ${huntable.name}!`);
                    await skills.attackEntity(agent.bot, huntable);
                });
            }
        }
    },
    {
        name: 'item_collecting',
        description: 'Collect nearby items when idle. It leaves alone the piles you dropped on purpose (for 20 minutes).',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,

        wait: 2, // number of seconds to wait after noticing an item to pick it up
        prev_item: null,
        noticed_at: -1,
        update: async function (agent) {
            let item = world.getNearestEntityWhere(agent.bot, entity => entity.name === 'item' && !ledger.isPileItem(agent.bot, entity), 8);
            let empty_inv_slots = agent.bot.inventory.emptySlotCount();
            if (item && item !== this.prev_item && await world.isClearPath(agent.bot, item) && empty_inv_slots > 1) {
                if (this.noticed_at === -1) {
                    this.noticed_at = Date.now();
                }
                if (Date.now() - this.noticed_at > this.wait * 1000) {
                    say(agent, `Picking up item!`);
                    this.prev_item = item;
                    execute(this, agent, async () => {
                        await skills.pickupNearbyItems(agent.bot);
                    });
                    this.noticed_at = -1;
                }
            }
            else {
                this.noticed_at = -1;
            }
        }
    },
    {
        name: 'torch_placing',
        description: 'Place torches when idle and there are no torches nearby.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        cooldown: 5,
        last_place: Date.now(),
        update: function (agent) {
            if (world.shouldPlaceTorch(agent.bot)) {
                if (Date.now() - this.last_place < this.cooldown * 1000) return;
                execute(this, agent, async () => {
                    const pos = agent.bot.entity.position;
                    await skills.placeBlock(agent.bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
                });
                this.last_place = Date.now();
            }
        }
    },
    {
        name: 'elbow_room',
        description: 'Move away from nearby players when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        distance: 0.5,
        update: async function (agent) {
            const player = world.getNearestEntityWhere(agent.bot, entity => entity.type === 'player', this.distance);
            if (player) {
                execute(this, agent, async () => {
                    // wait a random amount of time to avoid identical movements with other bots
                    const wait_time = Math.random() * 1000;
                    await new Promise(resolve => setTimeout(resolve, wait_time));
                    if (player.position.distanceTo(agent.bot.entity.position) < this.distance) {
                        await skills.moveAwayFromEntity(agent.bot, player, this.distance);
                    }
                });
            }
        }
    },
    {
        name: 'idle_staring',
        description: 'Animation to look around at entities when idle.',
        interrupts: [],
        on: true,
        active: false,

        staring: false,
        last_entity: null,
        next_change: 0,
        update: function (agent) {
            const entity = agent.bot.nearestEntity();
            let entity_in_view = entity && entity.position.distanceTo(agent.bot.entity.position) < 10 && entity.name !== 'enderman';
            if (entity_in_view && entity !== this.last_entity) {
                this.staring = true;
                this.last_entity = entity;
                this.next_change = Date.now() + Math.random() * 1000 + 4000;
            }
            if (entity_in_view && this.staring) {
                let isbaby = entity.type !== 'player' && entity.metadata[16];
                let height = isbaby ? entity.height/2 : entity.height;
                agent.bot.lookAt(entity.position.offset(0, height, 0));
            }
            if (!entity_in_view)
                this.last_entity = null;
            if (Date.now() > this.next_change) {
                // look in random direction
                this.staring = Math.random() < 0.3;
                if (!this.staring) {
                    const yaw = Math.random() * Math.PI * 2;
                    const pitch = (Math.random() * Math.PI/2) - Math.PI/4;
                    agent.bot.look(yaw, pitch, false);
                }
                this.next_change = Date.now() + Math.random() * 10000 + 2000;
            }
        }
    },
    {
        name: 'cheat',
        description: 'Use cheats to instantly place blocks and teleport.',
        interrupts: [],
        on: false,
        active: false,
        update: function (agent) { /* do nothing */ }
    }
];

// What a mode did, for the behavior log (it reaches the AI with the next message). Modes move him,
// fight and pick things up without being asked: at 14:39 unstuck took him 5 blocks back down his
// shaft, and with only "I'm stuck! I'm free." to go on he took that for progress upward.
export function modeReport(bot, start) {
    const fmt = p => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
    let text = (bot.output || '').replace(/\s*\n\s*/g, ' ').trim();
    if (text.length > 250) text = text.slice(0, 250) + '...';
    const changes = (ledger.changesText(bot) + ledger.inventoryText(bot)).replace(/\s*\n\s*/g, ' ').trim();
    if (changes) text += (text ? ' ' : '') + changes;
    const end = bot.entity.position;
    if (start && start.distanceTo(end) >= 1) {
        const dy = Math.floor(end.y) - Math.floor(start.y);
        const updown = dy <= -2 ? `, ${-dy} blocks lower` : dy >= 2 ? `, ${dy} blocks higher` : '';
        if (text.includes(fmt(end))) { if (updown) text += ` That is${updown.slice(1)} than before.`; }
        else text += ` You went from ${fmt(start)} to ${fmt(end)}${updown}.`;
    }
    return text;
}

// What a mode did goes in his experience log, like a command he ran: live on 1 Dec at 14:33:03 the
// self_preservation mode pulled him up for air (5 of 20) out of the shaft he had dug beside water,
// and again at 14:36:45 (air 0), but neither was in his log, so the replay of the lesson "don't open
// a shaft next to a water pocket" found "no shaft being dug and no flood" and left it out.
export function modeRecord(mode, stopped, code_return, ms) {
    const output = String(code_return?.message || '').replace(/^Action output:\s*/, '').trim();
    if (!output && !stopped) return null; // it did nothing worth a line
    return {
        mode,
        stopped: stopped || null,
        ok: !code_return?.interrupted && !looksFailed(output),
        interrupted: !!code_return?.interrupted,
        stopped_by: code_return?.interrupted ? code_return.stopped_by || null : null,
        ms,
        output: clipKeepingChecks(output, 1500),
    };
}

async function execute(mode, agent, func, timeout=-1) {
    if (agent.self_prompter.isActive())
        agent.self_prompter.stopLoop(`the ${mode.name} mode took over`);
    let interrupted_action = agent.actions.currentActionLabel;
    mode.active = true;
    const start = agent.bot.entity.position.clone();
    const t0 = Date.now();
    let report = '';
    let code_return = await agent.actions.runAction(`mode:${mode.name}`, async () => {
        try {
            await func();
        } finally {
            try { report = modeReport(agent.bot, start); } // before the action's logs are cleared
            catch (err) { console.log('mode report failed:', err.message); }
        }
    }, { timeout });
    mode.active = false;
    console.log(`Mode ${mode.name} finished executing, code_return: ${code_return.message}`);
    if (report) agent.bot.modes.behavior_log += `[${mode.name} mode] ${report}\n`;
    try {
        const line = modeRecord(mode.name, interrupted_action, code_return, Date.now() - t0);
        if (line) agent.experience?.record?.('mode', line);
    } catch (err) { console.log('mode record failed:', err.message); }

    let should_reprompt = 
        interrupted_action && // it interrupted a previous action
        !agent.actions.resume_func && // there is no resume function
        !agent.self_prompter.isActive() && // self prompting is not on
        !code_return.interrupted; // this mode action was not interrupted by something else

    if (should_reprompt) {
        // auto prompt to respond to the interruption
        let role = convoManager.inConversation() ? agent.last_sender : 'system';
        let logs = agent.bot.modes.flushBehaviorLog();
        agent.handleMessage(role, `(AUTO MESSAGE)Your previous action '${interrupted_action}' was interrupted by ${mode.name}.
        Your behavior log: ${logs}\nRespond accordingly.`);
    }
}

let _agent = null;
const modes_map = {};
for (let mode of modes_list) {
    modes_map[mode.name] = mode;
}

class ModeController {
    /*
    SECURITY WARNING:
    ModesController must be reference isolated. Do not store references to external objects like `agent`.
    This object is accessible by LLM generated code, so any stored references are also accessible.
    This can be used to expose sensitive information by malicious prompters.
    */
    constructor() {
        this.behavior_log = '';
    }

    exists(mode_name) {
        return modes_map[mode_name] != null;
    }

    setOn(mode_name, on) {
        modes_map[mode_name].on = on;
    }

    isOn(mode_name) {
        return modes_map[mode_name].on;
    }

    pause(mode_name) {
        modes_map[mode_name].paused = true;
    }

    unpause(mode_name) {
        const mode = modes_map[mode_name];
        //if  unpause func is defined and mode is currently paused
        if (mode.unpause && mode.paused) {
            mode.unpause();
        }
        mode.paused = false;
    }

    unPauseAll() {
        for (let mode of modes_list) {
            if (mode.paused) console.log(`Unpausing mode ${mode.name}`);
            this.unpause(mode.name);
        }
    }

    getMiniDocs() { // no descriptions
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on})`;
        }
        return res;
    }

    getDocs() {
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on}): ${mode.description}`;
        }
        return res;
    }

    async update() {
        if (_agent.isIdle()) {
            this.unPauseAll();
        }
        for (let mode of modes_list) {
            let interruptible = mode.interrupts.some(i => i === 'all') || mode.interrupts.some(i => i === _agent.actions.currentActionLabel);
            if (mode.on && !mode.paused && !mode.active && (_agent.isIdle() || interruptible)) {
                await mode.update(_agent);
            }
            if (mode.active) break;
        }
    }

    flushBehaviorLog() {
        const log = this.behavior_log;
        this.behavior_log = '';
        return log;
    }

    getJson() {
        let res = {};
        for (let mode of modes_list) {
            res[mode.name] = mode.on;
        }
        return res;
    }

    loadJson(json) {
        for (let mode of modes_list) {
            if (json[mode.name] != undefined) {
                mode.on = json[mode.name];
            }
        }
    }
}

// Modes the AI switched on or off itself are kept across restarts: after the 15:09 restart item
// collecting was back on while his memory said "Item pickup off".
function modeChoicesPath() { return `./bots/${_agent.name}/mode_choices.json`; }
function loadModeChoices() {
    try { return JSON.parse(readFileSync(modeChoicesPath(), 'utf8')); } catch (err) { return {}; }
}
export function rememberModeChoice(mode_name, on) {
    try {
        const choices = loadModeChoices();
        choices[mode_name] = on;
        writeFileSync(modeChoicesPath(), JSON.stringify(choices, null, 2));
    } catch (err) {
        console.log('could not save the mode choice:', err.message);
    }
}

export function initModes(agent) {
    _agent = agent;
    // the mode controller is added to the bot object so it is accessible from anywhere the bot is used
    agent.bot.modes = new ModeController();
    if (agent.task) {
        agent.bot.restrict_to_inventory = agent.task.restrict_to_inventory;
    }
    let modes_json = agent.prompter.getInitModes();
    if (modes_json) {
        agent.bot.modes.loadJson(modes_json);
    }
    const chosen = loadModeChoices();
    if (Object.keys(chosen).length) {
        agent.bot.modes.loadJson(chosen);
        console.log('Modes set by the AI earlier:', JSON.stringify(chosen));
    }
}
