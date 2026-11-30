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
    // 1. The real profile: chat goes to Sonnet 5.5 (thinking between_tools) within the day's share,
    // and utility prompts (no turns) stay on Haiku with thinking disabled. Simon asked for Sonnet chat on 30 Nov.
    let c = new Claude(profile.model.model, null, profile.model.params);
    let calls = fakeApi(c);
    let r = await c.sendRequest(turns, 'sys');
    results.push([r === 'answer from claude-sonnet-5-5' && calls.length === 1 && calls[0].thinking?.type === 'between_tools' && calls[0].max_tokens === 4096,
        `profile chat: Sonnet answers with thinking between_tools (got "${r}", ${calls.length} call(s))`]);
    calls.length = 0;
    r = await c.sendRequest([], 'save memory');
    results.push([r === 'answer from claude-haiku-5-5' && calls.length === 1 && calls[0].thinking?.type === 'disabled',
        `profile chat: a utility prompt (no turns) stays on Haiku (got "${r}")`]);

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
    // Everything before $CACHE_SPLIT in the real profile must be the same on every request.
    const head = profile.conversing.split('$CACHE_SPLIT')[0];
    const placeholders = [...new Set(head.match(/\$[A-Z_]+/g) || [])].sort().join(' ');
    results.push([profile.conversing.includes('$CACHE_SPLIT') && placeholders === '$COMMAND_DOCS $NAME',
        `profile: only unchanging parts before the cache split (found: ${placeholders})`]);
} finally {
    console.warn = quiet; console.log = log;
}
for (const [ok, msg] of results) check(ok, msg);

console.log(bad ? `\n${bad} problem(s)` : '\nAll upgrade checks passed');
process.exit(bad ? 1 : 0);
