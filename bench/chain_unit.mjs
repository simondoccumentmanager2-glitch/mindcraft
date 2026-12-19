// Checks for chains (several commands in one reply run in order, and stop at the first step that
// fails or is held) and for the goal loop waiting for a friend's answer. No API calls, no server.
import { commandChain, MAX_CHAIN_PER_REPLY } from '../src/agent/commands/index.js';
import { Agent, chainStopped, softFailed } from '../src/agent/agent.js';
import { SelfPrompter, ANSWER_WAIT_MS } from '../src/agent/self_prompter.js';

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };

// 1. commandChain
let c = commandChain('Going now. !goToCoordinates(1, 64, 2, 1) then !collectBlocks("oak_log", 4) and !inventory');
ok(c.length === 3 && c.map(x => x.name).join(' ') === '!goToCoordinates !collectBlocks !inventory', 'a reply with 3 commands is a chain of 3');
c = commandChain('!craftRecipe("stick", 1) !goal("something else") !inventory');
ok(c.length === 1, 'a chain ends at !goal');
c = commandChain('!goal("get wood") !inventory');
ok(c.length === 1 && c[0].name === '!goal', '!goal first is a chain of one');
c = commandChain('I could use !think later. !inventory !stats');
ok(c.length === 2 && c[0].name === '!inventory', 'a command named in passing is skipped');
c = commandChain(Array(12).fill('!inventory').join(' '));
ok(c.length === MAX_CHAIN_PER_REPLY, `at most ${MAX_CHAIN_PER_REPLY} steps`);
c = commandChain('just chatting');
ok(c.length === 0, 'no command, no chain');

// 2. chainStopped
ok(chainStopped('RESULT CHECK (read from the world): 1 action: 0 confirmed, 1 FAILED.'), 'a FAILED result check stops a chain');
ok(chainStopped('was stopped partway by the unstuck mode'), 'a cut-off action stops a chain');
ok(!chainStopped('RESULT CHECK (read from the world): 2 actions: 2 confirmed.'), 'a confirmed result does not');
ok(!chainStopped('INVENTORY\n- oak_log: 4'), 'a look-up does not');

ok(softFailed('Action output:\nYou do not have any netherite_ingot to put in the chest.'), 'an action that had nothing to work with stops a chain');
ok(softFailed('Could not find a chest nearby.') && !softFailed('Put 11 netherite_ingot in the chest.'), 'found nothing stops it; a done action does not');

// 3. runChainRest with a fake agent
const runs = [];
function fake(results, holds = {}) {
    const a = Object.create(Agent.prototype);
    a.history = { added: [], add(_, t) { this.added.push(t); } };
    a.self_prompter = { handleUserPromptedCmd() {}, shouldInterrupt: () => false };
    a.chainHold = (name) => holds[name] || null;
    a.shut_up = false;
    return a;
}
const steps = (...names) => names.map(n => ({ text: n + '()', name: n }));
// executeCommand is imported by agent.js; stub through the commands map is heavy, so run the loop with
// a local copy that calls a fake executor in place of executeCommand.
async function runWith(agent, rest, results) {
    const orig = Agent.prototype.runChainRest.toString();
    let k = 0;
    const exec = async () => results[k++];
    const fn = new Function('executeCommand', 'isAction', 'chainStopped', 'chainSkipNote', 'softFailed',
        'return async function ' + orig.replace(/^async\s+/, ''));
    const skip = (r, why) => r.length ? `CHAIN STOPPED: ${why}: ${r.map(x => x.text).join(' ')}` : '';
    const run = fn(exec, () => true, chainStopped, skip, softFailed);
    const l = console.log; console.log = () => {};
    try { return await run.call(agent, rest, () => false, true); } finally { console.log = l; }
}
let a = fake();
let last = await runWith(a, steps('!collectBlocks', '!smeltItem', '!inventory'), ['RESULT CHECK: 1 action: 1 confirmed.', 'RESULT CHECK: 1 action: 1 confirmed.', 'INVENTORY']);
ok(a.history.added.length === 3 && last === 'INVENTORY', 'every step of a working chain runs and is heard back');
a = fake();
last = await runWith(a, steps('!collectBlocks', '!smeltItem', '!inventory'), ['RESULT CHECK: 1 action: 0 confirmed, 1 FAILED.', 'x', 'y']);
ok(a.history.added.length === 2 && /CHAIN STOPPED.*!smeltItem\(\) !inventory\(\)/.test(a.history.added[1]), 'a failed step stops the chain and names what did not run');
a = fake([], { '!discard': 'That is your fuel.' });
await runWith(a, steps('!inventory', '!discard', '!inventory'), ['INVENTORY', 'x', 'y']);
ok(a.history.added.length === 2 && /fuel/.test(a.history.added[1]) && /CHAIN STOPPED/.test(a.history.added[1]), 'a held step stops the chain with its note');
// The autopilot's chains: the checks know it (no lesson or failed-skill hold there, chainHold).
{
    const seen = [];
    a = fake();
    a.chainHold = (name, text, opts) => { seen.push(!!opts?.auto); return null; };
    const orig = Agent.prototype.runChainRest.toString();
    const fn = new Function('executeCommand', 'isAction', 'chainStopped', 'chainSkipNote', 'softFailed', 'return async function ' + orig.replace(/^async\s+/, ''));
    const run = fn(async () => 'ok', () => true, chainStopped, () => '', softFailed);
    const l = console.log; console.log = () => {};
    try { await run.call(a, steps('!collectBlocks', '!smeltItem'), () => false, true, { auto: true }); } finally { console.log = l; }
    ok(seen.length === 2 && seen.every(Boolean), 'the autopilot\'s chain tells each check it is the autopilot');
    const b = Object.create(Agent.prototype);
    b.orders = { checkCommand: () => null };
    b.learning = { checkCommandLessons: () => 'Lesson check: ...', skillCheck: () => 'that skill failed' };
    b.bot = { registry: null, inventory: { items: () => [] } };
    ok(b.chainHold('!collectBlocks', '!collectBlocks("oak_log", 3)') === 'Lesson check: ...' && b.chainHold('!collectBlocks', '!collectBlocks("oak_log", 3)', { auto: true }) === null,
        'a lesson holds a chat model\'s chain step, not an autopilot step');
    b.orders = { checkCommand: () => 'Standing order: never dig under the cottage' };
    ok(/Standing order/.test(b.chainHold('!digDown', '!digDown(3)', { auto: true })), 'a friend\'s standing order still holds an autopilot step');
    // The discard check reads the goal and plan, but not the plan's own !discard calls (live 10:47:38:
    // "your goal or plan names gravel" held the plan's own junk discard).
    const { discardNote } = await import('../src/agent/discard_check.js');
    const reg = (await import('prismarine-registry')).default('1.21.6');
    const note = (goal) => discardNote({ reg, item: 'gravel', num: 7, items: [{ name: 'gravel', count: 7 }], goal, held: {} });
    b.self_prompter = { isStopped: () => false, prompt: 'get netherite gear', origins: [] };
    b.thinker = { plan: { text: '1. Free slots DO: !moveAway(10) !discard("gravel",7) CHECK: free(8)' } };
    ok(!/gravel/.test(b.discardGoalText()) && note(b.discardGoalText()) === null, 'the plan\'s own discard is no reason to keep the item');
    b.thinker = { plan: { text: '1. Bridge DO: !placeHere("gravel") CHECK: block(1, 64, 1, "gravel")' } };
    ok(/names gravel/.test(note(b.discardGoalText()) || ''), 'a plan that uses the item still keeps it');
}

// 4. waitForAnswer
const sp = Object.create(SelfPrompter.prototype);
const now = Date.now();
sp.agent = { recent_said: [{ text: 'Backcraft_, can you bring me a diamond? !stay(60)', time: now - 1000 }],
    last_player_message: { time: now - 60000 }, player_messages: [{ from: 'Backcraft_' }], isIdle: () => true, history: { add() {} } };
ok(sp.openQuestion(now)?.text.includes('diamond'), 'a question to a friend is open');
sp.agent.last_player_message = { time: now };
ok(!sp.openQuestion(now + 1), 'once the friend speaks, nothing to wait for');
sp.agent.last_player_message = { time: now - 60000 };
ok(!sp.openQuestion(now + ANSWER_WAIT_MS + 1000), 'after the wait, nothing to wait for');
sp.agent.recent_said = [{ text: 'Got 4 logs. Next, planks.', time: now }];
ok(!sp.openQuestion(now), 'no question, no wait');
sp.agent.recent_said = [{ text: 'Can you OK me digging out?', time: now }];
sp.interrupt = false;
setTimeout(() => { sp.agent.last_player_message = { time: Date.now() }; }, 1500);
const l = console.log; console.log = () => {};
const t0 = Date.now(); const waited = await sp.waitForAnswer(); console.log = l;
ok(waited && Date.now() - t0 < 4000, 'the goal loop waits and goes on as soon as the friend answers');

console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
