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

// The runner with a fake agent in a small world: he starts 28 blocks from the trees with 3 logs, a
// walk takes him to the spot, a collect adds what it collects, and a 'fail' result changes nothing.
function fakeAgent(results, planText = PLAN, plan_at = new Date(Date.now() - 1000).toISOString()) {
    let inv = [{ name: 'oak_log', count: 3 }];
    bot.entity.position = new Vec3(30, 64, 30);
    bot.inventory.items = () => inv;
    const a = { bot, history: { added: [], add(_, t) { this.added.push(t); } }, last_player_message: { time: 0 },
        thinker: { currentPlan: () => ({ text: planText, at: plan_at }) }, ran: [] };
    a.runChainRest = async (chain) => {
        a.ran.push(chain.map(c => c.text).join(' '));
        const fail = results.shift() === 'fail';
        a.last_chain_stopped = fail;
        if (fail) return;
        for (const c of chain) {
            let m = /^!goToCoordinates\((-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/.exec(c.text);
            if (m) bot.entity.position = new Vec3(Number(m[1]), Number(m[2]), Number(m[3]));
            m = /^!collectBlocks\("(\w+)", (\d+)\)/.exec(c.text);
            if (m) inv = [...inv, { name: m[1], count: Number(m[2]) }];
        }
    };
    return a;
}
const l = console.log; console.log = () => {};
let a = fakeAgent(['ok', 'ok', 'ok']);
let r = new PlanRunner(a);
await r.runNext(); console.log = l;
ok(r.done.has(1) && a.ran.length === 1, 'step 1 ran and its check passed');
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.done.has(2) && !r.failed && a.ran.length === 2, 'step 2 ran with no model call; its check read 7 logs from the world');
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
console.log = () => {}; const resumed = await r.runNext(); console.log = l;
ok(resumed && r.done.has(1), 'after that one turn the autopilot goes on with the plan');

// A CHECK in words: the step runs, then the chat model gets one turn to judge it, then it goes on.
const WORDS = `PLAN:
1. Look at the build DO: !viewArea(0, 60, 0, 10, 70, 10) CHECK: the walls look finished
2. Walk over DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 2)`;
a = fakeAgent(['ok', 'ok'], WORDS);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.review === 1 && /judge from the results/.test(a.history.added.at(-1)), 'a words-only check hands the step to the chat model to judge');
ok(!(await r.runNext()), 'the chat model gets its turn before the next step');
ok(!(await r.runNext()) && r.judging === 1, 'until its reply says CHECK OK or CHECK FAILED, the autopilot waits');
console.log = () => {}; let said = r.verdict('CHECK OK. The walls look finished, moving on.'); console.log = l;
ok(said === 'The walls look finished, moving on.' && r.judging == null && r.done.has(1), 'CHECK OK is read and taken out of the reply');
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.done.has(2), 'then the autopilot goes on');
// A reply that says the step did not work, or says nothing on it, stops the autopilot there (live
// 19 Dec 11:19:22: "No template in this one either", and the autopilot took from the chest anyway).
for (const [reply, why] of [['CHECK FAILED: no template in this chest.', /judged its CHECK \(in words\) as failed/], ['No template in this one either.', /did not say CHECK OK/]]) {
    a = fakeAgent(['ok', 'ok'], WORDS);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); await r.runNext(); said = r.verdict(reply); console.log = l;
    ok(r.failed?.n === 1 && r.failed.kind === 'words' && why.test(r.failed.why) && !r.done.has(1) && !/CHECK/.test(said), `"${reply}": the autopilot stops at step 1`);
    ok(!(await r.runNext()) && /start a reply with CHECK OK/.test(r.statusText()), 'nothing more runs, and the prompt says how to go on');
}
console.log = () => {}; said = r.verdict('CHECK OK, it was fine after all.'); console.log = l;
ok(!r.failed && r.done.has(1) && said === 'it was fine after all.', 'a later CHECK OK lets the stopped step pass');
// CHECK OK in the middle of a reply counts too, and is taken out (live 19 Dec 11:45:37 it went to chat).
a = fakeAgent(['ok', 'ok'], WORDS);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); await r.runNext(); said = r.verdict('Just stone and dripstone here. CHECK OK. Next is step 2. !inventory'); console.log = l;
ok(r.done.has(1) && !r.failed && said === 'Just stone and dripstone here. Next is step 2. !inventory', `CHECK OK mid-reply is read and taken out: "${said}"`);
ok(r.verdict('This CHECKS OK with me.') === 'This CHECKS OK with me.' && r.verdict('I will check ok later') === 'I will check ok later', 'other words are left alone');

// Each step is said in chat, the way a player says what they do next.
a = fakeAgent(['ok']); a.said = []; a.openChat = (t) => a.said.push(t);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); console.log = l;
ok(a.said[0] === 'Walk to the trees', 'the step is said in chat');
a = fakeAgent(['ok', 'ok', 'ok']);
r = new PlanRunner(a);
console.log = () => {};
await r.runNext(); await r.runNext(); await r.runNext();
console.log = l;
ok(r.failed?.n === 4 && /oak_planks/.test(r.failed.why), 'step 4: a check that fails names what the world shows');
ok(/PLAN PROGRESS: steps the autopilot has done: 1, 2/.test(r.statusText()), 'the prompt shows what the autopilot did');

// The checks added after the first live plans (19 Dec), and bare names.
import('../src/agent/plan_runner.js');
const bot2 = { entity: { position: new Vec3(0, 64, 0) }, game: { dimension: 'minecraft:the_nether' }, time: { timeOfDay: 1000 },
    heldItem: { name: 'diamond_pickaxe' }, inventory: { emptySlotCount: () => 7, items: () => [{ name: 'diamond', count: 3 }], slots: { 8: { name: 'golden_boots' } } } };
const st2 = autoSteps(`PLAN:
1. Room DO: !inventory CHECK: free(6) and has(diamond, 3) (lesson 8, lesson 2)
2. Nether DO: !stats CHECK: dimension("nether") and wearing("golden_boots") and day()
3. Mixed DO: !stats CHECK: has("diamond", 1) and the bastion position is known`);
ok(st2[0].checks.length === 2 && st2[0].checks[1].args[0] === 'diamond' && st2[0].words === '', 'bare names and lesson citations: all of the CHECK is read from the world');
ok(st2[1].checks.every(c => readCheck(bot2, c).ok), 'free, dimension (nether = the_nether), wearing and day are read from the world');
ok(!readCheck(bot2, { fn: 'night', args: [] }).ok && !readCheck(bot2, { fn: 'free', args: ['8'] }).ok, 'night and too few free slots fail');
ok(st2[2].words === 'the bastion position is known', 'a CHECK partly in words keeps the words for the chat model');

// A step whose checks already hold is done already: skipped, with no command run (live on 19 Dec
// at 10:24, after a restart the plan began again at step 1).
const GUARD = `PLAN:
1. Have logs DO: !collectBlocks("oak_log", 3) CHECK: has("*_log", 3)
2. Next DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 2)`;
a = fakeAgent(['ok'], GUARD);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.done.has(1) && r.done.has(2) && a.ran.length === 1 && a.ran[0].startsWith('!goToCoordinates'), 'a step that already holds its check is skipped; the next one runs');
// A step whose check fails can pass on a recheck once the chat model fixes it.
const FIX = `PLAN:
1. Get logs DO: !inventory CHECK: has("oak_log", 4)
2. Next DO: !inventory CHECK: at(10, 64, 10, 2)`;
a = fakeAgent(['ok'], FIX);
r = new PlanRunner(a);
console.log = () => {}; await r.runNext(); console.log = l;
ok(r.failed?.kind === 'check', 'the check failed (3 oak logs)');
bot.inventory.items = () => [{ name: 'oak_log', count: 4 }];
console.log = () => {}; r.recheckFailed(); console.log = l;
ok(!r.failed && r.done.has(1), 'once the check passes, the autopilot goes on');

// The progress outlives a restart: the plan goes on where it was, not from step 1.
{
    const { mkdtempSync } = await import('fs'); const { tmpdir } = await import('os'); const path = (await import('path')).default;
    const dir = mkdtempSync(path.join(tmpdir(), 'plan-'));
    a = fakeAgent(['ok', 'ok']);
    r = new PlanRunner(a, dir);
    console.log = () => {}; await r.runNext(); console.log = l;
    console.log = () => {}; const r2 = new PlanRunner(a, dir); console.log = l;
    r2._sync(a.thinker.currentPlan());
    ok(r2.done.has(1) && r2.next()?.n === 2, 'after a restart the autopilot goes on with step 2');
}

// ready(): after a reply of the chat model in a goal turn, the autopilot takes the plan back (live on
// 19 Dec from 10:24:48 the chat model kept the turn reply after reply and the plan never went on).
{
    a = fakeAgent(['ok', 'ok', 'ok']);
    r = new PlanRunner(a);
    ok(r.ready(), 'a new plan with checked steps: the autopilot is ready to start it');
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.ready(), 'steps left: the autopilot goes on after the chat model\'s reply');
    a.last_player_message = { time: Date.now() + 5 };
    ok(r.ready(), 'a friend\'s newer words don\'t keep the turn going (their own reply answers them)');
    r.review = 2;
    ok(!r.ready(), 'a step to judge in words: the chat model has its turn first');
    r.review = null;
    r.failed = { n: 2, why: 'CHECK failed', kind: 'check', pre_ok: false };
    bot.inventory.items = () => [{ name: 'oak_log', count: 3 }];
    console.log = () => {}; const stuck = r.ready(); console.log = l;
    ok(!stuck && r.failed, 'a stopped step whose check still fails: the chat model keeps the turn');
    bot.inventory.items = () => [{ name: 'oak_log', count: 7 }];
    console.log = () => {}; const fixed = r.ready(); console.log = l;
    ok(fixed && !r.failed && r.done.has(2), 'once the chat model fixed it (the check passes), the autopilot goes on');
    r.done = new Set([1, 2, 4]);
    ok(!r.ready(), 'all steps done: the chat model keeps the turn');
    ok(!new PlanRunner({ ...a, thinker: { currentPlan: () => null } }).ready(), 'no plan: not ready');
}

// A death stops the autopilot until a new plan: the plan was for where he was (live on 19 Dec at
// 10:46:50 the nether trip ran again from the overworld after the respawn).
{
    a = fakeAgent(['ok', 'ok', 'ok']);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); r.noteDeath(); console.log = l;
    ok(r.failed?.kind === 'death' && r.failed.n === 2, 'after a death the autopilot stops at the next step');
    console.log = () => {}; const after = await r.runNext(); const rd = r.ready(); r.recheckFailed(); console.log = l;
    ok(!after && !rd && r.failed?.kind === 'death', 'it runs nothing and does not take the turn back, even if a check would pass');
    ok(/Make a new plan with !think/.test(r.statusText()), 'his prompt says to make a new plan');
    const t2 = new Date(Date.now() + 1000).toISOString();
    a.thinker = { currentPlan: () => ({ text: PLAN, at: t2 }) };
    console.log = () => {}; const fresh = await r.runNext(); console.log = l;
    ok(fresh && !r.failed && r.done.has(1), 'a new plan: the autopilot goes on with it');
}

// A stopped step the chat model got past: the next step's check holds, so the autopilot goes on
// (live from 10:47:38 step 1 stayed stopped while he did steps 2 and 3 himself).
{
    const PAST = `PLAN:
1. Free slots DO: !discard("dirt", 5) CHECK: free(40)
2. Get logs DO: !collectBlocks("oak_log", 4) CHECK: has("oak_log", 7)
3. Walk DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 2)`;
    a = fakeAgent(['ok', 'ok'], PAST);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.failed?.n === 1 && r.failed.kind === 'check', 'step 1 stopped: too few free slots');
    console.log = () => {}; r.recheckFailed(); console.log = l;
    ok(r.failed?.n === 1, 'nothing done since: it stays stopped');
    bot.inventory.items = () => [{ name: 'oak_log', count: 7 }];
    console.log = () => {}; const go = r.ready(); console.log = l;
    ok(go && !r.failed && r.done.has(1) && r.done.has(2) && !r.done.has(3), 'he got the logs himself (step 2 holds): the plan moved past step 1, step 3 is next');
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.done.has(3) && a.ran.at(-1).startsWith('!goToCoordinates'), 'and the autopilot runs step 3');
    // A next step whose check already held when the step stopped shows nothing: it stays stopped.
    a = fakeAgent(['ok'], PAST);
    bot.inventory.items = () => [{ name: 'oak_log', count: 7 }];
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); r.recheckFailed(); console.log = l;
    ok(r.failed?.n === 1 && r.failed.next_ok === true, 'step 2 held already when step 1 stopped: no sign of progress, it stays stopped');
}

// A step whose CHECK is in words is passed over when looking for progress (live 19 Dec 11:11:41:
// step 2 was a scan judged in words, and he walked to step 3's spot himself; the plan stayed stopped).
{
    const WORDS = `PLAN:
1. Free slots DO: !discard("dirt", 5) CHECK: free(40)
2. Scan DO: !scan(0, 60, 0, 20, 70, 20) CHECK: in words, the scan shows a way
3. Walk DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 2)
4. Chop DO: !collectBlocks("oak_log", 4) CHECK: has("oak_log", 7)`;
    a = fakeAgent(['ok', 'ok'], WORDS);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.failed?.n === 1 && r.failed.next_ok === false, 'step 1 stopped; step 3 (the first readable one after it) did not hold then');
    bot.entity.position = new Vec3(10.2, 64, 10.4);
    console.log = () => {}; const go = r.ready(); console.log = l;
    ok(go && !r.failed && r.done.has(1) && ![2, 3, 4].some(n => r.done.has(n)) && r.next()?.n === 2,
        'he walked to step 3\'s spot himself: the plan moves past stopped step 1 and goes on with step 2, which has not run');
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(a.ran.at(-1)?.startsWith('!scan') && (r.review === 2 || r.judging === 2) && !r.done.has(3), 'step 2 runs its look (judged in words), not skipped: ' + JSON.stringify([a.ran, r.review, r.judging]));
}
// Live 12:52:35: step 5's at() held as he walked past; steps 3-4 (looks, checks in words) had not run.
{
    const PAST5 = `PLAN:
1. Go DO: !goToCoordinates(0, 64, 0, 1) CHECK: at(0, 64, 0, 2)
2. Ask DO: !stats CHECK: has("diamond", 1)
3. Scan it DO: !scan(0, 60, 0, 20, 70, 20) CHECK: in words, the structure is named
4. View the way in DO: !viewArea(0, 60, 0, 20, 70, 20) CHECK: in words, lava named
5. Walk in DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 3)
6. Open the chest DO: !viewChest() CHECK: has("netherite_upgrade_smithing_template", 1)`;
    a = fakeAgent(['ok', 'ok'], PAST5);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); await r.runNext(); console.log = l;
    ok(r.failed?.n === 2 && r.done.has(1), 'step 2 stopped (no diamond)');
    bot.entity.position = new Vec3(10.4, 64, 10.6);
    console.log = () => {}; r.recheckFailed(); console.log = l;
    ok(!r.failed && r.done.has(2) && ![3, 4, 5].some(n => r.done.has(n)) && r.next()?.n === 3 && /goes on with step 3, which has not run yet/.test(a.history.added.at(-1)),
        'walking past step 5\'s spot moves the plan past stopped step 2, and it goes on with the looks of steps 3-4, not past them');
    // A note that held a command is said as a hold, not as a failure.
    a = fakeAgent(['fail'], WORDS);
    a.runChainRest = async () => { a.last_chain_stopped = true; a.last_chain_held = '!discard("dirt", 5)'; };
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(/a note held !discard/.test(r.failed?.why || '') && a.history.added.some(t => /a note held/.test(t)), 'a step stopped by a note says the note held it, not that a command failed');
    // A step cut off by self_preservation is not run again by itself (live 19 Dec 11:29:29: it was,
    // 1.5 s later, and walked him onto a shelf beside lava); other cut-offs leave it to run again.
    for (const [why, stops] of [['the self_preservation mode took over', true], ['the self_defense mode took over', false]]) {
        a = fakeAgent(['ok'], WORDS);
        a.self_prompter = { stop_why: why };
        r = new PlanRunner(a);
        console.log = () => {}; await r.runNext(() => true); console.log = l;
        ok(stops ? r.failed?.kind === 'cut' && /self_preservation/.test(r.failed.why) : !r.failed, `${why}: ${stops ? 'the autopilot stops at that step' : 'the step runs again later'}`);
    }
}

// Round 9 (19 Dec): "not" before a check, at() to the middle of the block, a command the chat model
// ran itself is not run again, and the review turn names the next step.
{
    const st = autoSteps(`PLAN:
1. Store DO: !inventory CHECK: free(8) and not has("netherite_ingot", 1)`);
    ok(st[0].checks.length === 2 && st[0].checks[1].not === true && !st[0].checks[0].not && st[0].words === '', '"not" before a check is read with it, and is no words left over');
    ok(readCheck(bot2, { fn: 'has', args: ['netherite_ingot', '1'], not: true }).ok, 'not has(...): holds when he has none');
    ok(!readCheck(bot2, { fn: 'has', args: ['diamond', '1'], not: true }).ok, 'not has(...): fails when he has some');
    ok(!readCheck(bot2, { fn: 'nosuch', args: [], not: true }).ok, 'not before a check that can\'t be read does not pass');
    const b3 = { entity: { position: new Vec3(13.4, 64, 10.5) } };
    ok(readCheck(b3, { fn: 'at', args: ['10', '64', '10', '2.5'] }).ok, 'at() is measured to the middle of the block, as walks measure (2.9, not 3.4 to the corner)');
}
{
    const VIEW = `PLAN:
1. Look DO: !viewArea(0, 60, 0, 10, 70, 10) CHECK: the walls look finished
2. Walk over DO: !goToCoordinates(10, 64, 10, 1) CHECK: at(10, 64, 10, 2)`;
    a = fakeAgent(['ok'], VIEW);
    r = new PlanRunner(a);
    r.noteCommand('!viewArea(0,60,0,10,70,10)');
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(a.ran.length === 0 && r.review === 1 && a.history.added.some(t => /you ran !viewArea\(0, 60, 0, 10, 70, 10\) yourself/.test(t)), 'a step the chat model ran itself is not run again; it is judged as usual');
    ok(/^step 2 \(!goToCoordinates\(10, 64, 10, 1\)\)$/.test(r.nextAfterText(1)), `the review turn names the next step: ${r.nextAfterText(1)}`);
    a = fakeAgent(['ok'], VIEW);
    r = new PlanRunner(a);
    r.noteCommand('!viewArea(0, 60, 0, 10, 70, 10)', false);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(a.ran.length === 1, 'one the chat model ran that failed is run by the autopilot');
    a = fakeAgent(['ok'], VIEW);
    r = new PlanRunner(a);
    r.noteCommand('!viewArea(0, 60, 0, 10, 70, 10)', true, Date.now() - 11 * 60 * 1000);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(a.ran.length === 1, 'one it ran more than 10 minutes ago is run again');
    const TWO = `PLAN:
1. Logs and planks DO: !collectBlocks("oak_log", 4) !craftRecipe("oak_planks", 4) CHECK: has("oak_planks", 4)`;
    a = fakeAgent(['ok'], TWO);
    r = new PlanRunner(a);
    r.noteCommand('!collectBlocks("oak_log", 4)');
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(a.ran.length === 1 && a.ran[0] === '!craftRecipe("oak_planks", 4)', `only the rest of the step runs: ${a.ran[0]}`);
}

{
    // A command the autopilot left out is named in the failed CHECK (live on 19 Dec at 12:28).
    const FREE = `PLAN:
1. Room DO: !discard("netherrack", 40) CHECK: free(40)`;
    a = fakeAgent(['ok'], FREE);
    a.runChainRest = async (chain) => { a.ran.push(chain.map(c => c.text).join(' ')); a.last_chain_left_out.push({ text: chain[0].text, why: 'kept by the discard check: netherrack is what you build with' }); };
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.failed?.kind === 'check' && /the autopilot left out !discard\("netherrack", 40\) \(kept by the discard check/.test(r.failed.why), `a failed CHECK names what the autopilot left out: ${r.failed?.why}`);
}

{
    // Checks joined with or (live on 19 Dec at 12:43:58 the has() half alone failed the step).
    const ORS = `PLAN:
1. Look DO: !explore("gilded_blackstone", 60) CHECK: has("gilded_blackstone",1) or, in words: new gilded_blackstone or blackstone seen
2. Either DO: !stats CHECK: has("diamond", 1) or has("oak_log", 1)
3. Both DO: !stats CHECK: has("diamond", 1) and has("oak_log", 1)`;
    const st = autoSteps(ORS);
    ok(st[0].any && st[0].words && st[1].any && !st[2].any, 'checks joined with or are alternatives; with and, all must hold');
    a = fakeAgent(['ok', 'ok', 'ok'], ORS);
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.review === 1 && !r.failed && a.history.added.some(t => /did not hold \(has 0 gilded_blackstone/.test(t)), 'none of the readable ones holds: the part in words goes to the chat model to judge');
    console.log = () => {}; r.verdict('CHECK FAILED: none seen.'); console.log = l;
    a = fakeAgent(['ok', 'ok', 'ok'], ORS.replace(/^1\..*$/m, '1. Skip DO: !stats CHECK: has("oak_log", 1)'));
    r = new PlanRunner(a);
    console.log = () => {}; await r.runNext(); await r.runNext(); console.log = l;
    ok(r.done.has(2) && r.failed?.n === 3, `one alternative that holds is enough (step 2 done), and and still needs all (step 3 failed: ${r.failed?.why})`);
}

// Walk legs he has gone past (round 11). Live on 19 Dec at 13:20:49, after a restart, his greeting ran
// step 6's walk itself and the autopilot sent him 200 blocks back to step 5's spot.
{
    const ROUTE = `PLAN:
5. Leg one DO: !goToCoordinates(-650, 64, -1450, 3) CHECK: at(-650, 64, -1450, 4)
6. Leg two DO: !goToCoordinates(-600, 64, -1250, 3) CHECK: at(-600, 64, -1250, 5)
7. Chop DO: !collectBlocks("oak_log", 4) CHECK: has("*_log", 4)`;
    a = fakeAgent(['ok', 'ok', 'ok'], ROUTE);
    r = new PlanRunner(a);
    r.noteCommand('!goToCoordinates(-600, 64, -1250, 3)', true);
    bot.entity.position = new Vec3(-600.5, 64, -1250.5);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.done.has(5) && r.done.has(6) && a.ran.length === 0 && a.history.added.some(t => /you ran step 6 yourself, so step 5 before it \(walks only\) is passed, not walked back to/.test(t)),
        `step 5 (walks only) is passed and step 6 is judged from the world, with no walk back (ran: ${a.ran.join(' | ') || 'nothing'})`);
    a = fakeAgent(['ok', 'ok', 'ok'], ROUTE.replace(/^5\..*$/m, '5. Chop first DO: !collectBlocks("oak_log", 4) CHECK: has("*_log", 4)'));
    r = new PlanRunner(a);
    r.noteCommand('!goToCoordinates(-600, 64, -1250, 3)', true);
    console.log = () => {}; await r.runNext(); console.log = l;
    ok(r.done.has(5) && !r.done.has(6) && a.ran[0]?.startsWith('!collectBlocks'), 'a step that is more than walks is not passed: it runs');
}
// at() of a spot inside the ground reads the open ground over it, where a walk to it ends.
{
    const hill = { entity: { position: new Vec3(-649.5, 73, -1449.5) }, blockAt: (p) => p.y <= 72 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' } };
    const rc = readCheck(hill, { fn: 'at', args: ['-650', '64', '-1450', '4'] });
    ok(rc.ok && /the open ground over \(-650, 64, -1450\), which is inside the ground/.test(rc.said), 'at: a spot inside the ground is measured at the open ground over it: ' + rc.said);
    const open = readCheck(hill, { fn: 'at', args: ['-650', '80', '-1450', '4'] });
    ok(!open.ok && !/inside the ground/.test(open.said), 'at: an open spot is measured as it is');
}

console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
