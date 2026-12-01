import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { Vec3 } from 'vec3';
import convoManager from './conversation.js';

// Practice: when Yosi has been left alone (no goal, nothing running, nobody talking to him) for
// a while, he practises one thing his last look-back said he is weak at, for a few minutes, at a
// spot away from his base and his protected builds. Simon OK'd it on 30 Nov 2026: after 10 idle
// minutes, up to 10 minutes, at most 3 a day, under $1 a day, and it stops when a player talks.
// What happens goes into the experience log like any other play, so the look-back, the automatic
// lessons and skills learn from it too. Settings can be changed in the profile under "practice".

// min_distance: blocks from every remembered place and protected area; rings: how far from home
// to look for a practice spot (both only changed for tests on a small fake world).
const DEFAULTS = { enabled: true, idle_minutes: 10, max_minutes: 10, per_day: 3, usd_per_day: 1.0, check_seconds: 60,
    min_distance: 40, rings: [60, 80, 100, 130] };
const SPOKES = 16;

const today = () => new Date().toISOString().slice(0, 10);
const BAD_GROUND = /water|lava|leaves|ice|cactus|magma|fire|powder_snow|farmland|_log$/;

export class Practice {
    constructor(agent) {
        this.agent = agent;
        this.cfg = { ...DEFAULTS, ...(agent.prompter?.profile?.practice || {}) };
        this.state_fp = `./bots/${agent.name}/learned/practice.json`;
        this.state = this._load();
        this.current = null;
        this.last_player_at = Date.now(); // a restart counts as activity: no practice for 10 minutes
        // When he was last seen doing something (a command running, a goal, a drill that just
        // ended). Idle minutes count from this, his own last chat line and a player's last line.
        // Live on 30 Nov the drills ran at 17:12, 17:13 and 17:16, each a minute after the last,
        // because only a player's line restarted the clock; the third started 20 s after he
        // asked Simon "What are we up to today?".
        this.last_busy_at = 0;
    }

    _load() {
        try {
            if (existsSync(this.state_fp)) return { runs: [], ...JSON.parse(readFileSync(this.state_fp, 'utf8')) };
        } catch (err) {
            console.warn('[practice] could not read state:', err.message);
        }
        return { runs: [] };
    }

    _save() {
        try {
            mkdirSync(this.state_fp.replace(/\/[^/]+$/, ''), { recursive: true });
            writeFileSync(this.state_fp + '.tmp', JSON.stringify(this.state, null, 2));
            renameSync(this.state_fp + '.tmp', this.state_fp);
        } catch (err) {
            console.warn('[practice] could not save state:', err.message);
        }
    }

    start() {
        if (!this.cfg.enabled) return;
        this.timer = setInterval(() => this.tick().catch(e => console.warn('[practice]', e.message)), this.cfg.check_seconds * 1000);
        this.timer.unref?.();
    }

    stop() {
        clearInterval(this.timer);
    }

    // A player said something: practice waits, and a running practice stops so he can answer.
    async notePlayer(name) {
        this.last_player_at = Date.now();
        if (this.current) await this.end(`${name} talked to you`);
    }

    runsToday() {
        return this.state.runs.filter(r => String(r.t).startsWith(today()));
    }

    spentToday() {
        let usd = this.runsToday().reduce((s, r) => s + (r.cost_usd || 0), 0);
        if (this.current) usd += this._costSoFar(this.current);
        return usd;
    }

    // What the whole API spend went up by since this practice started (anything else running at
    // the same time is counted too, which only makes the limit stricter).
    _costSoFar(c) {
        const now = this.agent.experience?.spendNow();
        return c && now != null && c.spend0 != null ? Math.max(0, now - c.spend0) : 0;
    }

    // Why practice can't start right now, or null if it can.
    blocker(now = Date.now()) {
        const a = this.agent;
        const idle = this.cfg.idle_minutes * 60 * 1000;
        if (!this.cfg.enabled) return 'turned off';
        if (this.current) return 'already practising';
        if (now - this.last_player_at < idle) return 'a player talked recently';
        if (!a.self_prompter?.isStopped()) return 'has a goal';
        if (a.actions?.executing) return 'busy';
        if (convoManager.inConversation?.()) return 'in a conversation';
        const said = Math.max(0, ...(a.recent_said || []).map(x => x.time || 0));
        if (now - Math.max(this.last_busy_at, said) < idle) return `not idle for ${this.cfg.idle_minutes} minutes yet`;
        if (this.runsToday().length >= this.cfg.per_day) return 'enough practice today';
        if (this.spentToday() >= this.cfg.usd_per_day) return 'practice budget for today used';
        if (a.prompter?.chat_model?._overMonthlyBudget?.()) return 'monthly budget used';
        if (!this.goals().length) return 'nothing to practise yet';
        if (!this.pickGoal()) return 'everything on the list was practised today';
        return null;
    }

    goals() {
        return (this.agent.reflection?.state?.practice || []).filter(g => typeof g === 'string' && g.trim());
    }

    // The look-back's practice list, least recently practised first, leaving out what was already
    // practised today (live on 30 Nov the third drill repeated the first word for word).
    pickGoal() {
        const done = new Set(this.runsToday().map(r => r.goal));
        const goals = this.goals().filter(g => !done.has(g));
        if (!goals.length) return null;
        const last = (g) => {
            const r = [...this.state.runs].reverse().find(x => x.goal === g);
            return r ? Date.parse(r.t) : 0;
        };
        return [...goals].sort((a, b) => last(a) - last(b))[0];
    }

    // The air block above the ground at x, z, searched near his own height; null if that part of
    // the world isn't loaded or the ground there is water, leaves and the like.
    groundAt(x, z) {
        const bot = this.agent.bot;
        const y0 = Math.floor(bot?.entity?.position?.y ?? 64);
        for (let y = y0 + 24; y >= y0 - 24; y--) {
            const b = bot.blockAt(new Vec3(x, y, z));
            if (!b) return null; // not loaded
            if (b.name === 'air' || b.name === 'cave_air' || (b.boundingBox === 'empty' && !/water|lava/.test(b.name))) continue;
            if (BAD_GROUND.test(b.name)) return null;
            const up = bot.blockAt(new Vec3(x, y + 1, z)), up2 = bot.blockAt(new Vec3(x, y + 2, z));
            return up && up2 && up.boundingBox === 'empty' && up2.boundingBox === 'empty' && !/water|lava/.test(up.name) ? y + 1 : null;
        }
        return null;
    }

    // A spot on dry ground at least min_distance from every remembered place and protected area,
    // found by walking out from the middle of them. Null if there's none in the loaded world.
    findSpot() {
        const here = this.agent.bot?.game?.dimension;
        const places = Object.values(this.agent.memory_bank?.memory || {}).filter(p => Array.isArray(p) && p.length >= 3 && (!p[3] || !here || p[3] === here));
        const areas = this.agent.learning?.protected || [];
        const pos = this.agent.bot?.entity?.position;
        const points = [...places.map(p => [p[0], p[2]]), ...areas.map(a => [(a.x1 + a.x2) / 2, (a.z1 + a.z2) / 2])];
        if (!points.length && pos) points.push([pos.x, pos.z]);
        if (!points.length) return null;
        const cx = points.reduce((s, p) => s + p[0], 0) / points.length;
        const cz = points.reduce((s, p) => s + p[1], 0) / points.length;
        const farEnough = (x, z) =>
            places.every(p => Math.hypot(p[0] - x, p[2] - z) >= this.cfg.min_distance)
            && areas.every(a => Math.hypot(Math.max(a.x1 - x, 0, x - a.x2), Math.max(a.z1 - z, 0, z - a.z2)) >= this.cfg.min_distance);
        // Start each ring at a different angle each day, so he doesn't wear out one spot.
        const turn = (Number(today().replace(/-/g, '')) % SPOKES) / SPOKES * 2 * Math.PI;
        for (const r of this.cfg.rings) {
            for (let i = 0; i < SPOKES; i++) {
                const angle = turn + i / SPOKES * 2 * Math.PI;
                const x = Math.round(cx + r * Math.cos(angle)), z = Math.round(cz + r * Math.sin(angle));
                if (!farEnough(x, z)) continue;
                const y = this.groundAt(x, z);
                if (y !== null) return { x, y, z };
            }
        }
        return null;
    }

    async tick() {
        if (this.current) {
            await this.checkRunning();
            return;
        }
        const a = this.agent;
        if (a.actions?.executing || !a.self_prompter?.isStopped()) this.last_busy_at = Date.now();
        if (this.blocker()) return;
        const goal = this.pickGoal();
        const spot = this.findSpot();
        if (!spot) return;
        this.begin(goal, spot);
    }

    begin(goal, spot) {
        const prompt = `Practise on your own (nobody asked for this): ${goal}. First go to your practice spot with !goToCoordinates(${spot.x}, ${spot.y}, ${spot.z}, 2). `
            + 'It is away from your base and your builds: practise only there, '
            + 'and never place or break blocks near your base, your farm or a protected area. Keep it small and use cheap blocks such as dirt or cobblestone. '
            + 'Try it a few times and check each try with a RESULT CHECK or !scan. When it works, or after about 10 minutes, '
            + 'say in one line what you learned, then use !endGoal.';
        this.current = { goal, spot, prompt, started: Date.now(), spend0: this.agent.experience?.spendNow() ?? null };
        this.agent.experience?.record('practice', { phase: 'start', goal, spot });
        console.log(`[practice] started: "${goal}" at ${spot.x}, ${spot.y}, ${spot.z}`);
        this.agent.self_prompter.start(prompt);
    }

    async checkRunning(now = Date.now()) {
        const c = this.current;
        const sp = this.agent.self_prompter;
        let why = null, stopGoal = true;
        if (sp.isStopped() || sp.prompt !== c.prompt) [why, stopGoal] = [sp.isStopped() ? 'the goal ended' : 'a new goal replaced it', false];
        else if (now - c.started >= this.cfg.max_minutes * 60 * 1000) why = `${this.cfg.max_minutes} minutes are up`;
        else if (this.spentToday() >= this.cfg.usd_per_day) why = 'the practice budget for today is used';
        if (why) await this.end(why, stopGoal);
    }

    // Ends the practice. stopGoal: also stop the goal and whatever he's doing for it (not when
    // the goal already ended, or a player gave him a new one).
    async end(why, stopGoal = true) {
        const c = this.current;
        if (!c) return;
        this.current = null;
        this.last_busy_at = Date.now(); // the next drill waits for 10 idle minutes again
        const cost = Math.round(this._costSoFar(c) * 1e5) / 1e5;
        const minutes = Math.round((Date.now() - c.started) / 6000) / 10;
        this.state.runs.push({ t: new Date(c.started).toISOString(), goal: c.goal, minutes, why, cost_usd: cost });
        this.state.runs = this.state.runs.slice(-200);
        this._save();
        this.agent.experience?.record('practice', { phase: 'end', goal: c.goal, why, minutes, cost_usd: cost });
        console.log(`[practice] ended (${why}) after ${minutes} min, $${cost.toFixed(4)}`);
        if (stopGoal && this.agent.self_prompter.prompt === c.prompt && !this.agent.self_prompter.isStopped())
            await this.agent.self_prompter.stop();
        this.agent.history?.add('system', `Practice stopped: ${why}.`);
    }
}
