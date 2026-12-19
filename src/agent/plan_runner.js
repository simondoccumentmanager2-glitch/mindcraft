import { commandChain } from './commands/index.js';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';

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
//   free(n)               at least n empty inventory slots
//   dimension("name")     he is in that dimension (overworld, the_nether, the_end)
//   wearing("item")       that item is worn (armor) or in his hand
//   day() / night()       the time of day (night: a bed can be slept in)
// Live on 19 Dec the first plans wrote these in words ("at least 12 free slots", "it is day", "I am
// in the nether", "golden boots are worn"), so those steps could not be checked.
// Several checks joined with "and" must all hold. A step with no check passes when its chain ran
// through, and says so, unchecked. A step whose CHECK is only in words runs, and then the chat model
// gets one turn to judge it from the results before the autopilot goes on (a review).
//
// When a friend speaks after the plan was made, the autopilot waits one turn so the chat model reads
// their words first; then it goes on with the plan, unless that turn changed the goal or the plan.

export const MAX_AUTO_STEPS = 12;     // steps of one plan the autopilot runs at most
// An argument: a number, a quoted name, or a bare name (models write has(diamond, 3) too).
const ARG = String.raw`\s*(?:-?\d+(?:\.\d+)?|"[^"]*"|'[^']*'|[a-zA-Z_*][\w*:]*)\s*`;
const CHECK_RE = new RegExp(String.raw`\b(has|at|block|near|free|dimension|wearing|day|night)\(((?:${ARG}(?:,${ARG})*)?)\)`, 'g');

const unq = (s) => String(s).trim().replace(/^["']|["']$/g, '');

// What a CHECK says beyond the checks the world can read: lesson citations, "(in words)" and joining
// words left out. '' when the checks say it all.
export function checkWords(raw) {
    return String(raw || '').replace(new RegExp(CHECK_RE.source, 'g'), ' ')
        .replace(/\([^)]*\blessons?\b[^)]*\)/gi, ' ').replace(/\(in words\)/gi, ' ')
        .replace(/\b(and|or|then|also|both|all)\b/gi, ' ').replace(/[^a-zA-Z]+/g, ' ').trim();
}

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
        const checks = [...raw_check.matchAll(new RegExp(CHECK_RE.source, 'g'))]
            .map(k => ({ fn: k[1], args: k[2].trim() ? k[2].split(',').map(unq) : [] }));
        out.push({ n: Number(m[1]), text: line.slice(0, d).trim(), do: do_text, checks, raw_check, words: checkWords(raw_check) });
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
        if (fn === 'free') {
            const want = Number(args[0] ?? 1);
            const got = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 36 - (bot.inventory?.items?.() || []).length;
            return { ok: got >= want, said: `${got} free inventory slots (wanted ${want})` };
        }
        if (fn === 'dimension') {
            const norm = (d) => { d = String(d || '').replace(/^minecraft:/, '').toLowerCase(); return d === 'nether' ? 'the_nether' : d === 'end' ? 'the_end' : d; };
            const got = norm(bot.game?.dimension), want = norm(args[0]);
            return { ok: !!got && got === want, said: `in ${got || 'an unknown dimension'} (wanted ${want})` };
        }
        if (fn === 'wearing') {
            const want = String(args[0]);
            const worn = [5, 6, 7, 8].map(i => bot.inventory?.slots?.[i]?.name).filter(Boolean);
            const hand = bot.heldItem?.name;
            const ok = worn.includes(want) || hand === want;
            return { ok, said: `wearing ${worn.join(', ') || 'no armor'}${hand ? `, holding ${hand}` : ''} (wanted ${want})` };
        }
        if (fn === 'day' || fn === 'night') {
            const t = bot.time?.timeOfDay;
            if (typeof t !== 'number') return { ok: false, said: 'the time of day is not known' };
            const night = t >= 12542 && t < 23460; // when a bed can be slept in
            return { ok: fn === 'night' ? night : !night, said: `it is ${night ? 'night' : 'day'} (time ${t})` };
        }
    } catch (err) {
        return { ok: false, said: `${fn} could not be read: ${err?.message || err}` };
    }
    return { ok: false, said: `unknown check ${fn}` };
}

export class PlanRunner {
    constructor(agent, dir = null) {
        this.agent = agent;
        this.plan_at = null;   // the plan these marks belong to (its time)
        this.done = new Set(); // step numbers done and checked
        this.failed = null;    // { n, why, kind, pre_ok }: the autopilot stopped here; the chat model takes over
        this.review = null;    // a step with a CHECK in words: the chat model's turn to judge it
        this.judging = null;   // that step while the chat model's reply is awaited (verdict)
        this.seen_said = 0;    // the friend's message the autopilot last waited a turn for
        this.ran = 0;
        // Kept across a restart, so the plan goes on where it was instead of from step 1 (plan.json
        // keeps the plan itself, think.js).
        this.fp = dir ? `${dir}/plan_progress.json` : agent?.name ? `./bots/${agent.name}/learned/plan_progress.json` : null;
        this._load();
    }

    _load() {
        try {
            if (!this.fp || !existsSync(this.fp)) return;
            const p = JSON.parse(readFileSync(this.fp, 'utf8'));
            if (!p?.plan_at) return;
            this.plan_at = p.plan_at;
            this.done = new Set((p.done || []).map(Number));
            this.failed = p.failed || null;
            this.ran = Number(p.ran) || 0;
            this.seen_said = Date.parse(p.plan_at) || 0;
            console.log(`[plan] progress kept from before the restart: steps done ${[...this.done].join(', ') || 'none'}${this.failed ? `, stopped at step ${this.failed.n}` : ''}`);
        } catch (err) {
            console.warn('[plan] could not read the plan progress:', err?.message || err);
        }
    }

    _save() {
        if (!this.fp) return;
        try {
            mkdirSync(this.fp.replace(/\/[^/]+$/, ''), { recursive: true });
            writeFileSync(this.fp + '.tmp', JSON.stringify({ plan_at: this.plan_at, done: [...this.done], failed: this.failed, ran: this.ran }));
            renameSync(this.fp + '.tmp', this.fp);
        } catch (err) {
            console.warn('[plan] could not save the plan progress:', err?.message || err);
        }
    }

    _sync(plan) {
        if (plan?.at !== this.plan_at) {
            this.plan_at = plan?.at ?? null;
            this.done = new Set(); this.failed = null; this.review = null; this.judging = null; this.ran = 0;
            this.seen_said = Math.max(this.seen_said, Date.parse(plan?.at) || 0);
            this._save();
        }
    }

    // The next step to run, or null: no plan, a step failed, all done, or this is the chat model's
    // turn (a friend spoke, or a step's words-only CHECK is to be judged).
    next(now = Date.now()) {
        const plan = this.agent.thinker?.currentPlan?.(now);
        this._sync(plan);
        if (!plan || this.failed || this.ran >= MAX_AUTO_STEPS) return null;
        // One turn for the chat model to judge; its reply's CHECK OK or CHECK FAILED says (verdict).
        if (this.review != null) { this.judging = this.review; this.review = null; return null; }
        if (this.judging != null) return null; // no verdict yet: the chat model's turn again
        const said = this.agent.last_player_message?.time || 0;
        if (said > this.seen_said) { this.seen_said = said; return null; } // a friend's newer words: one turn to read them
        return autoSteps(plan.text).find(s => !this.done.has(s.n)) || null;
    }

    // After a reply of the chat model in a goal turn: would the autopilot run a step now? The goal
    // turn then ends, so the plan goes on (Agent.handleMessage). Live on 19 Dec from 10:24:48, once
    // the chat model had a turn it kept going reply after reply (a goal turn runs until a reply has
    // no command) and the autopilot never got the plan back. A friend's newer words don't count here:
    // their own reply answers them, and next() still gives the chat model a turn for them.
    ready(findBlock = null, now = Date.now()) {
        const plan = this.agent.thinker?.currentPlan?.(now);
        if (!plan) return false;
        const steps = autoSteps(plan.text);
        if (plan.at !== this.plan_at) return steps.length > 0; // a new plan (!think): the autopilot starts it
        if (this.ran >= MAX_AUTO_STEPS || this.review != null || this.judging != null) return false;
        if (this.failed) this.recheckFailed(findBlock);
        if (this.failed) return false;
        return steps.some(s => !this.done.has(s.n));
    }

    // The chat model's word on a step whose CHECK is in words: its reply starts with CHECK OK or
    // CHECK FAILED, read here and taken out of the reply before it goes to chat. Live on 19 Dec at
    // 11:19:22, after the step that opened a chest, the reply said "No template in this one either",
    // and the autopilot went on to the step that took the template. A goal turn's reply with no word
    // on it counts as not passed. A step stopped that way goes on after CHECK OK in a later reply.
    // Returns the reply without the verdict.
    // The reply without its CHECK OK or CHECK FAILED, for a reply that is not a goal turn's: the
    // words never go to chat (live on 19 Dec at 11:46:47 "CHECK FAILED: the cave route..." did).
    stripVerdict(text) {
        const t = String(text ?? '');
        const m = /^\s*CHECK\s+(OK|PASSED|FAILED|NOT\s+OK)\b[\s:.,!-]*/i.exec(t)
            || /(?<=^|[\s.!?:;,])CHECK\s+(OK|PASSED|FAILED|NOT\s+OK)\b[:.,!-]*\s*/.exec(t);
        return m ? (t.slice(0, m.index) + t.slice(m.index + m[0].length)).replace(/\s{2,}/g, ' ').trim() : t;
    }

    verdict(text) {
        const t = String(text ?? '');
        // First in the reply, or anywhere in it as words of their own (live on 19 Dec at 11:45:37
        // "...just stone, dripstone and deepslate. CHECK OK. Next is plan step 3..." went to chat).
        const m = /^\s*CHECK\s+(OK|PASSED|FAILED|NOT\s+OK)\b[\s:.,!-]*/i.exec(t)
            || /(?<=^|[\s.!?:;,])CHECK\s+(OK|PASSED|FAILED|NOT\s+OK)\b[:.,!-]*\s*/.exec(t);
        const rest = m ? (t.slice(0, m.index) + t.slice(m.index + m[0].length)).replace(/\s{2,}/g, ' ').trim() : t;
        const good = m ? /^(ok|passed)$/i.test(m[1]) : null;
        const n = this.judging;
        if (n == null) {
            if (good && this.failed?.kind === 'words') {
                console.log(`[plan] step ${this.failed.n}: CHECK OK from the chat model; the autopilot goes on`);
                this.done.add(this.failed.n);
                this.failed = null;
                this._save();
            }
            return rest;
        }
        this.judging = null;
        if (good) {
            console.log(`[plan] step ${n}: CHECK OK from the chat model; the autopilot goes on`);
        } else {
            this.done.delete(n);
            this.failed = { n, why: good === false ? 'you judged its CHECK (in words) as failed' : 'its CHECK is in words and your reply did not say CHECK OK', kind: 'words', pre_ok: false, next_ok: this._nextHolds(n) };
            console.log(`[plan] step ${n}: ${good === false ? 'CHECK FAILED' : 'no CHECK OK'} from the chat model; the autopilot stops there`);
        }
        this._save();
        return rest;
    }

    // For the prompt: what the autopilot did with the plan.
    statusText() {
        if (!this.plan_at || (!this.done.size && !this.failed)) return '';
        let out = `PLAN PROGRESS: steps the autopilot has done: ${[...this.done].join(', ') || 'none'}.`;
        if (this.failed?.kind === 'death') out += ` It stopped at step ${this.failed.n}: ${this.failed.why}. Make a new plan with !think from where you are now; until then the autopilot runs nothing.`;
        else if (this.failed?.kind === 'words') out += ` Step ${this.failed.n} stopped: ${this.failed.why}. Fix it or !think again; if it did work, start a reply with CHECK OK and the autopilot goes on.`;
        else if (this.failed) out += ` Step ${this.failed.n} stopped: ${this.failed.why}. Fix it or !think again; the autopilot runs the next steps again once that step's check passes or you make a new plan.`;
        else if (this.judging != null) out += ` Step ${this.judging} ran and its CHECK is in words: start your reply with CHECK OK or CHECK FAILED.`;
        else out += ' After your turn the autopilot goes on with the next step, unless you change the goal, make a new plan with !think, or !stop.';
        return out + '\n';
    }

    // Runs the next step: true when it ran (pass or fail), false when there was none to run.
    async runNext(checkInterrupt = () => false, findBlock = null) {
        const ran = await this._runNext(checkInterrupt, findBlock);
        if (ran) this._save();
        return ran;
    }

    async _runNext(checkInterrupt, findBlock) {
        let step = this.next();
        if (!step) return false;
        const a = this.agent;
        // A step whose checks the world already shows (and nothing in words) is done already: skipped,
        // with no command run. Live on 19 Dec at 10:24 after a restart the plan began again at step 1
        // and re-ran steps already done; a new plan can also start with something already true.
        while (step && step.checks.length && !step.words && step.checks.every(c => readCheck(a.bot, c, findBlock).ok)) {
            this.done.add(step.n);
            console.log(`[plan] step ${step.n} already holds its CHECK (${step.raw_check}); skipped`);
            a.history.add('system', `AUTOPILOT: step ${step.n} skipped: its CHECK already holds (${step.raw_check}).`);
            step = this.next();
        }
        if (!step) return true;
        const chain = commandChain(step.do);
        this.ran++;
        if (this.agent.pace) this.agent.pace.auto_steps++;
        console.log(`[plan] autopilot step ${step.n}: ${step.do}${step.raw_check ? ` | CHECK: ${step.raw_check}` : ''}`);
        a.history.add('system', `AUTOPILOT: running step ${step.n} of your plan: ${step.do}`);
        // Said in chat, the way a player says what they're doing next.
        const what = String(step.text || '').replace(/\s+/g, ' ').replace(/[.:;,\s]+$/, '').trim();
        if (what) try { a.openChat?.(what.length > 90 ? what.slice(0, 89) + '…' : what); } catch { /* chat is best effort */ }
        // Checks already true before the step say nothing about what it did (live on 19 Dec a step's
        // has("netherrack", 60) held before its discards ran, and a stopped step counted as done).
        const pre_ok = step.checks.length > 0 && step.checks.every(c => readCheck(a.bot, c, findBlock).ok);
        a.last_chain_stopped = false;
        await a.runChainRest(chain, checkInterrupt, true, { auto: true });
        if (this.failed?.kind === 'death') return true; // a death during the step: noteDeath said why
        if (checkInterrupt()) {
            // Cut off by self_preservation (fire, lava, a fall, drowning): not run again by itself.
            // Live on 19 Dec at 11:29:29 the walk it stopped was run again 1.5 s later, and that walk
            // and the next left him on a shelf beside lava.
            if (/self_preservation/.test(String(a.self_prompter?.stop_why || ''))) {
                this.failed = { n: step.n, why: 'the self_preservation mode cut it off partway: something dangerous (fire, lava, water or a fall) happened on the way', kind: 'cut', pre_ok, next_ok: this._nextHolds(step.n, findBlock) };
                a.history.add('system', `AUTOPILOT stopped at step ${step.n}: the self_preservation mode cut it off, so something dangerous happened on the way. Look at where you are before you go on.`);
                console.log(`[plan] step ${step.n} cut off by self_preservation: the autopilot stops there`);
            }
            return true;
        }
        if (a.last_chain_stopped) {
            // A note that held a command (a friend's standing order, say) is no failure: say which.
            const held = a.last_chain_held;
            const why = held ? `a note held ${held} before it ran (see the note above)` : 'its commands did not all work (see the results above)';
            this.failed = { n: step.n, why, kind: 'chain', pre_ok, next_ok: this._nextHolds(step.n, findBlock) };
            a.history.add('system', held ? `AUTOPILOT stopped at step ${step.n}: a note held ${held} before it ran. Read the note above and decide what to do.`
                : `AUTOPILOT stopped at step ${step.n}: its commands did not all work. Read the results above and decide what to do.`);
            console.log(`[plan] step ${step.n} stopped: ${held ? `a note held ${held}` : 'a command failed'}`);
            return true;
        }
        const reads = step.checks.map(c => readCheck(a.bot, c, findBlock));
        const bad = reads.filter(r => !r.ok);
        if (bad.length) {
            this.failed = { n: step.n, why: `CHECK failed: ${bad.map(r => r.said).join('; ')}`, kind: 'check', pre_ok, next_ok: this._nextHolds(step.n, findBlock) };
            a.history.add('system', `AUTOPILOT: step ${step.n} ran, but its CHECK failed (read from the world): ${bad.map(r => r.said).join('; ')}. Decide what to do.`);
            console.log(`[plan] step ${step.n} check failed: ${bad.map(r => r.said).join('; ')}`);
            return true;
        }
        this.done.add(step.n);
        if (step.words) {
            // A CHECK (or part of one) in words: the chat model judges it from the results, in its next turn.
            this.review = step.n;
            const read = reads.length ? ` The part the world shows passed: ${reads.map(r => r.said).join('; ')}.` : '';
            a.history.add('system', `AUTOPILOT: step ${step.n} ran.${read} Its CHECK is in words ("${step.raw_check.slice(0, 160)}"): judge from the results above whether it worked, and start your reply with CHECK OK or CHECK FAILED (those words are not sent to chat). After CHECK OK the autopilot goes on with the next step; after CHECK FAILED it stops until you fix it, !think again, or say CHECK OK.`);
            console.log(`[plan] step ${step.n} ran; its check is in words, so the chat model judges it`);
            return true;
        }
        const said = reads.length ? `CHECK passed (read from the world): ${reads.map(r => r.said).join('; ')}` : 'it had no CHECK, so it is unchecked';
        a.history.add('system', `AUTOPILOT: step ${step.n} done, ${said}.`);
        console.log(`[plan] step ${step.n} done: ${said}`);
        return true;
    }

    // He died: the plan's next steps were for where he was and what he carried, so the autopilot
    // stops until a new plan (!think); the chat model decides what now. Live on 19 Dec at 10:46:50,
    // after a death in the nether and the respawn at home, the autopilot ran the plan's nether trip
    // again from the overworld (a code run and its check, for nothing).
    noteDeath(now = Date.now()) {
        const plan = this.agent.thinker?.currentPlan?.(now);
        if (!plan) return;
        this._sync(plan);
        const step = autoSteps(plan.text).find(s => !this.done.has(s.n));
        if (!step) return;
        this.failed = { n: step.n, why: 'you died, and the plan was made for where you were before', kind: 'death', pre_ok: true };
        this.review = null;
        this._save();
        console.log(`[plan] he died: the autopilot stops at step ${step.n} until a new plan`);
    }

    // The first step after n that the world can show done: steps with no readable check (a CHECK
    // all in words, or none) are passed over, since nothing shows whether the chat model did them.
    // Live on 19 Dec from 11:11:41 step 1 stayed stopped while he walked to step 3's spot himself:
    // step 2's CHECK was in words, so only step 2 was looked at and the autopilot never went on.
    _nextReadable(steps, n) {
        return steps.find(x => x.n > n && !this.done.has(x.n) && x.checks.length) || null;
    }

    // Whether that step (see _nextReadable) already holds its check (readable, nothing in words).
    _nextHolds(n, findBlock = null) {
        try {
            const plan = this.agent.thinker?.currentPlan?.();
            const s = plan && this._nextReadable(autoSteps(plan.text), n);
            return !!(s && !s.words && s.checks.every(c => readCheck(this.agent.bot, c, findBlock).ok));
        } catch { return false; }
    }

    // The chat model fixed what stopped the autopilot: once that step's check passes, go on.
    recheckFailed(findBlock = null) {
        if (!this.failed) return;
        if (this.failed.kind === 'death') return; // only a new plan goes on after a death
        const plan = this.agent.thinker?.currentPlan?.();
        const steps = plan ? autoSteps(plan.text) : [];
        const holds = (s) => s && s.checks.length && !s.words && s.checks.every(c => readCheck(this.agent.bot, c, findBlock).ok);
        const step = steps.find(s => s.n === this.failed.n);
        // After a stopped chain, checks that already held before the step can't show the rest got done.
        if (step && !(this.failed.kind === 'chain' && this.failed.pre_ok) && holds(step)) {
            console.log(`[plan] step ${step.n} now passes its check; the autopilot goes on`);
            this.done.add(step.n);
            this.failed = null;
            this._save();
            return;
        }
        // The chat model has done the next step itself (its check, read from the world, holds now): the
        // plan has moved past the stopped one, so the autopilot goes on from there. Live on 19 Dec from
        // 10:47:38 step 1 (free 8 slots) stayed stopped while he got the obsidian of step 2 and walked
        // the trip of step 3 by himself, one chat reply per leg, and the autopilot ran nothing.
        // Only a check that did not hold when the step stopped shows that something was done since.
        const after = this._nextReadable(steps, this.failed.n);
        if (after && !this.failed.next_ok && holds(after)) {
            console.log(`[plan] step ${after.n} already holds its CHECK (${after.raw_check}), so the plan has moved past stopped step ${this.failed.n}; the autopilot goes on`);
            this.agent.history?.add?.('system', `AUTOPILOT: step ${after.n}'s CHECK holds now (${after.raw_check}), so your plan has moved past step ${this.failed.n}; the autopilot goes on with the next steps.`);
            for (const s of steps) if (s.n <= after.n) this.done.add(s.n);
            this.failed = null;
            this._save();
        }
    }
}
