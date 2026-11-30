// Self-test for the runner with no Minecraft server: a mock RCON server (real RCON protocol)
// backed by a tiny fake world, and a fake coach whose "Yosi" does each task instantly.
// Two tasks are done wrong on purpose (half the wheat, and the path gets broken) to prove
// the checks catch failures and don't just trust that something happened.
//   node bench/selftest.js
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { main } from './run.js';
import { Rcon } from './rcon.js';

const bare = (s) => s.replace(/^minecraft:/, '');
const key = (x, y, z) => `${x},${y},${z}`;

class FakeWorld {
    constructor() {
        this.blocks = new Map();
        this.inv = new Map();
        this.chests = new Map();
        this.pos = [0, 0, 0];
        this.commands = [];
    }
    get(x, y, z) { return this.blocks.get(key(x, y, z)) || 'air'; }
    set(x, y, z, b) { b = bare(b); if (b === 'air') this.blocks.delete(key(x, y, z)); else this.blocks.set(key(x, y, z), b); }
    box(a, b, fn) {
        for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++)
            for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++)
                for (let z = Math.min(a[2], b[2]); z <= Math.max(a[2], b[2]); z++) fn(x, y, z);
    }
    run(cmd) {
        this.commands.push(cmd);
        const w = cmd.split(/\s+/);
        const n = (i) => Number(w[i]);
        const p3 = (i) => [n(i), n(i + 1), n(i + 2)];
        switch (w[0]) {
            case 'list': return 'There are 2 of a max of 20 players online: Yosi, Coach';
            case 'setblock': this.set(...p3(1), w[4]); if (bare(w[4]) === 'chest') this.chests.set(key(...p3(1)), new Map()); return `Changed the block at ${w[1]}, ${w[2]}, ${w[3]}`;
            case 'fill': {
                const a = p3(1), b = p3(4), block = w[7], mode = w[8], filter = w[9];
                let count = 0;
                const lo = a.map((v, i) => Math.min(v, b[i])), hi = a.map((v, i) => Math.max(v, b[i]));
                this.box(a, b, (x, y, z) => {
                    const cur = this.get(x, y, z);
                    if (mode === 'replace' && filter && cur !== bare(filter)) return;
                    if (mode === 'hollow') {
                        const edge = x === lo[0] || x === hi[0] || y === lo[1] || y === hi[1] || z === lo[2] || z === hi[2];
                        const want = edge ? bare(block) : 'air';
                        if (cur !== want) { this.set(x, y, z, want); count++; }
                        return;
                    }
                    if (cur !== bare(block)) { this.set(x, y, z, block); count++; }
                });
                return count ? `Successfully filled ${count} block(s)` : 'No blocks were filled';
            }
            case 'clone': {
                const a = p3(1), b = p3(4), d = p3(7);
                const lo = a.map((v, i) => Math.min(v, b[i]));
                const copy = [];
                this.box(a, b, (x, y, z) => copy.push([x - lo[0], y - lo[1], z - lo[2], this.get(x, y, z)]));
                for (const [x, y, z, bl] of copy) this.set(d[0] + x, d[1] + y, d[2] + z, bl);
                return `Successfully cloned ${copy.length} block(s)`;
            }
            case 'tp': this.pos = p3(2); return `Teleported ${w[1]} to ${w[2]}, ${w[3]}, ${w[4]}`;
            case 'give': this.inv.set(bare(w[2]), (this.inv.get(bare(w[2])) || 0) + Number(w[3] || 1)); return `Gave ${w[3] || 1} [${w[2]}] to ${w[1]}`;
            case 'clear': {
                if (w.length === 2) { this.inv.clear(); return `Removed items from player ${w[1]}`; }
                const c = this.inv.get(bare(w[2])) || 0;
                return c ? `Found ${c} matching item(s) on player ${w[1]}` : `No items were found on player ${w[1]}`;
            }
            case 'data': return `${w[3]} has the following entity data: [${this.pos.map((v) => v.toFixed(1) + 'd').join(', ')}]`;
            case 'execute': {
                if (w[2] === 'items' && w[3] === 'block') {
                    const ch = this.chests.get(key(n(4), n(5), n(6)));
                    const c = ch?.get(bare(w[8])) || 0;
                    return c ? `Test passed, count: ${c}` : 'Test failed';
                }
                return 'Test failed';
            }
            case 'scoreboard':
                if (w[1] === 'players') return world.kills && w[4] === 'bench_kills' ? `${w[3]} has ${world.kills} [${w[4]}]` : `Can't get value of ${w[4]} for ${w[3]}; none is set`;
                return 'Created new objective [bench_deaths]';
            default: return '';
        }
    }
}

function startRconServer(world, password) {
    return new Promise((resolve) => {
        const srv = net.createServer((sock) => {
            let buf = Buffer.alloc(0);
            const reply = (id, body) => {
                const b = Buffer.from(body, 'utf8');
                const p = Buffer.alloc(14 + b.length);
                p.writeInt32LE(10 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(0, 8); b.copy(p, 12);
                sock.write(p);
            };
            sock.on('data', (d) => {
                buf = Buffer.concat([buf, d]);
                while (buf.length >= 4 && buf.length >= 4 + buf.readInt32LE(0)) {
                    const len = buf.readInt32LE(0), id = buf.readInt32LE(4), type = buf.readInt32LE(8);
                    const body = buf.toString('utf8', 12, 4 + len - 2);
                    buf = buf.subarray(4 + len);
                    if (type === 3) reply(body === password ? id : -1, '');
                    else reply(id, world.run(body));
                }
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

// A fake Yosi who does each task straight away, two of them badly.
function fakeYosi(world, text) {
    const nums = (text.match(/-?\d+ -?\d+ -?\d+/g) || []).map((s) => s.split(' ').map(Number));
    if (/gold block/.test(text)) { const g = [...world.blocks].find(([, b]) => b === 'gold_block')[0].split(',').map(Number); world.pos = [g[0] + 0.5, g[1] + 1, g[2] + 0.5]; }
    else if (/stone box/.test(text)) world.pos = [world.pos[0] + 3, world.pos[1] - 1, world.pos[2]];
    else if (/oak logs/.test(text)) world.inv.set('oak_log', 20);
    else if (/wooden pickaxe/.test(text)) world.inv.set('wooden_pickaxe', 1);
    else if (/stone pickaxe/.test(text)) world.inv.set('stone_pickaxe', 1);
    else if (/wheat in the chest/.test(text)) { // only puts in 8 of 12: must FAIL
        [...world.chests.values()].at(-1)?.set('wheat', 8);
        world.inv.set('wheat', 4);
    } else if (/cobblestone wall/.test(text)) {
        const [a, b] = nums;
        world.box(a, [b[0], b[1] + 2, b[2]], (x, y, z) => world.set(x, y, z, 'cobblestone'));
        world.inv.delete('cobblestone');
    } else if (/zombies/.test(text)) {
        world.kills = (world.kills || 0) + 2;
    } else if (/pile of dirt/.test(text)) { // clears the dirt AND breaks the path: must FAIL
        const [x, y, z] = world.pos.map(Math.floor);
        world.box([x + 2, y - 1, z - 1], [x + 10, y + 3, z + 1], (bx, by, bz) => world.set(bx, by, bz, 'air'));
    }
}

class FakeCoach {
    constructor(world) { this.world = world; this.heard = []; }
    async start() { return this; }
    say(text) {
        if (text.startsWith('Yosi, ')) setTimeout(() => {
            globalThis.onFakeCall?.(text);
            fakeYosi(this.world, text);
            this.heard.push({ t: Date.now(), text: 'Done!' });
        }, 200);
    }
    since(t) { return this.heard.filter((h) => h.t >= t); }
    stop() {}
}

const world = new FakeWorld();
const srv = await startRconServer(world, 'pw');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
const spend = path.join(tmp, 'spend');
fs.mkdirSync(spend);
// an API call that happens during the walk-to-gold run only, plus one long before the runs
const spendFile = path.join(spend, '2026-11.jsonl');
fs.writeFileSync(spendFile, JSON.stringify({ t: '2026-11-01T00:00:00.000Z', model: 'claude-haiku-5-5', executor_usd: 5, advisor_usd: 0 }) + '\n');
globalThis.onFakeCall = (text) => {
    if (/gold block/.test(text)) fs.appendFileSync(spendFile, JSON.stringify({ t: new Date().toISOString(), model: 'claude-haiku-5-5', executor_usd: 0.002, advisor_usd: 0 }) + '\n');
};
const cfgFile = path.join(tmp, 'config.json');
fs.writeFileSync(cfgFile, JSON.stringify({
    host: '127.0.0.1', port: 1, rcon: { host: '127.0.0.1', port: srv.address().port, password: 'pw' },
    bot: 'Yosi', origin: [1000, -60, 1000], spacing: 48, scratch: [1000, -60, 3000],
    spend_dir: spend, poll_s: 0.3, settle_ms: 10, max_timeout_s: 3,
}));

// a wrong password must be refused, not hang
let refused = false;
try { await new Rcon({ port: srv.address().port, password: 'nope', timeout_ms: 2000 }).connect(); } catch (e) { refused = /refused/.test(e.message); }

const rows = await main(['--config', cfgFile, '--label', 'selftest'], { Rcon, Coach: class extends FakeCoach { constructor() { super(world); } } });
srv.close();

const want = { 'walk-to-gold': true, 'escape-box': true, 'collect-logs': true, 'craft-pickaxe': true, 'stone-pickaxe': true, 'fill-chest': false, 'build-wall': true, 'clear-path': false, 'fight-zombies': true };
let bad = 0;
for (const r of rows) {
    const ok = want[r.test] === r.pass;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'BAD '} ${r.test}: pass=${r.pass}, expected ${want[r.test]}`);
}
if (rows.length !== Object.keys(want).length) { bad++; console.log(`BAD  ran ${rows.length} tests, expected ${Object.keys(want).length}`); }
if (!refused) { bad++; console.log('BAD  wrong RCON password was not refused'); } else console.log('ok   wrong RCON password refused');
const priced = rows.filter((r) => r.cost_usd > 0).length;
console.log(`${priced === 1 ? 'ok  ' : 'BAD '} spend counted for exactly one run (got ${priced})`);
if (priced !== 1) bad++;
// clean up the results file this run wrote
for (const f of fs.readdirSync(new URL('./results', import.meta.url))) if (f.endsWith('-selftest.jsonl')) fs.unlinkSync(new URL(`./results/${f}`, import.meta.url));
console.log(bad ? `\n${bad} problem(s)` : '\nAll self-tests passed');
process.exit(bad ? 1 : 0);
