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

console.log(bad ? `\n${bad} problem(s)` : '\nAll upgrade checks passed');
process.exit(bad ? 1 : 0);
