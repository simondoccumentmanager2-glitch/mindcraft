// Checks the spend cuts of 2 Dec without a server or the API: look-ups that run together, the
// no-progress pause, and the memory save interval.
//   node bench/spend_cut_unit.mjs
import { lookupBatch, MAX_LOOKUPS_PER_REPLY } from '../src/agent/commands/index.js';
import { ProgressWatch } from '../src/agent/progress_watch.js';
import settings from '../settings.js';

let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };
const texts = b => b.map(x => x.text);

// --- look-ups in one reply ---
{
    const r = 'Let me look around first. !scan(-108, 8, -130, -104, 12, -126) !nearbyBlocks !inventory';
    const b = lookupBatch(r);
    check(JSON.stringify(texts(b)) === JSON.stringify(['!scan(-108, 8, -130, -104, 12, -126)', '!nearbyBlocks', '!inventory']), 'three look-ups in one reply all run, in order');
    check(r.substring(0, b[b.length - 1].end).endsWith('!inventory'), 'the reply kept in history ends at the last look-up');
}
check(texts(lookupBatch('!scan(1, 2, 3, 4, 5, 6) then !collectBlocks("dirt", 4) !inventory')).length === 1, 'an action ends the list: look-ups after it do not run');
check(lookupBatch('!collectBlocks("dirt", 4) !inventory').length === 0, 'a reply whose command is an action is not a batch');
check(lookupBatch('Just chatting, no command.').length === 0, 'no command, no batch');
check(texts(lookupBatch('!inventory and I will !scan later !stats')).join(' ') === '!inventory !stats', 'a look-up named in passing (no arguments where it takes some) is skipped');
check(texts(lookupBatch('!inventory !inventory !stats')).join(' ') === '!inventory !stats', 'the same look-up twice runs once');
{
    const many = '!stats !inventory !nearbyBlocks !entities !savedPlaces !modes !craftable';
    check(lookupBatch(many).length === MAX_LOOKUPS_PER_REPLY, `at most ${MAX_LOOKUPS_PER_REPLY} look-ups run from one reply`);
}
check(texts(lookupBatch('!recall("cottage") !whereSeen("cow")')).length === 2, '!recall counts as a look-up');
check(lookupBatch('!think("why") !inventory').length === 0, '!think costs money and is not a look-up');

// --- no-progress pause ---
const MIN = 60 * 1000;
const t0 = Date.parse('2026-12-01T16:43:00Z');
function run(opts) {
    const w = new ProgressWatch();
    const { minutes = 16, usdPerMin = 0.12, drift = 0, runs = [], player = 0 } = opts;
    let last = null;
    for (let m = 0; m <= minutes; m++) {
        w.note(t0 + m * MIN, { x: -125 + (drift * m) / minutes, y: 16, z: -138 }, 30 + usdPerMin * m);
        last = w.check(t0 + m * MIN, runs, player);
        if (last) return { m, last };
    }
    return null;
}
const fails = (n, ok = 0, from = t0 + 2 * MIN) => [
    ...Array.from({ length: n }, (_, i) => ({ ok: false, time: from + i * MIN })),
    ...Array.from({ length: ok }, (_, i) => ({ ok: true, time: from + i * MIN + 30000 })),
];
{
    const r = run({ runs: fails(8, 2) });
    check(r && r.m === 15, 'pocket case (1 Dec 16:43): $0.12/min in one spot, 8 of 10 tries failed: paused at 15 minutes');
    check(r && r.last.fails === 8 && r.last.tries === 10 && r.last.spent >= 1.5, 'the pause gives the spend, the fails and the tries');
}
check(run({ runs: fails(8, 2), drift: 40 }) === null, 'he moved 40 blocks: going somewhere, no pause');
check(run({ runs: fails(8, 2), usdPerMin: 0.05 }) === null, 'only $0.75 in 15 minutes: no pause');
check(run({ runs: fails(3, 10) }) === null, 'building in one spot, most tries worked: no pause');
check(run({ runs: fails(6, 8) }) === null, '6 of 14 failed (under half): no pause');
check(run({ runs: fails(8, 2), player: t0 + 10 * MIN }) === null, 'a player spoke within the 15 minutes: no pause');
check(run({ runs: fails(8, 2), minutes: 10 }) === null, 'the goal ran only 10 minutes: no pause yet');
{
    const w = new ProgressWatch();
    for (let m = 0; m <= 15; m++) w.note(t0 + m * MIN, { x: 0, y: 64, z: 0 }, 10 + 0.2 * m);
    w.reset();
    check(w.check(t0 + 15 * MIN, fails(8, 0)) === null, 'a new goal starts the watch over');
}

{
    // The goal loop's own check, on a stand-in agent: paused once, said once, in chat and history.
    const { SelfPrompter } = await import('../src/agent/self_prompter.js');
    let usd = 30;
    const said = [], notes = [];
    const agent = { bot: { entity: { position: { x: -125, y: 16, z: -138 } } },
        prompter: { chat_model: { tracker: { current: () => ({ total_usd: usd }) } } },
        coder: { recent_runs: fails(8, 2) }, last_player_message: null,
        openChat: t => said.push(t), history: { add: (r, t) => notes.push(t) } };
    const sp = new SelfPrompter(agent);
    sp.prompt = 'get netherite scrap'; sp.state = 1;
    const warn = console.warn; console.warn = () => {};
    let pausedAt = -1;
    for (let m = 0; m <= 16 && pausedAt < 0; m++) { usd = 30 + 0.12 * m; if (sp.pauseForNoProgress(t0 + m * MIN)) pausedAt = m; }
    console.warn = warn;
    check(pausedAt === 15 && sp.isPaused(), `the goal loop pauses the goal at 15 minutes (${pausedAt})`);
    check(said.length === 1 && /pausing my goal "get netherite scrap"/.test(said[0]) && /\$1\.80/.test(said[0]) && /8 of 10 tries failed/.test(said[0]), 'and says once in chat why, with the numbers: ' + said[0]);
    check(notes.length === 1 && /Set it again with !goal/.test(notes[0]), 'his history says the goal is paused and how to take it up again');
}

// --- memory saves ---
check(Number(settings.max_messages) === 70, 'settings: up to 70 messages, so memory is saved every 60 (was every 20)');

console.log(bad ? `\n${bad} BAD` : '\nall ok');
process.exit(bad ? 1 : 0);
