// Checks practice mode without a server or API: when it starts, where it goes, and when it stops.
//   node bench/practice_unit.mjs
import { rmSync } from 'fs';
import path from 'path';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(repo);
const { Practice } = await import(path.join(repo, 'src/agent/practice.js'));
const made = [];
process.on('exit', () => { for (const n of made) rmSync(`./bots/${n}`, { recursive: true, force: true }); });

let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };

// Yosi's real places on 30 Nov: cottage, farm, furnace, chests, dock, bed.
const PLACES = { cottage: [-574, 64, -745], farm: [-642, 63, -777], furnace: [-577, 64, -747], dock: [-575, 62, -739], bed: [-575, 64, -746] };
const AREAS = [{ name: 'farm', x1: -646, x2: -638, y1: 62, y2: 66, z1: -781, z2: -773 }, { name: 'cottage', x1: -578, x2: -570, y1: 63, y2: 70, z1: -748, z2: -742 }];

function makeAgent({ goals = ['Placing blocks on the north side of a wall', 'Planting seeds on farmland'], water = () => false } = {}) {
    const name = '_unit_' + Math.random().toString(36).slice(2, 7);
    made.push(name);
    const notes = [], records = [];
    let spend = 5.0, stopped = 0;
    const sp = {
        state: 'stopped', prompt: '',
        isStopped() { return this.state === 'stopped'; },
        start(p) { this.state = 'active'; this.prompt = p; },
        async stop() { this.state = 'stopped'; stopped++; },
    };
    const agent = {
        name,
        bot: {
            entity: { position: { x: -575, y: 64, z: -745 } },
            // flat grass at y 63, with water wherever water(x, z) says
            blockAt: (v) => v.y > 63 ? { name: 'air', boundingBox: 'empty' } : { name: water(v.x, v.z) ? 'water' : 'grass_block', boundingBox: water(v.x, v.z) ? 'empty' : 'block' },
        },
        memory_bank: { memory: { ...PLACES } },
        learning: { protected: AREAS },
        reflection: { state: { practice: goals } },
        self_prompter: sp,
        actions: { executing: false },
        experience: { spendNow: () => spend, record: (kind, d) => records.push({ kind, ...d }) },
        history: { add: (role, text) => notes.push(text) },
        prompter: { profile: {}, chat_model: { _overMonthlyBudget: () => false } },
    };
    return { agent, notes, records, sp, setSpend: (v) => { spend = v; }, stopped: () => stopped };
}
const log = console.log;
const quiet = () => { console.log = () => {}; };
const loud = () => { console.log = log; };

// 1. When it may start.
let t = makeAgent();
let P = new Practice(t.agent);
check(P.blocker() === 'a player talked recently', `right after a restart or a chat it waits (${P.blocker()})`);
P.last_player_at = Date.now() - 11 * 60 * 1000;
check(P.blocker() === null, `11 idle minutes, no goal, not busy, goals from the look-back: it may start (${P.blocker()})`);
t.sp.state = 'active';
check(P.blocker() === 'has a goal', 'not while he has a goal');
t.sp.state = 'stopped';
t.agent.actions.executing = true;
check(P.blocker() === 'busy', 'not while something is running');
t.agent.actions.executing = false;
t.agent.reflection.state.practice = [];
check(P.blocker() === 'nothing to practise yet', 'not before a look-back has suggested anything');
t.agent.reflection.state.practice = ['Placing blocks on the north side of a wall'];
const day = new Date().toISOString().slice(0, 10);
P.state.runs = [1, 2, 3].map(i => ({ t: `${day}T0${i}:00:00.000Z`, goal: 'x', cost_usd: 0.05 }));
check(P.blocker() === 'enough practice today', 'at most 3 a day');
P.state.runs = [{ t: `${day}T01:00:00.000Z`, goal: 'x', cost_usd: 1.02 }];
check(P.blocker() === 'practice budget for today used', 'not once $1 went on practice today');
P.state.runs = [{ t: '2026-11-29T01:00:00.000Z', goal: 'x', cost_usd: 3 }, { t: '2026-11-29T02:00:00.000Z', goal: 'x' }, { t: '2026-11-29T03:00:00.000Z', goal: 'x' }];
check(P.blocker() === null, "yesterday's practice doesn't count today");

// 2. What it practises and where.
t = makeAgent();
P = new Practice(t.agent);
P.state.runs = [{ t: '2026-11-29T01:00:00.000Z', goal: 'Placing blocks on the north side of a wall' }];
check(P.pickGoal() === 'Planting seeds on farmland', `the goal practised least recently comes first (${P.pickGoal()})`);
const spot = P.findSpot();
const dist = (p) => Math.hypot(p[0] - spot.x, p[2] - spot.z);
const boxDist = (a) => Math.hypot(Math.max(a.x1 - spot.x, 0, spot.x - a.x2), Math.max(a.z1 - spot.z, 0, spot.z - a.z2));
check(spot && spot.y === 64 && Object.values(PLACES).every(p => dist(p) >= 40) && AREAS.every(a => boxDist(a) >= 40),
    `the spot is on the ground and at least 40 blocks from every place and protected area (${JSON.stringify(spot)})`);
t = makeAgent({ water: () => true });
check(new Practice(t.agent).findSpot() === null, 'no spot on water');
t = makeAgent();
t.agent.bot.blockAt = () => null;
check(new Practice(t.agent).findSpot() === null, 'no spot where the world is not loaded');

// 3. Starting, and the three ways it ends.
t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
quiet(); await P.tick(); loud();
check(P.current && t.sp.state === 'active' && t.sp.prompt.includes('Practise on your own') && /!goToCoordinates\(-?\d+, 64, -?\d+, 2\)/.test(t.sp.prompt)
    && t.records.some(r => r.kind === 'practice' && r.phase === 'start'), `it starts a goal with the spot in it: ${t.sp.prompt.slice(0, 160)}...`);
t.setSpend(5.12);
quiet(); await P.notePlayer('Backcraft_'); loud();
check(!P.current && t.sp.state === 'stopped' && t.stopped() === 1 && t.notes.some(n => n.includes('Backcraft_ talked to you'))
    && P.state.runs.at(-1).cost_usd === 0.12, `a player talking stops it and its cost is kept (${JSON.stringify(P.state.runs.at(-1))})`);
check(P.blocker() === 'a player talked recently', 'and it waits another 10 idle minutes');

t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
quiet(); await P.tick(); loud();
P.current.started = Date.now() - 11 * 60 * 1000;
quiet(); await P.tick(); loud();
check(!P.current && t.sp.state === 'stopped' && P.state.runs.at(-1).why === '10 minutes are up', 'it stops after 10 minutes');

t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
quiet(); await P.tick(); loud();
t.sp.state = 'stopped'; // he said what he learned and used !endGoal
quiet(); await P.tick(); loud();
check(!P.current && t.stopped() === 0 && P.state.runs.at(-1).why === 'the goal ended', 'when he ends the goal himself, it is recorded and nothing else is stopped');

t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
quiet(); await P.tick(); loud();
t.setSpend(6.5);
quiet(); await P.tick(); loud();
check(!P.current && t.sp.state === 'stopped' && P.state.runs.at(-1).why.includes('budget'), 'it stops when today\'s $1 is used');

// 4. Idle means idle. Live on 30 Nov the drills ran at 17:12, 17:13 and 17:16, each a minute after
// the last, and the third began 20 s after he asked Simon "What are we up to today?".
t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
quiet(); await P.tick(); loud();
t.sp.state = 'stopped'; // he said what he learned and used !endGoal
quiet(); await P.tick(); loud();
check(!P.current && P.blocker() === 'not idle for 10 minutes yet', `after a drill ends, the next one waits 10 idle minutes (${P.blocker()})`);
quiet(); await P.tick(); loud();
check(!P.current && P.state.runs.length === 1, 'so a check a minute later starts nothing');
P.last_busy_at = Date.now() - 11 * 60 * 1000;
t.agent.recent_said = [{ text: 'Morning, Backcraft_! What are we up to today?', time: Date.now() - 20 * 1000 }];
check(P.blocker() === 'not idle for 10 minutes yet', 'his own chat line 20 s ago counts as activity');
t.agent.recent_said = [{ text: 'old line', time: Date.now() - 12 * 60 * 1000 }];
check(P.blocker() === null, `10 minutes after his last line and his last drill it may start again (${P.blocker()})`);
t.agent.actions.executing = true;
quiet(); await P.tick(); loud();
t.agent.actions.executing = false;
check(!P.current && P.blocker() === 'not idle for 10 minutes yet', 'a check that finds a command running restarts the clock');
P.last_busy_at = Date.now() - 11 * 60 * 1000;
t.sp.state = 'active'; t.sp.prompt = 'a goal from Simon';
quiet(); await P.tick(); loud();
t.sp.state = 'stopped';
check(P.blocker() === 'not idle for 10 minutes yet', 'and so does one that finds him working on a goal');

// 5. A drill already practised today is not picked again (the third drill on 30 Nov repeated the first).
t = makeAgent();
P = new Practice(t.agent);
P.last_player_at = 0;
P.state.runs = [{ t: `${day}T01:00:00.000Z`, goal: 'Placing blocks on the north side of a wall', cost_usd: 0.2 }];
check(P.pickGoal() === 'Planting seeds on farmland', `the other goal is picked (${P.pickGoal()})`);
P.state.runs.push({ t: `${day}T02:00:00.000Z`, goal: 'Planting seeds on farmland', cost_usd: 0.2 });
check(P.pickGoal() === null && P.blocker() === 'everything on the list was practised today', `with both done today, nothing starts (${P.blocker()})`);

console.log(bad ? `\n${bad} problem(s)` : '\nAll practice checks passed');
process.exit(bad ? 1 : 0);
