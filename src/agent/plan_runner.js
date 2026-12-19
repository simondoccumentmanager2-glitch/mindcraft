import { commandChain } from './commands/index.js';

// Autopilot for a plan (!think). A step written as
//     3. Smelt the debris DO: !goToCoordinates(-577, 64, -747, 2) !smeltItem("ancient_debris", 8) CHECK: has("netherite_scrap", 8)
// is carried out by the goal loop itself: the DO chain runs (Agent.runChainRest, with every check a
// reply's commands get), then the CHECK is read from the world. A step that passes is marked done and
// the next one runs, with no model call in between. The chat model is asked again only when a step's
// chain stops, its check fails, a friend speaks, or the plan runs out. Before, the chat model re-read the
// plan and chose every command itself: on 1 Dec about 2,900 replies for about 2,000 commands.
//
// Checks are general readings of the world, nothing about any job:
//   has("item", n)        at least n of the item in his inventory ("*_log" matches any name ending so)
//   at(x, y, z, r)        he stands within r blocks of x y z
//   block(x, y, z, "name") the block at x y z is that block ("air" for empty)
//   near("name", r)       a block of that name within r blocks
// Several checks joined with "and" must all hold. A step with no check passes when its chain ran
// through, and says so, unchecked.

export const MAX_AUTO_STEPS = 12;     // steps of one plan the autopilot runs at most
const ARG = String.raw`\s*(-?\d+(?:\.\d+)?|"[^"]*")\s*`;
const CHECK_RE = new RegExp(String.raw`\b(has|at|block|near)\((${ARG}(?:,${ARG})*)\)`, 'g');

const unq = (s) => String(s).trim().replace(/^"|"$/g, '');

// The plan's steps that the autopilot can run: { n, text, do, checks: [{fn, args}], raw_check }.
export function autoSteps(text) {
    let part = String(text ?? '');
    const at = part.search(/^PLAN:/m);
    if (at >= 0) part = part.slice(at);
    const end = part.search(/^IF A CHECK FAILS/m);
    if (end > 0) part = part.slice(0, end);
    const out = [];
    for (const m of part.matchAll(/^[ \t]*(\d+)[.)][ \t]+(.+)$/gm)) {
        const line = m[2];
        const d = line.search(/\bDO:/);
        if (d < 0) continue;
        const c = line.search(/\bCHECK:/);
        const do_text = line.slice(d + 3, c > d ? c : undefined).trim();
        if (!commandChain(do_text).length) continue;
        const raw_check = c >= 0 ? line.slice(c + 6).trim() : '';
        const checks = [...raw_check.matchAll(CHECK_RE)].map(k => ({ fn: k[1], args: k[2].split(',').map(unq) }));
        out.push({ n: Number(m[1]), text: line.slice(0, d).trim(), do: do_text, checks, raw_check });
    }
    return out.slice(0, MAX_AUTO_STEPS);
}

const countOf = (bot, name) => {
    const items = bot.inventory?.items?.() || [];
    const want = String(name);
    const match = want.startsWith('*') ? (n) => n.endsWith(want.slice(1)) : (n) => n === want;
    return items.filter(i => match(i.name)).reduce((s, i) => s + i.count, 0);
};

// One check read from the world: { ok, said }.
export function readCheck(bot, { fn, args }, findBlock = null) {
    try {
        const pos = bot.entity?.position;
        if (fn === 'has') {
            const want = Number(args[1] ?? 1), got = countOf(bot, args[0]);
            return { ok: got >= want, said: `has ${got} ${args[0]} (wanted ${want})` };
        }
        if (fn === 'at') {
            const [x, y, z] = args.map(Number), r = Number(args[3] ?? 2);
            const d = pos ? Math.hypot(pos.x - x, pos.y - y, pos.z - z) : Infinity;
            return { ok: d <= r + 0.5, said: `is ${d.toFixed(1)} blocks from (${x}, ${y}, ${z}) (wanted within ${r})` };
        }
        if (fn === 'block') {
            const [x, y, z] = args.slice(0, 3).map(Number);
            const b = bot.blockAt?.(pos.constructor ? new pos.constructor(x, y, z) : { x, y, z });
            const name = b?.name ?? 'unloaded';
            const want = args[3];
            const ok = want === 'air' ? /^(air|cave_air|void_air)$/.test(name) : name === want;
            return { ok, said: `block at (${x}, ${y}, ${z}) is ${name} (wanted ${want})` };
        }
        if (fn === 'near') {
            const r = Number(args[1] ?? 16);
            const b = findBlock ? findBlock(bot, args[0], r) : null;
            return { ok: !!b, said: b ? `${args[0]} at (${b.position.x}, ${b.position.y}, ${b.position.z})` : `no ${args[0]} within ${r}` };
        }
    } catch (err) {
        return { ok: false, said: `${fn} could not be read: ${err?.message || err}` };
    }
    return { ok: false, said: `unknown check ${fn}` };
}

export class PlanRunner {
    constructor(agent) {
        this.agent = agent;
        this.plan_at = null;   // the plan these marks belong to (its time)
        this.done = new Set(); // step numbers done and checked
        this.failed = null;    // { n, why }: the autopilot stopped here; the chat model takes over
        this.ran = 0;
    }

    _sync(plan) {
        if (plan?.at !== this.plan_at) {
            this.plan_at = plan?.at ?? null;
            this.done = new Set(); this.failed = null; this.ran = 0;
        }
    }

    // The next step to run, or null (no plan, a step failed, all done, a friend spoke since the plan).
    next(now = Date.now()) {
        const plan = this.agent.thinker?.currentPlan?.(now);
        this._sync(plan);
        if (!plan || this.failed || this.ran >= MAX_AUTO_STEPS) return null;
        const said = this.agent.last_player_message?.time || 0;
        if (said > Date.parse(plan.at)) return null; // a friend's newer words: the chat model reads them
        return autoSteps(plan.text).find(s => !this.done.has(s.n)) || null;
    }

    // For the prompt: what the autopilot did with the plan.
    statusText() {
        if (!this.plan_at || (!this.done.size && !this.failed)) return '';
        let out = `PLAN PROGRESS: steps done and checked: ${[...this.done].join(', ') || 'none'}.`;
        if (this.failed) out += ` Step ${this.failed.n} stopped: ${this.failed.why}. Fix it or !think again; the autopilot runs the next steps again once that step's check passes or you make a new plan.`;
        return out + '\n';
    }

    // Runs the next step: true when it ran (pass or fail), false when there was none to run.
    async runNext(checkInterrupt = () => false, findBlock = null) {
        const step = this.next();
        if (!step) return false;
        const a = this.agent;
        const chain = commandChain(step.do);
        this.ran++;
        if (this.agent.pace) this.agent.pace.auto_steps++;
        console.log(`[plan] autopilot step ${step.n}: ${step.do}${step.raw_check ? ` | CHECK: ${step.raw_check}` : ''}`);
        a.history.add('system', `AUTOPILOT: running step ${step.n} of your plan: ${step.do}`);
        a.last_chain_stopped = false;
        await a.runChainRest(chain, checkInterrupt, true);
        if (checkInterrupt()) return true;
        if (a.last_chain_stopped) {
            this.failed = { n: step.n, why: 'its commands did not all work (see the results above)' };
            a.history.add('system', `AUTOPILOT stopped at step ${step.n}: its commands did not all work. Read the results above and decide what to do.`);
            console.log(`[plan] step ${step.n} stopped: a command failed`);
            return true;
        }
        const reads = step.checks.map(c => readCheck(a.bot, c, findBlock));
        const bad = reads.filter(r => !r.ok);
        if (bad.length) {
            this.failed = { n: step.n, why: `CHECK failed: ${bad.map(r => r.said).join('; ')}` };
            a.history.add('system', `AUTOPILOT: step ${step.n} ran, but its CHECK failed (read from the world): ${bad.map(r => r.said).join('; ')}. Decide what to do.`);
            console.log(`[plan] step ${step.n} check failed: ${bad.map(r => r.said).join('; ')}`);
            return true;
        }
        this.done.add(step.n);
        const said = reads.length ? `CHECK passed (read from the world): ${reads.map(r => r.said).join('; ')}` : 'it had no check the world can show, so it is unchecked';
        a.history.add('system', `AUTOPILOT: step ${step.n} done, ${said}.`);
        console.log(`[plan] step ${step.n} done: ${said}`);
        return true;
    }

    // The chat model fixed what stopped the autopilot: once that step's check passes, go on.
    recheckFailed(findBlock = null) {
        if (!this.failed) return;
        const plan = this.agent.thinker?.currentPlan?.();
        const step = plan && autoSteps(plan.text).find(s => s.n === this.failed.n);
        if (!step || !step.checks.length) return;
        if (step.checks.every(c => readCheck(this.agent.bot, c, findBlock).ok)) {
            console.log(`[plan] step ${step.n} now passes its check; the autopilot goes on`);
            this.done.add(step.n);
            this.failed = null;
        }
    }
}
