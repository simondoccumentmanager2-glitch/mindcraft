// Checks for the plan autopilot (plan_runner.js): steps with DO and CHECK are run with no model call,
// checks are read from the world, and a failed chain or check hands back to the chat model.
import { autoSteps, readCheck, PlanRunner } from '../src/agent/plan_runner.js';
import { Vec3 } from 'vec3';

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };

const PLAN = `PROBLEM: get 4 logs and planks
PLAN:
1. Walk to the trees DO: !goToCoordinates(10, 64, 10, 2) CHECK: at(10, 64, 10, 2)
2. Chop DO: !collectBlocks("oak_log", 4) CHECK: has("*_log", 4)
3. Ask Simon what he thinks
4. Planks DO: !craftRecipe("oak_planks", 4) CHECK: has("oak_planks", 16) and near("crafting_table", 8)
IF A CHECK FAILS: think again`;
const steps = autoSteps(PLAN);
ok(steps.length === 3 && steps.map(s => s.n).join() === '1,2,4', 'steps with DO are autopilot steps; a step without DO is not');
ok(steps[2].checks.length === 2 && steps[2].checks[1].fn === 'near', 'checks joined with and are all read');
ok(steps[1].do === '!collectBlocks("oak_log", 4)', 'DO is the chain before CHECK');

const bot = { entity: { position: new Vec3(10.4, 64, 9.6) }, inventory: { items: () => [{ name: 'oak_log', count: 3 }, { name: 'birch_log', count: 2 }] },
    blockAt: (p) => ({ name: p.y === 63 ? 'grass_block' : 'air' }) };
ok(readCheck(bot, { fn: 'at', args: ['10', '64', '10', '2'] }).ok, 'at: within the distance');
ok(!readCheck(bot, { fn: 'at', args: ['30', '64', '10', '2'] }).ok, 'at: too far');
ok(readCheck(bot, { fn: 'has', args: ['*_log', '5'] }).ok, 'has: a *_log check counts every log');
ok(!readCheck(bot, { fn: 'has', args: ['oak_log', '4'] }).ok, 'has: too few');
ok(readCheck(bot, { fn: 'block', args: ['1', '64', '1', 'air'] }).ok && readCheck(bot, { fn: 'block', args: ['1', '63', '1', 'grass_block'] }).ok, 'block: read from the world');
ok(!readCheck(bot, { fn: 'near', args: ['crafting_table', '8'] }, () => null).ok, 'near: none found');

// The runner with a fake agent.
function fakeAgent(results, planText = PLAN, plan_at = new Date(Date.now() - 1000).toISOString()) {
    const a = { bot, history: { added: [], add(_, t) { this.added.push(t); } }, last_player_message: { time: 0 },
        thinker: { currentPlan: () => ({ text: planText, at: plan_at }) }, ran: [] };
    a.runChainRest = async (chain) => { a.ran.push(chain.map(c => c.text).join(' ')); a.last_chain_stopped = results.shift() === 'fail'; };
    return a;
}
const l = console.log; console.log = () => {};
let a = fakeAgent(['ok', 'ok', 'ok']);
let r = new PlanRunner(a);
await r.runNext(); console.log = l;
ok(r.done.has(1) && a.ran.length === 1, 'step 1 ran and its check passed');
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.done.has(2) && !r.failed && a.ran.length === 2, 'step 2 ran with no model call; its check read 5 logs from the world');
a = fakeAgent(['fail']);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.failed?.n === 1 && /AUTOPILOT stopped/.test(a.history.added.at(-1)), 'a failed chain stops the autopilot and hands back');
console.log = () => {}; const again = await r.runNext(); console.log = l;
ok(!again, 'after a failure the autopilot waits for the chat model');
a = fakeAgent(['ok']);
a.last_player_message = { time: Date.now() };
r = new PlanRunner(a);
ok(!(await r.runNext()), 'a friend spoke after the plan: the chat model reads them first');
a = fakeAgent(['ok', 'ok', 'ok']);
r = new PlanRunner(a);
console.log = () => {};
await r.runNext(); await r.runNext(); await r.runNext();
console.log = l;
ok(r.failed?.n === 4 && /oak_planks/.test(r.failed.why), 'step 4: a check that fails names what the world shows');
ok(/PLAN PROGRESS: steps done and checked: 1, 2/.test(r.statusText()), 'the prompt shows what the autopilot did');

console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
