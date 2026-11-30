// Yosi's test course runner.
//
//   node bench/run.js [--config bench/config.json] [--only id1,id2] [--tier 1,2] [--repeat 3]
//                     [--label fresh|learned|anything] [--dry-run] [--save-pristine]
//
// For each test: reset its area, reset Yosi (inventory, health, place), give him the task in
// chat from the coach account, then poll the world through RCON until every check passes or
// time runs out. Results go to bench/results/<time>.jsonl, one line per run, and a summary
// table is printed at the end. See bench/README.md.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Rcon } from './rcon.js';
import { World, runCheck } from './world.js';
import { Coach } from './coach.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
    const args = { config: path.join(HERE, 'config.json'), repeat: 1, label: 'run' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dry-run') args.dry = true;
        else if (a === '--save-pristine') args.save_pristine = true;
        else if (a.startsWith('--')) args[a.slice(2)] = argv[++i];
    }
    args.repeat = Number(args.repeat) || 1;
    return args;
}

export function loadConfig(file) {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const env = process.env;
    cfg.rcon = { ...cfg.rcon };
    if (env.BENCH_RCON_PASSWORD) cfg.rcon.password = env.BENCH_RCON_PASSWORD;
    if (env.BENCH_RCON_HOST) cfg.rcon.host = env.BENCH_RCON_HOST;
    if (env.BENCH_HOST) cfg.host = env.BENCH_HOST;
    if (env.BENCH_COACH_PASSWORD) cfg.coach_password = env.BENCH_COACH_PASSWORD;
    return cfg;
}

export function loadTests(dir) {
    return fs.readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }));
}

// Turns a test's relative coordinates into world coordinates. Each test gets its own spot,
// `spacing` blocks apart along x from `origin`, unless it is marked "absolute" (for areas
// Simon builds by hand in the custom world).
export function resolveTest(test, cfg, slot) {
    const origin = test.absolute ? [0, 0, 0]
        : [cfg.origin[0] + slot * (cfg.spacing ?? 48), cfg.origin[1], cfg.origin[2]];
    const at = (p) => [origin[0] + p[0], origin[1] + p[1], origin[2] + p[2]];
    const points = {};
    for (const [k, p] of Object.entries(test.points || {})) points[k] = at(p);
    points.origin = origin;
    points.start = at(test.start || [0, 0, 0]);

    const sub = (s) => String(s)
        .replace(/\{bot\}/g, cfg.bot)
        .replace(/\{(\w+)\.([xyz])\}/g, (m, k, c) => (points[k] ? points[k]['xyz'.indexOf(c)] : m))
        .replace(/\{(\w+)\}/g, (m, k) => (points[k] ? points[k].join(' ') : m))
        .replace(/~(-?\d+) ~(-?\d+) ~(-?\d+)/g, (m, x, y, z) => at([+x, +y, +z]).join(' '));
    const pos = (p) => (typeof p === 'string' ? points[p.replace(/^@/, '')] : at(p));

    const r = { ...test, origin, points };
    r.task = sub(test.task);
    r.setup = (test.setup || []).map(sub);
    r.give = test.give || [];
    r.checks = (test.checks || []).map((c) => {
        const out = { ...c };
        for (const k of ['pos', 'from', 'to', 'ref']) if (c[k] !== undefined) out[k] = pos(c[k]);
        if (c.type === 'near' && c.center !== false) out.pos = out.pos.map((v, i) => (i === 1 ? v : v + 0.5));
        return out;
    });
    const R = test.radius ?? 12, H = test.height ?? 10;
    r.area = test.area ? [pos(test.area[0]), pos(test.area[1])]
        : [at([-R, 0, -R]), at([R, H, R])];
    if (test.pristine) r.pristine = pos(test.pristine);
    return r;
}

// The main world is shared with real players ("shared_world": true in the config). Then the
// runner may only change blocks inside "region" ([[x1, z1], [x2, z2]], the course strip), never
// changes the time or weather for everyone, and refuses to test anyone on "never_test" (the
// runner clears the tested bot's inventory, so it must never be the real Yosi or a player).
const CLONE_LIMIT = 32768; // the server's default most blocks per /clone or /fill
const span = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])];
export function pristineBox(t) {
    const [a, b] = t.area;
    return [t.pristine, [t.pristine[0] + b[0] - a[0], t.pristine[1] + b[1] - a[1], t.pristine[2] + b[2] - a[2]]];
}
export function checkSharedWorld(cfg, tests) {
    if (!cfg.shared_world) return;
    const never = (cfg.never_test || []).map((n) => String(n).toLowerCase());
    if (never.includes(String(cfg.bot).toLowerCase()))
        throw new Error(`"${cfg.bot}" is on never_test: the runner clears the tested bot's inventory, so test a separate bot`);
    const reg = cfg.region;
    if (!Array.isArray(reg) || reg.length !== 2)
        throw new Error('shared_world needs "region": [[x1, z1], [x2, z2]], the only area the runner may change');
    const [x1, x2] = [Math.min(reg[0][0], reg[1][0]), Math.max(reg[0][0], reg[1][0])];
    const [z1, z2] = [Math.min(reg[0][1], reg[1][1]), Math.max(reg[0][1], reg[1][1])];
    const inside = (p) => p[0] >= x1 && p[0] <= x2 && p[2] >= z1 && p[2] <= z2;
    const boxInside = (a, b) => inside(a) && inside(b);
    for (const t of tests) {
        const [a, b] = t.area;
        if (!boxInside(a, b)) throw new Error(`${t.id}: its area ${JSON.stringify(t.area)} is outside the course region`);
        const size = (Math.abs(b[0] - a[0]) + 1) * (Math.abs(b[1] - a[1]) + 1) * (Math.abs(b[2] - a[2]) + 1);
        if (size > CLONE_LIMIT) throw new Error(`${t.id}: its area is ${size} blocks; one copy can reset at most ${CLONE_LIMIT} (for example 32x32x32)`);
        for (const [k, p] of Object.entries(t.points)) if (k !== 'origin' && !inside(p)) throw new Error(`${t.id}: point ${k} is outside the course region`);
        if (t.pristine) {
            const [pa, pb] = pristineBox(t);
            if (!boxInside(pa, pb)) throw new Error(`${t.id}: its spare copy would be outside the course region`);
            const A = span(a, b), P = span(pa, pb);
            if (A[0] <= P[3] && P[0] <= A[3] && A[1] <= P[4] && P[1] <= A[4] && A[2] <= P[5] && P[2] <= A[5])
                throw new Error(`${t.id}: its spare copy overlaps the course itself`);
        } else if (t.absolute) {
            throw new Error(`${t.id}: a hand-built course needs "pristine" (where its spare copy lives), or it can't be reset`);
        }
    }
    if (cfg.scratch && !boxInside(cfg.scratch, [cfg.scratch[0] + 32, cfg.scratch[1], cfg.scratch[2] + 32]))
        throw new Error('scratch is outside the course region');
}

// How many players other than the tested bot and the coach are within `margin` blocks of a
// test's area (any height). In a shared world a test waits for them to leave.
export function nearbySelector(t, cfg, margin = 24) {
    const [a, b] = t.area;
    const lo = [Math.min(a[0], b[0]) - margin, Math.min(a[2], b[2]) - margin];
    const d = [Math.abs(b[0] - a[0]) + 2 * margin, Math.abs(b[2] - a[2]) + 2 * margin];
    return `@a[x=${lo[0]},y=-64,z=${lo[1]},dx=${d[0]},dy=384,dz=${d[1]},name=!${cfg.bot},name=!${cfg.coach || 'Coach'}]`;
}

// Commands that put the test area and Yosi back to the same starting state.
export function resetCommands(t, cfg) {
    const [a, b] = t.area;
    const p = (v) => v.join(' ');
    const cmds = [];
    cmds.push(`forceload add ${a[0]} ${a[2]} ${b[0]} ${b[2]}`);
    if (t.pristine) {
        cmds.push(`clone ${p(t.pristine)} ${p([t.pristine[0] + b[0] - a[0], t.pristine[1] + b[1] - a[1], t.pristine[2] + b[2] - a[2]])} ${p(a)} replace force`);
    } else if (!t.absolute) {
        cmds.push(`fill ${p(a)} ${p(b)} air`);
        cmds.push(`fill ${a[0]} ${a[1] - 1} ${a[2]} ${b[0]} ${a[1] - 1} ${b[2]} ${cfg.floor || 'grass_block'}`);
    }
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    cmds.push(`kill @e[type=item,x=${a[0]},y=${a[1]},z=${a[2]},dx=${dx},dy=${dy},dz=${dz}]`);
    cmds.push(`tp ${cfg.bot} ${t.points.start[0] + 0.5} ${t.points.start[1]} ${t.points.start[2] + 0.5}`);
    cmds.push(`gamemode ${t.gamemode || 'survival'} ${cfg.bot}`); // "adventure" = he can't break or place blocks
    cmds.push(`clear ${cfg.bot}`);
    cmds.push(`effect clear ${cfg.bot}`);
    cmds.push(`effect give ${cfg.bot} instant_health 1 10 true`);
    cmds.push(`effect give ${cfg.bot} saturation 1 20 true`);
    if (cfg.shared_world) {
        // Time and weather are everyone's: leave them. If he dies he comes back here, not at spawn.
        cmds.push(`spawnpoint ${cfg.bot} ${t.points.start.join(' ')}`);
    } else {
        cmds.push(`time set ${t.time || 'day'}`);
        cmds.push('weather clear');
    }
    return cmds;
}

// What the bot spent on the API between two times, from Mindcraft's spend files
// (bots/spend/<month>.jsonl, one line per API response). Only works when the runner can read
// that folder (same machine, or a copy).
export function spendBetween(dir, t0, t1) {
    if (!dir || !fs.existsSync(dir)) return null;
    let usd = 0, calls = 0;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
        for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
                const e = JSON.parse(line);
                const t = Date.parse(e.t);
                if (t >= t0 && t <= t1) {
                    usd += (e.executor_usd || 0) + (e.advisor_usd || 0);
                    calls++;
                }
            } catch { /* half-written line */ }
        }
    }
    return { usd: Math.round(usd * 1e5) / 1e5, calls };
}

async function runOne(t, ctx, run_index) {
    const { world, coach, cfg, args } = ctx;
    const started = new Date();
    console.log(`\n=== ${t.id} (run ${run_index + 1}) ===\n${t.task}`);

    if (args.dry) {
        for (const c of [...resetCommands(t, cfg), ...t.setup]) console.log('  rcon>', c);
        for (const g of t.give) console.log('  rcon>', `give ${cfg.bot} ${g}`);
        console.log('  checks:', JSON.stringify(t.checks));
        return null;
    }

    if (!(await world.online())) throw new Error(`${cfg.bot} is not online`);
    if (cfg.shared_world) {
        // Never reset a course with someone standing in it or watching from next to it.
        const waitUntil = Date.now() + (cfg.wait_for_players_s ?? 300) * 1000;
        let near = /Test passed/i.test(await world.run(`execute if entity ${nearbySelector(t, cfg)}`));
        while (near && Date.now() < waitUntil) {
            await sleep(15000);
            near = /Test passed/i.test(await world.run(`execute if entity ${nearbySelector(t, cfg)}`));
        }
        if (near) {
            console.log(`SKIP ${t.id}: a player is at the course`);
            return { test: t.id, tier: t.tier, label: args.label, run: run_index + 1, started: started.toISOString(), skipped: 'a player was at the course' };
        }
    }
    coach.say('!stop'); // stop whatever he was doing (a player's !command runs directly)
    await sleep(1500);
    for (const c of resetCommands(t, cfg)) await world.run(c);
    for (const c of t.setup) await world.run(c);
    for (const g of t.give) await world.run(`give ${cfg.bot} ${g}`);
    await sleep(cfg.settle_ms ?? 3000);

    const deaths0 = await world.deaths();
    const kills0 = await world.kills();
    const checks = t.checks.map((c) => (c.type === 'alive' ? { ...c, base: deaths0 } : c.type === 'kills' ? { ...c, base: kills0 } : c));
    const t0 = Date.now();
    coach.say(`${cfg.bot}, ${t.task}`);

    const timeout = Math.min(t.timeout_s ?? 300, cfg.max_timeout_s ?? Infinity) * 1000;
    const poll = (cfg.poll_s ?? 3) * 1000;
    let results = [], pass = false;
    while (Date.now() - t0 < timeout) {
        await sleep(poll);
        try {
            results = [];
            for (const c of checks) results.push(await runCheck(world, c));
            if (results.every((r) => r.ok)) { pass = true; break; }
        } catch (err) {
            results = [{ ok: false, error: err.message }];
        }
        if (!(await world.online())) { results.push({ ok: false, error: `${cfg.bot} went offline` }); break; }
    }
    const t1 = Date.now();
    coach.say('!stop');

    const deaths = (await world.deaths()) - deaths0;
    const kills = (await world.kills()) - kills0;
    const spend = spendBetween(cfg.spend_dir, t0, t1);
    return {
        test: t.id,
        tier: t.tier,
        label: args.label,
        run: run_index + 1,
        started: started.toISOString(),
        pass,
        seconds: Math.round((t1 - t0) / 100) / 10,
        timed_out: !pass && t1 - t0 >= timeout,
        deaths,
        kills,
        cost_usd: spend?.usd ?? null,
        api_calls: spend?.calls ?? null,
        checks: results.map((r) => ({ type: r.want?.type, ok: r.ok, value: r.value, error: r.error })),
        said: coach.since(t0).map((h) => h.text),
    };
}

function summary(rows) {
    const by = new Map();
    for (const r of rows) {
        if (!by.has(r.test)) by.set(r.test, []);
        by.get(r.test).push(r);
    }
    const lines = ['test                 pass   avg s   avg $    runs (s)'];
    for (const [id, all] of by) {
        const rs = all.filter((r) => !r.skipped);
        if (!rs.length) { lines.push(`${id.padEnd(20)} skipped (${all[0].skipped})`); continue; }
        const passed = rs.filter((r) => r.pass).length;
        const avg = (k) => {
            const v = rs.map((r) => r[k]).filter((x) => typeof x === 'number');
            return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
        };
        const s = avg('seconds'), c = avg('cost_usd');
        lines.push(`${id.padEnd(20)} ${`${passed}/${rs.length}`.padEnd(6)} ${(s ?? 0).toFixed(0).padStart(5)}  ${c === null ? '    -' : c.toFixed(3).padStart(6)}   ${rs.map((r) => (r.pass ? '' : 'x') + r.seconds).join(', ')}`);
    }
    return lines.join('\n');
}

// Copies each hand-built course to its spare spot, once, right after it's built and before any
// test has run on it: every later run starts by copying the spare back over the course.
async function savePristine(tests, cfg, args, deps) {
    const todo = tests.filter((t) => t.absolute && t.pristine);
    if (!args.only) throw new Error('--save-pristine overwrites the spare copies: name the courses with --only');
    const p = (v) => v.join(' ');
    const cmds = [];
    for (const t of todo) {
        const [pa, pb] = pristineBox(t);
        const [a, b] = t.area;
        cmds.push(`forceload add ${a[0]} ${a[2]} ${b[0]} ${b[2]}`, `forceload add ${pa[0]} ${pa[2]} ${pb[0]} ${pb[2]}`);
        cmds.push(`clone ${p(a)} ${p(b)} ${p(pa)} replace force`);
        cmds.push(`forceload remove ${a[0]} ${a[2]} ${b[0]} ${b[2]}`, `forceload remove ${pa[0]} ${pa[2]} ${pb[0]} ${pb[2]}`);
    }
    if (args.dry) { for (const c of cmds) console.log('  rcon>', c); return []; }
    const rcon = await new deps.Rcon(cfg.rcon).connect();
    try {
        for (const c of cmds) console.log(`  ${c}\n    -> ${await rcon.run(c)}`);
    } finally {
        rcon.close();
    }
    return [];
}

export async function main(argv = process.argv.slice(2), deps = { Rcon, Coach }) {
    const args = parseArgs(argv);
    if (args.save_pristine && !args.only) throw new Error('--save-pristine overwrites the spare copies: name the courses with --only');
    const cfg = loadConfig(args.config);
    let tests = loadTests(path.join(HERE, 'tests'));
    const slots = new Map(tests.map((t, i) => [t.id, i]));
    if (args.only) tests = tests.filter((t) => args.only.split(',').includes(t.id));
    if (args.tier) tests = tests.filter((t) => args.tier.split(',').map(Number).includes(t.tier));
    const resolved = tests.map((t) => resolveTest(t, cfg, slots.get(t.id)));
    checkSharedWorld(cfg, resolved);

    if (args.save_pristine) return savePristine(resolved, cfg, args, deps);

    const ctx = { cfg, args };
    if (!args.dry) {
        const rcon = await new deps.Rcon(cfg.rcon).connect();
        ctx.world = new World(rcon, { bot: cfg.bot, scratch: cfg.scratch });
        await ctx.world.run('scoreboard objectives add bench_deaths deathCount');
        await ctx.world.run('scoreboard objectives add bench_kills totalKillCount');
        const s = cfg.scratch;
        await ctx.world.run(`forceload add ${s[0]} ${s[2]} ${s[0] + 32} ${s[2] + 32}`);
        ctx.coach = await new deps.Coach({
            host: cfg.host, port: cfg.port, username: cfg.coach || 'Coach',
            version: cfg.minecraft_version, password: cfg.coach_password, bot: cfg.bot,
        }).start();
        await ctx.world.run(`gamemode spectator ${cfg.coach || 'Coach'}`);
    }

    fs.mkdirSync(path.join(HERE, 'results'), { recursive: true });
    const out = path.join(HERE, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}-${args.label}.jsonl`);
    const rows = [];
    try {
        for (let i = 0; i < args.repeat; i++) {
            for (const t of resolved) {
                const row = await runOne(t, ctx, i);
                if (!row) continue;
                rows.push(row);
                fs.appendFileSync(out, JSON.stringify(row) + '\n');
                if (row.skipped) continue;
                console.log(`${row.pass ? 'PASS' : 'FAIL'} ${row.test} in ${row.seconds}s` +
                    (row.cost_usd !== null ? `, $${row.cost_usd}` : '') +
                    (row.pass ? '' : `: ${JSON.stringify(row.checks)}`));
            }
        }
    } finally {
        ctx.coach?.stop();
        if (ctx.world) {
            // Let the chunks go again (only the ones this run kept loaded).
            for (const t of resolved) await ctx.world.run(`forceload remove ${t.area[0][0]} ${t.area[0][2]} ${t.area[1][0]} ${t.area[1][2]}`).catch(() => {});
            const s = cfg.scratch;
            if (s) await ctx.world.run(`forceload remove ${s[0]} ${s[2]} ${s[0] + 32} ${s[2] + 32}`).catch(() => {});
            ctx.world.rcon.close();
        }
    }
    if (rows.length) {
        console.log('\n' + summary(rows));
        console.log(`\nResults: ${out}`);
    }
    return rows;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    main().catch((err) => {
        console.error(err.message);
        process.exit(1);
    });
}
