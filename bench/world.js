// What the test runner can ask the server about the world, through console commands only
// (works on vanilla and Paper, no plugin needed). Every answer comes from the server, never
// from what the bot says.
//
// Reply formats (vanilla 1.21 English):
//   clear <p> <item> 0          -> "Found 16 matching item(s) on player Yosi" | "No items were found on player Yosi"
//   execute if items/blocks ... -> "Test passed, count: 12" | "Test passed" | "Test failed..."
//   fill ...                    -> "Successfully filled 15 block(s)" | "No blocks were filled"
//   clone ...                   -> "Successfully cloned 30 block(s)"
//   data get entity <p> Pos     -> "Yosi has the following entity data: [1.5d, 64.0d, 2.5d]"
//   scoreboard players get ...  -> "Yosi has 2 [deaths]" | "Can't get value of deaths for Yosi; none is set"

export function firstNumber(text) {
    const m = String(text).match(/(-?\d+)/);
    return m ? Number(m[1]) : null;
}

const pt = (p) => `${p[0]} ${p[1]} ${p[2]}`;

export function boxSize(a, b) {
    return (Math.abs(a[0] - b[0]) + 1) * (Math.abs(a[1] - b[1]) + 1) * (Math.abs(a[2] - b[2]) + 1);
}

export class World {
    constructor(rcon, { bot, scratch }) {
        this.rcon = rcon;
        this.bot = bot;          // the bot's player name, e.g. "Yosi"
        this.scratch = scratch;  // [x,y,z] corner of an empty area the runner may overwrite, for counting
        this.log = [];           // every command and reply, for the results file
    }

    async run(cmd) {
        const reply = await this.rcon.run(cmd);
        this.log.push({ cmd, reply });
        return reply;
    }

    // How many of an item (or #tag) the bot carries. Doesn't remove anything (max count 0).
    async itemCount(item) {
        const r = await this.run(`clear ${this.bot} ${item} 0`);
        if (/^No items were found/i.test(r)) return 0;
        if (/^Found/i.test(r)) return firstNumber(r);
        throw new Error(`Unexpected reply to clear: ${r}`);
    }

    // How many of an item sit in a container block (chest, barrel, furnace...).
    async containerCount(pos, item) {
        const r = await this.run(`execute if items block ${pt(pos)} container.* ${item}`);
        if (/Test passed/i.test(r)) return firstNumber(r.replace(/^[^,]*,/, '')) ?? 1;
        if (/Test failed/i.test(r)) return 0;
        throw new Error(`Unexpected reply to execute if items: ${r}`);
    }

    async position() {
        const r = await this.run(`data get entity ${this.bot} Pos`);
        const m = r.match(/\[\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?\s*\]/);
        if (!m) throw new Error(`Unexpected reply to data get: ${r}`);
        return [Number(m[1]), Number(m[2]), Number(m[3])];
    }

    // Number of blocks of one type inside a box. The box is copied to the scratch area and the
    // copy is counted (fill ... air replace <block> reports how many it replaced), so the test
    // area itself is never touched.
    async countBlocks(a, b, block) {
        const size = boxSize(a, b);
        if (size > 32768) throw new Error(`Box of ${size} blocks is over the 32768 limit of /fill`);
        const lo = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])];
        const hi = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])];
        const s = this.scratch;
        const s2 = [s[0] + hi[0] - lo[0], s[1] + hi[1] - lo[1], s[2] + hi[2] - lo[2]];
        const c = await this.run(`clone ${pt(lo)} ${pt(hi)} ${pt(s)} replace force`);
        if (!/cloned/i.test(c)) throw new Error(`Could not copy the box to the scratch area: ${c}`);
        const r = await this.run(`fill ${pt(s)} ${pt(s2)} air replace ${block}`);
        await this.run(`fill ${pt(s)} ${pt(s2)} air`);
        if (/No blocks were filled/i.test(r)) return 0;
        if (/filled/i.test(r)) return firstNumber(r);
        throw new Error(`Unexpected reply to fill: ${r}`);
    }

    // True when the box matches a reference box block for block (execute if blocks ... all).
    async matches(a, b, ref) {
        const r = await this.run(`execute if blocks ${pt(a)} ${pt(b)} ${pt(ref)} all`);
        return /Test passed/i.test(r);
    }

    async deaths() {
        return this.score('bench_deaths');
    }

    async kills() {
        return this.score('bench_kills');
    }

    async score(objective) {
        const r = await this.run(`scoreboard players get ${this.bot} ${objective}`);
        if (/none is set/i.test(r)) return 0;
        const n = r.match(/has (-?\d+)/);
        return n ? Number(n[1]) : 0;
    }

    async online() {
        const r = await this.run('list');
        return new RegExp(`\\b${this.bot}\\b`).test(r.split(':').slice(1).join(':'));
    }
}

// Runs one check and returns { ok, value, want }.
export async function runCheck(world, check) {
    switch (check.type) {
        case 'item': {
            const n = await world.itemCount(check.item);
            return { ok: n >= (check.min ?? 1) && n <= (check.max ?? Infinity), value: n, want: check };
        }
        case 'container': {
            const n = await world.containerCount(check.pos, check.item);
            return { ok: n >= (check.min ?? 1) && n <= (check.max ?? Infinity), value: n, want: check };
        }
        case 'blocks': {
            const n = await world.countBlocks(check.from, check.to, check.block);
            return { ok: n >= (check.min ?? 1) && n <= (check.max ?? Infinity), value: n, want: check };
        }
        case 'near': {
            const p = await world.position();
            const d = Math.hypot(p[0] - check.pos[0], p[1] - check.pos[1], p[2] - check.pos[2]);
            return { ok: d <= (check.radius ?? 1.5), value: p.map((v) => Math.round(v * 10) / 10), want: check };
        }
        case 'outside': {
            const p = await world.position();
            const lo = check.from.map((v, i) => Math.min(v, check.to[i]));
            const hi = check.from.map((v, i) => Math.max(v, check.to[i]) + 1);
            const inside = p.every((v, i) => v >= lo[i] && v < hi[i]);
            return { ok: !inside, value: p.map((v) => Math.round(v * 10) / 10), want: check };
        }
        case 'matches': {
            const ok = await world.matches(check.from, check.to, check.ref);
            return { ok, value: ok, want: check };
        }
        case 'alive': { // no deaths since the run started
            const n = (await world.deaths()) - (check.base ?? 0);
            return { ok: n <= 0, value: n, want: check };
        }
        case 'kills': { // mobs killed since the run started
            const n = (await world.kills()) - (check.base ?? 0);
            return { ok: n >= (check.min ?? 1), value: n, want: check };
        }
        default:
            throw new Error(`Unknown check type: ${check.type}`);
    }
}
