// Checks for stepping back (!think), research (!research), the game's own data (!lookup), and
// the failure detection that starts a step back by itself. No API calls: the models are fakes.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { findNames, factsFor, gameFactsText, briefFactsText } from '../src/agent/game_facts.js';
import { Claude, finalText, sourcesOf } from '../src/models/claude.js';
import { SpendTracker } from '../src/models/spend_tracker.js';
import { Research, questionMatch } from '../src/agent/research.js';
import { Thinker } from '../src/agent/think.js';
import { looksFailed, repeatNote } from '../src/agent/learning.js';
import { describe } from '../src/agent/reflection.js';
await import('../src/agent/commands/index.js'); // first, as the agent loads them (actions.js and queries.js import each other through it)
const { actionsList } = await import('../src/agent/commands/actions.js');

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key'; // the fakes below never send it
let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };
const V = '1.21.11';
const dir = () => mkdtempSync(path.join(tmpdir(), 'think-'));

// ---------- the game's own data ----------
ok(findNames(V, 'Make 15 bookshelves for the enchanting table, I need books').join() === 'bookshelf,enchanting_table,book', 'names in plain words, plurals included: ' + findNames(V, 'Make 15 bookshelves for the enchanting table, I need books'));
ok(findNames(V, "a Bottle o' Enchanting").join() === 'experience_bottle', 'display names that differ from the id');
ok(findNames(V, 'how do I get to the end and kill the ender dragon').join() === 'the_end,ender_dragon', 'multi-word names, and "the"/"how" are no names');
const shelf = factsFor(V, 'bookshelf');
ok(shelf.includes('6 any planks + 3 book -> 1 bookshelf (needs a crafting table)'), 'the 12 bookshelf recipes are one, with "any planks": ' + shelf);
ok(shelf.includes('drops: 3 book (without Silk Touch). With Silk Touch: bookshelf'), 'a bookshelf drops 3 books, itself only with Silk Touch');
ok(factsFor(V, 'book').includes('3 paper + 1 leather -> 1 book (fits the 2x2 inventory grid)'), 'a book is 3 paper + 1 leather (he thought 3 leather at 18:53 on 30 Nov)');
const ore = factsFor(V, 'diamond_ore');
ok(ore.includes('Needs a pickaxe to drop anything: iron, diamond, netherite') && !/1-2|50%|0\.5/.test(ore), 'diamond ore needs an iron pickaxe or better; no made-up counts or chances: ' + ore);
ok(!/%|1\/3|0\.33/.test(factsFor(V, 'gravel')), 'no drop chances for blocks (minecraft-data has flint at 1/3, the game 10%)');
ok(factsFor(V, 'leather').includes('dropped by cow'), 'where an item comes from');
ok(factsFor(V, 'mending').includes("can't be combined with infinity") && factsFor(V, 'mending').includes('never from the enchanting table'), 'enchantment conflicts and treasure');
ok(factsFor(V, 'diamond_pickaxe').includes('Efficiency V') && factsFor(V, 'diamond_pickaxe').includes('durability 1561'), 'an item\'s durability and the enchantments it takes');
ok(factsFor(V, 'glass').includes('Smelted from sand') && factsFor(V, 'glass').includes('drops nothing without Silk Touch'), 'smelting, and a block that drops nothing without Silk Touch');
const brief = briefFactsText(V, 'best enchants on all diamond gear: 15 bookshelves around the enchanting table, lapis, XP. Shelves need leather (cows)+paper (sugar cane).', { max: 6, maxChars: 900 });
ok(/- bookshelf: [^\n]*\n- book: 3 paper \+ 1 leather/.test(brief), 'goal facts: the book recipe right after the bookshelf it goes into: ' + brief);
ok(brief.length <= 900 && !brief.includes('1 diamond block -> 9 diamond'), 'goal facts are short, and leave out unpacking a storage block');
ok(gameFactsText(V, 'nothing here at all') === '' && gameFactsText('0.0.1', 'bookshelf') === '', 'nothing named, or an unknown version: no facts');

// ---------- answers with web tools ----------
const content = [
    { type: 'text', text: 'Let me search for that.' },
    { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'bookshelf enchanting' } },
    { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', url: 'https://minecraft.wiki/w/Enchanting_Table', title: 'Enchanting Table' }, { type: 'web_search_result', url: 'https://minecraft.wiki/w/Bookshelf', title: 'Bookshelf' }] },
    { type: 'text', text: 'Up to 15 bookshelves count, ', citations: [{ type: 'web_search_result_location', url: 'https://minecraft.wiki/w/Enchanting_Table', title: 'Enchanting Table', cited_text: '...' }] },
    { type: 'text', text: 'with one block of air between them and the table.' },
];
ok(finalText(content) === 'Up to 15 bookshelves count, with one block of air between them and the table.', 'the answer is the text after the last search, not "Let me search"');
ok(JSON.stringify(sourcesOf(content)) === JSON.stringify([{ url: 'https://minecraft.wiki/w/Enchanting_Table', title: 'Enchanting Table' }]), 'sources: the cited page');
ok(sourcesOf([content[2], { type: 'text', text: 'x' }]).length === 2, 'sources: the top search results when nothing is cited');
ok(finalText([{ type: 'thinking', thinking: '' }, { type: 'text', text: 'plan' }]) === 'plan', 'thinking blocks are not the answer');

const st = new SpendTracker(dir());
const base = st.costOf('claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 100 });
ok(Math.abs(st.costOf('claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } }) - base - 0.02) < 1e-9, 'each web search adds 1 cent to the spend; reading a page only its tokens');

// Claude.ask: its own request, spend recorded, pause_turn followed, a failing Opus handed to the base model.
function fakeClaude(script, { budget = null } = {}) {
    const c = new Claude('claude-sonnet-5-5', null, { max_tokens: 16000, budget: budget || { monthly_usd: 85, dir: dir() }, upgrade: { model: 'claude-opus-5-5', share: 0.5 } });
    c.sent = [];
    c.anthropic = { messages: { create: async (body) => { c.sent.push(JSON.parse(JSON.stringify(body))); const s = script.shift(); if (s instanceof Error) throw s; return s; } } };
    return c;
}
const usage = { input_tokens: 2000, output_tokens: 300, server_tool_use: { web_search_requests: 1 } };
let c = fakeClaude([
    { content: [content[1], content[2]], stop_reason: 'pause_turn', usage, model: 'claude-opus-5-5' },
    { content: content.slice(3), stop_reason: 'end_turn', usage: { input_tokens: 3000, output_tokens: 200 }, model: 'claude-opus-5-5' },
]);
let r = await c.ask({ system: 'S', user: 'Q', model: 'claude-opus-5-5', effort: 'medium', tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 2, allowed_domains: ['minecraft.wiki'] }], max_tokens: 16000, label: 'test' });
ok(r.text === 'Up to 15 bookshelves count, with one block of air between them and the table.' && r.model === 'claude-opus-5-5', 'ask: the answer after a paused search');
ok(c.sent.length === 2 && c.sent[1].messages.length === 2 && c.sent[1].messages[1].role === 'assistant', 'ask: a paused turn is sent back to finish');
ok(c.sent[0].output_config?.effort === 'medium' && c.sent[0].tools?.[0]?.allowed_domains?.[0] === 'minecraft.wiki' && !('thinking' in c.sent[0]) && c.sent[0].system === 'S', 'ask: effort, tools and system go in; no thinking setting (Opus 5.5 refuses one) and none of the chat params');
ok(Math.abs(c.tracker.current().total_usd - (st.costOf('claude-opus-5-5', usage) + st.costOf('claude-opus-5-5', { input_tokens: 3000, output_tokens: 200 }))) < 1e-9, 'ask: both parts are counted in the spend, the search fee too');
const overloaded = Object.assign(new Error('overloaded'), { status: 529 });
c = fakeClaude([overloaded, { content: [{ type: 'text', text: 'from sonnet' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }]);
r = await c.ask({ system: 'S', user: 'Q', model: 'claude-opus-5-5' });
ok(r.text === 'from sonnet' && c.sent[1].model === 'claude-sonnet-5-5', 'ask: an overloaded Opus hands the request to Sonnet');
const refused = Object.assign(new Error('allowed_domains: invalid'), { status: 400 });
c = fakeClaude([refused]);
r = await c.ask({ system: 'S', user: 'Q', model: 'claude-opus-5-5' });
ok(r.error && r.status === 400 && c.sent.length === 1, 'ask: a refused request comes back as an error (the caller decides), not retried blindly');
c = fakeClaude([], { budget: { monthly_usd: 0.000001, dir: dir() } });
c.tracker.record('claude-sonnet-5-5', null, { input_tokens: 1000, output_tokens: 1000 });
r = await c.ask({ system: 'S', user: 'Q' });
ok(r.error && c.sent.length === 0, "ask: nothing is sent once the month's budget is used up");

// ---------- research ----------
ok(questionMatch('how do bookshelves raise enchanting levels', 'How do bookshelves raise the enchanting level?') >= 0.6, 'the same question in other words matches');
ok(questionMatch('how do bookshelves raise enchanting levels', 'how to cure a zombie villager') < 0.25, 'different questions do not');
function researchAgent(answers, { profile = {}, folder = dir() } = {}) {
    const calls = [];
    const agent = {
        name: 'T', bot: { version: V }, prompter: { profile, code_model: { ask: async (a) => { calls.push(a); const x = answers.shift(); return typeof x === 'function' ? x(a) : x; } } },
        self_prompter: { isStopped: () => false, prompt: 'Make 15 bookshelves around the table' },
        experience: { spendNow: () => 0 },
    };
    return { agent, calls, R: new Research(agent, folder) };
}
let ra = researchAgent([{ text: 'Up to 15 bookshelves count.', sources: [{ url: 'https://minecraft.wiki/w/Enchanting_Table' }], model: 'claude-sonnet-5-5' }]);
let out = await ra.R.ask('how do bookshelves raise enchanting levels');
ok(out.startsWith('Research: Up to 15 bookshelves count.') && out.includes('Sources: minecraft.wiki/w/Enchanting_Table') && out.includes('6 any planks + 3 book'), 'research: the answer, its source, and the game data for what it names: ' + out.replace(/\n/g, ' | '));
const call = ra.calls[0];
ok(call.tools.map(t => t.type).join() === 'web_search_20260209,web_fetch_20260209' && call.tools[0].allowed_domains.includes('minecraft.wiki') && call.tools[0].allowed_domains.includes('github.com/PrismarineJS') && call.effort === 'low', 'research: web search and reading, only the trusted sites, low effort');
ok(call.system.includes('Java Edition 1.21.11') && call.user.includes('What the bot is working on: Make 15 bookshelves'), 'research: told his version and what he is working on');
out = await ra.R.ask('How do bookshelves raise the enchanting level?');
ok(out.startsWith('Research (your saved answer from') && ra.calls.length === 1, 'research: the same question again is answered from the saved answer, free');
const folder = dir();
ra = researchAgent([], { profile: { research: { web_per_day: 1 } }, folder });
ra.R.count('web');
const again = new Research(ra.agent, folder);
out = await again.ask('what is the max level of sharpness');
ok(again.used('web') === 1 && out.startsWith("You have used today's 1 web lookups.") && ra.calls.length === 0, 'research: the daily limit holds across a restart, and he is told: ' + out.slice(0, 60));
ra = researchAgent([{ error: 'allowed_domains entry with a path', status: 400 }, (a) => ({ text: a.tools[0].allowed_domains.some(s => s.includes('/')) ? 'still paths' : 'ok without paths', sources: [] })]);
out = await ra.R.ask('what does a lectern do');
ok(out.startsWith('Research: ok without paths') && ra.calls.length === 2, 'research: a refused site list is retried without the sites that have a path');
ra = researchAgent([{ error: 'network', status: 500 }]);
out = await ra.R.ask('how to make a bookshelf');
ok(out.startsWith('Research failed (network).') && out.includes('6 any planks + 3 book'), 'research: when it fails he still gets the game data');
ra = researchAgent([], { profile: { research: { sites: ['minecraft.wiki'] } } });
ok(ra.R.sites().join() === 'minecraft.wiki', 'research: the sites come from the profile when set');

// ---------- stepping back ----------
function thinkAgent(answers, { goal = 'Make 15 bookshelves around the enchanting table', budgetRoom = true, folder = dir() } = {}) {
    const calls = [], records = [];
    const sp = { isStopped: () => !goal, prompt: goal };
    const agent = {
        name: 'T', bot: { version: V }, self_prompter: sp,
        history: { memory: 'Backcraft_=friend; NO digging unless told.' },
        experience: { file: null, spendNow: () => 0, record: (k, d) => records.push({ kind: k, ...d }) },
        learning: { relevantLessons: () => [{ l: { text: 'Craft beside a placed table.' } }], visibleSkills: () => [{ name: 'placeBookshelfAt', description: 'Places a bookshelf at a ring spot.' }] },
        prompter: { profile: {}, code_model: {
            upgrade: { model: 'claude-opus-5-5' }, _pickModel: () => 'claude-opus-5-5', _baseModel: () => 'claude-sonnet-5-5',
            ask: async (a) => { calls.push(a); const x = answers.shift(); return typeof x === 'function' ? x(a) : x; } } },
        blocked_actions: [],
    };
    agent.research = new Research(agent, folder);
    const T = new Thinker(agent, folder);
    T.budgetRoom = () => budgetRoom;
    T._state = async () => 'STATS (test)';
    return { agent, calls, records, T, sp };
}
const PLAN = 'PROBLEM: 8 more shelves.\nPLAN:\n1. !lookup("book") CHECK: 3 paper + 1 leather';
let ta = thinkAgent([{ text: PLAN, model: 'claude-opus-5-5' }]);
out = await ta.T.stepBack('How do I get 8 more bookshelves?');
ok(out.includes('Your plan, which stays in your prompt until the goal changes:\n' + PLAN), 'think: the plan comes back to him');
const tc = ta.calls[0];
ok(tc.model === 'claude-opus-5-5' && tc.effort === 'medium' && tc.max_tokens >= 16000 && tc.tools?.[0]?.max_uses === 2, 'think: Opus while the budget allows, thinking room, and at most 2 searches');
ok(['WHY YOU ARE THINKING: How do I get 8 more bookshelves?', 'GOAL: Make 15 bookshelves', 'STATS (test)', 'MEMORY', 'NO digging unless told', 'Craft beside a placed table.', 'placeBookshelfAt', '3 paper + 1 leather', 'COMMANDS:', '!lookup(names)', '!think(problem)'].every(s => tc.user.includes(s)),
    'think: given the problem, goal, state, memory, lessons, skills, game data and commands');
ok(tc.system.includes('Java Edition 1.21.11') && tc.system.includes('CHECK'), 'think: told the version and the plan format');
ok(ta.records.some(x => x.kind === 'plan' && x.text === PLAN && x.why === 'asked'), 'think: the plan goes into the experience log for the look-back');
ok(ta.T.promptText().includes('YOUR PLAN (you made it with !think at') && ta.T.promptText().includes(PLAN) && ta.T.promptText().includes('- book: 3 paper + 1 leather'), 'think: the plan and the goal\'s game data are in his prompt');
ta.sp.prompt = 'Go fishing';
ok(!ta.T.promptText().includes('YOUR PLAN'), 'think: a plan for another goal is not shown');
ok((await ta.T.stepBack('again')).startsWith('Not now: you stepped back a few minutes ago'), 'think: not twice in 5 minutes when he asks');
const reload = new Thinker(ta.agent, ta.T.fp.replace(/\/plan\.json$/, ''));
ok(reload.plan?.text === PLAN, 'think: the plan is kept across a restart');
ta = thinkAgent([{ text: PLAN }], { budgetRoom: false });
ok(await ta.T.stepBack('fails', { auto: true }) === '' && ta.calls.length === 0, "think: no automatic step back when today's budget is used up");
ta = thinkAgent([{ text: PLAN }, { text: PLAN }]);
await ta.T.stepBack('fails', { auto: true });
ok(await ta.T.stepBack('fails again', { auto: true }) === '' && ta.calls.length === 1, 'think: at most one automatic step back in 10 minutes');
ta = thinkAgent([{ error: 'web tools refused', status: 400 }, (a) => ({ text: a.tools ? 'with tools' : 'PLAN: without tools' })]);
out = await ta.T.stepBack('x');
ok(out.includes('PLAN: without tools'), 'think: refused web tools, so it thinks without them');
ta = thinkAgent([{ text: PLAN }], { goal: '' });
await ta.T.stepBack('how do I cure a zombie villager');
ok(ta.T.promptText().includes(PLAN), 'think: a plan made with no goal is shown for a while');
ok(ta.T.currentPlan(Date.now() + 31 * 60 * 1000) === null, '... and not after half an hour');
const capped = dir();
ta = thinkAgent([], { folder: capped });
for (let i = 0; i < 12; i++) ta.agent.research.count('think');
ok((await ta.T.stepBack('x')).includes("used today's 12 step backs"), 'think: at most 12 a day');

// ---------- what starts it by itself ----------
const okCraft = 'Successfully crafted book, you now have 3 book.\nRESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\nYour inventory is full (0 free slots): new items cannot be picked up.';
const badCraft = 'Crafting crafting_table failed because my inventory has no room for the crafting_table. You have 0 crafting_table.\nRESULT CHECK (read from the world, not from the messages above): 1 action: 0 confirmed, 1 FAILED.\nYour inventory is full (0 free slots): new items cannot be picked up.';
ok(!looksFailed(okCraft) && looksFailed(badCraft), 'a full inventory no longer makes a craft that worked look failed (live 18:56-18:57 on 30 Nov)');
const t0 = Date.now();
const liveRuns = ['crafting_table', 'oak_planks', 'book'].map((n, i) => ({ ok: !looksFailed(okCraft), kind: 'craftRecipe', output: `Command: !craftRecipe("${n}", 1)\n${okCraft}`, time: t0 - 30000 + i * 10000 }));
ok(repeatNote(liveRuns, t0) === '', 'no REPEATED FAILURE for three crafts that worked');

const craft = actionsList.find(a => a.name === '!craftRecipe');
const thinkCalls = [];
const fail = 'Crafting diamond_hoe failed because my inventory has no room for the diamond_hoe.';
const runs = [0, 1].map(i => ({ ok: false, kind: 'craftRecipe', output: `Command: !craftRecipe("diamond_hoe", 1)\nAction output:\n${fail}`, time: Date.now() - 20000 + i * 5000 }));
const stub = {
    actions: { runAction: async () => ({ message: `Action output:\n${fail}`, interrupted: false }), currentCommand: null },
    coder: { recent_runs: runs, noteRun(okk, kind, output) { runs.push({ ok: okk, kind, output, time: Date.now() }); } },
    thinker: { stepBack: async (p, o) => { thinkCalls.push([p, o]); return '\nYou stepped back to think it through. PLAN: free a slot'; } },
    history: { add: async () => {} },
};
out = await craft.perform(stub, 'diamond_hoe', 1);
ok(out.includes('REPEATED FAILURE') && out.endsWith('PLAN: free a slot') && thinkCalls.length === 1 && thinkCalls[0][1].auto === true && thinkCalls[0][0].includes('no room for the diamond_hoe'), 'the third failure the same way starts a step back, and the plan comes with the result');

ok(describe({ t: '2026-11-30T19:10:00Z', kind: 'plan', why: 'asked', model: 'claude-opus-5-5', problem: 'p', text: 'PLAN:\n1. x' }).startsWith('19:10:00 PLAN (stepped back: asked, claude-opus-5-5) on "p":\n  PLAN:\n  1. x'), 'the look-back sees plans');

// !endGoal: the goal has ended by the time the command returns, so the save after it writes it as ended
// (live at 19:18:05 the save came while the stop still waited for !stay(-1), and the restart brought the goal back).
{
    const { SelfPrompter } = await import('../src/agent/self_prompter.js');
    const saved = [];
    const fakeAgent = { actions: { stop: () => new Promise(r => setTimeout(r, 60)) } };
    const sp = new SelfPrompter(fakeAgent);
    fakeAgent.self_prompter = sp;
    fakeAgent.history = { save: () => saved.push(sp.state) };
    sp.state = 1; sp.prompt = 'Make more bookshelves'; // a goal running, with an action (!stay(-1)) that takes a moment to stop
    const quietLog = console.log; console.log = () => {};
    const endGoal = actionsList.find(a => a.name === '!endGoal');
    const res = await endGoal.perform(fakeAgent);
    fakeAgent.history.save(); // what the agent does after a command
    console.log = quietLog;
    ok(res === 'Self-prompting stopped.' && sp.isStopped() && saved.at(-1) === 0, `!endGoal returns once the goal has stopped, so the save after it has the goal ended (saved state ${saved.at(-1)})`);
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll think checks passed');
process.exit(bad ? 1 : 0);
