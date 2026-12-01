// Checks for standing orders (a friend's lasting orders, kept apart from the memory, across
// restarts, and checked before a command runs) and for what happens when a reply comes back empty.
// No API calls: the model is a fake.
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { StandingOrders, keyWords, parseOrderAnswer, parseFor, parseReviewAnswer, ORDER_WORDS, SHOW_AGAIN_MS, FIT_MS, RULES_V, CHECK_PROMPT, REVIEW_PROMPT } from '../src/agent/standing_orders.js';
import { emptyReplyRetry, stuckLine, stfuNote, isSmallTalk, promisesMore, PROMISE_MS } from '../src/agent/empty_reply.js';
import { describe } from '../src/agent/reflection.js';
import { Prompter } from '../src/models/prompter.js';

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };
const dir = () => mkdtempSync(path.join(tmpdir(), 'orders-'));
const quiet = async (fn) => { const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

// A fake agent: the chat model answers the order check from a script and keeps what it was asked.
function fakeAgent(answers = [], { turns = [] } = {}) {
    const asked = [];
    const history = { turns: turns.slice(), added: [],
        getHistory() { return JSON.parse(JSON.stringify(this.turns)); },
        async add(name, content) { this.added.push({ name, content }); } };
    const recorded = [];
    const agent = {
        name: 'Yosi', history,
        experience: { record: (kind, data) => recorded.push({ kind, ...data }) },
        prompter: { chat_model: { async sendRequest(t, prompt) {
            asked.push({ turns: t, prompt });
            const a = answers.shift();
            if (a instanceof Error) throw a;
            return a ?? 'NONE';
        } } },
    };
    return { agent, asked, history, recorded };
}

// ---------- the words an order and a command share ----------
const kw = t => [...keyWords(t)].sort().join(',');
ok(kw("Don't kill the cows; they're for the cow pen.") === 'cow,kill,pen', 'order words: "kill", "cow" (from cows and cow), "pen"; no stop words or contractions: ' + kw("Don't kill the cows; they're for the cow pen."));
ok(kw('!attack("cow")') === 'attack,cow', 'command words: the command and its argument: ' + kw('!attack("cow")'));
ok(kw('!collectBlocks("oak_log", 10)') === 'block,collect,log,oak', 'identifiers are split (collectBlocks, oak_log) and numbers dropped: ' + kw('!collectBlocks("oak_log", 10)'));
ok(kw('NO digging/building unless told') === 'build,dig', '"digging" and "building" stem to dig and build: ' + kw('NO digging/building unless told'));
ok(kw('!newAction("Kill 2 cows for leather")') === 'cow,kill,leather', '!newAction: its task words, not "new action": ' + kw('!newAction("Kill 2 cows for leather")'));

// ---------- which lines go to the check ----------
{
    const { agent } = fakeAgent();
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    ok(o.worthChecking("remember. dont kill them. you're making a cow pen"), 'Simon\'s 19:56:36 line has order words, so it is checked');
    ok(o.worthChecking('NO digging/building unless told') && o.worthChecking('never go toward the cottage when I tell you to stay away') && o.worthChecking('from now on ask before you give stuff away'), '"no digging", "never", "from now on" are order words');
    ok(o.worthChecking('you can kill the cows now') && o.worthChecking("it's ok to dig there now"), 'a line that may lift an order is checked too');
    ok(!o.worthChecking('GET WHEAT. FIND COWS. PUT COWS IN COW PEN.') && !o.worthChecking('nice') && !o.worthChecking(''), 'a task with no order words is not checked while no order is kept');
    o.apply([{ op: 'add', text: "Don't kill the cows; they're for the cow pen." }], 'Backcraft_', 'remember. dont kill them', Date.parse('2026-11-30T19:56:36Z'));
    ok(o.worthChecking('GET WHEAT. FIND COWS. PUT COWS IN COW PEN.'), 'once an order about cows is kept, a line about cows is checked (it may change it)');
    ok(!o.worthChecking('get the wheat'), '...but a line about something else is not');
}

// ---------- reading the check's answer ----------
ok(JSON.stringify(parseOrderAnswer("ADD: Don't kill the cows.")) === JSON.stringify([{ op: 'add', text: "Don't kill the cows." }]), 'ADD is read');
ok(JSON.stringify(parseOrderAnswer('REPLACE 2: Dig only for XP, never in the cottage.\nDROP 3: he allowed it')) === JSON.stringify([{ op: 'replace', n: 2, text: 'Dig only for XP, never in the cottage.' }, { op: 'drop', n: 3 }]), 'REPLACE and DROP, one per line');
ok(parseOrderAnswer('NONE').length === 0 && parseOrderAnswer('NONE, this is a task.').length === 0 && parseOrderAnswer('').length === 0, 'NONE (with or without a reason) is no change');
ok(parseOrderAnswer('1. ADD: Always close the gate.')[0]?.text === 'Always close the gate.', 'a numbered line is read too');
ok(parseOrderAnswer('ADD: ' + 'x'.repeat(400))[0].text.length <= 220, 'an order is at most 220 characters');

// ---------- the check, kept across a restart ----------
{
    const folder = dir();
    const turns = [
        { role: 'user', content: 'Backcraft_: build a cow pen and put the cows in it' },
        { role: 'assistant', content: "On it, I'll build the pen first." },
        { role: 'system', content: 'Action output: ...' },
    ];
    const { agent, asked, history, recorded } = fakeAgent(["ADD: Don't kill the cows; they're for the cow pen."], { turns });
    const o = await quiet(() => new StandingOrders(agent, { dir: folder }));
    const done = await quiet(() => o.notePlayerMessage('Backcraft_', "remember. dont kill them. you're making a cow pen"));
    ok(done?.length === 1 && o.orders[0]?.text === "Don't kill the cows; they're for the cow pen.", 'the check\'s ADD becomes a standing order');
    ok(o.orders[0].said === "remember. dont kill them. you're making a cow pen" && o.orders[0].from === 'Backcraft_', 'the friend\'s own words and name are kept with it');
    ok(asked.length === 1 && asked[0].turns.length === 0, 'the check is one utility prompt (no turns: the base model)');
    const p = asked[0].prompt;
    ok(p.includes('Backcraft_: build a cow pen') && p.includes("Yosi: On it, I'll build the pen first.") && !p.includes('Action output'), 'the check sees the recent conversation (who "them" is), not system lines');
    ok(p.includes('What Backcraft_ just said: "remember. dont kill them. you\'re making a cow pen"') && p.includes('(none yet)'), 'the check sees the line and the orders kept so far');
    ok(history.added.some(a => a.name === 'system' && a.content.includes("kept: Don't kill the cows")), 'he is told the order is kept, so his reply can say so');
    ok(recorded.some(r => r.kind === 'order' && r.op === 'add'), 'the experience log has it (for the look-back and !think)');
    ok(existsSync(path.join(folder, 'standing_orders.json')), 'saved to learned/standing_orders.json');
    const again = await quiet(() => new StandingOrders(fakeAgent().agent, { dir: folder }));
    ok(again.orders.length === 1 && again.orders[0].text === o.orders[0].text, 'after a restart the order is still there');
    ok(again.next_id > again.orders[0].id, 'new orders after a restart get new ids');
}

// ---------- changes go through one at a time, by the list's numbers ----------
{
    const { agent, asked } = fakeAgent(['ADD: Never dig in the cottage.', 'ADD: Always close the pen gate.', 'REPLACE 1: Dig in the cottage only when Backcraft_ says so.\nDROP 2: he no longer minds']);
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    o.notePlayerMessage('Backcraft_', 'never dig in the cottage');
    o.notePlayerMessage('Backcraft_', 'always close the pen gate');
    await quiet(() => o.notePlayerMessage('Backcraft_', 'you can dig in the cottage when I say so, and forget about the gate'));
    ok(asked[1].prompt.includes('1. Never dig in the cottage.'), 'the second check saw the first one\'s order (they run one at a time)');
    ok(asked[2].prompt.includes('2. Always close the pen gate.'), 'the third saw both');
    ok(o.orders.length === 1 && o.orders[0].text === 'Dig in the cottage only when Backcraft_ says so.', 'REPLACE 1 and DROP 2 apply to the list the check saw: ' + JSON.stringify(o.orders.map(x => x.text)));
    ok(o.orders[0].said.startsWith('you can dig in the cottage'), 'a changed order keeps the words that changed it');
}
{
    const { agent } = fakeAgent([new Error('overloaded')]);
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    const r = await quiet(() => o.notePlayerMessage('Backcraft_', 'never dig here'));
    ok(r === null && o.orders.length === 0, 'a failed check changes nothing and throws nothing');
    const { agent: a2 } = fakeAgent(['ADD: Never dig here.', 'ADD: never dig here.']);
    const o2 = await quiet(() => new StandingOrders(a2, { dir: dir() }));
    await quiet(() => o2.notePlayerMessage('Backcraft_', 'never dig here'));
    await quiet(() => o2.notePlayerMessage('Backcraft_', 'NEVER dig here!!'));
    ok(o2.orders.length === 1, 'the same order twice is kept once');
}
{
    const folder = dir();
    writeFileSync(path.join(folder, 'standing_orders.json'), '{broken');
    const o = await quiet(() => new StandingOrders(fakeAgent().agent, { dir: folder }));
    ok(o.orders.length === 0 && existsSync(path.join(folder, 'standing_orders.json.broken')), 'a broken file is kept as .broken, not overwritten');
}

// ---------- shown in his prompts ----------
{
    const { agent } = fakeAgent();
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    ok(o.promptText() === '' && o.thinkText() === '', 'no orders: nothing in the prompt');
    o.apply([{ op: 'add', text: "Don't kill the cows; they're for the cow pen." }], 'Backcraft_', "remember. dont kill them. you're making a cow pen", Date.parse('2026-11-30T19:56:36Z'));
    const t = o.promptText();
    ok(t.includes('never trimmed') && t.includes("1. Don't kill the cows; they're for the cow pen. (Backcraft_, 30 Nov 19:56: \"remember. dont kill them. you're making a cow pen\")"), 'the prompt shows each order with who said it, when, and their words: ' + t);
    ok(o.thinkText().startsWith('STANDING ORDERS FROM THE FRIENDS') && o.thinkText().includes('a plan must keep to them'), 'stepping back shows them too');
    agent.orders = o;
    agent.history.memory = 'Base at (-575,64,-746).';
    const prompt = await quiet(() => Prompter.prototype.replaceStrings.call({ agent, chat_model: {} }, "Summarized memory:'$MEMORY'\n$STANDING_ORDERSConversation Begin:", []));
    ok(prompt.startsWith("Summarized memory:'Base at (-575,64,-746).'\nStanding orders from your friends") && prompt.endsWith('lessons):\n1. Don\'t kill the cows; they\'re for the cow pen. (Backcraft_, 30 Nov 19:56: "remember. dont kill them. you\'re making a cow pen")\nConversation Begin:'), 'the chat prompt\'s $STANDING_ORDERS comes right after the memory: ' + JSON.stringify(prompt.slice(-120)));
    const profile = JSON.parse(readFileSync(new URL('../profiles/companion.json', import.meta.url)));
    ok(profile.conversing.includes("'$MEMORY'\n$STANDING_ORDERS") && profile.coding.includes("'$MEMORY'\n$STANDING_ORDERS"), 'Yosi\'s chat and coding prompts both have it, in their slow (cached) part');
    ok(profile.conversing.indexOf('$STANDING_ORDERS') < profile.conversing.lastIndexOf('$CACHE_SPLIT'), '...before the part that changes every turn');
}

// ---------- checked before a command runs ----------
{
    const { agent, recorded } = fakeAgent();
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    o.apply([{ op: 'add', text: "Don't kill the cows; they're for the cow pen." }], 'Backcraft_', 'remember. dont kill them', 0);
    const t0 = Date.parse('2026-12-01T09:00:00Z');
    const n1 = await quiet(() => o.checkCommand('!attack', 'Leather time. !attack("cow")', t0));
    ok(n1 && n1.includes('your command has not run yet') && n1.includes("Don't kill the cows") && n1.includes('!attack("cow")') && n1.includes('SAME'), 'a command that names the cows is held and the order shown: ' + n1);
    ok(recorded.some(r => r.kind === 'order_check'), 'the hold is in the experience log');
    ok(await quiet(() => o.checkCommand('!attack', '!attack("cow")', t0 + 60000)) === null, 'the same order is not shown again before the same command for 20 minutes (SAME goes through)');
    ok(await quiet(() => o.checkCommand('!attack', '!attack("cow")', t0 + SHOW_AGAIN_MS + 1)) !== null, '...and is shown again after that');
    ok(await quiet(() => o.checkCommand('!newAction', 'I\'ll get leather. !newAction("kill 2 cows for leather")', t0)) === null, '!newAction is not held: the code prompt shows the orders to the code writer');
    ok(await quiet(() => o.checkCommand('!goal', '!goal("kill 2 cows for leather")', t0)) === null, '!goal is not held by the order check: its steps are checked as they run');
    ok(await quiet(() => o.checkCommand('!goToCoordinates', '!goToCoordinates(-631, 64, -733, 1)', t0)) === null, 'a command with nothing in common is not held');
    ok(await quiet(() => o.checkCommand('!collectBlocks', 'Getting wheat for the cows. !collectBlocks("wheat", 10)', t0)) === null, 'words before the command don\'t count: only the call is checked');
    const empty = await quiet(() => new StandingOrders(fakeAgent().agent, { dir: dir() }));
    ok(empty.checkCommand('!attack', '!attack("cow")', t0) === null, 'no orders: nothing is held');
}
// ---------- FOR lines: which commands an order is checked before ----------
const CMDS = ['attack', 'useOn', 'collectBlocks', 'goToCoordinates', 'runSkill', 'newAction', 'discard', 'givePlayer', 'placeHere', 'fillBox', 'clearBlocks'];
{
    const f = parseFor('attack, newAction | cows, the pen', CMDS);
    ok(JSON.stringify(f) === JSON.stringify({ commands: ['attack', 'newAction'], things: ['cows', 'the pen'] }), 'a FOR line: the commands and the things: ' + JSON.stringify(f));
    ok(JSON.stringify(parseFor('!Attack, !useOn("x"), fly | ', CMDS).commands) === JSON.stringify(['attack', 'useOn']), 'any case, with "!" or a call, and a name that is no command of his is left out');
    ok(JSON.stringify(parseFor('none | nothing', CMDS)) === JSON.stringify({ commands: [], things: [] }), '"none | nothing" is no command and no thing');
    const changes = parseOrderAnswer("ADD: Don't kill the cows; they're for the pen.\nFOR: attack | cows\nREPLACE 2: Close the gate.\nFOR: none | the pen gate\nDROP 3: allowed", CMDS);
    ok(changes.length === 3 && changes[0].for?.commands.join() === 'attack' && changes[0].for.things.join() === 'cows' && changes[1].for?.things.join() === 'the pen gate' && !changes[2].for, 'each ADD or REPLACE gets the FOR line after it: ' + JSON.stringify(changes));
    ok(parseOrderAnswer('FOR: attack | cows').length === 0, 'a FOR line with no change before it is nothing');
    ok(CHECK_PROMPT.includes("$NAME's commands: $COMMANDS") && CHECK_PROMPT.includes('FOR: <the commands above') && CHECK_PROMPT.includes('a threat, a joke or a punishment') && CHECK_PROMPT.includes('a request to remember where something is'), 'the check asks for a FOR line and says a goal, a threat or a place name is no order');
    ok(CHECK_PROMPT.includes('Only the friend\'s own words below can do that'), 'only the friend\'s own line can make an order, not the conversation around it');
    ok(CHECK_PROMPT.includes('a warning or advice about what could happen') && CHECK_PROMPT.includes("never add an action, a step or a permission they didn't give"), 'a warning is no order, and an order adds nothing the friend didn\'t say (12:19:54)');
    const r = parseReviewAnswer('KEEP 1 FOR: attack | cows\nDROP 2: a goal, not a rule\n- KEEP 3\nDROP 4 - a threat', CMDS);
    ok(r.length === 4 && r[0].for?.commands.join() === 'attack' && r[1].op === 'drop' && r[1].why === 'a goal, not a rule' && r[2].op === 'keep' && r[2].for === null && r[3].why === 'a threat', 'the review\'s answer: KEEP with its FOR line, DROP with why: ' + JSON.stringify(r));
}
{
    // Live on 1 Dec: the cow order held !useOn("wheat_seeds", "farmland") through the word "wheat".
    const { agent } = fakeAgent();
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    o.setCommands(CMDS.map(c => '!' + c));
    ok(o.commands.includes('attack') && !o.commands.includes('!attack'), 'his commands are kept without "!"');
    await quiet(() => o.apply([{ op: 'add', text: "Don't kill the cows; breed them with wheat.", for: { commands: ['attack'], things: ['cows'] } }], 'Backcraft_', 'dont kill them. breed them with wheat', 0));
    ok(o.orders[0].rules_v === RULES_V && o.orders[0].for.commands.join() === 'attack', 'an order kept with a FOR line is kept under the new rules');
    const t0 = Date.parse('2026-12-01T12:00:00Z');
    ok(o.checkCommand('!useOn', '!useOn("wheat_seeds", "farmland")', t0) === null, 'planting seeds is not held for the cow order, though both say wheat');
    ok(o.checkCommand('!collectBlocks', '!collectBlocks("wheat", 9)', t0) === null, 'nor harvesting wheat');
    ok(o.checkCommand('!attack', '!attack("zombie")', t0) === null, '!attack on a zombie: the order is about cows');
    const n = o.checkCommand('!attack', '!attack("cow")', t0);
    ok(n && n.includes("Don't kill the cows") && o.last_hold?.keys.length === 1, '!attack("cow") is held: ' + n);
    o.noteFits(o.last_hold, t0 + 1000);
    ok(o.checkCommand('!attack', '!attack("cow")', t0 + SHOW_AGAIN_MS + 1) === null, 'after he answered SAME, that order is not shown before !attack on cows for 3 hours...');
    ok(o.checkCommand('!attack', '!attack("cow")', t0 + FIT_MS + 2000) !== null, '...and is shown again after that');
    o.apply([{ op: 'add', text: 'Never dig inside the cottage.', for: { commands: ['collectBlocks', 'clearBlocks', 'runSkill'], things: [] } }], 'Backcraft_', 'never dig inside the cottage', 0);
    ok(o.checkCommand('!clearBlocks', '!clearBlocks(1, 64, 1, 3, 64, 3)', t0) !== null, 'an order with no things is checked before every command its FOR line names');
    ok(o.checkCommand('!goToCoordinates', '!goToCoordinates(-631, 64, -733, 1)', t0) === null, '...and not before others');
    o.apply([{ op: 'add', text: 'Keep the pen gate closed.', for: { commands: ['placeHere'], things: ['pen gate'] } }], 'Backcraft_', 'keep the gate closed', 0);
    agent.learning = { skills: { fixPenGate: { description: 'Rebuilds the cow pen gate', code: '' } } };
    ok(o.checkCommand('!runSkill', '!runSkill("fixPenGate", "x=-631")', t0) !== null, 'a saved skill about the gate is held for the gate order (its name and description say what it does)');
    ok(o.checkCommand('!runSkill', '!runSkill("plantWheat", "")', t0 + 1) === null, '...one about something else is not');
    const untagged = await quiet(() => new StandingOrders(fakeAgent().agent, { dir: dir() }));
    untagged.apply([{ op: 'add', text: "Don't kill the cows." }], 'Backcraft_', 'dont kill them', 0);
    ok(untagged.checkCommand('!attack', '!attack("cow")', t0) !== null && untagged.checkCommand('!goToCoordinates', '!goToCoordinates(1,2,3,1)', t0) === null, 'an order with no FOR line yet is checked by shared words, as before');
}
{
    // The once-over of orders kept under the old rules: live on 1 Dec the first start kept a goal,
    // a threat, a job and a place name.
    const folder = dir();
    const { agent, asked, history, recorded } = fakeAgent(["KEEP 1 FOR: attack | cows\nDROP 2: a goal\nDROP 3: a threat\nDROP 4: a job\nDROP 5: a place name"]);
    const o = await quiet(() => new StandingOrders(agent, { dir: folder }));
    o.setCommands(CMDS);
    for (const [text, said] of [["Don't kill the cows.", 'dont kill them'], ['Enchant all your diamond gear.', 'remember. you also need to enchant your diamond stuff'],
        ['Every time you mess up, Backcraft_ will kill you.', 'every time you mess up i kill you'], ['Build the cow pen near x -627 z -745.', 'i propose the pen near x:-627 z:-745'],
        ["Remember this location as 'the cottage'.", 'remember this location as the cottage'], ['Always close the gate.', 'always close the gate']])
        o.apply([{ op: 'add', text }], 'Backcraft_', said, 0);
    const r = await quiet(() => o.reviewOnce());
    ok(asked.length === 1 && asked[0].prompt.includes('were kept under looser rules') && asked[0].prompt.includes('6. Always close the gate.') && asked[0].prompt.includes("Yosi's commands: attack, useOn"), 'one check for all the orders kept under the old rules, with his commands');
    ok(r?.kept === 1 && r.dropped === 4, 'one kept, four dropped: ' + JSON.stringify(r));
    ok(o.orders.map(x => x.text).join(' | ') === "Don't kill the cows. | Always close the gate.", 'the goal, the threat, the job and the place name are gone; the one it didn\'t answer for stays: ' + o.orders.map(x => x.text).join(' | '));
    ok(o.orders[0].rules_v === RULES_V && o.orders[0].for.things.join() === 'cows' && !o.orders[1].rules_v, 'the kept one has its FOR line; the unanswered one is looked at again next start');
    ok(history.added.some(a => a.content.includes('no longer kept') && a.content.includes('Enchant all your diamond gear')), 'he is told which are no longer kept');
    ok(recorded.filter(x => x.kind === 'order' && x.op === 'drop' && x.review).length === 4, 'the drops are in his saved log');
    const again = await quiet(() => new StandingOrders(fakeAgent(['KEEP 1 FOR: none | the gate']).agent, { dir: folder }));
    ok(again.orders.length === 2, 'saved: after a restart the dropped ones stay gone');
    const asked2 = [];
    again.agent.prompter.chat_model.sendRequest = async (t, p) => { asked2.push(p); return 'KEEP 1 FOR: none | the gate'; };
    await quiet(() => again.reviewOnce());
    ok(asked2.length === 1 && asked2[0].includes('1. Always close the gate.') && !asked2[0].includes("Don't kill the cows. (Backcraft_"), 'next start only the unanswered one is looked at');
    ok(await quiet(() => again.reviewOnce()) === null, 'with all orders under the new rules, nothing is asked');
}
{
    // Orders kept under rules 2 are checked once more under 3 (a warning is not an order): the
    // review at 12:59:18 on 1 Dec kept the sheep order Simon's warning had become at 12:19:54.
    const folder = dir();
    const { agent, asked } = fakeAgent(['KEEP 1 FOR: attack | cows\nDROP 2: a warning about what could happen, not a rule']);
    const o = await quiet(() => new StandingOrders(agent, { dir: folder }));
    o.setCommands(CMDS);
    o.apply([{ op: 'add', text: "Don't kill or hunt the cows at all until the cow pen is built.", for: { commands: ['attack'], things: ['cows'] } }], 'Backcraft_', 'THE WHOLE POINT IS FIRST PEN AND THEN COWS', 0);
    o.apply([{ op: 'add', text: "Be careful not to kill the cow when killing the sheep that block the gate; kill the sheep carefully, targeting only sheep, so the cow isn't killed by mistake.", for: { commands: ['attack'], things: ['sheep', 'the cow', 'the gate'] } }],
        'Backcraft_', 'the sheep are the problem. they keep blocking the gate. if you kill them wrongly, you might end up killing the cow', 0);
    for (const x of o.orders) x.rules_v = 2;
    ok(RULES_V === 3 && o.orders.every(x => x.rules_v < RULES_V), 'orders kept under rules 2 are older than the rules now');
    const r = await quiet(() => o.reviewOnce());
    ok(asked.length === 1 && asked[0].prompt.includes('a warning or advice about what could happen') && asked[0].prompt.includes('never add an action, a step or a permission'), 'they are checked once more, against the rules with the warning in them');
    ok(r?.kept === 1 && r.dropped === 1 && o.orders.length === 1 && o.orders[0].text.startsWith("Don't kill or hunt the cows") && o.orders[0].rules_v === RULES_V, 'the cow order stays, the warning turned into a kill rule goes');
}
{
    const { agent } = fakeAgent([new Error('overloaded')]);
    const o = await quiet(() => new StandingOrders(agent, { dir: dir() }));
    o.apply([{ op: 'add', text: 'Never dig here.' }], 'Backcraft_', 'never dig here', 0);
    ok(await quiet(() => o.reviewOnce()) === null && o.orders.length === 1, 'a failed review changes nothing');
    ok(REVIEW_PROMPT.includes('Keep an order when you are unsure'), 'the review keeps what it is unsure of');
}
ok(describe({ t: '2026-11-30T19:56:40Z', kind: 'order', op: 'add', from: 'Backcraft_', text: "Don't kill the cows.", said: 'remember. dont kill them' }) === '19:56:40 STANDING ORDER KEPT from Backcraft_: "Don\'t kill the cows.", after "remember. dont kill them"', 'the look-back reads a kept order');

// ---------- empty replies ----------
ok(isSmallTalk('ok') && isSmallTalk('lol nice') && isSmallTalk('thanks!') && isSmallTalk('got it') && isSmallTalk(''), 'small talk needs no answer');
ok(!isSmallTalk("THEY'RE RIPE") && !isSmallTalk('why are you still looking for sugar cane???') && !isSmallTalk('ok?') && !isSmallTalk('stop'), 'a short line that says something is not small talk');
const lines = {
    promise: "Fair question, Backcraft_, I was still hunting sugar cane when I should've called it. I've got 12 paper, which covers the books, so the cane isn't needed anymore. I'm stopping the search here, and I'll deal with the leather for the books next.",
    pausing: "Alright, pausing. I'm not going to touch the field while you look at it. Good luck with the fix, and holler if you want me back on it.",
    waiting: "Still the same wheat above me, and the hoe keeps not breaking it. I'm done poking at this one block. I'll stop and wait for Backcraft_ to look at the field.",
    asking: 'Want me to go get leather next?',
    done: 'Stopping it now, Backcraft_.',
};
ok(promisesMore(lines.promise), 'the 20:30:05 line promises more ("I\'ll deal with the leather next")');
ok(!promisesMore(lines.pausing) && !promisesMore(lines.waiting), 'pausing or waiting for the friend (20:37:30, 20:35:55) is no promise');
ok(!promisesMore(lines.asking) && !promisesMore(lines.done), 'a question, or a plain "stopping it now", is no promise');

const now = Date.parse('2026-11-30T20:30:06Z');
const base = { reason: 'blank', self_prompt: false, from_other_bot: false, goal_active: false, goal: '', source: 'Backcraft_',
    message: 'why are you still looking for sugar cane???', answered: true, last_said: { text: lines.promise, time: now - 1000 }, busy: false, nudged: null, now };
let r = emptyReplyRetry(base);
ok(r?.kind === 'promise' && r.again && r.note.startsWith(`You said "I'm stopping the search here, and I'll deal with the leather for the books next."`) && r.note.includes('nothing is running'), '20:30:05: a tab after "I\'ll deal with the leather next" and !stop gets one more try, quoting the promise: ' + r?.note);
ok(emptyReplyRetry({ ...base, last_said: { text: lines.pausing, time: now - 1000 } }) === null, '20:37:32: a tab after "Alright, pausing... holler if you want me back" stays quiet');
ok(emptyReplyRetry({ ...base, last_said: { text: lines.waiting, time: now - 1000 } }) === null, '20:35:58: a tab after "I\'ll stop and wait for Backcraft_" stays quiet');
ok(emptyReplyRetry({ ...base, busy: true }) === null, 'a promise while an action runs: it is happening, stay quiet');
ok(emptyReplyRetry({ ...base, goal_active: true }) === null, 'a promise while a goal runs: the goal loop carries on, stay quiet');
ok(emptyReplyRetry({ ...base, last_said: { text: lines.promise, time: now - PROMISE_MS - 1 } }) === null, 'a promise older than 3 minutes is not brought up again');
ok(emptyReplyRetry({ ...base, nudged: lines.promise }) === null, 'the same promise gets the note once');
for (const reason of ['superseded', 'budget', 'failed'])
    ok(emptyReplyRetry({ ...base, reason, answered: false }) === null, `${reason}: no second try (${reason === 'superseded' ? 'the newer message gets the reply' : reason === 'budget' ? 'he has said the budget is used up' : 'every try already failed'})`);
ok(emptyReplyRetry({ ...base, from_other_bot: true, answered: false }) === null, 'another bot\'s message: silence is fine');
r = emptyReplyRetry({ ...base, answered: false, last_said: null });
ok(r?.kind === 'unanswered' && r.again && r.note.includes('Backcraft_ said "why are you still looking for sugar cane???"'), 'a friend\'s question he has said nothing to gets one more try: ' + r?.note);
ok(emptyReplyRetry({ ...base, answered: false, message: 'ok', last_said: null }) === null, '"ok" needs no answer');
r = emptyReplyRetry({ ...base, self_prompt: true, goal_active: true, goal: 'get 15 bookshelves', source: 'system', message: 'You are self-prompting...', answered: false });
ok(r?.kind === 'goal' && !r.again && r.note.includes('get 15 bookshelves') && r.note.includes('!endGoal'), 'an empty goal turn: the note goes in for the loop\'s next turn (it asks again by itself)');
ok(stuckLine({ ...base, reason: 'none', answered: false }).startsWith('Sorry Backcraft_, I got stuck'), 'no text at all, twice, for a friend\'s question: he says he\'s stuck');
ok(stuckLine({ ...base, reason: 'failed', answered: false }) !== '', '...and when every try failed');
ok(stuckLine({ ...base, reason: 'blank', answered: false }) === '', 'a tab twice is his answer: no stuck line');
ok(stuckLine({ ...base, reason: 'none', answered: true }) === '' && stuckLine({ ...base, reason: 'none', answered: false, self_prompt: true }) === '' && stuckLine({ ...base, reason: 'none', answered: false, message: 'thanks' }) === '', 'no stuck line once he has answered, on his own turns, or for small talk');

// ---------- !stfu ----------
ok(stfuNote({ self_prompt: false, last_player_message: null }) === null, '!stfu in a reply to a friend runs');
ok(/Not run: !stfu/.test(stfuNote({ self_prompt: true, last_player_message: { text: 'get wheat', time: now - 1000 }, now }) || ''), '20:28:21: !stfu on his own goal turn, with no friend asking for quiet, does not run');
ok(stfuNote({ self_prompt: true, last_player_message: { text: 'shut up for a bit, too much chat', time: now - 60000 }, now }) === null, '...but it runs when a friend asked for quiet in the last 5 minutes');
ok(stfuNote({ self_prompt: true, last_player_message: { text: 'be quiet', time: now - 10 * 60000 }, now }) !== null, '...not 10 minutes later');

// ---------- the empty reason reaches the agent ----------
{
    const fake = { agent: { name: 'Yosi' }, profile: { conversing: 'x' }, convo_examples: null, most_recent_msg_time: 0, cooldown: 0, last_prompt_time: 0,
        async checkCooldown() {}, async replaceStrings(p) { return p; }, async _saveLog() {} };
    const msgs = [{ role: 'assistant', content: 'hi' }];
    fake.chat_model = { async sendRequest(t) { this.kinds = this.kinds || new WeakMap(); this.kinds.set(t, 'none'); return ''; }, replyKind(t) { return this.kinds?.get(t) || null; } };
    fake.promptConvo = Prompter.prototype.promptConvo; fake.emptyReason = Prompter.prototype.emptyReason;
    ok(await fake.promptConvo(msgs) === '' && fake.emptyReason(msgs) === 'none', 'a reply with no text: promptConvo says why ("none")');
    const m2 = [{ role: 'assistant', content: 'hi' }];
    fake.chat_model = { async sendRequest() { return '\t'; } };
    ok(await fake.promptConvo(m2) === '' && fake.emptyReason(m2) === 'blank', 'a tab: "blank"');
    const m3 = [{ role: 'assistant', content: 'hi' }];
    fake.chat_model = { async sendRequest() { fake.most_recent_msg_time = Date.now() + 5; return 'old answer'; } };
    ok(await quiet(() => fake.promptConvo(m3)) === '' && fake.emptyReason(m3) === 'superseded', 'a newer message took over: "superseded"');
    const m4 = [{ role: 'assistant', content: 'hi' }];
    fake.chat_model = { async sendRequest() { throw new Error('boom'); } };
    ok(await quiet(() => fake.promptConvo(m4)) === '' && fake.emptyReason(m4) === 'failed', 'every try failed: "failed"');
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll standing order and empty reply checks passed');
process.exit(bad ? 1 : 0);
