import { History } from './history.js';
import { Coder } from './coder.js';
import { Learning } from './learning.js';
import { Experience, clip } from './experience.js';
import { Reflection } from './reflection.js';
import { Practice } from './practice.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands, actionNames, parseCommandMessage, commandChain } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import * as ledger from './library/ledger.js';
import * as sightings from './library/sightings.js';
import * as creatures from './library/creatures.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { WayBack } from './way_back.js';
import { discardNote } from './discard_check.js';
import { SelfPrompter } from './self_prompter.js';
import { PlanRunner } from './plan_runner.js';
import * as world from './library/world.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
import { setupServerAuth } from './server_auth.js';
import { cleanChat, safeChatLines, isNoReply } from './chat_safety.js';
import { noteNewCommands } from './new_commands.js';
import { Research } from './research.js';
import { Thinker } from './think.js';
import { StandingOrders } from './standing_orders.js';
import { CodeUpdates } from './code_updates.js';
import { emptyReplyRetry, stuckLine, stfuNote } from './empty_reply.js';

// Commands whose output only confirms they ran. After one, the AI tends to answer the player's
// message again ("Sure, I'll stop. !stop" -> "Agent stopped." -> a second answer), so when it
// already said something in that turn it is told not to repeat it.
const ACK_COMMANDS = new Set(['!stop', '!setMode', '!rememberHere', '!saveLesson', '!forgetLesson',
    '!saveSkill', '!deleteSkill', '!endGoal', '!protectArea', '!unprotectArea']);
// How long a message held by a lesson check waits for its SAME (see handleMessage).
const HELD_REPLY_MS = 3 * 60 * 1000;
const NO_REPEAT_NOTE = " You already answered in chat, so don't say it again: give your next command now if you planned one, otherwise reply with just a tab.";

// A command's result that the world check found failed (see ledger.summary).
export function failedResult(text) {
    return /RESULT CHECK[^\n]*\b[1-9]\d* FAILED\b|\nGOAL CHECK FAIL\b/.test(String(text || ''));
}

// A chain step whose result says it failed or didn't run: the steps after it are not run, since
// they were planned on it working.
export function chainStopped(text) {
    const t = String(text ?? '');
    // "Not run: ..." is a command refused before it ran (it failed the same way again and again, say):
    // what was planned on it doesn't run either.
    return failedResult(t) || /NOT fully done|!!Code threw exception|does not exist|was given \d+ args|did not run|was stopped partway|Action failed|Error:|(?:^|\n)\s*Not run: /i.test(t);
}

// An action's result that says it found nothing to work with or on, though no RESULT CHECK failed:
// later steps planned on it working don't run. Live on 19 Dec at 10:24 a plan step's putInChest of
// items no longer held said "You do not have any ..." and the chain went on as if it worked. Only for
// actions: a look-up that finds nothing is a fine result.
// A result whose world check confirmed every action did not fail, whatever its notes say: live on 19
// Dec at 12:46:45 "There is no open space 2 blocks away on any side of you to throw them into, so they
// will land at your feet. Discarded 80 netherrack. ... RESULT CHECK ...: 1 action: 1 confirmed." stopped
// the plan as "a command failed".
export function softFailed(text) {
    const t = String(text ?? '');
    const check = /RESULT CHECK \(read from the world[^\n]*?: (\d+) actions?: (\d+) confirmed(?:, (\d+) already done)?\.(?!\S)/.exec(t);
    if (check && Number(check[2]) + Number(check[3] || 0) === Number(check[1]) && !/GOAL CHECK FAIL|The job is NOT fully done/.test(t)) return false;
    return /\b(You do not have any|You don't have any|Could not find|Couldn't find|There is no|No \w+ (?:nearby|found|to collect))\b/i.test(t);
}

function chainSkipNote(rest, why) {
    if (!rest.length) return '';
    return `CHAIN STOPPED: ${why}, so the rest of your chain did not run: ${rest.map(c => c.text).join(' ')}. Nothing of it was done. Read the result above and plan again.`;
}

export class Agent {
    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.learning = new Learning(this);
        this.experience = new Experience(this);
        this.reflection = new Reflection(this);
        this.research = new Research(this);
        this.thinker = new Thinker(this);
        this.plan_runner = new PlanRunner(this); // runs a plan's checked steps with no model call (plan_runner.js)
        this.findBlock = (bot, name, r) => { try { return world.getNearestBlock(bot, name, r); } catch { return null; } };
        this.orders = new StandingOrders(this); // what friends told him to always or never do, kept across restarts
        this.updates = new CodeUpdates(this); // when the code behind his tools changed, so old "X fails" notes get re-checked
        // What changed in his tools since he last played (tool_changes.json): on the TOOLS UPDATED line
        // for his look-back, and told to him once his history is loaded.
        this.tool_changes = this.updates.takeNewChanges();
        if (this.updates.changed || this.tool_changes.length)
            this.experience.record('tools_updated', { build: this.updates.build, previous: this.updates.data.previous?.at(-1)?.hash || null,
                ...(this.tool_changes.length ? { changes: this.tool_changes } : {}) });
        this.practice = new Practice(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.way_back = new WayBack(this); // the portals he goes through, saved as places
        this.self_prompter = new SelfPrompter(this);
        convoManager.initAgent(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);
        // Commands added in an update are named to him once, and for 2 days in his prompt.
        await noteNewCommands(this).catch(err => console.warn('[commands]', err.message));
        // The first start with standing orders: orders friends gave before are only in his saved
        // log, so they go through the order check once, in the background (standing_orders.js).
        this.orders?.setCommands(actionNames()); // what an order's FOR line names
        this.orders?.backfillOnce({ skip: name => convoManager.isOtherAgent(name) });
        // Orders kept under older rules of what counts as one are checked again, once (standing_orders.js).
        this.orders?.reviewOnce();
        // The tool names his notes are read for (code_updates.js).
        await this.updates?.loadToolNames().catch(err => console.warn('[updates]', err.message));
        if (this.tool_changes?.length) this.history.add('system', this.updates.changesNote(this.tool_changes));

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        // Every chat line the bot sends goes through the same filter, including lines from
        // AI-written code (code-writing mode), so nothing the AI writes can run as a server
        // command. mineflayer only adds bot.chat when its plugins load ('inject_allowed'), so it
        // is wrapped then. Only the login code and the skin command use the unfiltered sender.
        this.bot.once('inject_allowed', () => {
            const sendRaw = this.bot.chat;
            this.sendCommand = (command) => sendRaw(command);
            this.bot.chat = (message) => { for (const line of safeChatLines(message)) sendRaw(line); };
        });
        setupServerAuth(this.bot, (command) => this.sendCommand(command)); // automatic /login for servers with a login plugin (AuthMe)
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);
        sightings.init(this.bot, this.name); // the memory of places: what loaded around him
        creatures.init(this.bot, this.name); // the creatures he worked with, known again after a restart

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            // Only when the profile sets one: AuthMe kicks a player who sends any command other
            // than /login, /register and the like in the first second after joining (its
            // quick-command protection), and without Fabric Tailor "/skin clear" does nothing.
            if (this.prompter.profile.skin)
                this.sendCommand(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
                this.reflection.start();
                this.practice.start();
              
                if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            // Accounts to never listen to, from the profile: the test course's coach and test bot
            // talk in public chat, and their "!stop" must not stop the real Yosi.
            const ignored = this.prompter?.profile?.ignore_players;
            if (Array.isArray(ignored) && ignored.some(n => String(n).toLowerCase() === String(username).toLowerCase())) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    this.handleMessage(username, translation);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', respondFunc);
        
        this.bot.on('chat', (username, message) => {
            if (serverProxy.getNumOtherAgents() > 0) return;
            // only respond to open chat messages when there are no other agents
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        // On a server with a login plugin (AuthMe), wait until the bot has logged in before it
        // greets anyone or picks up a saved goal: until then the plugin cancels the bot's
        // commands, including the private messages it answers with.
        if (this.bot.waitForServerLogin) {
            const logged_in = await this.bot.waitForServerLogin(20000);
            if (!logged_in) console.warn('[auth] The server has not confirmed a login after 20 s; carrying on.');
        }

        // The hi goes out before a saved goal takes its first turn: run at the same time, the two
        // replies raced and one was thrown away and asked again (live on 19 Dec at 10:45:41 and
        // 10:54:28 after restarts, each a paid reply for nothing, and two near-identical greetings).
        const greet_first = !!(save_data?.self_prompt && init_message && !save_data?.last_sender);
        if (save_data?.self_prompt) {
            if (greet_first) await this.handleMessage('system', init_message, 2);
            else if (init_message) {
                this.history.add('system', init_message);
            }
            // The friends' words for the goal come back with it (SelfPrompter.origins).
            if (Array.isArray(save_data.self_prompt_origins)) this.self_prompter.origins = save_data.self_prompt_origins.slice(-3);
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (greet_first) { /* greeted above */ }
        else if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    // pathfinder.stop() above lets a walk end at the next step of its path. That step can be
    // missed for good (swimming, or waiting to dig or place), and the walk never ends. Dropping
    // the goal ends it at once.
    forceStopMoving() {
        try { this.bot.pathfinder.setGoal(null); } catch (err) { /* not moving */ }
        try { this.bot.clearControlStates(); } catch (err) { /* not in the game */ }
    }

    clearBotLogs() {
        this.bot.output = '';
        ledger.reset(this.bot); // result ledger and the world-changes watch
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    // A player's line, as the lesson checks (urgentMoment), the repeat check (a player speaking may
    // have changed something, see Learning's repeatBlock) and the turn notes (a friend's newer words
    // win over the goal and plan) read it.
    notePlayerMessage(source, message, now = Date.now()) {
        this.last_player_message = { text: message, time: now, from: source };
        this.player_messages = (this.player_messages || []).concat({ from: source, text: String(message), time: now }).slice(-8);
    }

    async handleMessage(source, message, max_responses=null) {
        await this.checkTaskDone();
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = convoManager.isOtherAgent(source);
        if (!self_prompt) {
            this.experience.record('player', { from: source, text: clip(message, 2000) });
            this.reflection.noteActivity();
            if (!from_other_bot) await this.practice.notePlayer(source); // a player talking ends practice
        }

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            // Every player line, a typed command too (it returns below, before the history).
            this.notePlayerMessage(source, message);
            // A lasting order ("never ...", "remember: don't ...") is kept apart from the memory, so a
            // restart or a memory trim can't lose it. Checked in the background: the reply doesn't wait.
            this.orders?.notePlayerMessage(source, message);
            // A player's bare "stop" halts the running command at once, before the AI answers.
            // At 15:07 Simon's "stop" took 10 s: each new message he sent dropped the AI's
            // half-written "!stop", and moveAway kept digging in the meantime.
            const nameRe = this.name.replace(/[^A-Za-z0-9_]/g, '');
            if (this.actions.executing && new RegExp(`^\\s*(${nameRe}[\\s,]+)?stop[\\s.!]*$`, 'i').test(message)) {
                const label = this.actions.currentActionLabel;
                await this.actions.stop();
                this.actions.cancelResume();
                await this.history.add('system', `${source} said "${message.trim()}", so your running command (${label.replace(/^action:/, '!')}) was stopped at once.`);
            }
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                let execute_res = await executeCommand(this, message);
                if (execute_res) 
                    this.routeResponse(source, execute_res);
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        if (!self_prompt && !from_other_bot && this.learning.isPraise(message)) {
            // While a goal runs, what was praised is a finished step (SelfPrompter.noteDone).
            const last = this.experience?.recent?.at(-1);
            if (!this.self_prompter.isStopped())
                this.self_prompter.noteDone(source, message, last && Date.now() - Date.parse(last.t) < 10 * 60 * 1000
                    ? (last.label === 'newAction' ? `code for "${String(last.command || '').replace(/^!newAction\(\s*"?|"?\s*\)$/g, '').slice(0, 100)}"` : String(last.command || '!' + last.label).slice(0, 120)) : '');
            const note = this.learning.onPraise(source, this.coder);
            if (note) await this.history.add('system', note);
        }
        this.history.save();

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        // A reply that ran nothing (a self-check, a held command, a wrong command name) doesn't use up
        // one of the replies allowed: up to 3 more, so the player still gets an answer while a goal
        // runs (one reply is allowed then) and the join greeting (two) still runs its command. Live on
        // 1 Dec at 14:25 a held command took one of the greeting's two.
        let extra_reply = 3;
        const loop_start = Date.now();
        let asked_again = null; // the empty reply that got one more try (see empty_reply.js)
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            if (self_prompt) await this.prompter.waitPlayerReplies?.(); // a reply to a friend goes first (Prompter.promptConvo)
            if (checkInterrupt()) break;
            // His plan is in the conversation, not in the prompt's cached part (think.js PLAN_POINTER): put
            // it back when it has left with the older turns saved to memory.
            const plan_turn = this.thinker?.planTurnIfMissing?.(this.history.turns);
            if (plan_turn) {
                console.log('[plan] put the plan back in the conversation: it had left with the older turns');
                await this.history.add('system', plan_turn);
            }
            let history = this.history.getHistory();
            let res = await this.prompter.promptConvo(history);
            if (this.pace) this.pace.replies++;

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            // A plan step whose CHECK is in words: the goal turn's reply says CHECK OK or CHECK FAILED
            // first, read and taken out here so it doesn't go to chat (PlanRunner.verdict).
            if (this.plan_runner?.verdict) {
                const judged = source === 'system' ? this.plan_runner.verdict(res) : this.plan_runner.stripVerdict(res);
                if (judged !== res && !String(judged).trim()) {
                    this.history.add(this.name, String(res).trim());
                    // Only the verdict: the autopilot goes on (or stops) from here. It counts as a turn
                    // that did something, so the goal loop doesn't take it for being stuck.
                    used_command = true;
                    break;
                }
                res = judged;
            }

            if (isNoReply(res)) {
                const said = (this.recent_said || []).at(-1);
                const ctx = {
                    reason: this.prompter.emptyReason?.(history) || 'blank', self_prompt, from_other_bot,
                    goal_active: this.self_prompter.isActive(), goal: this.self_prompter.prompt, source, message,
                    answered: (this.recent_said || []).some(s => s.time >= loop_start),
                    last_said: said, busy: this.actions.executing, nudged: this.promise_nudged, now: Date.now(),
                };
                const retry = asked_again ? null : emptyReplyRetry(ctx);
                if (retry) {
                    console.warn(`[reply] empty reply (${ctx.reason}), ${retry.again ? 'asking once more' : 'noted for the next goal turn'}: ${retry.kind}`);
                    this.history.add('system', retry.note);
                    if (retry.kind === 'promise') this.promise_nudged = said?.text;
                    if (retry.again) {
                        asked_again = retry.kind;
                        if (i + 1 >= max_responses) max_responses++;
                        continue;
                    }
                }
                const stuck = (asked_again || ctx.reason === 'failed') ? stuckLine(ctx) : '';
                if (stuck) {
                    console.warn(`[reply] no answer from the model (${ctx.reason})${asked_again ? ' after one more try' : ''}; saying so instead of going silent.`);
                    this.history.add(this.name, stuck);
                    this.routeResponse(source, stuck);
                }
                console.warn('no response' + (res.trim() ? ` (only "${res.trim()}")` : '') + ` (${ctx.reason})`);
                break; // empty response ends loop
            }

            // After a lesson check, SAME sends the message it held as it was (see Learning: retyped,
            // it picked up remarks about the check that went to chat).
            const held = this.held_reply;
            this.held_reply = null;
            // SAME at the end of a sentence counts too, when nothing else in the reply is a command: live
            // on 19 Dec at 11:16:43 "...with air above. SAME" went to chat with the word in it.
            const same_last = /(?:^|[\s.!?:;,)])SAME\W*$/.test(res) && !containsCommand(res);
            if (same_last && !/^\W*SAME\b/.test(res) && !(held && Date.now() - held.time <= HELD_REPLY_MS)) {
                res = res.replace(/\s*\bSAME\W*$/, '').trim(); // nothing held: only the stray word goes
                console.log('[learning] dropped a stray SAME at the end of a reply');
                if (!res) break;
            } else if (/^\W*SAME\b/.test(res) || same_last) {
                if (!held || Date.now() - held.time > HELD_REPLY_MS) {
                    console.log('[learning] SAME, but no message is waiting from a lesson check; nothing sent.');
                    break;
                }
                for (const h of [].concat(held.orders || [])) this.orders?.noteFits(h); // those orders were about something else
                res = held.text;
                console.log('[learning] sent the held message as it was:', res);
            }

            // Self-check: don't let a "done" through when the last result check found failures.
            const done_note = this.learning.checkDoneClaim(res, this.bot);
            if (done_note) {
                console.log('[learning] blocked a false done claim:', res);
                this.history.add('system', done_note);
                if (extra_reply-- > 0) max_responses++;
                continue;
            }
            // A lesson about telling a player how a job went is shown before the first such message after a result.
            const claim_note = this.learning.checkClaimLessons(res, this.bot);
            if (claim_note) {
                console.log('[learning] held a message to show a lesson:', res);
                this.held_reply = { text: res, time: Date.now() };
                this.history.add('system', claim_note);
                if (extra_reply-- > 0) max_responses++;
                continue;
            }

            // A message that says a tool fails, or works around it, when the tool hasn't run since the
            // code behind his tools was updated: held once so he tries it first (code_updates.js).
            const tools_note = this.updates?.checkReply?.(res);
            if (tools_note) {
                this.held_reply = { text: res, time: Date.now() };
                this.history.add('system', tools_note);
                if (extra_reply-- > 0) max_responses++;
                continue;
            }

            let command_name = containsCommand(res);

            if (command_name) { // contains query or command
                // The commands written one after another all run in this turn, in order, as a chain
                // (commandChain): a plan of several steps needs one reply, not one per step. The chain
                // stops at the first step that fails or is held (runChainRest).
                const chain = commandChain(res);
                res = chain.length > 1 ? res.substring(0, chain[chain.length - 1].end) : truncCommandMessage(res);
                this.history.add(this.name, res);
                
                if (!commandExists(command_name)) {
                    // Seen live: Haiku wrote !plantSeedsOnFarmland(...) for a saved skill.
                    const skill_name = command_name.substring(1);
                    const skills = this.learning?.skills;
                    const skill = skills && !skill_name.startsWith('_') && Object.hasOwn(skills, skill_name) ? skills[skill_name] : null;
                    this.history.add('system', skill
                        ? `Command ${command_name} does not exist, but ${skill_name} is one of your saved skills. Run it with !runSkill("${skill_name}", "key=value ..."). It takes: ${this.learning.skillSignature(skill)}`
                        : `Command ${command_name} does not exist.`);
                    console.warn('Agent hallucinated command:', command_name)
                    if (extra_reply-- > 0) max_responses++;
                    continue;
                }

                // !stfu mutes him and ends his goal: only when a friend asked for quiet (empty_reply.js).
                const quiet_note = command_name === '!stfu'
                    ? stfuNote({ self_prompt, last_player_message: this.last_player_message }) : null;
                if (quiet_note) {
                    console.log('[reply] did not run !stfu: no friend asked for quiet.');
                    this.history.add('system', quiet_note);
                    if (extra_reply-- > 0) max_responses++;
                    continue;
                }

                // Ending a goal a friend gave: held once, to check each part against their own words (SelfPrompter.endNote).
                const end_note = command_name === '!endGoal' ? this.self_prompter.endNote() : null;
                if (end_note) {
                    this.held_reply = { text: res, time: Date.now() };
                    this.history.add('system', end_note);
                    if (extra_reply-- > 0) max_responses++;
                    continue;
                }

                // A new goal that would replace the one he has is held once, to show what it replaces
                // (SelfPrompter.replaceNote): a short request had wiped the rest of a friend's goal.
                if (command_name === '!goal') {
                    const parsed = parseCommandMessage(res);
                    const goal_note = typeof parsed === 'object' ? this.self_prompter.replaceNote(parsed.args?.[0]) : null;
                    if (goal_note) {
                        this.held_reply = { text: res, time: Date.now() };
                        this.history.add('system', goal_note);
                        if (extra_reply-- > 0) max_responses++;
                        continue;
                    }
                }

                // The checks a command gets before it runs (a friend's standing orders, a saved skill that
                // failed last time, a discard of something needed, lessons) come together in one note,
                // for every step of the chain: before, each check held the reply on its own, so two
                // holds on one command cost two extra replies (live 19 Dec at 10:08:56), and a chain
                // stopped again at each later step that had a note.
                const holds = this.holdNotes(chain.length ? chain : [{ text: res, name: command_name }]);
                if (holds.notes.length) {
                    this.held_reply = { text: res, time: Date.now(), orders: holds.orders.length ? holds.orders : null };
                    this.history.add('system', holds.notes.join('\n\n'));
                    if (extra_reply-- > 0) max_responses++;
                    continue;
                }

                if (checkInterrupt()) {
                    // The command is in his history above, but it never ran: say so, and why. Live on
                    // 1 Dec at 13:54:29 a !fillBox was dropped when the item_collecting mode took over,
                    // nothing told him, and he went on as if it had run.
                    this.history.add('system', `${command_name} did not run: ${this.interruptWhy(self_prompt, source)}. Nothing was done; send it again if you still want it.`);
                    break;
                }
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                if (settings.show_command_syntax === "full") {
                    this.routeResponse(source, res);
                }
                else if (settings.show_command_syntax === "shortened") {
                    // show only "used !commandname"
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    let chat_message = `*used ${command_name.substring(1)}*`;
                    if (pre_message.length > 0)
                        chat_message = `${pre_message}  ${chat_message}`;
                    this.routeResponse(source, chat_message);
                }
                else {
                    // no command at all
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    if (pre_message.trim().length > 0)
                        this.routeResponse(source, pre_message);
                }

                // A goal set in answer to a friend keeps their own words with it (SelfPrompter.noteOrigin).
                if (command_name === '!goal' && !self_prompt && !from_other_bot) this.self_prompter.noteOrigin(source, message);
                if (this.pace) this.pace.commands++;
                let execute_res = await executeCommand(this, res);
                this.thinker?.noteCommand?.(command_name); // a step back waits until he has worked on his plan (Thinker.notThroughText)
                // The plan's next step is not run again when he has run it himself (PlanRunner.noteCommand).
                this.plan_runner?.noteCommand?.(chain.length ? chain[0].text : res,
                    !(execute_res == null || chainStopped(execute_res) || (isAction(command_name) && softFailed(execute_res))));

                // A command with nothing to hand back (!goal, or an action a !stop cut off: its own
                // line above says what it did) printed "got: undefined", which read as a failure.
                console.log('Agent executed:', command_name, 'and got:', execute_res === undefined
                    ? '(no result to answer: what it did is in the lines above)' : execute_res);
                used_command = true;

                if (execute_res) {
                    const said = res.substring(0, res.indexOf(command_name)).trim().length > 0;
                    this.history.add('system', said && ACK_COMMANDS.has(command_name) ? execute_res + NO_REPEAT_NOTE : execute_res);
                    if (chain.length > 1) {
                        if (chainStopped(execute_res) || (isAction(command_name) && softFailed(execute_res)))
                            this.history.add('system', chainSkipNote(chain.slice(1), `${command_name} did not work out`));
                        else
                            execute_res = (await this.runChainRest(chain.slice(1), checkInterrupt, self_prompt)) ?? execute_res;
                    }
                    // The last reply allowed ran a command that failed: one more turn to read it and say
                    // so, or set a goal, so a chain never ends on a failure nobody read. Live on 1 Dec at
                    // 14:25:49 the join greeting's last command failed in his protected well, and he went
                    // quiet, stuck, while Simon waited. Not while a goal runs: its own loop goes on.
                    if (i + 1 >= max_responses && !this.self_prompter.isActive() && failedResult(execute_res) && extra_reply-- > 0)
                        max_responses++;
                }
                else
                    break;
                // While a goal runs, a reply that leaves the plan's next checked step ready ends the
                // chat model's turn, so the autopilot goes on with it (PlanRunner.ready).
                if (self_prompt && source === 'system' && this.self_prompter.isActive() && this.plan_runner?.ready?.(this.findBlock)) {
                    console.log('[plan] the autopilot takes the plan back after this reply');
                    break;
                }
            }
            else { // conversation response
                this.history.add(this.name, res);
                this.routeResponse(source, res);
                break;
            }
            
            this.history.save();
        }

        return used_command;
    }

    // Why a reply's command was dropped before it ran (see checkInterrupt in handleMessage).
    // Runs the steps of a chain after the first, in order. Each action step gets the same checks as a
    // reply's command (standing orders, lessons, a skill that failed last time, a discard of something
    // needed): when one has something to show, the chain stops there and the note says why, and he can
    // send the rest again. A step that fails stops the chain. Returns the last step's result.
    // auto: the plan autopilot runs this chain. Its steps get the friends' standing orders and the
    // discard check, but no lesson or failed-skill hold: the plan was made with the lessons in view,
    // and a hold stops the autopilot (live on 19 Dec a reminder before a planned step handed the whole
    // plan to the chat model).
    async runChainRest(rest, checkInterrupt, self_prompt, { auto = false } = {}) {
        let last;
        this.last_chain_stopped = false;
        this.last_chain_held = null; // the step a note held (not a failure), for the autopilot's words
        for (let k = 0; k < rest.length; k++) {
            const step = rest[k];
            const later = rest.slice(k);
            if (checkInterrupt()) {
                this.history.add('system', chainSkipNote(later, this.interruptWhy(self_prompt)));
                this.last_chain_stopped = true;
                break;
            }
            const note = this.chainHold(step.name, step.text, { auto });
            if (note && auto && this.last_hold_kind === 'discard') {
                // The autopilot keeps the item and goes on: the step's CHECK says whether the plan still
                // works without that discard. Live on 19 Dec at 11:11:41 a held !discard("egg",1) stopped
                // the plan at step 1, and the plan stayed stopped while the chat model went on by itself.
                // Why, in one whole sentence: the reasons, without the note's advice (live on 19 Dec at
                // 12:46:11 a cut at 200 characters ended the reason at "To throw it").
                const why = String(note).split('\n')[0].split('. Thrown away')[0].replace(/^Discard check:\s*/, '');
                console.log('[chain] kept, not discarded:', step.text, '(the autopilot goes on):', why);
                this.history.add('system', `AUTOPILOT kept what ${step.text} would have thrown away, and went on with the step:\n${note}`);
                this.last_chain_left_out?.push({ text: step.text, why: `kept by the discard check (${why})` });
                continue;
            }
            if (note && auto && this.last_hold_kind === 'order') {
                // A friend's standing order may apply: the autopilot leaves that one command out and goes
                // on with the rest of the step; its CHECK says whether the step worked without it, and the
                // order note is in his conversation for when he takes over. Live on 19 Dec at 12:02:25
                // a held !putInChest("diamond", 40) stopped the plan at step 1, and the chat model then
                // drove every step itself for 10 minutes.
                console.log('[chain] left out, a standing order may apply:', step.text, '(the autopilot goes on)');
                this.history.add('system', `AUTOPILOT left out ${step.text}: a friend's standing order may apply to it, so it did not run, and the step went on without it. If it keeps to the order, run it yourself; it is not held again for a while.\n${note.replace(/\nIf your command keeps to[^\n]*$/, '')}`);
                this.last_chain_left_out?.push({ text: step.text, why: 'a friend\'s standing order may apply to it' });
                continue;
            }
            if (note) {
                console.log('[chain] stopped before', step.text, 'to show a note');
                this.history.add('system', note + '\n' + chainSkipNote(later, `a note came up before ${step.name}`));
                this.last_chain_stopped = true;
                this.last_chain_held = step.text;
                break;
            }
            if (isAction(step.name)) this.self_prompter.handleUserPromptedCmd(self_prompt, true);
            if (this.pace) this.pace.commands++;
            const r = await executeCommand(this, step.text);
            this.thinker?.noteCommand?.(step.name);
            if (!auto) this.plan_runner?.noteCommand?.(step.text, !(r == null || chainStopped(r) || (isAction(step.name) && softFailed(r))));
            console.log(`[chain] step ${k + 2}:`, step.text, 'and got:', r);
            if (r) this.history.add('system', r);
            last = r ?? last;
            if (r == null || chainStopped(r) || (isAction(step.name) && softFailed(r))) {
                this.history.add('system', chainSkipNote(rest.slice(k + 1), `${step.name} did not work out`));
                this.last_chain_stopped = true;
                break;
            }
        }
        return last;
    }

    // The notes the steps of a reply's chain get before anything runs (see handleMessage): every
    // check of every step at once, so the reply is held once. { notes, orders: the order holds, for
    // noteFits when he answers SAME }.
    holdNotes(chain) {
        const notes = [], orders = [];
        for (const step of chain) {
            const name = step.name, text = step.text;
            try {
                if (isAction(name)) {
                    const o = this.orders?.checkCommand(name, text);
                    if (o) { notes.push(o); if (this.orders.last_hold) orders.push(this.orders.last_hold); }
                }
                if (name === '!runSkill') {
                    const n = this.learning.skillCheck?.(text);
                    if (n) notes.push(n);
                }
                if (name === '!discard') {
                    const parsed = parseCommandMessage(text);
                    const sp = this.self_prompter;
                    const goal = this.discardGoalText();
                    const n = typeof parsed === 'object' ? discardNote({ reg: this.bot.registry, item: parsed.args?.[0], num: parsed.args?.[1],
                        items: this.bot.inventory?.items?.() || [], goal, held: (this.bot.discard_held ||= {}) }) : null;
                    if (n) { console.log('[discard] held a discard to say what it is for:', text); notes.push(n); }
                }
                if (isAction(name)) {
                    const n = this.learning.checkCommandLessons(name, text);
                    if (n) { console.log('[learning] held a command to show a lesson:', text); notes.push(n); }
                }
            } catch (err) {
                console.log('[hold] a check failed:', err?.message || err);
            }
        }
        if (notes.length > 1) notes.push('All of these are about the commands above, which have not run yet. Answer once: SAME to send your message as it is, or a changed message.');
        return { notes, orders };
    }

    // The checks a reply's action gets before it runs (see handleMessage), for a later chain step: the
    // note to show, or null.
    // What his goal and plan need, for the discard check: the goal, the friends' words that gave it,
    // and the plan, without the plan's own !discard calls. Live on 19 Dec at 10:47:38 the autopilot's
    // step "!discard("gravel",7) ..." was held because "your goal or plan names gravel": the plan
    // named it only to throw it away, and the held step stopped the autopilot.
    // A step that discards is left out whole, its words too: live on 19 Dec at 12:28 and 12:31 the
    // steps "make room: drop netherrack" and "... cobblestone" kept their own discards ("your goal or
    // plan names it"), so their CHECK free(9) failed and two plans in a row stopped at step 1.
    discardGoalText() {
        const sp = this.self_prompter;
        const plan = String(this.thinker?.plan?.text || '').split('\n').filter(l => !/!discard\(/.test(l)).join('\n')
            .replace(/!discard\((?:[^()"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\)/g, ' ');
        return [...(sp && !sp.isStopped?.() ? [sp.prompt, ...(sp.origins || []).map(o => o.said)] : []), plan].join('\n');
    }

    // last_hold_kind: which check gave the note (order, skill, discard, lesson), for runChainRest.
    chainHold(name, text, { auto = false } = {}) {
        this.last_hold_kind = null;
        if (!isAction(name)) return null;
        try {
            const order = this.orders?.checkCommand(name, text);
            if (order) { this.last_hold_kind = 'order'; return order; }
            if (name === '!runSkill' && !auto) {
                const n = this.learning.skillCheck?.(text);
                if (n) { this.last_hold_kind = 'skill'; return n; }
            }
            if (name === '!discard') {
                const parsed = parseCommandMessage(text);
                const goal = this.discardGoalText();
                // The autopilot's discards were planned with the inventory in view: only a strong reason
                // keeps the item (the goal, fuel, food), not "it goes into some food" (an egg).
                const n = typeof parsed === 'object' ? discardNote({ reg: this.bot.registry, item: parsed.args?.[0], num: parsed.args?.[1],
                    items: this.bot.inventory?.items?.() || [], goal, held: (this.bot.discard_held ||= {}), weak: !auto, planned: auto }) : null;
                if (n) { this.last_hold_kind = 'discard'; return n; }
            }
            if (auto) return null;
            const n = this.learning.checkCommandLessons(name, text) || null;
            if (n) this.last_hold_kind = 'lesson';
            return n;
        } catch (err) {
            console.log('[chain] check failed:', err?.message || err);
            return null;
        }
    }

    interruptWhy(self_prompt, source) {
        if (this.self_prompter.shouldInterrupt(self_prompt)) return this.self_prompter.stop_why || 'your goal loop was stopped';
        if (this.shut_up) return 'you were told to be quiet';
        if (convoManager.responseScheduledFor(source)) return `a new message from ${source} came in, and you answer that one instead`;
        return 'it was cut off';
    }

    async routeResponse(to_player, message) {
        if (this.shut_up) return;
        // What the player has seen lately, so a follow-up reply doesn't say it again (Prompter.turnNotes).
        if (String(message || '').trim())
            this.recent_said = [...(this.recent_said || []).slice(-3), { text: String(message).trim(), time: Date.now() }];
        let self_prompt = to_player === 'system' || to_player === this.name;
        if (self_prompt && this.last_sender) {
            // this is for when the agent is prompted by system while still in conversation
            // so it can respond to events like death but be routed back to the last sender
            to_player = this.last_sender;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            convoManager.sendToBot(to_player, message);
        }
        else {
            // otherwise, use open chat
            this.openChat(message);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
    }

    async openChat(message) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');
        // The AI's own words must never run server commands or get the bot kicked: remove the
        // characters servers refuse in chat, and any leading slashes (see chat_safety.js).
        message = cleanChat(message).replace(/^[\s/]+/, '');
        this.experience?.record('said', { text: clip(message, 2000) });

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {
                // send it as lines of at most 256 characters, none of which starts with "/"
                for (const line of safeChatLines(message)) this.bot.chat(line);
            }
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.way_back?.noteDeath(); // his respawn is no portal trip
            this.plan_runner?.noteDeath?.(); // the plan was for where he was: the autopilot stops until a new one
            this.actions.cancelResume();
            this.actions.stop();
        });
        // A trip through a portal between actions is told to him (one during an action is in its result).
        ledger.watchDimension(this.bot, (change) => {
            if (change.died || this.actions.executing) return;
            this.history.add('system', ledger.dimensionChangeText(this.bot, change));
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z, this.bot.game?.dimension);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position' if you want to return. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.update(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    // Every 15 minutes, one "[pace]" line: chat replies, commands run, plan steps the autopilot ran and
    // spend in that time. Commands per reply is the number that says whether he plans ahead or thinks
    // before every step (1 Dec: about 0.7).
    paceTick(now = Date.now()) {
        const p = (this.pace ||= { since: now, replies: 0, commands: 0, auto_steps: 0, usd0: this.experience?.spendNow?.() ?? null });
        if (now - p.since < 15 * 60 * 1000) return;
        const usd1 = this.experience?.spendNow?.() ?? null;
        const usd = p.usd0 != null && usd1 != null ? ` $${(usd1 - p.usd0).toFixed(2)},` : '';
        console.log(`[pace] last ${Math.round((now - p.since) / 60000)} min:${usd} ${p.replies} replies, ${p.commands} commands (${p.replies ? (p.commands / p.replies).toFixed(1) : '-'} per reply), ${p.auto_steps} plan steps by the autopilot`);
        this.pace = { since: now, replies: 0, commands: 0, auto_steps: 0, usd0: usd1 };
    }

    async update(delta) {
        try { this.way_back?.tick(); } catch (err) { console.log('[places] way back failed:', err?.message || err); }
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        this.paceTick();
        this.updates?.tick(delta); // play time on this code (code_updates.js)
        await this.checkTaskDone();
    }

    isIdle() {
        return !this.actions.executing;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        // The reason goes into the log too, not only into the AI's history: restarts that were
        // asked for (smelting, for one) looked unexplained in the logs.
        console.log(`Ending the agent process on purpose (code ${code}): ${msg}`);
        this.history.add('system', msg);
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        process.exit(code);
    }
    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}
