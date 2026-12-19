// Checks the budget-pace model upgrade in src/models/claude.js without calling any API.
//   node bench/upgrade_unit.mjs
import { Claude } from '../src/models/claude.js';
import { CACHE_SPLIT } from '../src/models/cache_split.js';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };

function model(month, today, day, params) {
    const c = new Claude('claude-haiku-5-5', null, params);
    c.tracker = { current: () => ({ total_usd: month, by_day: { [day]: today } }) }; // stand-in for the spend files
    return c;
}
const P = { budget: { monthly_usd: 80, by_month: { '2026-11': 20 } }, upgrade: { model: 'claude-sonnet-5-5' } };
const at = (iso) => new Date(iso);
const pick = (month, today, iso, params = P) => model(month, today, iso.slice(0, 10), params)._pickModel(at(iso));

check(model(0, 0, 'x', P)._monthlyCap(at('2026-11-30T12:00:00Z')) === 20, 'November uses its own $20 cap');
check(model(0, 0, 'x', P)._monthlyCap(at('2026-12-01T00:05:00Z')) === 80, 'December falls back to $80');
// Nov 30 is the last day: today's budget is everything left. $5.83 spent before today -> $14.17, half is $7.08.
check(pick(10.83, 5, '2026-11-30T12:30:00Z') === 'claude-sonnet-5-5', 'Nov 30, $5 of today\'s $14.17: under half, upgrade');
check(pick(14, 8.2, '2026-11-30T13:00:00Z') === 'claude-haiku-5-5', 'Nov 30, $8.20 of today\'s $14.20: over half, base model for the rest of the day');
// Dec 1: $80 over 31 days is $2.58 a day, half is $1.29.
check(pick(0.5, 0.5, '2026-12-01T02:00:00Z') === 'claude-sonnet-5-5', 'Dec 1, $0.50 spent today: upgrade');
check(pick(1.5, 1.5, '2026-12-01T20:00:00Z') === 'claude-haiku-5-5', 'Dec 1, $1.50 spent today (over $1.29): base model');
// Dec 15: $29 spent before today, $51 over 17 days is $3.00 a day.
check(pick(30, 1, '2026-12-15T12:00:00Z') === 'claude-sonnet-5-5', 'Dec 15, $1 of $3.00 today: upgrade');
check(pick(31, 2, '2026-12-15T12:00:00Z') === 'claude-haiku-5-5', 'Dec 15, $2 of $3.00 today: base model');
check(pick(70, 0, '2026-12-31T09:00:00Z') === 'claude-sonnet-5-5', 'Dec 31 with $10 left: today may use up to $5 on the upgrade');
check(pick(30, 1, '2026-12-15T12:00:00Z', { ...P, upgrade: { model: 'claude-sonnet-5-5', share: 0.25 } }) === 'claude-haiku-5-5', 'share 0.25: $1 is over a quarter of $3.00, base model');
check(pick(1, 0, '2026-12-15T12:00:00Z', { budget: { monthly_usd: 80 } }) === 'claude-haiku-5-5', 'no upgrade set: always the base model');
// Savings for days off (budget.play_days_per_month), asked for on 30 Nov so quiet days save up smart
// time for his days off. December: $85 over 31 days is $2.74 a day.
const D = { budget: { monthly_usd: 85, play_days_per_month: 8 }, upgrade: { model: 'claude-sonnet-5-5', share: 0.8 } };
const budgetOn = (month, today, iso, params) => model(month, today, iso.slice(0, 10), params)._dayBudget(85, { total_usd: month, by_day: { [iso.slice(0, 10)]: today } }, at(iso));
// Dec 11 after ten quiet days at $0.30: $24.42 saved, 21 days left, about 5 of them days off -> $2.74 + $4.88.
check(Math.abs(budgetOn(3, 0, '2026-12-11T12:00:00Z', D) - (85 / 31 + (85 / 31 * 10 - 3) / 5)) < 1e-9, 'Dec 11 after 10 quiet days: today may spend its share plus a fifth of the savings ($7.63)');
check(pick(8, 5, '2026-12-11T12:00:00Z', D) === 'claude-sonnet-5-5', 'Dec 11, $5 spent today after quiet days: still Sonnet (under 0.8 x $7.63)');
check(pick(9.5, 6.5, '2026-12-11T12:00:00Z', D) === 'claude-haiku-5-5', 'Dec 11, $6.50 spent today: over 0.8 x $7.63, Haiku for the rest of the day');
check(pick(8, 5, '2026-12-11T12:00:00Z', { ...D, budget: { monthly_usd: 85 } }) === 'claude-haiku-5-5', 'without play days the savings are spread over every day left: $5 is over 0.8 x $3.90');
check(Math.abs(budgetOn(40, 0, '2026-12-11T12:00:00Z', D) - (85 - 40) / 21) < 1e-9, 'Dec 11 after spending $40 (more than earned): the overspend is spread over all 21 days left, as before');
check(Math.abs(budgetOn(60, 0, '2026-12-31T08:00:00Z', D) - 25) < 1e-9, 'Dec 31: today may use everything left ($25)');
{
    // A week of days off from Dec 20 after quiet days at $0.30: each day off gets a part of the savings, none gets all of it.
    let spent = 19 * 0.3, firsts = [];
    for (let d = 20; d <= 26; d++) {
        const iso = `2026-12-${d}T12:00:00Z`;
        const b = budgetOn(spent, 0, iso, D);
        firsts.push(b);
        spent += b; // a long day of play uses all of it
    }
    check(firsts[0] < 85 - 19 * 0.3 - 2 && firsts.every(b => b > 85 / 31), `a week of days off shares the savings (${firsts.map(b => '$' + b.toFixed(2)).join(', ')})`);
    check(spent <= 85 + 1e-9, `that week never goes over the month's cap ($${spent.toFixed(2)} of $85 by Dec 26)`);
}
const c = new Claude('claude-haiku-5-5', null, { ...P, max_tokens: 10 });
check(c.params.upgrade === undefined && c.params.budget === undefined, 'upgrade and budget are not sent to the API');
{
    const m = new Claude('claude-haiku-5-5', null, P);
    m.tracker = { current: () => ({ total_usd: 20, by_day: {} }) };
    check(m._overMonthlyBudget() === (new Date().toISOString().slice(0, 7) === '2026-11'), 'the $20 November cap still stops spending in November');
}

// ---- Requests, with a fake API that rejects settings the way the real one does ----
import { readFileSync } from 'fs';
const profile = JSON.parse(readFileSync(new URL('../profiles/companion.json', import.meta.url)));

function fakeApi(c, behave = {}) {
    const calls = [];
    c.tracker = {
        current: () => ({ month: 'test', total_usd: -1, advisor_usd: 0 }), // always under pace
        record: () => ({ executor_usd: 0, advisor_usd: 0, advisor_calls: 0, month: { month: 'test', total_usd: 0, advisor_usd: 0 } }),
    };
    c.anthropic = { messages: { create: async (body) => {
        calls.push(body);
        const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
        const t = body.thinking?.type;
        // What the real API does with thinking settings (claude-api skill, Nov 2026):
        if (body.model === 'claude-sonnet-5-5' && t === 'disabled')
            fail(400, 'To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}');
        if (body.model === 'claude-opus-5-5' && (t === 'disabled' || t === 'between_tools' || t === 'enabled'))
            fail(400, 'thinking cannot be turned off on this model');
        if (body.model === 'claude-haiku-5-5' && t === 'between_tools')
            fail(400, 'between_tools is not supported on this model');
        if (behave[body.model]) return behave[body.model](body, fail);
        return { content: [{ type: 'text', text: `answer from ${body.model}` }], stop_reason: 'end_turn', usage: {}, model: body.model };
    } } };
    return calls;
}
const turns = [{ role: 'user', content: 'hi yosi' }];
const quiet = console.warn; console.warn = () => {};
const log = console.log; console.log = () => {};
const results = [];
try {
    // 1. The real profile: everything he thinks with is Sonnet 5.5 (thinking between_tools), chat and
    // utility prompts alike, and nothing in the profile names Haiku. Simon, 1 Dec: no switch to
    // Haiku, ever ("it's because he can still switch to haiku. that's not good").
    let c = new Claude(profile.model.model, null, profile.model.params);
    let calls = fakeApi(c);
    let r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1 && calls[0].thinking?.type === 'between_tools' && calls[0].max_tokens === 4096,
        `profile chat: Sonnet answers with thinking between_tools (got "${r}", ${calls.length} call(s))`]);
    calls.length = 0;
    r = await c.sendRequest([], 'save memory');
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1 && calls[0].thinking?.type === 'between_tools',
        `profile chat: a utility prompt (no turns) goes to Sonnet too (got "${r}")`]);
    results.push([!/haiku/i.test(JSON.stringify(profile)) && !profile.model.params.upgrade && profile.model.params.budget?.monthly_usd === 85,
        'profile: no Haiku anywhere, no chat upgrade to fall back from, and the $85 monthly cap is kept']);
    // Past today's share of the budget (the old switch point) and after a failed request, still Sonnet.
    c = new Claude(profile.model.model, null, profile.model.params);
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b, fail) => calls.length === 1 ? fail(529, 'overloaded') : { content: [{ type: 'text', text: 'answer from sonnet' }], stop_reason: 'end_turn', usage: {}, model: b.model } });
    c.tracker.current = () => ({ month: 'test', total_usd: 80, advisor_usd: 0, by_day: { [new Date().toISOString().slice(0, 10)]: 50 } });
    r = await c.sendRequest(turns, 'sys');
    const rAfter = await c.sendRequest(turns, 'sys');
    results.push([calls.every(b => b.model === 'claude-sonnet-5-5') && rAfter === 'answer from sonnet' && c._pickModel() === 'claude-sonnet-5-5',
        `profile chat: past the day's share and after an overload, every request is Sonnet (${calls.map(b => b.model).join(', ')})`]);
    // The month's budget used up: no request is sent, and his goal is paused with one line saying why.
    {
        const { SelfPrompter } = await import('../src/agent/self_prompter.js');
        const said = [], notes = [];
        let asked = 0;
        const over = new Claude(profile.model.model, null, profile.model.params);
        over.tracker = { current: () => ({ month: 'test', total_usd: 85.01, advisor_usd: 0, by_day: {} }) };
        const agent = { prompter: { chat_model: over }, openChat: (m) => said.push(m), history: { add: (r, m) => notes.push(m) },
            handleMessage: async () => { asked++; return false; }, actions: { stop: async () => {} }, isIdle: () => true };
        const sp = new SelfPrompter(agent);
        sp.cooldown = 0;
        sp.state = 1; sp.prompt = 'set up the enchanting table';
        await sp.startLoop();
        results.push([asked === 0 && sp.state === 2 && said.length === 1 && said[0].includes("used up this month's AI budget ($85)")
            && said[0].includes('pausing my goal "set up the enchanting table"') && !said[0].includes('stuck') && notes.length === 1,
            `budget used up: the goal is paused, not stopped, with one line saying why (${JSON.stringify(said)})`]);
        sp.update(5000);
        results.push([!sp.loop_active && asked === 0, 'a paused goal does not restart its loop by itself']);
    }

    // 1b. A Sonnet chat upgrade with its own params sends between_tools, not disabled.
    c = new Claude('claude-haiku-5-5', null, { max_tokens: 4096, thinking: { type: 'disabled' }, budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5', params: { thinking: { type: 'between_tools' } } } });
    calls = fakeApi(c);
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-sonnet-5-5' && calls[0].thinking?.type === 'between_tools', `upgrade params: Sonnet gets between_tools (got "${r}")`]);

    // 2. The real profile: code upgrade to Opus 5.5 sends no thinking setting and answers.
    c = new Claude(profile.code_model.model, null, profile.code_model.params);
    calls = fakeApi(c);
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-opus-5-5' && calls.length === 1 && calls[0].thinking === undefined && calls[0].max_tokens === 16000,
        `profile code: Opus 5.5 answers (got "${r}")`]);
    calls.length = 0;
    r = await c.sendRequest([], 'save memory');
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1, `profile code: a utility prompt (no turns) stays on the base model (got "${r}")`]);

    // 2b. Code requests think at medium effort (Sonnet 5.5's default is high), and a reply that spent
    // all its tokens thinking is asked again once at low effort: live on 1 Dec at 14:58:55 a code
    // request thought for 2 minutes and 16,000 tokens ($0.19) and wrote nothing, twice in a row.
    results.push([profile.code_model.params.output_config?.effort === 'medium' && profile.model.params.output_config === undefined,
        'profile code: medium effort for code (the chat model keeps its own settings)']);
    const thought = (b) => ({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens', usage: { output_tokens: b.max_tokens }, model: b.model });
    c = new Claude(profile.code_model.model, null, profile.code_model.params);
    calls = fakeApi(c, { 'claude-opus-5-5': (b) => b.output_config?.effort === 'low' ? { content: [{ type: 'text', text: 'code at low' }], stop_reason: 'end_turn', usage: {}, model: b.model } : thought(b) });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'code at low' && calls.length === 2 && calls[0].output_config?.effort === 'medium' && calls[1].output_config?.effort === 'low' && calls[1].model === calls[0].model,
        `a reply that was all thinking is asked again once, at low effort (${calls.map(b => b.output_config?.effort).join(', ')}: "${r}")`]);
    results.push([c.params.output_config?.effort === 'medium', 'and the next request is at medium again']);
    calls = fakeApi(c, { 'claude-opus-5-5': thought });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === '' && calls.length === 2, `only once: still nothing at low effort, he says nothing (${calls.length} calls)`]);
    c = new Claude('claude-sonnet-5-5', null, { max_tokens: 100, output_config: { effort: 'low' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': thought });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === '' && calls.length === 1, 'a request already at low effort is not asked again']);
    c = new Claude('claude-sonnet-5-5', null, { max_tokens: 100 });
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b) => ({ content: [{ type: 'text', text: '   ' }], stop_reason: 'end_turn', usage: {}, model: b.model }) });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === '' && calls.length === 1, 'a reply that chose to say nothing is not asked again']);

    // 3. Safety net: the deployed bug (upgrade without its own params) answers from Haiku, then stays on Haiku.
    c = new Claude('claude-haiku-5-5', null, { max_tokens: 4096, thinking: { type: 'disabled' }, budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c);
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-haiku-5-5' && calls.length === 2 && calls[1].model === 'claude-haiku-5-5',
        `rejected upgrade: same request answered by Haiku (got "${r}")`]);
    results.push([!!c.upgrade_off_reason, 'rejected upgrade: turned off until restart']);
    calls.length = 0;
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-haiku-5-5' && calls.length === 1, 'rejected upgrade: next request goes straight to Haiku (no wasted call)']);

    // 4. A memory save (no turns) is answered too, not blanked.
    c = new Claude('claude-haiku-5-5', null, { thinking: { type: 'disabled' }, budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c);
    r = await c.sendRequest([], 'summarize');
    results.push([r === 'answer from claude-haiku-5-5', `memory save with a rejected upgrade still gets an answer (got "${r}")`]);

    // 5. When Haiku rejects it too, the upgrade was not to blame and stays on.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b, fail) => fail(400, 'messages: bad'), 'claude-haiku-5-5': (b, fail) => fail(400, 'messages: bad') });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'My brain disconnected, try again.' && c.upgrade_off_reason === null && calls.length === 2,
        'both reject: says it disconnected, upgrade stays on']);

    // 6. A refusal from the stronger model is answered by Haiku; the upgrade stays on.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': () => ({ content: [], stop_reason: 'refusal', usage: {}, model: 'claude-sonnet-5-5' }) });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-haiku-5-5' && c.upgrade_off_reason === null, `refusal: Haiku answers, upgrade stays on (got "${r}")`]);

    // 7. Overloaded (529) stronger model: Haiku answers this one; the upgrade stays on.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b, fail) => fail(529, 'Overloaded') });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-haiku-5-5' && c.upgrade_off_reason === null, `overloaded: Haiku answers, upgrade stays on (got "${r}")`]);

    // 7b. A reply of just a tab means "say nothing": it comes back empty, not as a filler line.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 } });
    calls = fakeApi(c, { 'claude-haiku-5-5': () => ({ content: [{ type: 'text', text: '\t' }], stop_reason: 'end_turn', usage: {}, model: 'claude-haiku-5-5' }) });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === '', `a tab reply comes back empty (got ${JSON.stringify(r)})`]);

    // 8. A spend-limit refusal is not treated as an upgrade problem.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80, message: 'out of money' }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b, fail) => fail(400, 'You have reached your specified API usage limits') });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'out of money' && calls.length === 1, `spend limit: budget reply, no retry (got "${r}")`]);

    // 8b. A reply with no text block says nothing. Live at 13:33:55 the filler "No response from Claude." went to chat.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 } });
    calls = fakeApi(c, { 'claude-haiku-5-5': () => ({ content: [], stop_reason: 'end_turn', usage: {}, model: 'claude-haiku-5-5' }) });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === '' && calls.length === 1, `a reply with no text says nothing, no filler line (got "${r}")`]);

    // 9. Prompt caching: the unchanging start of the chat prompt goes as its own cached block.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 } });
    calls = fakeApi(c);
    r = await c.sendRequest(turns, `static intro and docs${CACHE_SPLIT}memory, stats, inventory`);
    const sys = calls[0]?.system;
    results.push([Array.isArray(sys) && sys.length === 2 && sys[0].text === 'static intro and docs' && sys[0].cache_control?.type === 'ephemeral'
        && sys[1].text === 'memory, stats, inventory' && !sys[1].cache_control, `cache split: two system blocks, only the first cached (${JSON.stringify(sys)})`]);
    calls.length = 0;
    await c.sendRequest([], 'save memory');
    results.push([calls[0]?.system === 'save memory', 'no cache split: the system prompt is sent as before']);
    // The real profile's three parts: unchanging, now and then, every turn.
    const parts = profile.conversing.split('$CACHE_SPLIT');
    const names = (t) => [...new Set(t.match(/\$[A-Z_]+/g) || [])].sort().join(' ');
    results.push([parts.length === 3 && names(parts[0]) === '$COMMAND_DOCS $NAME',
        `profile: only unchanging parts before the first cache split (found: ${names(parts[0])})`]);
    results.push([names(parts[1] || '') === '$MEMORY $PLAN $SKILLS_AND_AREAS $STANDING_ORDERS $STEADY_EXAMPLES $STEADY_LESSONS',
        `profile: memory, the friends' standing orders, his plan and goal facts, skills, and the examples and lessons picked when those change, between the splits (found: ${names(parts[1] || '')})`]);
    // The goal changes with every drill and every goal Simon gives: after the conversation, setting
    // or ending one doesn't make the next request write the whole conversation to the cache again.
    results.push([names(parts[2] || '') === '$INVENTORY $SELF_PROMPT $STATS $TURN_NOTES',
        `profile: only his goal, stats, surroundings, inventory and notes about the moment come after the conversation (found: ${names(parts[2] || '')})`]);
    for (const k of ['model', 'code_model']) {
        const b = profile[k].params.budget;
        results.push([b.monthly_usd === 85 && b.by_month['2026-11'] === 35 && b.play_days_per_month === 8,
            `profile ${k}: December on $85 (under Anthropic's $100), November $35, savings for 8 days off a month`]);
    }

    // 10. Three parts: the conversation is cached too, and what changes every turn goes after it.
    const intro = 'static intro and docs ' + 'about commands and the world. '.repeat(45); // long enough to be cached on its own
    const three = `${intro}${CACHE_SPLIT}goal, memory, skills${CACHE_SPLIT}lessons now, stats, inventory`;
    const strip = (msgs) => JSON.parse(JSON.stringify(msgs, (k, v) => k === 'cache_control' ? undefined : v));
    const marks = (body) => JSON.stringify(body).split('"cache_control"').length - 1;
    const convo = [
        { role: 'user', content: 'simon: build a wall' },
        { role: 'assistant', content: 'On it! !fillBox("stone", 0, 64, 0, 4, 66, 0)' },
        { role: 'system', content: 'Code output: Filled 15 blocks.' },
        { role: 'user', content: 'simon: nice' },
    ];
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 } });
    calls = fakeApi(c);
    await c.sendRequest(JSON.parse(JSON.stringify(convo)), three);
    let b1 = calls[0];
    const lastMsg = b1.messages[b1.messages.length - 1];
    const lastTurn = b1.messages[b1.messages.length - 2];
    results.push([b1.system.length === 2 && b1.system.every(x => x.cache_control?.type === 'ephemeral') && b1.system[1].text === 'goal, memory, skills',
        'three parts: the unchanging start and the now-and-then middle are two cached system blocks']);
    results.push([lastMsg.role === 'system' && lastMsg.content === 'lessons now, stats, inventory' && !lastMsg.cache_control,
        'three parts: what changes every turn goes after the conversation as a system message, not cached']);
    const tb = lastTurn.content;
    results.push([lastTurn.role === 'user' && tb.length === 2 && tb[0].text === 'SYSTEM: Code output: Filled 15 blocks.' && tb[1].text === '\nsimon: nice'
        && tb[1].cache_control?.type === 'ephemeral' && !tb[0].cache_control,
        `three parts: turns in a row stay separate blocks and the newest is marked for the cache (${JSON.stringify(tb)})`]);
    results.push([marks(b1) === 3, `three parts: 3 cache marks, under the API's 4 (found ${marks(b1)})`]);

    // The next request starts with exactly what the last one cached, block for block.
    calls.length = 0;
    const convo2 = [...convo, { role: 'assistant', content: 'Thanks! Want a roof too?' }, { role: 'user', content: 'simon: yes' }];
    await c.sendRequest(JSON.parse(JSON.stringify(convo2)), three);
    let b2 = calls[0];
    const cached1 = JSON.stringify(strip(b1.messages.slice(0, -1)));
    const prefix2 = JSON.stringify(strip(b2.messages.slice(0, b1.messages.length - 1)));
    results.push([cached1 === prefix2 && b2.messages[b2.messages.length - 1].role === 'system',
        'next turn: the earlier conversation is sent exactly as before, so it is read from the cache']);
    // A system note added to the last turn (no reply between) leaves the earlier blocks as they were.
    calls.length = 0;
    const convo3 = [...convo, { role: 'system', content: 'Agent stopped.' }];
    await c.sendRequest(JSON.parse(JSON.stringify(convo3)), three);
    const b3 = calls[0], t3 = b3.messages[b3.messages.length - 2].content;
    results.push([t3.length === 3 && JSON.stringify(strip(t3.slice(0, 2))) === JSON.stringify(strip(tb)) && t3[2].cache_control && !t3[1].cache_control,
        'a note added to the last turn: earlier blocks unchanged, the mark moves to the new block']);
    // History ending on Yosi's own reply: a user turn is added and carries the mark.
    calls.length = 0;
    await c.sendRequest(JSON.parse(JSON.stringify(convo.slice(0, 2))), three);
    const b4 = calls[0], t4 = b4.messages[b4.messages.length - 2];
    results.push([t4.role === 'user' && t4.content[0].text === 'SYSTEM: Continue.' && t4.content[0].cache_control,
        'history ending on an assistant turn: a "Continue." user turn is added and marked']);

    // A long conversation also gets an anchor mark at a fixed block (the last multiple of 16), so a
    // request many turns later, such as the next code job after a minute of chat, still finds the
    // cache of this one: the API looks back at most 20 blocks from each mark.
    const talk = (n, end = []) => [...Array.from({ length: n }, (_, i) => i % 2
        ? { role: 'assistant', content: `reply ${i}` } : { role: i % 4 ? 'system' : 'user', content: i % 4 ? `result ${i}` : `simon: line ${i}` }), ...end];
    const flat = (b) => b.messages.filter(m => m.role !== 'system').flatMap(m => m.content);
    const markedAt = (b) => flat(b).map((x, i) => (x.cache_control ? i : -1)).filter(i => i >= 0);
    const codeEnd = [{ role: 'system', content: 'Code generation started. Write code in codeblock in your response.' }];
    calls.length = 0;
    for (const n of [31, 41, 57]) await c.sendRequest(talk(n, codeEnd), three);
    const [k1, k2, k3] = calls;
    results.push([markedAt(k1).join() === '16,31' && markedAt(k2).join() === '32,41' && markedAt(k3).join() === '48,57' && [k1, k2, k3].every(b => marks(b) === 4),
        `chat prompt: its two system marks, the newest turn and one anchor make the API's 4 (marked ${markedAt(k1)} / ${markedAt(k2)} / ${markedAt(k3)})`]);
    results.push([JSON.stringify(strip(flat(k2).slice(0, 17))) === JSON.stringify(strip(flat(k1).slice(0, 17)))
        && JSON.stringify(strip(flat(k3).slice(0, 33))) === JSON.stringify(strip(flat(k2).slice(0, 33))),
        'each anchor ends a prefix the next request sends exactly as before, block for block, 16 blocks back from its own anchor']);
    // The code prompt's start is too short to be cached alone: no mark there, a second anchor instead.
    const codeThree = `You are an intelligent mineflayer bot that writes code.${CACHE_SPLIT}goal and memory ${'m'.repeat(1300)}${CACHE_SPLIT}docs, examples, stats`;
    calls.length = 0;
    for (const n of [31, 57]) await c.sendRequest(talk(n, codeEnd), codeThree);
    const [q1, q2] = calls;
    results.push([!q1.system[0].cache_control && q1.system[1].cache_control && markedAt(q1).join() === '16,31' && marks(q1) === 3,
        `code prompt, 31 turns: no mark on its short start; an anchor at 16 and the newest turn (${markedAt(q1)}, ${marks(q1)} marks)`]);
    results.push([markedAt(q2).join() === '32,48,57' && marks(q2) === 4,
        `code prompt, 26 turns later: anchors at 32 and 48, and 32 reaches back to the earlier job's anchor at 16 (${markedAt(q2)})`]);
    // Turns sent without parts (2-part or 1-part prompts) are laid out as before: no anchors.
    calls.length = 0;
    await c.sendRequest(talk(41), `start${CACHE_SPLIT}rest`);
    results.push([marks(calls[0]) === 1, `a prompt with one split: one mark, as before (found ${marks(calls[0])})`]);

    // 11. A model that refuses system messages: the same request goes again with the end inside the
    // last turn, after the cache mark; the upgrade stays on and later requests skip the refused form.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    const noSys = (b, fail) => b.messages.some(m => m.role === 'system') ? fail(400, "role 'system' is not supported on this model")
        : { content: [{ type: 'text', text: `answer from ${b.model}` }], stop_reason: 'end_turn', usage: {}, model: b.model };
    calls = fakeApi(c, { 'claude-sonnet-5-5': noSys, 'claude-haiku-5-5': noSys });
    r = await c.sendRequest(JSON.parse(JSON.stringify(convo)), three);
    const fb = calls[1]?.messages?.[calls[1].messages.length - 1]?.content || [];
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 2 && c.upgrade_off_reason === null && c.system_messages_ok === false
        && fb[fb.length - 1]?.text === '\nSYSTEM: lessons now, stats, inventory' && fb[fb.length - 2]?.cache_control && !fb[fb.length - 1]?.cache_control,
        `system message refused: asked again with it inside the last turn, Sonnet kept (got "${r}", ${calls.length} calls)`]);
    calls.length = 0;
    r = await c.sendRequest(JSON.parse(JSON.stringify(convo)), three);
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1, 'system message refused: later requests go straight to the form that works']);
    // The refusal may not say "system" at all (an old model: "Input should be 'user' or 'assistant'").
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    const noSys2 = (b, fail) => b.messages.some(m => m.role === 'system') ? fail(400, `messages.${b.messages.length - 1}.role: Input should be 'user' or 'assistant'`)
        : { content: [{ type: 'text', text: `answer from ${b.model}` }], stop_reason: 'end_turn', usage: {}, model: b.model };
    calls = fakeApi(c, { 'claude-sonnet-5-5': noSys2, 'claude-haiku-5-5': noSys2 });
    r = await c.sendRequest(JSON.parse(JSON.stringify(convo)), three);
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 2 && c.upgrade_off_reason === null && c.system_messages_ok === false,
        `a refusal that doesn't name system messages: the in-turn form is tried first, Sonnet kept (got "${r}")`]);
    // The other way round: Sonnet rejects its settings (the deployed upgrade bug) with three parts. The
    // in-turn form fails too, so system messages stay on, the upgrade goes off, and Haiku answers.
    c = new Claude('claude-haiku-5-5', null, { max_tokens: 4096, thinking: { type: 'disabled' }, budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c);
    r = await c.sendRequest(JSON.parse(JSON.stringify(convo)), three);
    results.push([r === 'answer from claude-haiku-5-5' && calls.length === 3 && c.system_messages_ok === true && !!c.upgrade_off_reason
        && calls[2].messages[calls[2].messages.length - 1].role === 'system',
        `rejected upgrade with three parts: Haiku answers with the system message, upgrade off (${calls.length} calls)`]);

    // 12. A retry with the old layout does not repeat joined turns (strictFormat changes the turns it is given).
    c = new Claude('claude-haiku-5-5', null, { max_tokens: 4096, thinking: { type: 'disabled' }, budget: { monthly_usd: 80 }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c);
    await c.sendRequest([{ role: 'user', content: 'a' }, { role: 'system', content: 'b' }], 'sys');
    results.push([calls.length === 2 && calls[1].messages[0].content === 'a\nSYSTEM: b', `retry after a rejected upgrade sends the turns once (got ${JSON.stringify(calls[1]?.messages)})`]);

    // 13. Examples and lessons for the cached middle part are picked again only when the memory,
    // the goal or the lessons change, so the cached conversation after them stays valid.
    const { Prompter } = await import('../src/models/prompter.js');
    let picks = 0;
    const ex = { createExampleMessage: async (m) => `examples for ${m.at(-1).content} #${++picks}` };
    const me = { agent: { history: { memory: 'mem 1' }, self_prompter: { isStopped: () => true }, learning: { lessons: [{ text: 'L1' }], lessonsPromptText: (r) => `lessons for ${r}\n` } } };
    const turnsA = [{ role: 'user', content: 'simon: dig here' }];
    let a = await Prompter.prototype.steadyPicks.call(me, turnsA, ex);
    let b = await Prompter.prototype.steadyPicks.call(me, [...turnsA, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'simon: now there' }], ex);
    results.push([a.examples === b.examples && b.lessons === a.lessons && picks === 1, `steady picks: the same examples and lessons while nothing changes (${picks} pick(s))`]);
    me.agent.history.memory = 'mem 2';
    b = await Prompter.prototype.steadyPicks.call(me, [{ role: 'user', content: 'simon: now there' }], ex);
    results.push([picks === 2 && b.examples.includes('now there'), 'steady picks: picked again from the recent talk once the memory is saved']);
    me.agent.learning.lessons.push({ text: 'L2' });
    await Prompter.prototype.steadyPicks.call(me, [{ role: 'user', content: 'simon: now there' }], ex);
    results.push([picks === 3, 'steady picks: picked again when a lesson is added or forgotten']);

    // 13b. The cached middle is held between memory saves. Live on 1 Dec from 13:48 to 14:06 it was
    // written again 33 times and only 18 were memory saves: a new lesson at 13:58:14, 6 s before a
    // save, five new protected areas and a plan each made one more.
    {
        const { SLOW_HOLD_MS, CACHE_GONE_MS, newerLines } = await import('../src/models/prompter.js');
        let areas = "Protected areas (your builds; !collectBlocks won't mine there): garden x-582..-576 z-752..-748.";
        let plan = '';
        let orders = 'Standing orders from your friends:\n1. Always replant trees after chopping.\n';
        const L = { lessons: [{ text: 'L1' }], lessonsPromptText: () => `Lessons you learned:\n1. lesson number ${L.lessons.length}\n`, knownPromptText: () => areas + '\n' };
        const hp = Object.create(Prompter.prototype);
        Object.assign(hp, { chat_model: { supportsCacheSplit: true }, agent: { name: 'Yosi', history: { memory: 'mem 1' }, self_prompter: { isStopped: () => true, prompt: '' },
            learning: L, orders: { promptText: () => orders }, thinker: { promptText: () => plan }, actions: { executing: false }, recent_said: [] } });
        const hex = { createExampleMessage: async () => 'EXAMPLES' };
        const tmpl = "Start$CACHE_SPLITMemory:'$MEMORY'\n$STANDING_ORDERS$PLAN$SKILLS_AND_AREAS$STEADY_LESSONS$STEADY_EXAMPLES\nConversation Begin:$CACHE_SPLIT$TURN_NOTES";
        const logs = [];
        const fill = async () => {
            const log0 = console.log; console.log = (m) => logs.push(String(m));
            try { return (await hp.replaceStrings(tmpl, [{ role: 'user', content: 'simon: build' }], hex, [], null, { hold: true })).split(CACHE_SPLIT); }
            finally { console.log = log0; }
        };
        const [, mid0] = await fill();
        results.push([mid0.includes('garden x-582') && mid0.includes('lesson number 1') && mid0.includes('replant') && mid0.includes("Memory:'mem 1'") && mid0.includes('EXAMPLES'),
            'held middle: the first request has everything as it is']);
        areas += ' well x-574..-572 z-754..-752.';
        let [, mid1, end1] = await fill();
        results.push([mid1 === mid0 && end1.includes('Changed since the saved part above was written (these lines count over it): ') && end1.includes('well x-574..-572'),
            `held middle: a new protected area waits for the memory save, and its line is shown with the turn's notes (${JSON.stringify(end1.slice(0, 120))})`]);
        L.lessons.push({ text: 'L2' });
        [, mid1, end1] = await fill();
        results.push([mid1 === mid0 && logs.filter(m => m.includes('holding a change to the cached part')).length === 1, 'held middle: so does a new lesson (it is in his conversation already); the hold is logged once']);
        hp.agent.history.memory = 'mem 2';
        let [, mid2, end2] = await fill();
        results.push([mid2.includes("Memory:'mem 2'") && mid2.includes('well x-574') && mid2.includes('lesson number 2') && !end2.includes('Changed since')
            && logs.some(m => m.includes('took in the changes it held') && m.includes('with the memory save')),
            'held middle: the memory save takes in everything that waited']);
        // The plan part is the game facts for the goal and a pointer to the plan in the conversation
        // (think.js PLAN_POINTER): its facts come and go as the goal stops and starts, so they wait too.
        plan = 'Game facts for your goal: a netherite_ingot is 4 netherite_scrap and 4 gold_ingot.\nYour plan is in the conversation.';
        const [, mid3, end3] = await fill();
        results.push([mid3 === mid2 && end3.includes('netherite_scrap') && end3.includes('Changed since the saved part above'),
            'held middle: a change to the plan part (the goal\'s game facts) waits too, and its new lines are shown with the turn\'s notes']);
        orders += '2. Never take water from the garden pond.\n';
        const [, mid4] = await fill();
        results.push([mid4.includes('garden pond'), 'held middle: so does a change to the standing orders']);
        areas += ' barn x-568..-563.';
        let [, mid5] = await fill();
        results.push([!mid5.includes('barn'), 'held middle: another new area waits']);
        hp.slow_held.pending_since -= SLOW_HOLD_MS;
        [, mid5] = await fill();
        results.push([mid5.includes('barn'), `held middle: after ${SLOW_HOLD_MS / 60000} min a change goes in without a memory save`]);
        areas += ' pavilion x-581..-569.';
        [, mid5] = await fill();
        hp.slow_held.last_used -= CACHE_GONE_MS + 1000;
        const [, mid6] = await fill();
        results.push([!mid5.includes('pavilion') && mid6.includes('pavilion'), 'held middle: when the cache has run out anyway, a change goes in at once']);
        results.push([newerLines('a\nb', 'a\nc\n') === 'Changed since the saved part above was written (these lines count over it): c' && newerLines('a', 'a') === '',
            'held middle: only the lines that changed are shown']);
        // The held middle outlives a quick restart (round 11): saved at shutdown, kept at the next start
        // while the cache it was written to can still be read.
        {
            const fsm = await import('fs');
            const name = '_unit_held_' + Math.random().toString(36).slice(2, 7);
            hp.profile = { name };
            try {
                hp.slow_held.last_used = Date.now() - 20000;
                hp.saveHeld();
                const hp2 = Object.create(Prompter.prototype);
                Object.assign(hp2, { profile: { name }, chat_model: { supportsCacheSplit: true } });
                const log0 = console.log; console.log = () => {};
                let kept;
                try { kept = hp2.loadHeld(); } finally { console.log = log0; }
                results.push([kept && JSON.stringify(hp2.slow_held.parts) === JSON.stringify(hp.slow_held.parts) && hp2.chat_model.cache_touched_at >= Date.now() - 21000,
                    'held middle: kept across a quick restart, with when the cache was last used']);
                const hp3 = Object.create(Prompter.prototype);
                Object.assign(hp3, { profile: { name }, chat_model: {} });
                results.push([!hp3.loadHeld(Date.now() + CACHE_GONE_MS), 'held middle: not kept when the cache has run out since']);
            } finally {
                fsm.rmSync(`./bots/${name}`, { recursive: true, force: true });
            }
        }
        const plain = await hp.replaceStrings("M:'$MEMORY' $MEMORY_LIMIT", [], null);
        results.push([plain.startsWith("M:'mem 2' 1"), 'held middle: other prompts fill $MEMORY as before']);
    }

    // 13c. A goal worked on with a full inventory is told to make room first. Live on 1 Dec it was full
    // from about 13:56; a door, a crafting table and iron were lost or not picked up, and at 14:31 he set
    // off for the nether that way.
    {
        const { ROOM_LOW } = await import('../src/models/prompter.js');
        let free = 0;
        const rp = { agent: { bot: { inventory: { emptySlotCount: () => free } }, actions: { executing: false }, recent_said: [],
            self_prompter: { isStopped: () => false, prompt: 'make your way to the nether', set_at: Date.now() - 60000, origins: [] } } };
        const goalTurn = [{ role: 'system', content: "You are self-prompting with the goal: 'make your way to the nether'." }];
        const n0 = Prompter.prototype.turnNotes.call(rp, goalTurn);
        results.push([n0.includes('Your inventory has no free slots: anything your goal picks up now is lost or left on the ground. If your next steps pick things up, make room first'),
            `room: a goal on a full inventory is told to make room first (${JSON.stringify(n0.slice(0, 100))})`]);
        free = 1;
        results.push([Prompter.prototype.turnNotes.call(rp, goalTurn).includes('only 1 free slot:') && ROOM_LOW === 1, 'room: one free slot is too little too']);
        free = 5;
        results.push([!Prompter.prototype.turnNotes.call(rp, goalTurn).includes('free slot'), 'room: with room enough, nothing']);
        free = 0;
        rp.agent.self_prompter.isStopped = () => true;
        results.push([!Prompter.prototype.turnNotes.call(rp, goalTurn).includes('free slot'), 'room: no goal running, nothing (a friend\'s ask is answered as it comes)']);
    }

    // 13d. A friend's message he already answered is not answered again: live on 1 Dec Simon wrote once,
    // at 14:45:35, "why the fuck are you jumping up and down", and Yosi said sorry then and again at
    // 14:49:27 and 14:52:58, his memory's "I said sorry" note read as a fresh ask.
    {
        const { ANSWERED_MS } = await import('../src/models/prompter.js');
        const at = Date.parse('2026-12-01T14:45:35Z');
        const ap = { agent: { actions: { executing: false }, self_prompter: { isStopped: () => false, prompt: 'nether', set_at: at - 600000, origins: [] },
            last_player_message: { from: 'Backcraft_', text: 'why the fuck are you jumping up and down', time: at },
            recent_said: [{ text: "Sorry, that's my script getting stuck on the way to the iron staircase.", time: at + 1000 }] } };
        const tick = [{ role: 'system', content: "You are self-prompting with the goal: 'nether'." }];
        const n = Prompter.prototype.turnNotes.call(ap, tick, Date.parse('2026-12-01T14:49:20Z'));
        results.push([n.includes('No friend has written since Backcraft_ at 14:45 UTC ("why the fuck are you jumping up and down"), and you answered that: don\'t answer it again, or your memory\'s notes about past chat; say only what is new.'),
            `answered: a goal turn is told the friend's last message was answered (${JSON.stringify(n.slice(0, 120))})`]);
        results.push([Prompter.prototype.turnNotes.call(ap, [{ role: 'system', content: 'Placed gravel.' }], Date.parse('2026-12-01T14:52:50Z')).includes('No friend has written since Backcraft_'),
            'answered: a command result too']);
        results.push([!Prompter.prototype.turnNotes.call(ap, [{ role: 'user', content: 'Backcraft_: hi' }], Date.parse('2026-12-01T14:52:50Z')).includes('No friend has written'),
            'answered: not on a reply to a friend']);
        ap.agent.recent_said = [{ text: 'Digging for gravel.', time: at - 5000 }];
        results.push([!Prompter.prototype.turnNotes.call(ap, tick, Date.parse('2026-12-01T14:49:20Z')).includes('No friend has written'),
            'answered: not while the message still waits for his answer']);
        ap.agent.recent_said = [{ text: 'Sorry.', time: at + 1000 }];
        results.push([!Prompter.prototype.turnNotes.call(ap, tick, at + ANSWERED_MS + 1000).includes('No friend has written') && ANSWERED_MS === 30 * 60 * 1000,
            'answered: and not after 30 minutes']);
    }

    // 14. Notes about this moment go at the end of the prompt, after the cached conversation.
    const t = Date.parse('2026-11-30T14:45:58Z');
    const tp = { agent: { actions: { executing: true, currentActionLabel: 'action:discard', currentCommand: { label: 'action:discard', text: '!discard("granite", 10)' } },
        recent_said: [{ text: "Ready when you are. What's the harder goal? I'm just standing here, so pitch it.", time: t - 2000 }, { text: 'old line', time: t - 120000 }] } };
    const n1 = Prompter.prototype.turnNotes.call(tp, [{ role: 'user', content: 'Backcraft_: nice job' }], t);
    results.push([n1.includes('Your command !discard("granite", 10) is still running') && n1.includes('Answer them without saying that again') && !n1.includes('only if you have something new'),
        `a reply to a player while his command runs: it is still running (by its full text), and what the player already saw isn't said again (${JSON.stringify(n1)})`]);
    tp.agent.actions.executing = false;
    const n2 = Prompter.prototype.turnNotes.call(tp, [{ role: 'user', content: 'Backcraft_: harder goal coming' }, { role: 'assistant', content: 'Ready when you are. !stay(0)' }, { role: 'system', content: 'Stayed for 0 seconds.' }], t);
    results.push([n2.includes("already seen your last chat line: \"Ready when you are. What's the harder goal?") && n2.includes('(2 s ago)') && !n2.includes('old line') && !n2.includes('still running'),
        `after a command's result he is shown what the player saw in the last 90 s (${JSON.stringify(n2)})`]);
    tp.agent.actions = { executing: true, currentActionLabel: 'mode:self_defense', currentCommand: { label: 'action:discard', text: '!discard("granite", 10)' } };
    tp.agent.recent_said = [];
    results.push([Prompter.prototype.turnNotes.call(tp, [{ role: 'user', content: 'Backcraft_: hi' }], t) === '', 'nothing to note on a player\'s message while a mode acts and he has said nothing lately']);
    // The notes are in the prompt's last part, so the turns go out as they are (the cache mark stays on the last turn).
    const sent = [];
    const fakePrompter = {
        agent: tp.agent, profile: { conversing: 'sys' }, convo_examples: null, cooldown: 0, last_prompt_time: 0,
        checkCooldown: async () => {}, replaceStrings: async (p) => p, _saveLog: async () => {},
        chat_model: { sendRequest: async (m) => { sent.push(m); return 'ok'; } },
    };
    tp.agent.actions = { executing: true, currentActionLabel: 'action:discard' };
    await Prompter.prototype.promptConvo.call(fakePrompter, [{ role: 'user', content: 'simon: drop it' }, { role: 'assistant', content: 'Dropping it. !discard("cobblestone", 128)' }]);
    results.push([sent[0]?.at(-1)?.role === 'assistant', 'the turns are sent as they are, with nothing added after the last one']);
    // A goal reminder gets no "just a tab" option: three answers without a command end the goal.
    tp.agent.actions = { executing: false };
    tp.agent.recent_said = [{ text: "I'm back at the cottage with the whole diamond set.", time: t - 3000 }];
    const n3 = Prompter.prototype.turnNotes.call(tp, [{ role: 'system', content: "You are self-prompting with the goal: 'x'. Your next response MUST contain a command" }], t);
    results.push([n3.includes('otherwise give just your next command.') && !n3.includes('tab'), `a goal reminder is answered with a command, chat only if new (${JSON.stringify(n3)})`]);
    // A burst of player lines: only the reply to the last line is asked for.
    const asked = [];
    const burst = { ...fakePrompter, agent: { actions: { executing: false } }, chat_model: { sendRequest: async (m) => { asked.push(m.at(-1).content); return 'ok'; } } };
    const p1 = Prompter.prototype.promptConvo.call(burst, [{ role: 'user', content: 'simon: stop' }]);
    await new Promise(r => setTimeout(r, 300));
    const p2 = Prompter.prototype.promptConvo.call(burst, [{ role: 'user', content: 'simon: stop' }, { role: 'user', content: 'simon: mining' }]);
    const [r1, r2] = await Promise.all([p1, p2]);
    results.push([r1 === '' && r2 === 'ok' && asked.length === 1 && asked[0] === 'simon: mining',
        `lines a player sends in a row get one reply, asked for once (${JSON.stringify({ r1, r2, asked })})`]);
    const realP = Object.create(Prompter.prototype);
    Object.assign(realP, { agent: { name: 'Yosi', actions: { executing: true, currentActionLabel: 'action:discard' }, recent_said: [] } });
    const filled = await realP.replaceStrings('A$CACHE_SPLITB$TURN_NOTES', [{ role: 'user', content: 'x' }]);
    results.push([filled.endsWith("B\nYour command !discard is still running and its result is not back yet: don't say how it went, and don't send it again.") && !filled.includes('$TURN_NOTES'),
        `$TURN_NOTES is filled in the prompt's last part (${JSON.stringify(filled.slice(-60))})`]);
    // The code prompt has the same three parts: the code job's docs, examples, stats and inventory
    // go after the conversation, so the conversation is read from the cache by every code request.
    const { readFileSync } = await import('fs');
    const companion = JSON.parse(readFileSync('./profiles/companion.json', 'utf8'));
    const defaults = JSON.parse(readFileSync('./profiles/defaults/_default.json', 'utf8'));
    const codeSent = [];
    const coder = (cacheSplit) => ({ profile: { coding: companion.coding }, coding_examples: null, awaiting_coding: false,
        checkCooldown: async () => {}, replaceStrings: async (p) => p, _saveLog: async () => {},
        code_model: { supportsCacheSplit: cacheSplit, sendRequest: async (m, p) => { codeSent.push(p); return '```await skills.wait(bot, 1);```'; } } });
    await Prompter.prototype.promptCoding.call(coder(true), [{ role: 'user', content: 'simon: build' }]);
    await Prompter.prototype.promptCoding.call(coder(undefined), [{ role: 'user', content: 'simon: build' }]);
    const [cp0, cp1, cp2] = codeSent[0].split(CACHE_SPLIT);
    results.push([codeSent[0].split(CACHE_SPLIT).length === 3 && cp0.startsWith(defaults.coding.split('\n$SELF_PROMPT')[0].trim())
        && cp0.includes('$ALL_CODE_DOCS') && !/\$[A-Z]/.test(cp0.replace('$NAME', '').replace('$ALL_CODE_DOCS', '')) && !companion.coding.includes('$CODE_DOCS')
        && cp1.includes('$MEMORY') && ['$SELF_PROMPT', '$CODE_LEARNED', '$EXAMPLES', '$STATS', '$INVENTORY'].every(k => cp2.includes(k) && !cp0.includes(k) && !cp1.includes(k)),
        'code prompt: the default instructions word for word and all the skill docs, then memory, and after the conversation his goal, learned skills, examples, stats and inventory']);
    results.push([!codeSent[1].includes(CACHE_SPLIT) && !codeSent[1].includes('$CACHE_SPLIT'), 'a code model without cache splits gets the code prompt without them']);

    // 15. All the skill docs, in the code prompt's cached start. With Claude there are no embeddings,
    // and the relevant-docs pick found no docs but the 5 always-shown ones, so the code model never
    // saw the rest and invented names (skills.pillarUp, live at 16:40:23 on 30 Nov).
    const { SkillLibrary } = await import('../src/agent/library/skill_library.js');
    const lib = new SkillLibrary({}, null);
    await lib.initSkillLibrary();
    const allDocs = lib.getAllSkillDocsText();
    const docNames = lib.skill_docs.map(d => d.split('\n')[0]);
    results.push([docNames.length > 50 && docNames.every(n => allDocs.includes('### ' + n + '\n')) && allDocs === lib.getAllSkillDocsText()
        && ['skills.collectBlock', 'skills.goToPosition', 'skills.smeltItem', 'skills.digDown', 'skills.goToSurface'].every(n => docNames.includes(n)),
        `all ${docNames.length} skill docs are in one text, the same on every request`]);
    const picked = (await lib.getRelevantSkillDocs('collect 10 oak logs and smelt iron', 5)).split('\n### ').length;
    results.push([picked === 10, `without embeddings, $CODE_DOCS picks 5 docs by their words plus the 5 always shown (${picked})`]);
    const realCode = Object.create(Prompter.prototype);
    Object.assign(realCode, { skill_libary: lib, agent: { name: 'Yosi', learning: { codingPromptText: (task) => `\n#### YOUR LEARNED SKILLS ###\nlearned.pillarUp(bot, {}) for ${task} costs $5 and $&\n` } } });
    const codeFilled = await realCode.replaceStrings('start $ALL_CODE_DOCS$CACHE_SPLITmemory$CACHE_SPLIT$CODE_LEARNED end',
        [{ role: 'user', content: 'simon: get out' }, { role: 'assistant', content: 'On it. !newAction("pillar up out of the pit")' }]);
    results.push([codeFilled.startsWith('start ' + allDocs) && codeFilled.endsWith('learned.pillarUp(bot, {}) for "pillar up out of the pit" costs $5 and $& end')
        && !codeFilled.includes('RELEVANT CODE DOCS'),
        `$ALL_CODE_DOCS is every doc, and $CODE_LEARNED his learned skills and lessons for the job, $ signs kept (${JSON.stringify(codeFilled.slice(-70))})`]);

    // 16. The code model keeps the prompt's start (its instructions and all the docs) cached for an
    // hour: code jobs are often more than 5 minutes apart. The rest stays on the 5-minute cache.
    c = new Claude(profile.code_model.model, null, profile.code_model.params);
    calls = fakeApi(c);
    await c.sendRequest(talk(31, codeEnd), three);
    const ttls = [...calls[0].system, ...flat(calls[0])].filter(b => b.cache_control).map(b => b.cache_control.ttl || '5m');
    results.push([ttls.join() === '1h,5m,5m,5m' && calls[0].stable_cache_ttl === undefined,
        `code model: the start is cached for 1 hour, before the 5-minute marks, and the setting is not sent (${ttls})`]);
    c = new Claude(profile.model.model, null, profile.model.params);
    calls = fakeApi(c);
    await c.sendRequest(talk(31), three);
    results.push([[...calls[0].system, ...flat(calls[0])].filter(b => b.cache_control).every(b => !b.cache_control.ttl), 'chat model: all its marks stay on the 5-minute cache']);
    // If the API ever refused the 1-hour cache, the request goes again on the 5-minute cache, and so do the next ones.
    c = new Claude(profile.code_model.model, null, profile.code_model.params);
    calls = fakeApi(c, { 'claude-opus-5-5': (b, fail) => JSON.stringify(b.system).includes('"ttl"') ? fail(400, 'system.0.cache_control.ttl: Extra inputs are not permitted')
        : { content: [{ type: 'text', text: 'code from opus' }], stop_reason: 'end_turn', usage: {}, model: b.model } });
    r = await c.sendRequest(talk(31, codeEnd), three);
    const rAgain = await c.sendRequest(talk(33, codeEnd), three);
    results.push([r === 'code from opus' && rAgain === 'code from opus' && calls.length === 3 && !c.upgrade_off_reason && c.system_messages_ok,
        `a refused 1-hour cache: asked again on the 5-minute cache, Opus and the system message kept (${calls.length} calls, "${r}")`]);
    const { SpendTracker } = await import('../src/models/spend_tracker.js');
    const st = new SpendTracker('./bots/spend-unit-test');
    const w5 = st.costOf('claude-opus-5-5', { cache_creation_input_tokens: 1e6 });
    const w1 = st.costOf('claude-opus-5-5', { cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 600000, ephemeral_5m_input_tokens: 400000 } });
    results.push([Math.abs(w5 - 5) < 1e-9 && Math.abs(w1 - (0.6 * 8 + 0.4 * 5)) < 1e-9, `a 1-hour cache write costs 2x input, a 5-minute one 1.25x (Opus: $${w5} / $${w1.toFixed(2)} per 1M)`]);

    // 17. Memory notes may use the stronger chat model while under the day's pace (Haiku's notes
    // kept "NO digging unless told" after the player narrowed it, live on 30 Nov).
    c = new Claude(profile.model.model, null, profile.model.params);
    calls = fakeApi(c);
    r = await c.sendRequest([], 'save memory', { upgrade: true });
    results.push([r === 'answer from claude-sonnet-5-5' && calls[0].thinking?.type === 'between_tools', `a memory note, a utility prompt sent with upgrade, goes to Sonnet under pace (got "${r}")`]);
    const memAsked = [];
    const memP = Object.create(Prompter.prototype);
    Object.assign(memP, { agent: { name: 'Yosi' }, profile: { saving_memory: 'save $NAME' }, cooldown: 0, last_prompt_time: 0, _saveLog: async () => {},
        replaceStrings: async (p) => p, chat_model: { supportsUtilityUpgrade: true, sendRequest: async (t, p, o) => { memAsked.push([t, o]); return 'new memory'; } } });
    const memR = await memP.promptMemSaving([{ role: 'user', content: 'x' }]);
    await memP.promptMemShortening('m'.repeat(1300), 1200);
    results.push([memR === 'new memory' && memAsked.length === 2 && memAsked.every(([t, o]) => t.length === 0 && o?.upgrade === true),
        'memory saves and shortening ask a Claude chat model for the upgrade']);
    results.push([companion.saving_memory.includes('goals they gave you') && !companion.saving_memory.includes('transient')
        && companion.conversing.includes('set it with !goal, with their own words and numbers in it') && companion.saving_memory.includes('quoted in their own words'),
        'the memory prompt keeps goals and wishes in their words; the chat prompt says to set a goal he is given, with its words and numbers']);

    // 18. Turn notes for a !newAction: being written (and which try) is not "running". Live at
    // 16:40:33 on 30 Nov he said "The pillar script is still running" while try 3 was being written.
    const tn = { agent: { actions: { executing: true, currentActionLabel: 'action:newAction', currentCommand: { label: 'action:newAction', text: '!newAction("pillar up")' } },
        coder: { status: { phase: 'writing', attempt: 3, of: 5, since: t - 40000 } }, recent_said: [] } };
    const wn = Prompter.prototype.turnNotes.call(tn, [{ role: 'user', content: "Backcraft_: you're idle" }], t);
    results.push([wn.includes('!newAction("pillar up") is still at the code-writing stage: try 3 of 5 is being written (40 s so far), after earlier tries')
        && wn.includes('No code is running yet') && !wn.includes('is still running'), `code being written: said so, with its try (${JSON.stringify(wn)})`]);
    tn.agent.coder.status = { phase: 'running', attempt: 1, of: 5, since: t - 12000 };
    const rn = Prompter.prototype.turnNotes.call(tn, [{ role: 'user', content: 'Backcraft_: how is it going' }], t);
    results.push([rn.includes("is running: try 1's code has run for 12 s and its result is not back yet") && !rn.includes('writing'), `code running: said so (${JSON.stringify(rn)})`]);
    tn.agent.coder.status = null;
    results.push([Prompter.prototype.turnNotes.call(tn, [{ role: 'user', content: 'x' }], t).includes('is still running and its result is not back yet'), 'no code status: the note as before']);

    // 19. A reply dropped for a newer message is shown in the next reply's notes. Live at 16:41:15 on
    // 30 Nov the reply that saved the code that had just worked was dropped when the player wrote.
    const dp = { ...fakePrompter, agent: { actions: { executing: false }, recent_said: [] } };
    dp.chat_model = { sendRequest: async () => { dp.most_recent_msg_time = -1; return 'Out! Saving that one. !saveSkill("pillarUpOutOfPit")'; } };
    const dr = await Prompter.prototype.promptConvo.call(dp, [{ role: 'system', content: 'Code Output: GOAL CHECK PASS' }]);
    const dn = Prompter.prototype.turnNotes.call(dp, [{ role: 'user', content: 'Backcraft_: FINALLY' }], Date.now());
    results.push([dr === '' && dn.includes('Your last reply was not sent') && dn.includes('!saveSkill("pillarUpOutOfPit")') && dn.includes('redo anything'),
        `a dropped reply is shown with what it would have done (${JSON.stringify(dn)})`]);
    results.push([!Prompter.prototype.turnNotes.call(dp, [{ role: 'user', content: 'x' }], Date.now() + 3 * 60 * 1000).includes('not sent'), 'after 2 minutes it is no longer shown']);
    dp.chat_model = { sendRequest: async () => 'Ha, out! !saveSkill("pillarUpOutOfPit")' };
    const sentOk = await Prompter.prototype.promptConvo.call(dp, [{ role: 'system', content: 'x' }]);
    results.push([sentOk.startsWith('Ha, out') && !dp.dropped_reply, 'a reply that goes out clears it']);
    dp.chat_model = { sendRequest: async () => { dp.most_recent_msg_time = -1; return 'SAME'; } };
    await Prompter.prototype.promptConvo.call(dp, [{ role: 'system', content: 'x' }]);
    results.push([!dp.dropped_reply, 'a dropped SAME (answer to a lesson check) is not shown']);
    dp.chat_model = { sendRequest: async () => { dp.most_recent_msg_time = -1; return 'ΙΎ'; } };
    await Prompter.prototype.promptConvo.call(dp, [{ role: 'system', content: 'x' }]);
    results.push([!dp.dropped_reply, 'a dropped junk reply ("ΙΎ") is not shown']);
    // 20. A goal he replaces with a different one is shown to him for 5 minutes. Live at 18:15 on 30
    // Nov he set his own plan over the goal he was given at 17:58 and dropped "15 bookshelves".
    const { SelfPrompter } = await import('../src/agent/self_prompter.js');
    const given = 'Build 15 bookshelves around the enchanting table, then enchant the diamond gear with the best enchants you can. Keep working until it is done.';
    const own = 'Make more bookshelves: collect sugar cane for paper, kill cows for leather, craft books and bookshelves, and use my 77 lapis plus XP to enchant diamond gear.';
    const gp = new SelfPrompter({});
    gp.noteReplaced(given, t - 60000); gp.state = 1; gp.prompt = given; // set while no goal was active (start() without its loop)
    const gtn = { agent: { actions: { executing: false }, recent_said: [], self_prompter: gp } };
    const gNote = (at) => Prompter.prototype.turnNotes.call(gtn, [{ role: 'system', content: 'x' }], at);
    results.push([gp.replaced === null && !gNote(t).includes('replaced your goal'), 'a first goal is not a change: no note']);
    gp.noteReplaced(given, t); gp.prompt = given;
    results.push([gp.replaced === null, 'the same goal set again is not a change']);
    gp.noteReplaced(own, t); gp.prompt = own;
    const gn = gNote(t + 2 * 60000);
    results.push([gn.includes(`You replaced your goal 2 min ago. The goal before it said: "${given}".`) && gn.includes('check that your new one still holds everything they asked for'),
        `a replaced goal is shown with its words (${JSON.stringify(gn)})`]);
    results.push([!gNote(t + 6 * 60000).includes('replaced your goal'), 'after 5 minutes it is no longer shown']);
    gp.state = 0;
    results.push([!gNote(t + 60000).includes('replaced your goal'), 'not while no goal is active']);
    gp.noteReplaced('Go fishing', t); gp.state = 1; gp.prompt = 'Go fishing';
    results.push([gp.replaced === null && !gNote(t + 60000).includes('replaced your goal'), 'a new goal after the last one ended is not a change']);
    gp.state = 2; gp.setPromptPaused('Fish for an hour');
    results.push([gp.replaced?.old === 'Go fishing' && gp.prompt === 'Fish for an hour', 'a goal changed while paused counts too']);
    // Junk the chat model writes instead of a tab (live 30 Nov: "ΙΎ" at 16:54:13, "ā€ƒ" at 16:54:55, which went to chat) is no reply.
    const { isNoReply } = await import('../src/agent/chat_safety.js');
    results.push([['', ' \t ', 'ΙΎ', 'ā€ƒ', '\u2003', '...', '?'].every(isNoReply) && !['ok', '!stop', 'Sure. !stop', '10', 'no', 'Hi'].some(isNoReply),
        'stray characters with no letter, digit or command are no reply; short real replies stay']);
} finally {
    console.warn = quiet; console.log = log;
}
for (const [ok, msg] of results) check(ok, msg);


// Memory saves: the summarized turns leave the conversation together with the memory change, and
// only one save runs at a time (adds are mostly not awaited, so replies are asked for meanwhile).
{
    const { History } = await import('../src/agent/history.js');
    const { setSettings } = await import('../src/agent/settings.js');
    // As the agent process gets them, but counted on 30 turns (settings.js has 70 since 2 Dec: spend_cut_unit.mjs).
    setSettings({ ...(await import('../settings.js')).default, max_messages: 30 });
    const { rmSync } = await import('fs');
    const name = '_unit_hist_' + Math.random().toString(36).slice(2, 7);
    let calls = 0, release;
    const agent = { name, prompter: { promptMemSaving: async (turns) => { calls++; await new Promise(r => { release = r; }); return `memory of ${turns.length} turns`; } },
        self_prompter: { state: 1, prompt: 'Make more bookshelves', isStopped: () => false }, task: {}, last_sender: null };
    const { readFileSync: readSaved, existsSync: savedExists } = await import('fs');
    const onDisk = () => savedExists(`./bots/${name}/memory.json`) ? JSON.parse(readSaved(`./bots/${name}/memory.json`, 'utf8')) : null;
    const log = console.log, warn = console.warn, error = console.error; console.log = () => {};
    const check = (c, m) => { log((c ? "ok   " : "BAD  ") + m); if (!c) bad++; };
    try {
        const h = new History(agent);
        check(h.max_messages === 30 && h.summary_chunk_size === 20, `30 turns are kept, 20 are saved at a time (${h.max_messages}, ${h.summary_chunk_size})`);
        h.memory = 'old memory';
        for (let i = 0; i < 29; i++) await h.add(i % 2 ? name : 'system', 'turn ' + i);
        const saving = h.add('system', 'turn 29');
        h.add(name, 'turn 30');
        h.add('system', 'turn 31');
        await new Promise(r => setTimeout(r, 10));
        check(h.turns.length === 32 && h.memory === 'old memory' && calls === 1,
            `while the summary is written, the conversation only grows and the memory stays (${h.turns.length} turns, ${calls} save)`);
        release();
        await saving;
        check(h.turns.length === 12 && h.turns[0].content === 'turn 20' && h.turns[0].role === 'system' && h.memory === 'memory of 20 turns',
            `then both change in one step, and what stays starts on a system turn (${h.turns.length} left, first "${h.turns[0].content}", "${h.memory}")`);
        const saved = onDisk();
        check(saved?.memory === 'memory of 20 turns' && saved.turns.length === 12 && saved.self_prompt === 'Make more bookshelves',
            `and they are saved to the file at once, not with the next message (on disk: "${saved?.memory}", ${saved?.turns?.length} turns)`);
        for (let i = 32; h.turns.length < 29; i++) await h.add(i % 2 ? name : 'system', 'turn ' + i);
        const second = h.add(name, 'one more');
        await new Promise(r => setTimeout(r, 10));
        h.clear();
        release();
        await second;
        check(h.turns.length === 0 && h.memory === '', 'a history cleared while a summary is written stays cleared');
        for (let i = 0; h.turns.length < 29; i++) await h.add(i % 2 ? 'system' : name, 'turn ' + i);
        const third = h.add(name, 'one more');
        await new Promise(r => setTimeout(r, 10));
        release();
        await third;
        check(h.turns[0].role === 'system' && h.memory === 'memory of 21 turns', `when turn 21 is his own, it goes with the summarized ones (${h.turns[0].content}, "${h.memory}")`);
        const fresh = new History(agent);
        check(h.loaded === false && fresh.loaded === false && (fresh.load(), fresh.loaded === true && fresh.memory === 'memory of 21 turns'),
            'a history is marked loaded only once load() has read the file, so a stop during start-up saves nothing over it');
    } finally {
        console.log = log; console.warn = warn; console.error = error;
        rmSync(`./bots/${name}`, { recursive: true, force: true });
    }
}

// A new memory far over the limit is shortened by the AI, not cut: the summary adds the newest facts
// at the end. Live on 30 Nov every save from 15:09 to 15:42 was cut, and the enchanting table he
// built at 15:21 went from memory at 15:29. A memory a little over the limit is kept, and the next
// save is told how long it is: from 17:59 to 18:07 every save (1421-1658 characters) took a second
// call that cut only 1-4%, as its prompt said to keep every fact. From 19:11 to 19:18, told how much
// to cut, it still cut only 3-11%: now the AI names facts to drop and the code drops them.
{
    const { History, MEMORY_CHARS, memoryRoomText, memoryFacts, factNumbers } = await import('../src/agent/history.js');
    const { Prompter, SHORTENING_MEMORY } = await import('../src/models/prompter.js');
    const { rmSync } = await import('fs');
    const name = '_unit_fit_' + Math.random().toString(36).slice(2, 7);
    const live = "Yosi memory: Base farm x-646..-638,z-781..-773 wheat; water(-642,63,-777). Furnace(-577,64,-747). Cottage x-578..-570,z-748..-742, bed(-575,64,-746). Chests(-571,64,-747). Dock(-575,62,-739). Crafting(-572,66,-739). Eave y68 x-579..-569 z-749..-741 oak_planks; never clear. Clear interiors only, keep furniture. Scan ≤600 blocks; scan before fillBox; confirm coords; verify position before claiming arrival. goToCoordinates range>0 may stop short; use range 0 for exact spots. Lesson: pass exact needed block to placeHere. Backcraft_=friend, teases, praised farm/roof/diamond gear, wants fabulous cottage, wants diamond gear enchanted best possible. Peaceful server. Backcraft_ shouts when upset; come when called; stop immediately when told; obey \"go back up\" fast; never return toward cottage when told to stay away. Hand over items only when told; keep diamonds/book/gear for enchanting. Backcraft_ must be adjacent to pick up dropped stacks; give fails within ~5 blocks. Diamond run: stay 100+ blocks from base, no digging near base. Backcraft_ upset over mining; stop mining when asked. \"pause\"=hold still until \"go\". Field furnace (-648,19,-799). Lava pool near (-650,-53,-808) now obsidian. Enchanting table built at midpoint (-609,64,-762), halfway farm-cottage.";
    // Like the saves at 17:59-18:07: over 1400, under 1600, the newest fact at the end.
    const long = live.replace(' Enchanting table built', ' Backcraft_ wants a moat round the cottage, 3 wide, water from the farm pond. Iron farm planned east of the dock, near (-560,64,-739). Sheep pen north of the farm. Enchanting table built');
    const short = 'Base farm x-646..-638,z-781..-773. Cottage x-578..-570,z-748..-742. Backcraft_=friend, wants diamond gear enchanted. Enchanting table (-609,64,-762).';
    let asked = [], answer = short;
    // As live: a prompter that is asked which facts to drop. The rewrite is only for a memory of a few long sentences.
    let picked = [], pick = '';
    const agent = { name, prompter: {
        promptMemShortening: async (memory, limit) => { asked.push([memory, limit]); if (answer instanceof Error) throw answer; return answer; },
        promptMemFactsToDrop: async (facts, limit, cut, length) => { picked.push({ facts, limit, cut, length }); if (pick instanceof Error) throw pick; return typeof pick === 'function' ? pick(facts) : pick; },
    } };
    const log = console.log, warn = console.warn; console.log = () => {}; console.warn = () => {};
    const check = (c, m) => { log((c ? "ok   " : "BAD  ") + m); if (!c) bad++; };
    try {
        const h = new History(agent);
        check(MEMORY_CHARS === 1200 && live.length > 1200 && live.length <= 1400 && long.length > 1400 && long.length <= 1600,
            `the live summary is a little over the limit (${live.length} characters), the longer one far over (${long.length})`);
        check(await h.fitMemory('short memory') === 'short memory' && asked.length === 0, 'a memory within the limit is kept as it is, with no extra call');
        check(await h.fitMemory(live) === live && asked.length === 0, 'a memory a little over the limit is kept too, with no extra call: the next save is told it is over');
        // Its facts: sentences, each with the space after it, so they join back exactly.
        const facts = memoryFacts(long);
        check(facts.length === 25 && facts.join('') === long && facts[0].startsWith('Yosi memory: Base farm') && facts.at(-1) === 'Enchanting table built at midpoint (-609,64,-762), halfway farm-cottage.'
            && facts.includes('Cottage x-578..-570,z-748..-742, bed(-575,64,-746). ') && facts.includes('"pause"=hold still until "go". ')
            && facts.includes('goToCoordinates range>0 may stop short; use range 0 for exact spots. '),
            `a memory splits into its sentences, ranges and coordinates whole (${facts.length} facts)`);
        check(memoryFacts('Farm here.\nBed there (it works).\n\nChest at (1,2,3).').length === 3 && memoryFacts('one long fact with no end').length === 1 && memoryFacts('').length === 0,
            'lines are facts too; a memory of one sentence is one fact');
        check(JSON.stringify(factNumbers('12, 4, 20', 30)) === '[12,4,20]' && JSON.stringify(factNumbers('Delete: 4, 9 and 12.', 30)) === '[4,9,12]'
            && factNumbers('4 (the furnace at -577,64,-747)', 30).length === 0 && JSON.stringify(factNumbers('Thinking about it.\n3;5;77;0;3', 30)) === '[3,5]' && factNumbers('', 30).length === 0,
            'the AI\'s answer is read from its line of numbers only: no numbers from coordinates, none out of range, no repeats');

        // Far over: the AI names facts, most deletable first; they go in its order until the memory is a tenth under the limit.
        const need = long.length - 1080;
        const lens = facts.map(f => f.length);
        const byLength = facts.map((f, i) => i).filter(i => i < facts.length - 1).sort((a, b) => lens[b] - lens[a]);
        let enough = 0, k = 0;
        while (enough < need) enough += lens[byLength[k++]];
        pick = byLength.map(i => i + 1).join(', ') + ', ' + facts.length; // more than enough, the newest fact named last
        let m = await h.fitMemory(long);
        const kept = facts.filter((_, i) => !byLength.slice(0, k).includes(i)).join('').trim();
        check(picked.length === 1 && asked.length === 0 && picked[0].limit === 1200 && picked[0].cut === need && picked[0].length === long.length && picked[0].facts.length === facts.length && picked[0].facts[3] === facts[3].trim(),
            `far over the limit, the AI is asked which facts to drop, to free ${need} characters (no rewrite)`);
        check(m === kept && m.length <= 1080 && m.length > 1080 - lens[byLength[k - 1]] - 1, `only as many as needed are dropped, in the AI's order (${k} facts, ${long.length} to ${m.length} characters)`);
        check(m.includes('Enchanting table built at midpoint (-609,64,-762)') && m.includes('"pause"=hold still until "go".'), 'what it did not need to drop stays word for word, the newest fact too');
        picked = [];
        pick = '4 (the furnace at -577,64,-747)';
        check(await h.fitMemory(long) === long, 'an answer with no list of numbers drops nothing: under 1600 characters the memory is kept whole');
        pick = new Error('overloaded');
        check(await h.fitMemory(long) === long, 'a failed call keeps the memory as it is');
        pick = '2';
        m = await h.fitMemory(long);
        check(m === facts.filter((_, i) => i !== 1).join('').trim() && m.length > 1080, 'too few named: those go, and the rest stays (it is under 1600)');
        pick = (fs) => fs.map((_, i) => i + 1).reverse().join(', ');
        m = await h.fitMemory(long);
        check(m.length <= 1080 && !m.includes('Enchanting table built') && asked.length === 0, 'the AI can drop the newest fact too if it names it first: its order is followed');

        // A memory of a few long sentences can't be picked from: the AI rewrites it shorter, as before.
        const oneLong = long.replace(/\. (?=[A-Z"])/g, '; ');
        check(memoryFacts(oneLong).length < 4, `a memory of one long sentence has fewer than 4 facts (${memoryFacts(oneLong).length})`);
        picked = []; asked = []; answer = short;
        m = await h.fitMemory(oneLong);
        check(m === short && asked.length === 1 && asked[0][0] === oneLong && asked[0][1] === 1200 && picked.length === 0, 'with too few facts, the AI is asked for a version under the limit, and that is the new memory');
        answer = '';
        m = await h.fitMemory(oneLong);
        check(m === oneLong && m.includes('Enchanting table built at midpoint (-609,64,-762)'), 'with no answer, a memory under 1600 characters is kept whole: its newest fact stays');
        answer = oneLong + ' And more.';
        check(await h.fitMemory(oneLong) === oneLong, 'a "shorter" version that is longer is not used');
        answer = new Error('overloaded');
        check(await h.fitMemory(oneLong) === oneLong, 'a failed rewrite keeps the memory as it is');
        const huge = live + ' ' + live;
        pick = '';
        m = await h.fitMemory(huge);
        check(m.length < 1700 && /\.\s\(Memory over 1600 characters, so its end was cut\.\)$/.test(m), `still far over after shortening, it is cut at the end of a sentence (${m.length} characters)`);

        // The per-turn part of the chat prompt is paid in full on every request: its sizes are logged now and then.
        const lp = Object.create(Prompter.prototype);
        const logged = [];
        console.log = (...a) => logged.push(a.join(' '));
        for (let i = 0; i < 51; i++) lp._logTurnSizes({ 'turn notes': 120, stats: 900, entities: 80, surroundings: 2500, inventory: 700, goal: 400 });
        console.log = () => {};
        check(logged.length === 2 && logged[0] === '[prompt] the part that changes every turn is 4700 characters: turn notes 120, stats 900, entities 80, surroundings 2500, inventory 700, goal 400 (logged every 50 requests)',
            `the sizes of the per-turn parts are logged on the 1st request and the 51st (${logged.length}: ${logged[0]})`);

        // The question as the AI gets it: numbered facts with their lengths, how much must go, numbers only back.
        const pp = Object.create(Prompter.prototype);
        let question = '';
        Object.assign(pp, { agent: { name: 'Yosi' }, profile: {}, checkCooldown: async () => {}, _saveLog: async () => {}, _memoryRequest: async (q) => { question = q; return '3, 1'; } });
        const back = await pp.promptMemFactsToDrop(['Farm at (1,2,3).', 'Price $5 and $& stay.', 'Bed (-575,64,-746).'], 1200, 300, 1500);
        check(back === '3, 1' && question.includes('Your memory is 1500 characters, over its limit of 1200') && question.includes('add up to at least 300 characters')
            && question.includes('1. [16] Farm at (1,2,3).\n2. [21] Price $5 and $& stay.\n3. [19] Bed (-575,64,-746).') && question.includes('Respond only with the numbers') && !question.includes('$FACTS') && !question.includes('$NAME'),
            'the question numbers the facts with their lengths, says how much must go, and asks for numbers only');

        // What the save prompt says about the room left, from the old memory's real length.
        check(memoryRoomText('') === '' && memoryRoomText(null) === '', 'no old memory: nothing is said');
        check(memoryRoomText('x'.repeat(900)) === 'Your old memory below is 900 characters, so about 300 are left for new facts.', `room left: ${memoryRoomText('x'.repeat(900))}`);
        check(memoryRoomText('x'.repeat(1150)).includes('1150 characters, near the limit: to add new facts, merge facts and drop the ones that matter least'), 'near the limit: make room');
        const r1440 = memoryRoomText('x'.repeat(1440));
        check(r1440.includes('1440 characters, 240 over the limit') && r1440.includes('at least 240 characters (17%) shorter than the old one, with the new facts in it'), `over the limit: ${r1440}`);

        // The save prompt as the profile has it: the limit, the room and the memory filled in, and
        // text from players or the AI kept as it is ($MEMORY starts $MEMORY_ROOM and $MEMORY_LIMIT).
        const { readFileSync } = await import('fs');
        const companion = JSON.parse(readFileSync('./profiles/companion.json', 'utf8'));
        const sp = Object.create(Prompter.prototype);
        const memory = long + " Price: $5 and $& and $' stay.";
        Object.assign(sp, { agent: { name: 'Yosi', history: { memory } } });
        const turns = [{ role: 'user', content: "Backcraft_: build it with $' and $& please" }];
        const filled = await sp.replaceStrings(companion.saving_memory, null, null, turns);
        check(companion.saving_memory.includes('limited to $MEMORY_LIMIT characters') && companion.saving_memory.includes('$MEMORY_ROOM')
            && filled.includes("You're limited to 1200 characters") && filled.includes(`Your old memory below is ${memory.length} characters, ${memory.length - 1200} over the limit`)
            && filled.includes(`Old Memory: '${memory}'`) && filled.includes("build it with $' and $& please") && !filled.includes('$MEMORY'),
            'the save prompt gets the limit, the room left and the memory and turns exactly as they are');

        // The prompt for a memory far over: the memory as it is (no $-pattern damage), its size, the
        // limit, a target under it, and how much to cut; it may drop what matters least.
        let sent = null;
        const p = Object.create(Prompter.prototype);
        Object.assign(p, { agent: { name: 'Yosi' }, profile: {}, cooldown: 0, last_prompt_time: 0,
            chat_model: { sendRequest: async (turns, prompt) => { sent = { turns, prompt }; return 'shorter'; } }, _saveLog: async () => {} });
        const odd = long + " Price: $5 and $& and $' stay.";
        const cut = odd.length - 1080;
        check(await p.promptMemShortening(odd, 1200) === 'shorter' && sent.turns.length === 0, 'it is a utility prompt, sent with no turns');
        check(sent.prompt.includes(odd) && sent.prompt.includes(`is ${odd.length} characters, over its limit of 1200`) && sent.prompt.includes('under 1080 characters')
            && sent.prompt.includes(`at least ${cut} characters (${Math.ceil(cut / odd.length * 100)}%) shorter`)
            && sent.prompt.startsWith('You are a minecraft bot named Yosi.') && SHORTENING_MEMORY.includes('newest facts')
            && SHORTENING_MEMORY.includes('the facts that matter least') && !/keep every fact/i.test(SHORTENING_MEMORY) && !/\$[A-Z_]{3,}/.test(sent.prompt.replace(odd, '')),
            `the prompt has the memory exactly as it was, its size, the limit, a target under it and the cut (${sent.prompt.slice(0, 160)}...)`);
    } finally {
        console.log = log; console.warn = warn;
        rmSync(`./bots/${name}`, { recursive: true, force: true });
    }
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll upgrade checks passed');
process.exit(bad ? 1 : 0);
