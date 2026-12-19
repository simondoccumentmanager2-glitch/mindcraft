// Checks for stepping back (!think), research (!research), the game's own data (!lookup), and
// the failure detection that starts a step back by itself. No API calls: the models are fakes.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { findNames, factsFor, gameFactsText, briefFactsText } from '../src/agent/game_facts.js';
import { Claude, finalText, sourcesOf } from '../src/models/claude.js';
import { SpendTracker } from '../src/models/spend_tracker.js';
import { Research, questionMatch } from '../src/agent/research.js';
import { Thinker, planSteps, lessonsCited, stripCitations, fitPlan } from '../src/agent/think.js';
import { autoSteps } from '../src/agent/plan_runner.js';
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
{
    // The chat prompt's cached middle says where the plan is; the plan itself is in the conversation (round 9b).
    const ptr = ta.T.promptText(Date.now(), { pointer: true });
    ok(ptr.includes('YOUR PLAN: a plan you made with !think is in the conversation') && !ptr.includes(PLAN) && ptr.includes('- book: 3 paper + 1 leather'), 'think: the chat prompt\'s cached part points to the plan and keeps the game data');
    ok(ptr === ta.T.promptText(Date.now() + 60000, { pointer: true }), 'think: that part does not change with the plan');
    const planTurn = ta.T.planTurnIfMissing([{ role: 'system', content: 'older talk' }]);
    ok(planTurn && planTurn.startsWith('YOUR PLAN (you made it with !think at') && planTurn.includes(PLAN), 'think: a plan missing from the conversation is put back whole');
    ok(ta.T.planTurnIfMissing([{ role: 'system', content: 'You stepped back and thought it through. Your plan, which stays in your prompt until the goal changes:\n' + PLAN }]) === null, 'think: not when its turn is there');
    ok(/^Your plan now: the one you made with !think at \d\d:\d\d/.test(ta.T.planNote()), `think: the turn notes say which plan is his: ${ta.T.planNote()}`);
}
ta.sp.prompt = 'Go fishing';
ok(!ta.T.promptText().includes('YOUR PLAN'), 'think: a plan for another goal is not shown');
ok(ta.T.planTurnIfMissing([]) === null && /^You have no plan now: the one from \d\d:\d\d in the conversation was for an earlier goal\.$/.test(ta.T.planNote()), 'think: a plan for another goal is not put back, and the notes say it is not his now');
out = await ta.T.stepBack('again');
ok(out.startsWith('Not now: you stepped back 0 min ago and have run 0 commands since; work on that plan first (not run yet: step 1, !lookup). !think opens again once you have run 2 since the plan or tried each step, or in 5 min.'),
    'think: not again right away when he asks, and he is told what is left of the plan: ' + out);
{
    // Live on 1 Dec: the 13:11:25 plan's ways were all tried by 13:13:07, and !think was still
    // refused at 13:13:07 and 13:14:02, though the plan says to !think again when a check fails.
    const LIVE = 'PROBLEM: Lead the cow around the lake to the pen.\nKNOW: water north and east.\nOPTIONS: 1) west along the shore 2) !explore 3) tell Backcraft_. Chosen: 1\nPLAN:\n'
        + '1. !scan(-590,62,-535,-556,65,-505) west. CHECK: a walkable strip\n2. Hop west with !goToCoordinates in 6-block steps. CHECK: the cow follows\n'
        + '3. If blocked, !explore("grass", 20) once. CHECK: grass to the north\n4. Tell Backcraft_ and pick a cow north of the lake. CHECK: he answers\nIF A CHECK FAILS: 2) then 3), then !think again.';
    const steps = planSteps(LIVE);
    ok(steps.length === 4 && steps[0].commands.join() === '!scan' && steps[1].commands.join() === '!goToCoordinates' && steps[3].commands.length === 0,
        'the plan\'s steps and the commands each names, not the ones in OPTIONS or IF A CHECK FAILS: ' + JSON.stringify(steps.map(x => x.commands)));
    const t0 = Date.parse('2026-12-01T13:11:34Z');
    const tl = thinkAgent([{ text: LIVE }, { text: PLAN }, { text: PLAN }]);
    await tl.T.stepBack('route around the lake', {}, t0);
    tl.T.noteCommand('!goToCoordinates');
    tl.T.noteCommand('!think');
    let no = await tl.T.stepBack('the lake wraps around', {}, t0 + 60 * 1000);
    ok(no.includes('have run 1 command since') && no.includes('not run yet: step 1, !scan; step 3, !explore') && no.includes('once you have run 4 since the plan or tried each step, or in 4 min')
        && tl.calls.length === 1, 'a step back he asks for too soon names the steps not run yet (a refused !think is not one): ' + no);
    tl.T.noteCommand('!scan');
    tl.T.noteCommand('!explore');
    const again = await tl.T.stepBack('the lake wraps around', {}, t0 + 93 * 1000);
    ok(again.includes('Your plan') && tl.calls.length === 2, 'once he has tried each step the plan names, he can step back again before 5 minutes');
    ok(tl.T.ran.length === 0, '... and the count starts over for the new plan');
    for (const c of ['!goToCoordinates', '!goToCoordinates']) tl.T.noteCommand(c);
    ok((await tl.T.stepBack('x', {}, t0 + 150 * 1000)).includes('Your plan') && tl.calls.length === 3,
        'as many commands as the plan has steps (at least 2) open it too: ' + PLAN.split('\n').length);
    ok(tl.calls[1].system.includes('The question (WHY YOU ARE THINKING), the memory\'s other notes and an older plan are the bot\'s own words and can be wrong: a limit that only they state (a "can\'t" or "not allowed") may be the bot\'s own guess, so where the goal or a friend\'s words ask for what it rules out, the goal and the friend win.'),
        'the planner is told his own question and notes can carry a limit no friend set (live: the 13:21:09 plan kept "I can\'t dig or build" though the goal was to build bridges)');
    // Live on 1 Dec at 13:57:47 he filled the well from the garden's only water ("Garden's done and
    // protected" at 13:56:08), and at 13:34:03 the first cow walked out of the open pen gate while he
    // worked on the second.
    ok(tl.calls[1].system.includes('A step that takes from or changes something (water, blocks, a gate, a pen) must not undo what is already finished'),
        'a plan may not take from what is already finished');
    {
        const companion = JSON.parse(readFileSync(new URL('../profiles/companion.json', import.meta.url), 'utf8'));
        ok(companion.conversing.split('$CACHE_SPLIT')[0].includes("Don't undo what you already finished: before you take from or change something for the next step"),
            'his chat prompt has the habit, in its part that never changes');
        // Live on 1 Dec from 13:54 to 14:05 he built six things for "make sure i love it" with one
        // remark on looks ("it looks narrow"), and Simon found them awful.
        ok(companion.conversing.split('$CACHE_SPLIT')[0].includes("When you make something for a friend (a build, a farm, a pen, a path), first say in a line what the finished thing should look like and why they'd like it; after each piece, look at it")
            && companion.conversing.includes('look at it (!viewArea, free)')
            && companion.conversing.includes('take real pictures with !lookAtArea and a question')
            && companion.conversing.includes('then show them and ask what they would change.'),
            'his chat prompt: plan the look, look at each piece (free views) and fix the worst, take pictures when a part is done, then show the friend and ask');
    }
    ok(tl.calls[1].system.includes('For something made for a friend (a build, a farm, a pen, a path), say in KNOW how the finished thing should look and why they would like it')
        && tl.calls[1].system.includes('the last step shows it to the friend and asks what they would change'),
        "a plan for something made for a friend has its look, a look at each piece, and the friend's verdict");
    {
        const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
        ok(src.includes('When a player judges something the bot made (how a build looks, whether they like it), learn about its method of making things'),
            "the look-back learns a method from a friend's verdict, not a rule about blocks");
    }
    // Live on 1 Dec his inventory had 0 free slots from about 13:56: a door (14:01:19), a crafting
    // table (14:02:28) and iron (14:33:07, 14:34:39) were lost or not picked up, and at 14:31 he set off
    // for the nether with 78 wheat, 26 saplings, 128 seeds and 54 leaf litter.
    ok(tl.calls[1].system.includes('and how many free inventory slots the job needs for what it will pick up')
        && tl.calls[1].system.includes('When the job will pick things up and the free slots are too few, the first step makes room'),
        'a plan counts free slots like any other material, and makes room first when there is too little');
    // The free slots come from !inventory itself (queries.js), so the state says them once.
    ok(!readFileSync(new URL('../src/agent/think.js', import.meta.url), 'utf8').includes('FREE INVENTORY SLOTS')
        && readFileSync(new URL('../src/agent/commands/queries.js', import.meta.url), 'utf8').includes('FREE INVENTORY SLOTS: ${free} of 36'),
        'the state he plans from says how much room is left, once (from !inventory)');
    const tg = thinkAgent([{ text: PLAN }], { goal: 'Backcraft_ said: build straight bridges across the lake so I can lead this cow to the pen.' });
    tg.sp.origins = [{ from: 'Backcraft_', said: "you should build straight bridges like the one you did before. this time to get to the cottage, you'd probably need 2 bridges", at: Date.parse('2026-12-01T13:14:07Z') }];
    tg.sp._originsText = () => tg.sp.origins.map(o => `${o.from} at 13:14 UTC: "${o.said}"`).join('; ');
    const ctx = await tg.T.context("I'm not allowed to dig or build. What routes are possible?");
    ok(ctx.includes('GOAL: Backcraft_ said: build straight bridges') && ctx.includes("THE FRIENDS' OWN WORDS THAT GAVE THE GOAL: Backcraft_ at 13:14 UTC: \"you should build straight bridges"),
        'the planner sees the friends\' own words that gave the goal');
    await tg.T.stepBack('route', {});
    ok(tg.T.promptText().includes("When a check fails, don't repeat the step: !think again with what you learned. Where it and your goal or a friend's words differ, theirs win."), 'his plan in the prompt gives way to his goal and his friends\' words');
}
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

// ---------- loops: the live wheat run (20:33:56-20:34:29 on 30 Nov) through the real command wrapper ----------
{
    const collect = actionsList.find(a => a.name === '!collectBlocks');
    const ran = [], steps = [];
    const items = [{ name: 'diamond_hoe', count: 1 }, { name: 'wheat_seeds', count: 3 }];
    const runs = [];
    const noWheat = 'Action output:\nNo wheat nearby to collect.\nCollected 0 wheat.\nRESULT CHECK (read from the world, not from the messages above): 1 action: 0 confirmed, 1 FAILED.\n- collect wheat: No wheat nearby to collect.';
    const yosi = {
        bot: { entity: { position: { x: -639.4, y: 64, z: -774.6 } }, inventory: { items: () => items } },
        actions: { runAction: async (label) => { ran.push(label); return { message: noWheat, interrupted: false }; }, currentCommand: null },
        coder: { recent_runs: runs, noteRun(okk, kind, output) { runs.push({ ok: okk, kind, output, time: Date.now() }); } },
        thinker: { stepBack: async (p, o) => { steps.push(o); return ''; } },
        history: { add: async () => {} },
        last_player_message: null,
    };
    const quietLog = console.log; const logged = []; console.log = (...a) => logged.push(a.join(' '));
    let third, held, count8, stepsAfterThird;
    try {
        await collect.perform(yosi, 'wheat', 8);
        await collect.perform(yosi, 'wheat', 4);
        third = await collect.perform(yosi, 'wheat', 4);
        stepsAfterThird = steps.length;
        yosi.last_player_message = { text: "THEY'RE RIPE", time: Date.now() + 1 };
        await new Promise(r => setTimeout(r, 5));
        await collect.perform(yosi, 'wheat', 1);
        held = await collect.perform(yosi, 'wheat', 1);
        count8 = await collect.perform(yosi, 'wheat', 8);
    } finally { console.log = quietLog; }
    ok(third.includes('REPEATED FAILURE') && third.includes("It won't be run again for 2 minutes unless something changes first: you move, your items change, or someone speaks.")
        && stepsAfterThird === 1 && steps[0].auto === true && steps[0].key.startsWith('collectBlocks|'),
        'loop: the third "No wheat nearby" warns that it won\'t be run again unless something changes, and starts a step back keyed to this failure');
    ok(ran.length === 4, 'loop: after the player spoke ("THEY\'RE RIPE") the next try runs');
    ok(held.startsWith('Not run: !collectBlocks has failed the same way 4 times in a row') && held.includes('("No wheat nearby to collect.")') && held.includes('!newAction')
        && count8.startsWith('Not run:') && logged.some(l => l.startsWith('[learning] did not run !collectBlocks("wheat", 1): !collectBlocks has failed the same way 4 times')),
        `loop: with nothing changed the 5th and 6th tries are not run (other counts too), he is told why and what else to do, and the log says so (${held.slice(0, 120)}...)`);
    yosi.bot.entity.position = { x: -636.5, y: 64, z: -774.6 };
    console.log = () => {};
    try { await collect.perform(yosi, 'wheat', 1); } finally { console.log = quietLog; }
    ok(ran.length === 5 && runs.at(-1).at?.pos?.x === -637, 'loop: once he has moved it runs again, and where he was after it is kept with the run');
}

// ---------- a new problem gets a step back sooner than the same one ----------
{
    const ta2 = thinkAgent([{ text: PLAN }, { text: PLAN }, { text: PLAN }, { text: PLAN }]);
    const k0 = Date.now();
    await ta2.T.stepBack('cows keep not being found', { auto: true, key: 'searchForEntity|no cow' }, k0);
    const soon = await ta2.T.stepBack('wheat', { auto: true, key: 'collectBlocks|no wheat' }, k0 + 60 * 1000);
    ok(soon === '' && ta2.calls.length === 1, 'think: a new problem 1 minute after a step back still waits');
    const wheat = await ta2.T.stepBack('wheat', { auto: true, key: 'collectBlocks|no wheat' }, k0 + 8.7 * 60 * 1000);
    ok(wheat.includes('Your plan') && ta2.calls.length === 2, 'think: a new problem 8.7 minutes after the last step back gets one (live: cows at 20:25:21, the wheat loop from 20:33:56 got none)');
    ok(await ta2.T.stepBack('wheat again', { auto: true, key: 'collectBlocks|no wheat' }, k0 + 14 * 60 * 1000) === '' && ta2.calls.length === 2, 'think: the same problem again waits 10 minutes');
    ok((await ta2.T.stepBack('wheat again', { auto: true, key: 'collectBlocks|no wheat' }, k0 + 19 * 60 * 1000)).includes('Your plan') && ta2.calls.length === 3, '... and gets one after them');
    ok(await ta2.T.stepBack('no key', { auto: true }, k0 + 21 * 60 * 1000) === '' && ta2.calls.length === 3, 'think: a step back with no problem named keeps the 10 minutes');
}

// ---------- the friends' words from the last hour go to the step back ----------
{
    const folder = dir();
    const file = path.join(folder, 'experience.jsonl');
    const now = Date.parse('2026-11-30T20:14:59Z');
    const at = (min) => new Date(now - min * 60000).toISOString();
    writeFileSync(file, [
        { t: at(70), kind: 'player', from: 'Backcraft_', text: 'way too old' },
        { t: at(18.4), kind: 'player', from: 'Backcraft_', text: "remember. dont kill them. you're making a cow pen" },
        { t: at(17), kind: 'command', command: '!attack("cow")', ok: true, ms: 2000, output: 'Successfully killed cow.' },
        { t: at(5), kind: 'player', from: 'Backcraft_', text: 'how many shelves now?' },
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    const ta3 = thinkAgent([{ text: PLAN }], { folder });
    ta3.agent.experience.file = file;
    const user = await ta3.T.context('the hunt', now);
    const early = user.indexOf('WHAT THE FRIENDS SAID EARLIER (15 to 60 minutes ago');
    const recentAt = user.indexOf('RECENT (the last 15 minutes');
    ok(early > 0 && recentAt > early && user.slice(early, recentAt).includes("PLAYER Backcraft_: remember. dont kill them. you're making a cow pen")
        && !user.slice(early, recentAt).includes('killed cow') && !user.includes('way too old') && user.slice(recentAt).includes('how many shelves now?'),
        'think: the friends\' words from 15 to 60 minutes ago are given too (live: the 20:14:59 step back never saw 19:56:36 "dont kill them"), and nothing older than an hour');
    await ta3.T.stepBack('the hunt', {}, now);
    ok(ta3.calls[0]?.system.includes('where they changed their mind, their newest words win, over the goal too, and a plan step that goes against them must not be in the plan'),
        'think: the planner is told the friends\' newest words win, over the goal too');
}

// ---------- a command named in passing doesn't break the real one ----------
{
    const { containsCommand, parseCommandMessage, truncCommandMessage } = await import('../src/agent/commands/index.js');
    const live = 'I\'ll check with !think for a better plan. !think("Why does collectBlocks find no wheat when the field is right here?")';
    const parsed = parseCommandMessage(live);
    ok(containsCommand(live) === '!think' && parsed.commandName === '!think' && parsed.args?.[0]?.startsWith('Why does collectBlocks')
        && truncCommandMessage(live) === live, `parse: the call with its argument is the one run, not the bare mention before it (live 20:19:03: "given 0 args") (${JSON.stringify(parsed)})`);
    ok(parseCommandMessage('ok, !stop. Then !goToCoordinates(1, 64, 2, 1)').commandName === '!stop', 'parse: a command that takes nothing still runs from a bare mention, first as before');
    ok(String(parseCommandMessage('Let me !think about it')).includes('given 0 args'), 'parse: with no proper call anywhere the message is as before');
    const both = parseCommandMessage('!huntWheatSeeds("radius=12") won\'t work, so !runSkill("huntWheatSeeds", "radius=12")');
    ok(both.commandName === '!runSkill' && both.args?.[0] === 'huntWheatSeeds', 'parse: a made-up command named first gives way to a real one later in the reply');
    ok(String(parseCommandMessage('!huntWheatSeeds("radius=12")')).includes('is not a command'), 'parse: a made-up command alone is reported as before');
}

// ---------- turn notes: a friend's newer words, and the cheaper model ----------
{
    const { Prompter } = await import('../src/models/prompter.js');
    const T0 = Date.parse('2026-11-30T19:57:40Z');
    const pa = { agent: {
        actions: { executing: false }, recent_said: [],
        self_prompter: { isStopped: () => false, prompt: 'Get leather: kill cows (-657,64,-700) for leather', set_at: Date.parse('2026-11-30T19:47:35Z'), replaced: null },
        thinker: { currentPlan: () => ({ at: '2026-11-30T19:54:28.000Z', text: '1. !attack("cow") and repeat' }) },
        player_messages: [
            { from: 'Backcraft_', text: 'ok', time: Date.parse('2026-11-30T19:40:00Z') },
            { from: 'Backcraft_', text: "remember. dont kill them. you're making a cow pen", time: Date.parse('2026-11-30T19:56:36Z') },
            { from: 'Backcraft_', text: 'nice one', time: Date.parse('2026-11-30T19:57:00Z') },
        ],
        learning: { isPraise: (t) => /^nice/.test(t) },
    } };
    const goal = { role: 'system', content: "You are self-prompting with the goal: 'Get leather'. Your next response MUST contain a command with this syntax: !commandName. Respond:" };
    const n = Prompter.prototype.turnNotes.call(pa, [goal], T0);
    ok(n.includes("Since you set your goal at 19:47 and made your plan at 19:54, Backcraft_ said \"remember. dont kill them. you're making a cow pen\" (1 min ago). What a friend says now wins over your goal and plan")
        && n.includes('change the goal with !goal (in their words) or !think again') && !n.includes('"ok"') && !n.includes('nice one'),
        `notes: a friend's words after the goal and plan are shown with them, praise and older words are not (${JSON.stringify(n)})`);
    pa.agent.self_prompter.set_at = Date.parse('2026-11-30T19:57:10Z');
    pa.agent.thinker.currentPlan = () => null; // a new goal: the old plan no longer shows
    ok(!Prompter.prototype.turnNotes.call(pa, [goal], T0).includes('What a friend says now'), 'notes: once he has set the goal again after their words, nothing more is said');
    pa.agent.self_prompter.set_at = Date.parse('2026-11-30T19:47:35Z');
    ok(!Prompter.prototype.turnNotes.call(pa, [goal], T0 + 11 * 60000).includes('What a friend says now'), 'notes: after 10 minutes the words are no longer shown');
    pa.agent.self_prompter.isStopped = () => true;
    ok(!Prompter.prototype.turnNotes.call(pa, [goal], T0).includes('What a friend says now'), 'notes: no goal and no plan, nothing to weigh their words against');
    // A question about what he did: his own log comes with it (live 20:24:16 "did you kill the cows here?" -> "Not yet").
    const { Experience } = await import('../src/agent/experience.js');
    const exp = new Experience({ name: 'T', prompter: {} }, dir());
    const rec = (iso, kind, data) => { exp.record(kind, data); if (kind === 'command') exp.recent.at(-1).t = iso; };
    rec('2026-11-30T19:40:00.000Z', 'command', { label: 'stay', command: '!stay(5)', ok: true, output: 'Action output:\nStayed.' });
    rec('2026-11-30T20:17:40.000Z', 'command', { label: 'attack', command: '!attack("cow")', ok: true, output: 'Action output:\nSuccessfully killed cow.\nINVENTORY CHANGES during this action: +1 leather, +2 beef.' });
    rec('2026-11-30T20:19:00.000Z', 'command', { label: 'newAction', command: 'Build the cow pen fence around x-634..-629', ok: false, output: 'Code finished, but 3 fence spots failed.' });
    rec('2026-11-30T20:20:00.000Z', 'player', { from: 'Backcraft_', text: 'hi' });
    const asks = { agent: { ...pa.agent, experience: exp, self_prompter: { isStopped: () => true }, thinker: null } };
    const past = Prompter.prototype.turnNotes.call(asks, [{ role: 'user', content: 'Backcraft_: did you kill the cows here?' }], Date.parse('2026-11-30T20:24:16Z'));
    ok(past.includes('A player is asking about what you did. Answer from your own log of the last 30 minutes (UTC, oldest first), not from memory')
        && past.includes('20:17 !attack("cow") -> ok: Successfully killed cow.') && past.includes('20:19 !newAction("Build the cow pen fence around x-634..-629") -> FAILED: Code finished, but 3 fence spots failed.')
        && !past.includes('!stay(5)') && exp.recent.length === 3, `notes: a question about what he did comes with his own log of the last 30 minutes, commands only (${JSON.stringify(past)})`);
    ok(!Prompter.prototype.turnNotes.call(asks, [{ role: 'user', content: 'Backcraft_: can you kill the cows here?' }], Date.parse('2026-11-30T20:24:16Z')).includes('your own log'),
        'notes: a request about what to do next does not get the log');
    pa.chat_model = { on_base_since: Date.parse('2026-11-30T20:27:43Z'), upgrade_off_reason: null };
    const cheap = Prompter.prototype.turnNotes.call(pa, [goal], Date.parse('2026-11-30T20:37:28Z'));
    ok(cheap.includes("Since 20:27 UTC your replies come from a cheaper, weaker model, because today's share of the budget for the stronger one is used up; it is back tomorrow (UTC).")
        && cheap.includes('If a friend asks why you seem slower or worse, tell them this.'), `notes: on the cheaper model he is told since when and why, to tell a friend who asks (${JSON.stringify(cheap)})`);
}

// ---------- the log says when replies move to the cheaper model ----------
{
    const folderB = dir();
    const chat = new Claude('claude-haiku-5-5', null, { max_tokens: 4096, budget: { monthly_usd: 85, by_month: { '2026-11': 35 }, play_days_per_month: 8, dir: folderB }, upgrade: { model: 'claude-sonnet-5-5', share: 0.8 } });
    const logged = []; const quietLog = console.log; console.log = (...a) => logged.push(a.join(' '));
    try {
        const t = Date.parse('2026-11-30T20:27:43Z');
        chat._noteModel('claude-sonnet-5-5', 'claude-haiku-5-5', t - 60000);
        chat._noteModel('claude-sonnet-5-5', 'claude-haiku-5-5', t - 30000);
        chat._noteModel('claude-haiku-5-5', 'claude-haiku-5-5', t);
        chat._noteModel('claude-haiku-5-5', 'claude-haiku-5-5', t + 60000);
    } finally { console.log = quietLog; }
    const spend = logged.filter(l => l.startsWith('[spend]'));
    ok(spend.length === 2 && spend[0].startsWith('[spend] using claude-sonnet-5-5: today\'s spend $0.00 is under 80% of today\'s budget $')
        && spend[1].startsWith('[spend] switched from claude-sonnet-5-5 to claude-haiku-5-5 (the cheaper model): today\'s spend $0.00 is past 80% of today\'s budget $'),
        `spend log: the first model and each switch are logged once, with why (${JSON.stringify(spend)})`);
    ok(chat.on_base_since === Date.parse('2026-11-30T20:27:43Z'), 'spend log: when replies went to the cheaper model is kept for the prompt');
    console.log = () => {};
    try { chat._noteModel('claude-sonnet-5-5', 'claude-haiku-5-5', Date.parse('2026-12-01T08:00:00Z')); } finally { console.log = quietLog; }
    ok(chat.on_base_since === null, 'spend log: back on the stronger model (a new day), the note goes');
    // A chat request (with turns) goes through it; a utility prompt (no turns) does not.
    chat.anthropic = { messages: { create: async () => ({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } }) } };
    chat.last_model = 'claude-sonnet-5-5'; chat.on_base_since = null;
    chat.tracker.record('claude-sonnet-5-5', null, { input_tokens: 12000000, output_tokens: 600000 }); // $30 today: past 80% of the $35 left for the day
    console.log = () => {};
    try { await chat.sendRequest([{ role: 'user', content: 'Backcraft_: hi' }], 'SYS'); } finally { console.log = quietLog; }
    ok(chat.last_model === 'claude-haiku-5-5' && chat.on_base_since > 0, 'spend log: a chat request past today\'s share notes the switch to the cheaper model');
}

{
    // The lessons a plan follows count toward keeping them: live on 1 Dec at 14:47:04 "Discard drops
    // items at your feet..." went as "came up 0x", though his 14:39:33 plan had followed it.
    ok(lessonsCited('1. !discard("leaf_litter", 57) here, then walk 8 blocks (lesson 2). CHECK: 1 free slot\n2. !collectBlocks("iron_ore", 1) (lessons 1 and 3) CHECK: 1 raw iron\n3. scan (lesson 1, 4)').join() === '2,1,3,4'
        && lessonsCited('no lessons here (less 2)').length === 0, 'the lessons a plan cites');
    ok(stripCitations('1. Discard here, then walk 8 blocks (lesson 2). CHECK: ok\n2. Collect (lessons 1 and 3) CHECK: x') === '1. Discard here, then walk 8 blocks. CHECK: ok\n2. Collect CHECK: x',
        'and the plan he sees without the numbers, which are not his lesson numbers');
    const DISCARD = { text: 'Discard drops items at your feet. Discard junk away from your work site, or walk off before the next collect.' };
    const OTHER = { text: 'Craft beside a placed table.' };
    const cited = 'PROBLEM: 8 more shelves.\nPLAN:\n1. !discard("leaf_litter", 57) here, then walk 8 blocks (lesson 2). CHECK: 1 free slot';
    const tl = thinkAgent([{ text: cited, model: 'claude-opus-5-5' }]);
    const used = [];
    tl.agent.learning.relevantLessons = () => [{ l: OTHER }, { l: DISCARD }];
    tl.agent.learning.noteLessonsUsed = (list) => { used.push(...list); return list.length; };
    const said = await tl.T.stepBack('Make room for the iron');
    ok(tl.calls[0].user.includes('LESSONS IT LEARNED:\n1. Craft beside a placed table.\n2. Discard drops items at your feet.')
        && tl.calls[0].system.includes('Where a step follows one of its LESSONS, end the step with (lesson N).'),
        'the step back sees its lessons numbered and is asked to cite the ones a step follows');
    ok(used.length === 1 && used[0] === DISCARD, 'the lesson the plan followed is counted');
    ok(!said.includes('(lesson 2)') && said.includes('1. !discard("leaf_litter", 57) here, then walk 8 blocks. CHECK: 1 free slot') && !tl.T.plan.text.includes('(lesson'),
        'and the plan he keeps has no lesson numbers');
}

// A long answer keeps its PLAN whole (live 19 Dec 10:47:33: a cut of the whole answer at 2,400 ended
// inside step 3, and steps 3 on never reached the autopilot).
{
    const head = 'PROBLEM: get the template.\nKNOW: ' + 'lots of facts. '.repeat(200) + '\nDON\'T KNOW: where.\nOPTIONS: 1) a 2) b Chosen: 1';
    const steps = [1, 2, 3, 4, 5, 6].map(n => `${n}. Step ${n} DO: !goToCoordinates(${n}, 64, ${n}, 1) CHECK: at(${n}, 64, ${n}, 2)`).join('\n');
    const long = `${head}\nPLAN:\n${steps}\nIF A CHECK FAILS: think again`;
    const fit = fitPlan(long, 2800);
    ok(long.length > 2800 && fit.length <= 2800, `a long answer is cut to fit (${long.length} -> ${fit.length})`);
    ok(autoSteps(fit).length === 6 && fit.includes('IF A CHECK FAILS'), 'all 6 steps and the fallback stay whole');
    ok(fit.startsWith('PROBLEM: get the template.'), 'the thinking before the plan is what gets shorter, from its end');
    const huge = 'PLAN:\n' + Array.from({ length: 60 }, (_, i) => `${i + 1}. Step DO: !inventory CHECK: has("dirt", ${i + 1})`).join('\n');
    const cutPlan = fitPlan(huge, 2800);
    ok(cutPlan.length <= 2800 && /The rest of the plan was cut/.test(cutPlan) && autoSteps(cutPlan).every(s => /^has\(/.test(s.raw_check || '') || s.checks.length), 'a plan too long by itself loses whole steps at the end, and says so');
    ok(fitPlan('PLAN:\n1. a DO: !stats CHECK: has("x", 1)', 2800) === 'PLAN:\n1. a DO: !stats CHECK: has("x", 1)', 'a short answer is kept as it is');
}

{
    // The chat cache is kept warm while no chat request comes (claude.js keep_warm, round 9b).
    const m = new Claude('claude-sonnet-5-5', null, { max_tokens: 4096, thinking: { type: 'between_tools' }, keep_warm: { every_s: 255, max: 2 } });
    ok(!('keep_warm' in m.params) && m.keep_warm?.every_ms === 255000 && m.keep_warm.max === 2, 'keep_warm is read from the profile and not sent to the API');
    m.keep_warm.every_ms = 40;
    const sent = [];
    m.anthropic = { messages: { create: async (req) => { sent.push(req); return { model: req.model, usage: { cache_read_input_tokens: 30000, input_tokens: 0 } }; } } };
    const l2 = console.log; console.log = () => {};
    const body = { model: 'claude-sonnet-5-5', max_tokens: 4096, thinking: { type: 'between_tools' }, system: [{ type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }, { role: 'system', content: 'stats now' }] };
    m._armKeepWarm(body, undefined, Date.now(), false);
    await new Promise(r => setTimeout(r, 250));
    console.log = l2;
    ok(sent.length === 2 && sent.every(r => r.max_tokens === 0 && r.messages.length === 1 && r.messages[0].role === 'user' && r.thinking?.type === 'between_tools'),
        `two pings at most, each the request up to its newest cache mark with max_tokens 0 (sent ${sent.length})`);
    ok(m._warm === null && body.messages.length === 2 && body.max_tokens === 4096, 'then the cache is let go, and the request itself is unchanged');
    // A ping the API refuses turns keeping warm off.
    const m2 = new Claude('claude-sonnet-5-5', null, { keep_warm: true });
    m2.keep_warm.every_ms = 20;
    m2.anthropic = { messages: { create: async () => { const e = new Error('max_tokens: 0 is not allowed here'); e.status = 400; throw e; } } };
    const w2 = console.warn; console.warn = () => {};
    m2._armKeepWarm(body, undefined, Date.now(), false);
    await new Promise(r => setTimeout(r, 120));
    console.warn = w2;
    ok(m2._warm_off && m2._warm === null, 'a refused ping turns keeping warm off until restart');
    // No mark on the last turn: nothing to keep warm.
    const m3 = new Claude('claude-sonnet-5-5', null, { keep_warm: true });
    m3._armKeepWarm({ model: 'x', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, undefined, Date.now(), false);
    ok(m3._warm === null, 'a request with no cache mark on its last turn is not kept warm');
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll think checks passed');
process.exit(bad ? 1 : 0);
