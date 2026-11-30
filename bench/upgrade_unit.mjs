// Checks the budget-pace model upgrade in src/models/claude.js without calling any API.
//   node bench/upgrade_unit.mjs
import { Claude } from '../src/models/claude.js';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };

function model(spent, params) {
    const c = new Claude('claude-haiku-5-5', null, params);
    c.tracker = { current: () => ({ total_usd: spent }) }; // stand-in for the spend files
    return c;
}
const P = { budget: { monthly_usd: 80, by_month: { '2026-11': 20 } }, upgrade: { model: 'claude-sonnet-5-5' } };
const at = (iso) => new Date(iso);

check(model(9.17, P)._monthlyCap(at('2026-11-30T12:00:00Z')) === 20, 'November uses its own $20 cap');
check(model(9.17, P)._monthlyCap(at('2026-12-01T00:05:00Z')) === 80, 'December falls back to $80');
check(model(9.17, P)._pickModel(at('2026-11-30T12:00:00Z')) === 'claude-sonnet-5-5', 'Nov 30, $9.17 of $20 spent: under pace, upgrade');
check(model(19.8, P)._pickModel(at('2026-11-30T12:00:00Z')) === 'claude-haiku-5-5', 'Nov 30, $19.80 spent: over pace, base model');
check(model(0.5, P)._pickModel(at('2026-12-01T02:00:00Z')) === 'claude-haiku-5-5', 'Dec 1 02:00, $0.50 spent of $80 (pace $0.22): over pace, base model');
check(model(30, P)._pickModel(at('2026-12-15T12:00:00Z')) === 'claude-sonnet-5-5', 'Dec 15, $30 spent: under pace ($37.4), upgrade');
check(model(40, P)._pickModel(at('2026-12-15T12:00:00Z')) === 'claude-haiku-5-5', 'Dec 15, $40 spent: over pace, base model');
check(model(1, { budget: { monthly_usd: 80 } })._pickModel(at('2026-12-15T12:00:00Z')) === 'claude-haiku-5-5', 'no upgrade set: always the base model');
const c = new Claude('claude-haiku-5-5', null, { ...P, max_tokens: 10 });
check(c.params.upgrade === undefined && c.params.budget === undefined, 'upgrade and budget are not sent to the API');
check(model(20, P)._overMonthlyBudget() === (new Date().toISOString().slice(0, 7) === '2026-11'), 'the $20 November cap still stops spending in November');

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
    // 1. The real profile: chat upgrade to Sonnet 5.5 is accepted and answers.
    let c = new Claude(profile.model.model, null, profile.model.params);
    let calls = fakeApi(c);
    let r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1 && calls[0].thinking?.type === 'between_tools' && calls[0].max_tokens === 4096,
        `profile chat: Sonnet 5.5 answers with thinking between_tools (got "${r}", ${calls.length} call(s))`]);
    results.push([c.params.thinking?.type === 'disabled', 'profile chat: Haiku keeps its own thinking disabled setting']);

    // 2. The real profile: code upgrade to Opus 5.5 sends no thinking setting and answers.
    c = new Claude(profile.code_model.model, null, profile.code_model.params);
    calls = fakeApi(c);
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-opus-5-5' && calls.length === 1 && calls[0].thinking === undefined && calls[0].max_tokens === 16000,
        `profile code: Opus 5.5 answers (got "${r}")`]);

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

    // 8. A spend-limit refusal is not treated as an upgrade problem.
    c = new Claude('claude-haiku-5-5', null, { budget: { monthly_usd: 80, message: 'out of money' }, upgrade: { model: 'claude-sonnet-5-5' } });
    calls = fakeApi(c, { 'claude-sonnet-5-5': (b, fail) => fail(400, 'You have reached your specified API usage limits') });
    r = await c.sendRequest(turns, 'sys');
    results.push([r === 'out of money' && calls.length === 1, `spend limit: budget reply, no retry (got "${r}")`]);
} finally {
    console.warn = quiet; console.log = log;
}
for (const [ok, msg] of results) check(ok, msg);

console.log(bad ? `\n${bad} problem(s)` : '\nAll upgrade checks passed');
process.exit(bad ? 1 : 0);
