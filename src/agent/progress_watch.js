// Notices a goal that keeps spending without getting anywhere, so the goal loop can pause it.
// Live on 1 Dec from 16:43 to 17:11 he tried for 28 minutes to climb out of a pocket in the nether:
// 109 requests, $3.33, about 30 tries of new code, all within a few blocks of one spot, and nothing
// stopped him. The repeat check (learning.js) catches the same command failing the same way; this
// catches a goal that tries something new each time and still goes nowhere.
//
// All of these must hold over the last WATCH_MS of goal turns, with no player speaking in that time
// (a friend talking to him is watching): the goal loop ran the whole time, he spent at least MIN_USD,
// he stayed within STAY_BLOCKS of where he was at its start, and at least MIN_FAILS of his actions
// in it failed, at least FAIL_SHARE of them.

export const WATCH_MS = 15 * 60 * 1000;
export const STAY_BLOCKS = 8;
export const MIN_USD = 1.5;
export const MIN_FAILS = 5;
export const FAIL_SHARE = 0.5;

export class ProgressWatch {
    constructor(opts = {}) {
        this.watch_ms = opts.watch_ms ?? WATCH_MS;
        this.stay_blocks = opts.stay_blocks ?? STAY_BLOCKS;
        this.min_usd = opts.min_usd ?? MIN_USD;
        this.min_fails = opts.min_fails ?? MIN_FAILS;
        this.fail_share = opts.fail_share ?? FAIL_SHARE;
        this.samples = [];
    }

    reset() {
        this.samples = [];
    }

    // One sample per goal turn: when, where he stands ({x, y, z}) and the month's spend so far.
    note(time, pos, usd) {
        if (!pos || typeof usd !== 'number' || !Number.isFinite(usd)) return;
        this.samples.push({ time, pos: { x: pos.x, y: pos.y, z: pos.z }, usd });
        // Keep one sample from before the window, as its start.
        while (this.samples.length > 2 && this.samples[1].time <= time - this.watch_ms) this.samples.shift();
    }

    // What shows the goal is going nowhere, or null. runs: his recent action runs ({ok, time}, as
    // Coder.noteRun keeps them); last_player_at: when a player last spoke to him.
    check(now, runs = [], last_player_at = 0) {
        const from = now - this.watch_ms;
        if (this.samples.length < 2 || this.samples[0].time > from) return null; // the goal hasn't run that long
        if (last_player_at > from) return null;
        const start = this.samples[0], last = this.samples[this.samples.length - 1];
        const spent = last.usd - start.usd;
        if (spent < this.min_usd) return null;
        let moved = 0;
        for (const s of this.samples)
            moved = Math.max(moved, Math.abs(s.pos.x - start.pos.x), Math.abs(s.pos.y - start.pos.y), Math.abs(s.pos.z - start.pos.z));
        if (moved > this.stay_blocks) return null;
        const inside = (runs || []).filter(r => r && r.time >= from);
        const fails = inside.filter(r => !r.ok).length;
        if (fails < this.min_fails || fails < this.fail_share * inside.length) return null;
        return { spent, minutes: Math.round(this.watch_ms / 60000), moved: Math.round(moved), fails, tries: inside.length };
    }
}
