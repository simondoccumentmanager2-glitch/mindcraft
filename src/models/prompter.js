import { readFileSync, mkdirSync, writeFileSync} from 'fs';
import { Examples } from '../utils/examples.js';
import { getCommandDocs } from '../agent/commands/index.js';
import { SkillLibrary } from "../agent/library/skill_library.js";
import { stringifyTurns } from '../utils/text.js';
import { getCommand } from '../agent/commands/index.js';
import settings from '../agent/settings.js';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { selectAPI, createModel } from './_model_map.js';
import { CACHE_SPLIT } from './cache_split.js';
import { isNoReply } from '../agent/chat_safety.js';
import { MEMORY_CHARS, memoryRoomText, newerLinesText } from '../agent/history.js';
import { openedNearText } from '../agent/library/containers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// How often the sizes of the chat prompt's per-turn parts are logged (_logTurnSizes): the 1st request, the 51st, ...
const TURN_SIZES_EVERY = 50;
// How long a reply to a player waits for the player's next line (see promptConvo).
export const SETTLE_MS = 1200;
// How long a reply dropped for a newer message is shown to him in the next replies (see turnNotes).
export const DROPPED_REPLY_MS = 2 * 60 * 1000;
// How long a goal he replaced is shown to him after the change (see turnNotes).
export const GOAL_REPLACED_MS = 5 * 60 * 1000;
// How long a friend's words said after his goal or plan was set are shown to him with them (see turnNotes).
export const FRIEND_SAID_MS = 10 * 60 * 1000;
// How long after a friend's last message, which he answered, a turn that isn't a reply says so (see turnNotes).
export const ANSWERED_MS = 30 * 60 * 1000;
// A player's question about what he did ("did you kill the cows?") gets his own log of this long (see turnNotes).
export const OWN_LOG_MS = 30 * 60 * 1000;
// The cached middle of the chat prompt (claude.js _layout: memory, standing orders, plan, saved skills
// and areas, steady lessons and examples) is written to the cache again, with the whole conversation
// after it, whenever any of it changes. A memory save changes it anyway. Live on 1 Dec from 13:48 to
// 14:06 there were 33 such writes ($0.02-0.03 each, against $0.008 for a turn) and only 18 were
// memory saves: the rest came from a new lesson (13:58:14, 6 s before a save), a protected area
// (five) or a plan. So a new protected area, skill or lesson waits for the next memory save, or at
// most SLOW_HOLD_MS, and the lines it changed are shown with the turn's own notes meanwhile (a new
// lesson is in his conversation already). The memory, his standing orders and a new plan go in at once.
// 12 minutes, not 5: the chat cache is kept warm while no chat request comes (claude.js keep_warm), so
// it no longer runs out by itself between memory saves.
export const SLOW_HOLD_MS = 12 * 60 * 1000;
// Free inventory slots at or under which a running goal is told to make room first (turnNotes).
export const ROOM_LOW = 1;
// After this long without a chat request the 5-minute cache has run out: nothing is saved by holding.
export const CACHE_GONE_MS = 4.5 * 60 * 1000;

// The lines of a changed part that the held one doesn't have, for the turn's notes.
export function newerLines(held, live) {
    const had = new Set(String(held || '').split('\n').map(l => l.trim()).filter(Boolean));
    const lines = String(live || '').split('\n').map(l => l.trim()).filter(l => l && !had.has(l));
    return lines.length ? 'Changed since the saved part above was written (these lines count over it): ' + lines.join('\n') : '';
}
const PAST_QUESTION = /\b(did|didn'?t|have|haven'?t|had|were|was|wasn'?t)\s+(you|u|ya)\b/i;
const clock = (t) => new Date(t).toISOString().slice(11, 16);
const quote = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '...' : t; };

// For a new memory far over its limit (promptMemShortening); a profile's "shortening_memory" replaces it.
// The summary adds the newest facts at the end, which a cut used to drop. It may drop the facts that
// matter least: live on 30 Nov, told to keep every fact, it cut 1-4% (1564 to 1555 characters, 1658
// to 1644) and the memory stayed over.
export const SHORTENING_MEMORY = "You are a minecraft bot named $NAME. Your memory below is $LENGTH characters, over its limit of $LIMIT. "
    + "Rewrite it at least $CUT characters ($PERCENT%) shorter, so it is under $TARGET characters. What to keep, most important first: "
    + "what your friends want from you and how they want you to act; places and what is built where (with coordinates); the newest "
    + "facts, which are usually at the end. Merge facts that overlap, use short forms and the fewest words, and drop what the memory "
    + "itself shows is no longer true, then the facts that matter least, until it fits. Respond only with the new memory text.\n"
    + "Memory: '$LONG_MEMORY'";

// For a new memory far over its limit, split into its facts (History.fitMemory); a profile's
// "dropping_memory_facts" replaces it. The AI picks facts to drop by number and the code drops them,
// instead of the AI rewriting the memory shorter: live on 30 Nov from 19:11 to 19:18 every save took
// such a rewrite, told to cut 17-30%, and it cut 3-11% (1444 to 1406 characters, 1498 to 1444) for
// about 0.85 cents each, a tenth of all the spend. Picking from a numbered list it does well, the
// answer is a few tokens, and what it picks comes out exactly.
export const DROPPING_MEMORY_FACTS = "You are a minecraft bot named $NAME. Your memory is $LENGTH characters, over its limit of $LIMIT. "
    + "Below are its facts, numbered, each with its length in characters. Choose facts to delete that add up to at least $CUT characters. "
    + "Delete first what the memory itself shows is no longer true and what another fact already says, history that is over and changes nothing now "
    + "(an order that was cancelled or carried out, a complaint or question you already answered, a one-off event), and facts marked \"one of your standing orders already keeps this\" "
    + "(only those: you don't see the orders, so a wish that looks like one may be kept nowhere else), then the facts that matter least. "
    + "Keep, most important first: what your friends want from you and how they want you to act, however long ago they said it; dangers to stay away from "
    + "(lava, water pockets, flooded pits, drops); what you already tried, searched or opened and what came of it (a search that found nothing, a chest "
    + "already emptied, a command that does not work on someone), so you don't do it again; places and what is built where; "
    + "the newest facts, which are usually the last ones. Facts marked \"so it stays\" are kept whatever you answer: choose among the others. "
    + "A deleted fact is not lost: it stays in your saved log, where !recall finds it. "
    + "Name a few more than enough: they are deleted in your order, only as many as needed. "
    + "Respond only with the numbers of the facts to delete, the most deletable first, separated by commas, like: 12, 4, 20\n"
    + "Facts:\n$FACTS";

export class Prompter {
    constructor(agent, profile) {
        this.agent = agent;
        this.profile = profile;
        const defaults_dir = path.join(__dirname, '../../profiles/defaults');
        let default_profile = JSON.parse(readFileSync(path.join(defaults_dir, '_default.json'), 'utf8'));
        let base_fp = '';
        if (settings.base_profile.includes('survival')) {
            base_fp = path.join(defaults_dir, 'survival.json');
        } else if (settings.base_profile.includes('assistant')) {
            base_fp = path.join(defaults_dir, 'assistant.json');
        } else if (settings.base_profile.includes('creative')) {
            base_fp = path.join(defaults_dir, 'creative.json');
        } else if (settings.base_profile.includes('god_mode')) {
            base_fp = path.join(defaults_dir, 'god_mode.json');
        }
        let base_profile = JSON.parse(readFileSync(base_fp, 'utf8'));

        // first use defaults to fill in missing values in the base profile
        for (let key in default_profile) {
            if (base_profile[key] === undefined)
                base_profile[key] = default_profile[key];
        }
        // then use base profile to fill in missing values in the individual profile
        for (let key in base_profile) {
            if (this.profile[key] === undefined)
                this.profile[key] = base_profile[key];
        }
        // base overrides default, individual overrides base

        this.convo_examples = null;
        this.coding_examples = null;
        
        let name = this.profile.name;
        this.cooldown = this.profile.cooldown ? this.profile.cooldown : 0;
        this.last_prompt_time = 0;
        this.awaiting_coding = false;

        // for backwards compatibility, move max_tokens to params
        let max_tokens = null;
        if (this.profile.max_tokens)
            max_tokens = this.profile.max_tokens;

        let chat_model_profile = selectAPI(this.profile.model);
        this.chat_model = createModel(chat_model_profile);

        if (this.profile.code_model) {
            let code_model_profile = selectAPI(this.profile.code_model);
            this.code_model = createModel(code_model_profile);
        }
        else {
            this.code_model = this.chat_model;
        }

        if (this.profile.vision_model) {
            let vision_model_profile = selectAPI(this.profile.vision_model);
            this.vision_model = createModel(vision_model_profile);
        }
        else {
            this.vision_model = this.chat_model;
        }

        
        let embedding_model_profile = null;
        if (this.profile.embedding) {
            try {
                embedding_model_profile = selectAPI(this.profile.embedding);
            } catch (e) {
                embedding_model_profile = null;
            }
        }
        if (embedding_model_profile) {
            this.embedding_model = createModel(embedding_model_profile);
        }
        else {
            this.embedding_model = createModel({api: chat_model_profile.api});
        }

        this.skill_libary = new SkillLibrary(agent, this.embedding_model);
        mkdirSync(`./bots/${name}`, { recursive: true });
        writeFileSync(`./bots/${name}/last_profile.json`, JSON.stringify(this.profile, null, 4), (err) => {
            if (err) {
                throw new Error('Failed to save profile:', err);
            }
            console.log("Copy profile saved.");
        });
    }

    getName() {
        return this.profile.name;
    }

    getInitModes() {
        return this.profile.modes;
    }

    async initExamples() {
        try {
            this.convo_examples = new Examples(this.embedding_model, settings.num_examples);
            this.coding_examples = new Examples(this.embedding_model, settings.num_examples);
            
            // Wait for both examples to load before proceeding
            await Promise.all([
                this.convo_examples.load(this.profile.conversation_examples),
                this.coding_examples.load(this.profile.coding_examples),
                this.skill_libary.initSkillLibrary()
            ]).catch(error => {
                // Preserve error details
                console.error('Failed to initialize examples. Error details:', error);
                console.error('Stack trace:', error.stack);
                throw error;
            });

            console.log('Examples initialized.');
        } catch (error) {
            console.error('Failed to initialize examples:', error);
            console.error('Stack trace:', error.stack);
            throw error; // Re-throw with preserved details
        }
    }

    // The parts of the chat prompt's cached middle, as they are now ($MEMORY, $STANDING_ORDERS, $PLAN,
    // $SKILLS_AND_AREAS, $STEADY_LESSONS, $STEADY_EXAMPLES).
    async slowParts(messages, examples) {
        const steady = await this.steadyPicks(messages, examples);
        return {
            memory: this.agent.history?.memory || '',
            orders: this.agent.orders ? this.agent.orders.promptText() : '',
            plan: this.agent.thinker ? this.agent.thinker.promptText(Date.now(), { pointer: true }) : '',
            known: this.agent.learning ? this.agent.learning.knownPromptText() : '',
            lessons: steady.lessons,
            examples: steady.examples,
        };
    }

    // The cached middle to send (SLOW_HOLD_MS), and a note with what changed in it since, for the
    // turn's notes. It is sent as it is now when the memory, the standing orders or the plan changed,
    // when the cache has run out, or when a change has waited SLOW_HOLD_MS.
    async heldSlowParts(messages, examples, now = Date.now()) {
        if (!this._held_loaded) { this._held_loaded = true; this.loadHeld(now); }
        const live = await this.slowParts(messages, examples);
        const h = this.slow_held;
        // The cache is read by keep-warm pings too (claude.js), so it has run out only that long after
        // the last request or ping: live on 19 Dec at 13:11:23, after a 6-minute walk with a ping at
        // 13:09:40, the held part was sent fresh and the whole conversation was written again ($0.054).
        const touched = Math.max(h?.last_used || 0, Number(this.chat_model?.cache_touched_at) || 0);
        // The plan part is held too: the plan itself is in the conversation (think.js PLAN_POINTER), and
        // what changes here is the game facts for the goal's names, which come and go as the goal loop
        // stops and starts. Live on 19 Dec at 13:22:40 the goal's first turn after a restart sent the
        // middle fresh for them and wrote 19k ($0.054).
        const fresh = !h || live.memory !== h.parts.memory || live.orders !== h.parts.orders
            || now - touched > CACHE_GONE_MS || (h.pending_since && now - h.pending_since >= SLOW_HOLD_MS);
        if (fresh) {
            if (h?.pending_since)
                console.log(`[prompt] the cached part of his prompt took in the changes it held for ${Math.round((now - h.pending_since) / 1000)} s`
                    + (live.memory !== h.parts.memory ? ', with the memory save' : ''));
            this.slow_held = { parts: live, last_used: now, pending_since: 0 };
            return { parts: live, note: '' };
        }
        h.last_used = now;
        const changed = ['known', 'lessons', 'examples', 'plan'].filter(k => live[k] !== h.parts[k]);
        if (changed.length && !h.pending_since) {
            h.pending_since = now;
            console.log(`[prompt] holding a change to the cached part of his prompt (${changed.join(', ')}) until the next memory save, at most ${SLOW_HOLD_MS / 60000} min`);
        }
        const shown = (p) => `${p.known}\n${p.plan}`;
        return { parts: h.parts, note: shown(live) !== shown(h.parts) ? newerLines(shown(h.parts), shown(live)) : '' };
    }

    // The held middle outlives a restart (a deploy restarts him in about 20 s), so the first reply
    // after it reads the cache written before it. Live on 19 Dec at 13:18:54 the first reply after a
    // restart wrote 17.3k ($0.049) of a middle and conversation the cache still had.
    _heldPath() {
        const name = this.profile?.name;
        return name ? `./bots/${name}/held_prompt.json` : null;
    }

    saveHeld() {
        const h = this.slow_held, fp = this._heldPath();
        if (!h?.parts || !fp) return;
        try {
            const touched = Math.max(h.last_used || 0, Number(this.chat_model?.cache_touched_at) || 0);
            mkdirSync(path.dirname(fp), { recursive: true });
            writeFileSync(fp, JSON.stringify({ parts: h.parts, touched, pending_since: h.pending_since || 0 }));
        } catch (err) {
            console.warn('[prompt] could not save the cached part of his prompt:', err?.message || err);
        }
    }

    loadHeld(now = Date.now()) {
        const fp = this._heldPath();
        if (!fp || this.slow_held) return false;
        try {
            const saved = JSON.parse(readFileSync(fp, 'utf8'));
            const touched = Number(saved?.touched) || 0;
            if (!saved?.parts || !(now - touched <= CACHE_GONE_MS)) return false;
            this.slow_held = { parts: saved.parts, last_used: touched, pending_since: Number(saved.pending_since) || 0 };
            if (this.chat_model) this.chat_model.cache_touched_at = Math.max(Number(this.chat_model.cache_touched_at) || 0, touched);
            console.log(`[prompt] kept the cached part of his prompt from before the restart (last used ${Math.round((now - touched) / 1000)} s ago)`);
            return true;
        } catch {
            return false;
        }
    }

    // Examples and lessons picked for the recent talk, kept until the memory, the goal or the lessons
    // change. They sit in the cached part of the chat prompt, which changes when the memory is saved
    // anyway (old turns leave the conversation then), so everything after them stays cached. Picked
    // every turn, they were about 500 tokens a reply at full price after the conversation.
    async steadyPicks(messages, examples) {
        const sp = this.agent.self_prompter;
        const goal = sp && !sp.isStopped() ? sp.prompt : '';
        const L = this.agent.learning;
        const key = [this.agent.history?.memory || '', goal, L ? L.lessons.map(l => l.text).join('\n') : ''].join('\u0000');
        if (!this._steady || this._steady.key !== key || this._steady.from !== examples) {
            const recent = (messages || []).slice(-3).map(m => m.content).join(' ');
            this._steady = {
                key, from: examples,
                examples: examples ? await examples.createExampleMessage(messages) : '',
                lessons: L ? L.lessonsPromptText(recent) : '',
            };
        }
        return this._steady;
    }

    // Notes about this moment, for the end of the chat prompt: that part is sent after the cached
    // conversation, so they cost no cache. (Added to the conversation itself, a note on most replies
    // would move the cache mark onto text the next reply doesn't have, and the conversation would be
    // written again every time.)
    turnNotes(messages, now = Date.now()) {
        const notes = [];
        // A player's message can be answered while his last command still runs. Seen live on 30 Nov:
        // at 14:17:13 he said the !discard had worked before its result came back, and at 14:49:55 he
        // sent the running !discard again in his answer to praise.
        const acts = this.agent.actions;
        const label = acts?.executing ? String(acts.currentActionLabel || '') : '';
        if (label.startsWith('action:')) {
            const cmd = acts.currentCommand?.label === label && acts.currentCommand.text ? acts.currentCommand.text : '!' + label.slice(7);
            // A !newAction is first written, which can take a minute over several tries, and only
            // then run. At 16:40:33 on 30 Nov he told the player "The pillar script is still
            // running" while its third try was still being written and nothing moved.
            const code = label === 'action:newAction' ? this.agent.coder?.status : null;
            const secs = code ? Math.max(1, Math.round((now - code.since) / 1000)) : 0;
            if (code?.phase === 'writing')
                notes.push(`Your command ${cmd} is still at the code-writing stage: try ${code.attempt} of ${code.of} is being written (${secs} s so far)`
                    + (code.attempt > 1 ? ', after earlier tries that did not finish the job' : '')
                    + ". No code is running yet, so nothing is happening in the world. Don't say it is running or how it went, and don't send it again.");
            else if (code?.phase === 'running')
                notes.push(`Your command ${cmd} is running: try ${code.attempt}'s code has run for ${secs} s and its result is not back yet. Don't say how it went, and don't send it again.`);
            else
                notes.push(`Your command ${cmd} is still running and its result is not back yet: don't say how it went, and don't send it again.`);
        }
        // A reply thrown away because a newer message came in while it was being written was never
        // shown to him as unsent. At 16:41:15 on 30 Nov the reply that saved the code that had just
        // worked (!saveSkill) was dropped when the player wrote "FINALLY", and nothing was saved.
        const dropped = this.dropped_reply;
        if (dropped && now - dropped.time < DROPPED_REPLY_MS) {
            const t = dropped.text.length > 500 ? dropped.text.slice(0, 200) + ' ... ' + dropped.text.slice(-300) : dropped.text;
            notes.push(`Your last reply was not sent, because a new message came in while you were writing it: "${t}". None of it was said or run. `
                + 'Answer the newest message, and redo anything from that reply that still makes sense.');
        }
        // A goal he replaced with a different one (SelfPrompter.noteReplaced). At 18:15 on 30 Nov he
        // set his own plan as the goal over the one he was given at 17:58: "15 bookshelves" and "keep
        // working until it's done" were gone, and by 18:21 he had used the table's weakest options.
        const sp = this.agent.self_prompter;
        const rep = sp?.replaced;
        if (rep && now - rep.at < GOAL_REPLACED_MS && !sp.isStopped() && String(sp.prompt || '').trim() !== String(rep.old).trim()) {
            const old = rep.old.length > 700 ? rep.old.slice(0, 700) + '...' : rep.old;
            notes.push(`You replaced your goal ${Math.max(1, Math.round((now - rep.at) / 60000))} min ago. The goal before it said: "${old}". `
                + 'If a friend gave you that goal, check that your new one still holds everything they asked for.');
        }
        // A goal worked on with a full inventory loses what it picks up (live on 1 Dec, 0 free slots
        // from about 13:56: a door, a crafting table and iron were lost or not picked up, and at 14:31
        // he set off for the nether that way). Shown while a goal runs and the inventory is full.
        const free = typeof this.agent.bot?.inventory?.emptySlotCount === 'function' ? this.agent.bot.inventory.emptySlotCount() : null;
        if (sp && !sp.isStopped() && free !== null && free <= ROOM_LOW)
            notes.push(`Your inventory has ${free === 0 ? 'no free slots' : `only ${free} free slot${free === 1 ? '' : 's'}`}: anything your goal picks up now is lost or left on the ground. `
                + 'If your next steps pick things up, make room first: store what you don\'t need in a chest, or !discard junk away from where you work.');
        // What the plan autopilot has done (plan_runner.js). In the turn notes, not with the plan in
        // the cached middle: there each step it ran changed the cached part, and the next reply wrote
        // the whole middle to the cache again (8k-21k tokens, live on 19 Dec).
        const progress = sp && !sp.isStopped() ? this.agent.plan_runner?.statusText?.() : '';
        // Which plan in the conversation is his now (the cached middle only says where plans are: think.js PLAN_POINTER).
        const which = this.agent.thinker?.planNote?.(now) || '';
        if (which || progress) notes.push([which, progress.trim()].filter(Boolean).join(' '));
        // The chests he opened near here, from his own record (containers.js): memory trims dropped them.
        const chests = this.agent.bot ? openedNearText(this.agent.bot, 64, 5, now) : '';
        if (chests) notes.push(chests);
        // What friends praised while a goal runs is done: not to be redone (SelfPrompter.noteDone).
        const done = sp && !sp.isStopped() ? sp.doneText?.(now) : '';
        if (done) notes.push(done);
        // The friends' own words for the goal, once his own rewrite of it came later (SelfPrompter.originText).
        const origin = sp && !sp.isStopped() ? sp.originText?.() : '';
        if (origin) notes.push(origin);
        // What a friend said after his goal was set or his plan made wins over them. Live on 30 Nov at
        // 19:56:36 Simon said "remember. dont kill them. you're making a cow pen", but the goal still
        // said "kill cows (-657,64,-700) for leather" on every goal reminder and the 19:54 plan said
        // "!attack("cow") and repeat", and around 20:17 he killed a cow. Praise changes nothing.
        const anchors = [];
        if (sp && !sp.isStopped() && String(sp.prompt || '').trim() && sp.set_at) anchors.push(['set your goal', sp.set_at]);
        const plan = this.agent.thinker?.currentPlan?.(now);
        const plan_at = plan ? Date.parse(plan.at) : NaN;
        if (plan_at > 0) anchors.push(['made your plan', plan_at]);
        if (anchors.length) {
            const since = Math.min(...anchors.map(([, at]) => at));
            const words = (this.agent.player_messages || []).filter(m => m.time > since && now - m.time < FRIEND_SAID_MS
                && !this.agent.learning?.isPraise?.(m.text));
            if (words.length) {
                const newest = words[words.length - 1].time;
                const before = anchors.filter(([, at]) => at < newest).map(([what, at]) => `${what} at ${clock(at)}`);
                const ago = (t) => now - t < 60000 ? 'just now' : `${Math.round((now - t) / 60000)} min ago`;
                const lines = words.slice(-2).map(m => `${m.from} said "${quote(m.text, 200)}" (${ago(m.time)})`);
                notes.push(`Since you ${before.join(' and ')}, ${lines.join(', and ')}. What a friend says now wins over your goal and plan: `
                    + 'if it changes what they want, change the goal with !goal (in their words) or !think again before you go on.');
            }
        }
        // A question about what he did is answered from his own log, not from what the conversation
        // still holds. Live on 30 Nov at 20:24:16 Simon asked "did you kill the cows here?" and he said
        // "Not yet", though at 20:17:40 he had ("Successfully killed cow.", +1 leather); the turns
        // with it had gone into a memory summary that kept nothing about it.
        const asked = messages?.[messages.length - 1];
        if (asked && asked.role === 'user' && PAST_QUESTION.test(String(asked.content || ''))) {
            const done = (this.agent.experience?.recent || []).filter(e => now - Date.parse(e.t) < OWN_LOG_MS);
            if (done.length) {
                const first = (out) => String(out || '').split('\n').map(l => l.trim()).find(l => l && !/^Action output/.test(l)) || '';
                const what = (e) => e.label === 'newAction' ? `!newAction("${quote(e.command, 70)}")` : quote(e.command || '!' + e.label, 90);
                const lines = done.slice(-20).map(e => `${String(e.t).slice(11, 16)} ${what(e)} -> `
                    + `${e.interrupted ? 'stopped' : e.ok ? 'ok' : 'FAILED'}${first(e.output) ? ': ' + quote(first(e.output), 110) : ''}`);
                notes.push(`A player is asking about what you did. Answer from your own log of the last ${Math.round(OWN_LOG_MS / 60000)} minutes`
                    + ` (UTC, oldest first), not from memory, and say so if it isn't in there:\n${lines.join('\n')}`);
            }
        }
        // Replies from the cheaper model for the rest of the day (the model's _noteModel), so he can
        // tell a friend who asks why he seems worse. At 20:37 on 30 Nov Simon had no way to know.
        const base_since = this.chat_model?.on_base_since;
        if (base_since) {
            const off = this.chat_model.upgrade_off_reason;
            notes.push(`Since ${clock(base_since)} UTC your replies come from a cheaper, weaker model, because `
                + (off ? 'the stronger one is off until a restart' : "today's share of the budget for the stronger one is used up; it is back tomorrow (UTC)")
                + '. Check each result before your next step. If a friend asks why you seem slower or worse, tell them this.');
        }
        // A friend's message he already answered is not answered again on a turn that isn't a reply.
        // Live on 1 Dec Simon wrote once, at 14:45:35, "why the fuck are you jumping up and down", and
        // Yosi said sorry then, and again at 14:49:27 and 14:52:58 ("Backcraft_ is asking about
        // jumping, so I'll own that quickly") with nothing new from him: the memory's "Backcraft_ was
        // annoyed by my jumping in place (stuck script); I said sorry." read as a fresh ask.
        const lp = this.agent.last_player_message;
        const tail = messages?.[messages.length - 1];
        if (tail?.role === 'system' && lp?.time && now - lp.time < ANSWERED_MS && (this.agent.recent_said || []).some(x => x.time > lp.time))
            notes.push(`No friend has written since ${lp.from} at ${clock(lp.time)} UTC ("${quote(lp.text, 80)}"), and you answered that: `
                + "don't answer it again, or your memory's notes about past chat; say only what is new.");
        // After a command's result or a goal reminder he restated what he had just told the player:
        // at 14:45:56 he asked "What's the harder goal?" twice in a row, and at 14:43:55-14:44:05
        // four lines said he was back at the cottage with the set.
        // Answering a player, his goal loop had often just said the same thing seconds before.
        const last = messages?.[messages.length - 1];
        const said = (this.agent.recent_said || []).filter(x => now - x.time < 90 * 1000);
        if (last && said.length) {
            const lines = said.map(x => `"${x.text.length > 200 ? x.text.slice(0, 200) + '...' : x.text}" (${Math.max(1, Math.round((now - x.time) / 1000))} s ago)`);
            // A goal reminder must be answered with a command (three without one end the goal).
            const goal_tick = last.role === 'system' && /^You are self-prompting/.test(String(last.content || ''));
            notes.push(`The player has already seen your last chat ${said.length === 1 ? 'line' : 'lines'}: ${lines.join(', ')}. ` +
                (last.role !== 'system' ? "Answer them without saying that again, unless they ask for it."
                    : goal_tick ? "Write chat text only if you have something new to tell them; otherwise give just your next command."
                    : "Write chat text only if you have something new to tell them; otherwise give just your next command, or reply with just a tab."));
        }
        return notes.length ? '\n' + notes.join('\n') : '';
    }

    // Logs now and then how big each part of the chat prompt that changes every turn is. That part
    // comes after the cached conversation, so every request pays full price for it: live on 30 Nov
    // from 18:10 to 19:18 it was about 2,200 tokens a request, some 40% of all the spend.
    _logTurnSizes(sizes) {
        this.turn_prompts = (this.turn_prompts || 0) + 1;
        if (this.turn_prompts % TURN_SIZES_EVERY !== 1) return;
        const total = Object.values(sizes).reduce((a, b) => a + b, 0);
        console.log(`[prompt] the part that changes every turn is ${total} characters: `
            + Object.entries(sizes).map(([k, v]) => `${k} ${v}`).join(', ') + ` (logged every ${TURN_SIZES_EVERY} requests)`);
    }

    // opts.hold: the chat prompt, whose cached middle is held between memory saves (heldSlowParts).
    async replaceStrings(prompt, messages, examples=null, to_summarize=[], last_goals=null, opts={}) {
        prompt = prompt.replaceAll('$NAME', this.agent.name);
        const sizes = {}; // the per-turn parts of a chat prompt, for _logTurnSizes
        let held = null;
        if (opts.hold && prompt.includes('$STEADY_LESSONS')) {
            try { held = await this.heldSlowParts(messages, examples); }
            catch (e) { console.warn('[prompt] could not hold the cached part:', e.message); }
        }
        if (prompt.includes('$TURN_NOTES')) {
            const notes = this.turnNotes(messages) + (held?.note ? '\n' + held.note : '');
            sizes['turn notes'] = notes.length;
            prompt = prompt.replaceAll('$TURN_NOTES', () => notes);
        }
        if (held) {
            // In one pass, through a function: a "$&" in any of them stays as it is, a placeholder in
            // one is not filled in, and $MEMORY is not taken where it starts $MEMORY_LIMIT or $MEMORY_ROOM.
            const p = held.parts;
            const parts = { STEADY_EXAMPLES: p.examples, STEADY_LESSONS: p.lessons, STANDING_ORDERS: p.orders,
                PLAN: p.plan, SKILLS_AND_AREAS: p.known, MEMORY: p.memory };
            prompt = prompt.replace(/\$(STEADY_EXAMPLES|STEADY_LESSONS|STANDING_ORDERS|PLAN|SKILLS_AND_AREAS|MEMORY)(?![A-Z_])/g, (_, name) => parts[name]);
        }
        if (prompt.includes('$STEADY_EXAMPLES') || prompt.includes('$STEADY_LESSONS')) {
            const steady = await this.steadyPicks(messages, examples);
            prompt = prompt.replaceAll('$STEADY_EXAMPLES', () => steady.examples).replaceAll('$STEADY_LESSONS', () => steady.lessons);
        }

        if (prompt.includes('$STATS')) {
            const parts = [await getCommand('!stats').perform(this.agent), await getCommand('!entities').perform(this.agent),
                await getCommand('!nearbyBlocks').perform(this.agent)].map(t => String(t ?? ''));
            [sizes.stats, sizes.entities, sizes.surroundings] = parts.map(t => t.length);
            const stats = parts.join('\n');
            prompt = prompt.replaceAll('$STATS', () => stats);
        }
        if (prompt.includes('$INVENTORY')) {
            const inventory = String(await getCommand('!inventory').perform(this.agent) ?? '');
            sizes.inventory = inventory.length;
            prompt = prompt.replaceAll('$INVENTORY', () => inventory);
        }
        if (prompt.includes('$ACTION')) {
            prompt = prompt.replaceAll('$ACTION', this.agent.actions.currentActionLabel);
        }
        if (prompt.includes('$COMMAND_DOCS'))
            prompt = prompt.replaceAll('$COMMAND_DOCS', getCommandDocs(this.agent));
        if (prompt.includes('$CODE_DOCS') || prompt.includes('$CODE_LEARNED')) {
            const code_task_content = messages.slice().reverse().find(msg =>
                msg.role !== 'system' && msg.content.includes('!newAction(')
            )?.content?.match(/!newAction\((.*?)\)/)?.[1] || '';
            const learned = this.agent.learning ? this.agent.learning.codingPromptText(code_task_content) : '';

            if (prompt.includes('$CODE_DOCS'))
                prompt = prompt.replaceAll(
                    '$CODE_DOCS',
                    await this.skill_libary.getRelevantSkillDocs(code_task_content, settings.relevant_docs_count) + learned
                );
            // The skills he saved and the lessons for this job, for a prompt that shows all the
            // docs in its cached start ($ALL_CODE_DOCS).
            prompt = prompt.replaceAll('$CODE_LEARNED', () => learned.trim()); // a function, so a $ in code stays as it is
        }
        if (prompt.includes('$ALL_CODE_DOCS'))
            prompt = prompt.replaceAll('$ALL_CODE_DOCS', () => this.skill_libary.getAllSkillDocsText());
        if (prompt.includes('$EXAMPLES') && examples !== null)
            prompt = prompt.replaceAll('$EXAMPLES', await examples.createExampleMessage(messages));
        if (prompt.includes('$LEARNED') || prompt.includes('$LESSONS_NOW')) {
            const recent = (messages || []).slice(-3).map(m => m.content).join(' ');
            const L = this.agent.learning;
            prompt = prompt.replaceAll('$LEARNED', () => L ? L.conversingPromptText(recent) : '');
            prompt = prompt.replaceAll('$LESSONS_NOW', () => L ? L.lessonsPromptText(recent) : ''); // changes every turn
        }
        if (prompt.includes('$PLAN')) // his plan from !think and the game data for what his goal names: changes only now and then
            prompt = prompt.replaceAll('$PLAN', () => this.agent.thinker ? this.agent.thinker.promptText() : '');
        if (prompt.includes('$SKILLS_AND_AREAS')) // changes only now and then
            prompt = prompt.replaceAll('$SKILLS_AND_AREAS', () => this.agent.learning ? this.agent.learning.knownPromptText() : '');
        // $MEMORY_LIMIT and $MEMORY_ROOM before $MEMORY, which starts them both. Text from the
        // players and the AI goes in through a function, so a "$&" or "$'" in it stays as it is.
        if (prompt.includes('$MEMORY_LIMIT'))
            prompt = prompt.replaceAll('$MEMORY_LIMIT', String(MEMORY_CHARS));
        if (prompt.includes('$MEMORY_ROOM'))
            prompt = prompt.replaceAll('$MEMORY_ROOM', () => memoryRoomText(this.agent.history.memory));
        if (prompt.includes('$OUTDATED_NOTES')) // notes that a tool fails which the new code has shown out of date (code_updates.js)
            prompt = prompt.replaceAll('$OUTDATED_NOTES', () => this.agent.updates?.memoryNote?.() || '');
        if (prompt.includes('$MEMORY'))
            prompt = prompt.replaceAll('$MEMORY', () => this.agent.history.memory);
        if (prompt.includes('$STANDING_ORDERS')) // a friend's lasting orders (standing_orders.js): change only when a friend gives one
            prompt = prompt.replaceAll('$STANDING_ORDERS', () => this.agent.orders ? this.agent.orders.promptText() : '');
        if (prompt.includes('$TO_SUMMARIZE'))
            prompt = prompt.replaceAll('$TO_SUMMARIZE', () => stringifyTurns(to_summarize));
        if (prompt.includes('$CONVO'))
            prompt = prompt.replaceAll('$CONVO', () => 'Recent conversation:\n' + stringifyTurns(messages));
        if (prompt.includes('$SELF_PROMPT')) {
            // if active or paused, show the current goal
            let self_prompt = !this.agent.self_prompter.isStopped() ? `YOUR CURRENT ASSIGNED GOAL: "${this.agent.self_prompter.prompt}"\n` : '';
            sizes.goal = self_prompt.length;
            prompt = prompt.replaceAll('$SELF_PROMPT', () => self_prompt);
        }
        if (prompt.includes('$LAST_GOALS')) {
            let goal_text = '';
            for (let goal in last_goals) {
                if (last_goals[goal])
                    goal_text += `You recently successfully completed the goal ${goal}.\n`
                else
                    goal_text += `You recently failed to complete the goal ${goal}.\n`
            }
            prompt = prompt.replaceAll('$LAST_GOALS', goal_text.trim());
        }
        if (prompt.includes('$BLUEPRINTS')) {
            if (this.agent.npc.constructions) {
                let blueprints = '';
                for (let blueprint in this.agent.npc.constructions) {
                    blueprints += blueprint + ', ';
                }
                prompt = prompt.replaceAll('$BLUEPRINTS', blueprints.slice(0, -2));
            }
        }

        // The prompt's parts between $CACHE_SPLITs change at different speeds (claude.js caches the
        // ones that don't change every turn); for any other model the splits are just removed.
        if (prompt.includes('$CACHE_SPLIT'))
            prompt = prompt.replaceAll('$CACHE_SPLIT', this.chat_model?.supportsCacheSplit ? CACHE_SPLIT : '');

        if (sizes.stats !== undefined) this._logTurnSizes(sizes);

        // check if there are any remaining placeholders with syntax $<word>
        let remaining = prompt.match(/\$[A-Z_]+/g);
        if (remaining !== null) {
            console.warn('Unknown prompt placeholders:', remaining.join(', '));
        }
        return prompt;
    }

    async checkCooldown() {
        let elapsed = Date.now() - this.last_prompt_time;
        if (elapsed < this.cooldown && this.cooldown > 0) {
            await new Promise(r => setTimeout(r, this.cooldown - elapsed));
        }
        this.last_prompt_time = Date.now();
    }

    // Why promptConvo answered nothing for this history (the array it was given): 'blank' (only
    // whitespace: the model chose to say nothing), 'none' (no text at all), 'failed' (every try
    // failed), 'superseded' (a newer message takes over the reply) or 'budget'. See empty_reply.js.
    emptyReason(messages) {
        return (messages && this.empty_reasons?.get(messages)) || 'blank';
    }

    async promptConvo(messages) {
        const nothing = reason => { // kept per history array: two replies can be on their way at once
            if (reason === 'superseded') this.last_superseded_at = Date.now(); // a goal turn taken over is not a turn with no command (SelfPrompter)
            if (messages && typeof messages === 'object') (this.empty_reasons ||= new WeakMap()).set(messages, reason);
            return '';
        };
        // A reply to a player is only taken over by a newer player message, never by his own goal
        // turn: live on 19 Dec at 10:08:58-10:09:17 Backcraft_'s "say hi" reply was thrown away twice
        // by goal turns (each paid), and the hi went out 20 s late inside a goal turn. His own turns
        // (goal, events) wait for a reply to a player that is on its way (waitPlayerReplies) and
        // are still taken over by any newer message.
        const to_player = messages?.[messages.length - 1]?.role === 'user';
        this.most_recent_msg_time = Date.now();
        if (to_player) this.most_recent_player_msg_time = this.most_recent_msg_time;
        let current_msg_time = this.most_recent_msg_time;
        const superseded = () => to_player
            ? current_msg_time !== this.most_recent_player_msg_time
            : current_msg_time !== this.most_recent_msg_time;
        if (to_player) this.player_replies = (this.player_replies || 0) + 1;
        try {
        // A player often sends a few lines in a row ("stop" / "mining" / "down" at 15:07:03-05 on
        // 30 Nov, seven "THROW" in 3 s at 15:08:14). Each line started a paid reply that the next
        // line threw away, 9 in 4 s. Answering a player, wait a moment for their next line first.
        if (to_player && SETTLE_MS > 0) {
            await new Promise(r => setTimeout(r, SETTLE_MS));
            if (superseded()) return nothing('superseded');
        }

        for (let i = 0; i < 3; i++) { // try 3 times to avoid hallucinations
            await this.checkCooldown();
            if (superseded()) {
                return nothing('superseded');
            }

            let prompt = this.profile.conversing;
            prompt = await this.replaceStrings(prompt, messages, this.convo_examples, [], null, { hold: true });
            let generation;

            try {
                generation = await this.chat_model.sendRequest(messages, prompt);
                if (typeof generation !== 'string') {
                    console.error('Error: Generated response is not a string', generation);
                    throw new Error('Generated response is not a string');
                }
                console.log("Generated response:", generation);
                await this._saveLog(prompt, messages, generation, 'conversation');

            } catch (error) {
                console.error('Error during message generation or file writing:', error);
                continue;
            }

            // Check for hallucination or invalid output
            if (generation?.includes('(FROM OTHER BOT)')) {
                console.warn('LLM hallucinated message as another bot. Trying again...');
                continue;
            }

            if (superseded()) {
                console.warn(`${this.agent.name} received new message while generating, discarding old response.`);
                // Shown to him in the next reply's turn notes (see turnNotes).
                const text = String(generation || '').trim();
                if (!isNoReply(text) && !/^\W*SAME\W*$/.test(text))
                    this.dropped_reply = { text, time: Date.now() };
                return nothing('superseded');
            }

            if (generation?.includes('</think>')) {
                const [_, afterThink] = generation.split('</think>')
                generation = afterThink
            }

            this.dropped_reply = null; // this reply answers the newest message, with the note in front of it
            if (isNoReply(generation)) return nothing(this.chat_model?.replyKind?.(messages) || 'blank');
            return generation;
        }

        return nothing('failed');
        } finally {
            if (to_player) this.player_replies--;
        }
    }

    // His own turns (goal, events) wait while a reply to a player is on its way, at most max_ms, so
    // they neither throw it away nor answer the player a second time (see promptConvo).
    async waitPlayerReplies(max_ms = 30000) {
        const until = Date.now() + max_ms;
        while ((this.player_replies || 0) > 0 && Date.now() < until)
            await new Promise(r => setTimeout(r, 200));
    }

    async promptCoding(messages) {
        if (this.awaiting_coding) {
            console.warn('Already awaiting coding response, returning no response.');
            return '```//no response```';
        }
        this.awaiting_coding = true;
        await this.checkCooldown();
        // The code model decides whether the cache splits stay (replaceStrings asks the chat model).
        let prompt = this.profile.coding.replaceAll('$CACHE_SPLIT', this.code_model?.supportsCacheSplit ? CACHE_SPLIT : '');
        prompt = await this.replaceStrings(prompt, messages, this.coding_examples);

        let resp = await this.code_model.sendRequest(messages, prompt);
        this.awaiting_coding = false;
        await this._saveLog(prompt, messages, resp, 'coding');
        return resp;
    }

    // Memory notes are all he keeps of older conversation, so they get the stronger chat model
    // while the budget allows (a Claude chat model; others as before).
    _memoryRequest(prompt) {
        return this.chat_model.supportsUtilityUpgrade
            ? this.chat_model.sendRequest([], prompt, { upgrade: true })
            : this.chat_model.sendRequest([], prompt);
    }

    // newer: the turns after to_summarize, still in the conversation; a few of their lines follow the
    // summarized ones (newerLinesText), so the save doesn't keep what they corrected.
    async promptMemSaving(to_summarize, newer = []) {
        await this.checkCooldown();
        try {
            const cached = await this._memSavingOnChatCache(to_summarize, newer);
            if (cached) return cached;
        } catch (err) {
            console.warn('[memory] the save on the chat cache failed, so it is sent on its own:', err?.message || err);
        }
        let prompt = this.profile.saving_memory;
        prompt = await this.replaceStrings(prompt, null, null, to_summarize);
        const later = newerLinesText(newer);
        const conv = later ? stringifyTurns(to_summarize) : '';
        const at = conv ? prompt.lastIndexOf(conv) : -1;
        if (at >= 0) prompt = prompt.slice(0, at + conv.length) + later + prompt.slice(at + conv.length);
        let resp = await this._memoryRequest(prompt);
        await this._saveLog(prompt, to_summarize, resp, 'memSaving');
        if (resp?.includes('</think>')) {
            const [_, afterThink] = resp.split('</think>')
            resp = afterThink;
        }
        return resp;
    }

    // The memory save as one more request on the chat prompt: its start, its cached middle and the
    // whole conversation (the turns to summarize and the newer ones) exactly as the last chat request
    // sent them, so all of that is read from the cache, and the save's own instructions go at the end
    // in place of the turn's situation. Sent on its own, the save cost $0.07-0.11 every ~3 minutes
    // (live on 19 Dec at 12:46:24 and 12:49:39: 40k and 52k tokens at full price; the conversation
    // it summarized was in the cache already). It goes to the same model as a chat turn. null when
    // the chat prompt has no cached parts or no usable answer came, and the save is sent on its own.
    async _memSavingOnChatCache(to_summarize, newer = []) {
        const conversing = String(this.profile.conversing || '');
        const parts = conversing.split('$CACHE_SPLIT');
        if (parts.length < 3 || !this.chat_model?.supportsCacheSplit || !String(this.profile.saving_memory || '').includes('$TO_SUMMARIZE')) return null;
        const turns = [...to_summarize, ...newer];
        if (!turns.length) return null;
        const left = newer.length;
        const about = `the conversation above${left ? `: all of it but its last ${left} messages now leaves your context for good, so what your new memory keeps of it is all you will have` : ''}`;
        const tail = 'MEMORY SAVE (this is not a turn of the game: answer with the new memory text only, no chat line and no command). '
            + this.profile.saving_memory.replace('$TO_SUMMARIZE', () => about);
        const prompt = await this.replaceStrings(parts[0] + '$CACHE_SPLIT' + parts[1] + '$CACHE_SPLIT' + tail, turns, this.convo_examples, to_summarize, null, { hold: true });
        let resp = await this.chat_model.sendRequest(turns, prompt);
        // A spend limit answers a request with turns with its notice, which must not become the memory.
        const kind = this.chat_model.replyKind?.(turns);
        if (kind && kind !== 'text') return null;
        await this._saveLog(prompt, turns, resp, 'memSaving');
        if (resp?.includes('</think>')) resp = resp.split('</think>').pop();
        resp = String(resp ?? '').trim();
        if (!resp || isNoReply(resp)) return null;
        console.log(`[memory] saved on the chat cache (${turns.length} turns read from it)`);
        return resp;
    }

    // A new memory far over its limit, rewritten shorter (History.fitMemory). Sent with no turns, on
    // the same model as the memory save (_memoryRequest). The memory goes in as it is, not through
    // replaceStrings. It aims a tenth under the limit, so the next save has room for new facts.
    async promptMemShortening(memory, limit) {
        await this.checkCooldown();
        const target = Math.round(limit * 0.9);
        const cut = Math.max(0, memory.length - target);
        const prompt = (this.profile.shortening_memory || SHORTENING_MEMORY)
            .replaceAll('$NAME', this.agent.name)
            .replaceAll('$LENGTH', String(memory.length))
            .replaceAll('$LIMIT', String(limit))
            .replaceAll('$TARGET', String(target))
            .replaceAll('$CUT', String(cut))
            .replaceAll('$PERCENT', String(Math.ceil(cut / Math.max(1, memory.length) * 100)))
            .replaceAll('$LONG_MEMORY', () => memory);
        let resp = await this._memoryRequest(prompt);
        await this._saveLog(prompt, [], resp, 'memSaving');
        if (resp?.includes('</think>'))
            resp = resp.split('</think>')[1];
        return resp;
    }

    // Which facts of a memory far over its limit to drop (History.fitMemory): facts are the memory's
    // sentences, cut is how many characters must go, notes say which are new, a friend's words or kept
    // by a standing order (History.factNotes). Answers the AI's text (numbers, most deletable first),
    // on the same model as the memory save.
    async promptMemFactsToDrop(facts, limit, cut, length = facts.join(' ').length, notes = []) {
        await this.checkCooldown();
        const list = facts.map((f, i) => `${i + 1}. [${f.length}] ${f}${notes[i] ? ` (${notes[i]})` : ''}`).join('\n');
        const prompt = (this.profile.dropping_memory_facts || DROPPING_MEMORY_FACTS)
            .replaceAll('$NAME', this.agent.name)
            .replaceAll('$LENGTH', String(length))
            .replaceAll('$LIMIT', String(limit))
            .replaceAll('$CUT', String(cut))
            .replaceAll('$FACTS', () => list);
        let resp = await this._memoryRequest(prompt);
        await this._saveLog(prompt, [], resp, 'memSaving');
        if (resp?.includes('</think>'))
            resp = resp.split('</think>')[1];
        return resp;
    }

    async promptShouldRespondToBot(new_message) {
        await this.checkCooldown();
        let prompt = this.profile.bot_responder;
        let messages = this.agent.history.getHistory();
        messages.push({role: 'user', content: new_message});
        prompt = await this.replaceStrings(prompt, null, null, messages);
        let res = await this.chat_model.sendRequest([], prompt);
        return res.trim().toLowerCase() === 'respond';
    }

    async promptVision(messages, imageBuffer) {
        await this.checkCooldown();
        let prompt = this.profile.image_analysis;
        prompt = await this.replaceStrings(prompt, messages, null, null, null);
        return await this.vision_model.sendVisionRequest(messages, prompt, imageBuffer);
    }

    async promptGoalSetting(messages, last_goals) {
        // deprecated
        let system_message = this.profile.goal_setting;
        system_message = await this.replaceStrings(system_message, messages);

        let user_message = 'Use the below info to determine what goal to target next\n\n';
        user_message += '$LAST_GOALS\n$STATS\n$INVENTORY\n$CONVO'
        user_message = await this.replaceStrings(user_message, messages, null, null, last_goals);
        let user_messages = [{role: 'user', content: user_message}];

        let res = await this.chat_model.sendRequest(user_messages, system_message);

        let goal = null;
        try {
            let data = res.split('```')[1].replace('json', '').trim();
            goal = JSON.parse(data);
        } catch (err) {
            console.log('Failed to parse goal:', res, err);
        }
        if (!goal || !goal.name || !goal.quantity || isNaN(parseInt(goal.quantity))) {
            console.log('Failed to set goal:', res);
            return null;
        }
        goal.quantity = parseInt(goal.quantity);
        return goal;
    }

    async _saveLog(prompt, messages, generation, tag) {
        if (!settings.log_all_prompts)
            return;
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        let logEntry;
        let task_id = this.agent.task.task_id;
        if (task_id == null) {
            logEntry = `[${timestamp}] \nPrompt:\n${prompt}\n\nConversation:\n${JSON.stringify(messages, null, 2)}\n\nResponse:\n${generation}\n\n`;
        } else {
            logEntry = `[${timestamp}] Task ID: ${task_id}\nPrompt:\n${prompt}\n\nConversation:\n${JSON.stringify(messages, null, 2)}\n\nResponse:\n${generation}\n\n`;
        }
        const logFile = `${tag}_${timestamp}.txt`;
        await this._saveToFile(logFile, logEntry);
    }

    async _saveToFile(logFile, logEntry) {
        let task_id = this.agent.task.task_id;
        let logDir;
        if (task_id == null) {
            logDir = path.join(__dirname, `../../bots/${this.agent.name}/logs`);
        } else {
            logDir = path.join(__dirname, `../../bots/${this.agent.name}/logs/${task_id}`);
        }

        await fs.mkdir(logDir, { recursive: true });

        logFile = path.join(logDir, logFile);
        await fs.appendFile(logFile, String(logEntry), 'utf-8');
    }
}
