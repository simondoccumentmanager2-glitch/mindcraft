import Anthropic from '@anthropic-ai/sdk';
import { CACHE_SPLIT } from './cache_split.js';
import { strictFormat } from '../utils/text.js';
import { getKey } from '../utils/keys.js';
import { SpendTracker } from './spend_tracker.js';

// Advisor tool (beta): the request's model (the "executor", e.g. Claude Haiku 5.5) can consult a
// stronger "advisor" model (e.g. Claude Sonnet 5.5) mid-answer when it judges a step is hard.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool
const ADVISOR_BETA = 'advisor-tool-2026-03-01';
const ADVISOR_TOOL_TYPE = 'advisor_20260301';
const MAX_PAUSE_TURN_CONTINUES = 3;

const DEFAULT_ADVISOR_INSTRUCTIONS =
    'You can consult an advisor tool (a stronger model). Consult it before you start a complex or ' +
    'multi-step task (large builds, long trips, farms, redstone, preparing for a fight, planning a ' +
    'day of work), or when your last attempts at something failed. Do not consult it for small ' +
    'talk or simple single actions. After consulting it, still answer in your usual format.';

const DEFAULT_BUDGET_MESSAGE =
    "I've used up this month's AI budget, so I can't think or talk until next month.";
const BUDGET_NOTICE_INTERVAL_MS = 10 * 60 * 1000;

function isSpendLimitError(err) {
    const text = `${err?.message || ''} ${JSON.stringify(err?.error || '')}`;
    return text.includes('reached your specified') // your own Console spend limit (HTTP 400)
        || text.includes('usage limits')
        || text.includes('enforced_spend_limit_reached'); // usage tier's monthly cap (HTTP 429)
}

const EPHEMERAL = { type: 'ephemeral' }; // the 5-minute cache
const ANCHOR_EVERY = 16; // blocks between the conversation's fixed cache marks (see _layout)
// Under this, a prompt's start is surely below the 512-token minimum a cache entry needs on the
// 5.5 models (text runs about 3 to 4 characters a token), so marking it alone would do nothing.
const MIN_CACHED_CHARS = 1200;
// The chat prompt's cache lasts 5 minutes from the start of the last request that read or wrote it.
// While an action runs longer (a long walk or a tunnel the autopilot or his code does by itself) no
// chat request comes, and the next one wrote the whole prompt again: 30-40k tokens, $0.08-0.10. So
// when no chat request has started for keep_warm.every_s, the last one is sent again with
// max_tokens 0: the API reads the cache, which renews it, and writes no answer (about $0.004 for
// 40k tokens), at most keep_warm.max times in a row.
const KEEP_WARM_DEFAULT = { every_s: 255, max: 6 };

// Two turns can race (a player's message or a restart notice is added while another turn's reply
// is being stored), so the history can end on Yosi's own reply. Current Claude models treat a
// final assistant message as a prefill and reject the request with a 400 ("This model does not
// support assistant message prefill"), so end on a user turn.
function endOnUser(messages) {
    if (messages.length > 0 && messages[messages.length - 1].role === 'assistant') {
        console.log('[claude] history ended on an assistant turn; added a user turn so the request is valid');
        const text = 'SYSTEM: Continue.';
        messages.push({ role: 'user', content: Array.isArray(messages[messages.length - 1].content) ? [{ type: 'text', text }] : text });
    }
    return messages;
}

// Like strictFormat, but every turn is its own text block. Turns in a row from the same side still
// share one message (the API wants the sides to take turns), but as separate blocks, so a turn
// added later leaves every earlier block exactly as it was and the cache still matches up to it;
// strictFormat joins them into one text, which changes that text and misses the cache.
function turnBlocks(turns) {
    const messages = [];
    const filler = () => ({ role: 'user', content: [{ type: 'text', text: '_' }] });
    for (const turn of turns) {
        let blocks;
        if (typeof turn.content === 'string') {
            const text = turn.content.trim();
            blocks = [{ type: 'text', text: turn.role === 'system' ? 'SYSTEM: ' + text : (text || '_') }];
        } else if (Array.isArray(turn.content) && turn.content.length) {
            blocks = turn.content.map(b => ({ ...b }));
        } else {
            continue;
        }
        const role = turn.role === 'assistant' ? 'assistant' : 'user';
        const last = messages[messages.length - 1];
        if (last?.role !== role) {
            messages.push({ role, content: blocks });
        } else if (role === 'assistant') {
            messages.push(filler(), { role, content: blocks });
        } else {
            if (blocks[0].type === 'text') blocks[0] = { ...blocks[0], text: '\n' + blocks[0].text }; // as strictFormat's line break
            last.content.push(...blocks);
        }
    }
    if (messages.length === 0 || messages[0].role !== 'user')
        messages.unshift(filler()); // the API wants a user turn first
    return messages;
}

// The answer of a request that may have used server tools (web search, web fetch): the text
// after the last tool result. Text written before a search ("Let me look that up") is not the
// answer; models that put it in thinking blocks leave only the answer as text anyway.
export function finalText(content) {
    const blocks = Array.isArray(content) ? content : [];
    let start = 0;
    for (let i = 0; i < blocks.length; i++) {
        const t = String(blocks[i]?.type || '');
        if (t.endsWith('_tool_result') || t === 'server_tool_use') start = i + 1;
    }
    let texts = blocks.slice(start).filter(b => b?.type === 'text').map(b => b.text);
    if (!texts.length) texts = blocks.filter(b => b?.type === 'text').map(b => b.text);
    return texts.join('').trim();
}

// The pages an answer rests on: the pages its text cites, then pages it read in full, then (if
// it cites nothing) the top search results. At most max, each { url, title }.
export function sourcesOf(content, max = 3) {
    const blocks = Array.isArray(content) ? content : [];
    const out = [];
    const add = (url, title) => {
        if (!url || out.some(s => s.url === url)) return;
        out.push({ url, title: title || '' });
    };
    for (const b of blocks) {
        if (b?.type !== 'text' || !Array.isArray(b.citations)) continue;
        for (const c of b.citations) add(c.url, c.title || c.document_title);
    }
    for (const b of blocks) {
        if (b?.type === 'web_fetch_tool_result' && b.content?.url) add(b.content.url, b.content.content?.title || b.content.title);
    }
    if (!out.length) {
        for (const b of blocks) {
            if (b?.type === 'web_search_tool_result' && Array.isArray(b.content))
                for (const r of b.content.slice(0, 2)) add(r.url, r.title);
        }
    }
    return out.slice(0, max);
}

export class Claude {
    static prefix = 'anthropic';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        // Copy so the companion-only options below can be removed from the request body
        // without changing the profile object Mindcraft saves.
        this.params = { ...(params || {}) };

        this.advisor = this.params.advisor || null; // { model, max_uses, max_tokens, monthly_usd, instructions }
        this.budget = this.params.budget || null;   // { monthly_usd, by_month: {"2026-11": 20}, play_days_per_month, message, dir }
        // A stronger model to use while this month's spend is below an even pace through the month
        // (cap x share of the month gone by), so budget left over buys better answers, and the
        // cheaper base model takes over again once spending catches up: { model, pace, params }.
        // upgrade.params replace the base params for the stronger model (each model accepts
        // different settings: Sonnet 5.5 rejects thinking "disabled" and wants "between_tools").
        this.upgrade = this.params.upgrade || null;
        this.upgrade_off_reason = null; // set when the stronger model refused a request; base model until restart
        const prices = this.params.prices || {};
        // How long the cache keeps a three-part prompt's unchanging start: "1h" for the code
        // prompt, whose start (instructions and all the skill docs) every code request shares but
        // which often comes more than 5 minutes after the last one. A 1-hour write costs 2x the
        // input price instead of 1.25x; every read in the hour costs a twentieth and renews it.
        this.stable_cache = this.params.stable_cache_ttl ? { type: 'ephemeral', ttl: this.params.stable_cache_ttl } : EPHEMERAL;
        delete this.params.stable_cache_ttl;
        // keep_warm: true or { every_s, max } keeps the chat prompt's cache warm while no chat
        // request comes (see KEEP_WARM_DEFAULT and _keepWarmPing).
        const kw = this.params.keep_warm;
        this.keep_warm = kw ? {
            every_ms: Math.max(60, Number(kw.every_s) || KEEP_WARM_DEFAULT.every_s) * 1000,
            max: Math.max(1, Math.round(Number(kw.max) || KEEP_WARM_DEFAULT.max)),
        } : null;
        delete this.params.keep_warm;
        this._warm = null;      // the ping to send and its timer (_armKeepWarm)
        this._warm_off = null;  // why keeping warm was turned off (a refused ping), until restart
        delete this.params.advisor;
        delete this.params.budget;
        delete this.params.upgrade;
        delete this.params.prices;

        this.tracker = (this.advisor || this.budget)
            ? new SpendTracker(this.budget?.dir || './bots/spend', prices)
            : null;
        this.advisor_off_reason = null;

        let config = {};
        if (url)
            config.baseURL = url;

        config.apiKey = getKey('ANTHROPIC_API_KEY');

        this.anthropic = new Anthropic(config);
        this.supportsCacheSplit = true; // see _layout()
        this.supportsUtilityUpgrade = true; // see sendRequest()
        // The end of a three-part prompt goes after the conversation as a system message; if a model
        // refuses those, it goes inside the last turn instead, for as long as the bot runs.
        this.system_messages_ok = true;
    }

    // This month's cap: a by_month entry for the current UTC month wins over monthly_usd.
    _monthlyCap(date = new Date()) {
        const month = date.toISOString().slice(0, 7);
        const cap = this.budget?.by_month?.[month];
        return typeof cap === 'number' ? cap : this.budget?.monthly_usd;
    }

    _overMonthlyBudget() {
        const cap = this._monthlyCap();
        if (!this.tracker || !cap) return false;
        return this.tracker.current().total_usd >= cap;
    }

    _baseModel() {
        return this.model_name || "claude-sonnet-4-6";
    }

    // What today may spend (UTC days). Each day of the month earns an even share of the month's cap,
    // and what a day leaves unspent is saved. Today gets its share plus its part of the savings:
    // the savings divided by the days off likely left this month (budget.play_days_per_month of
    // the month's days; every day if it is not set), so quiet days save up for the days he plays
    // and a run of days off shares the savings instead of the first one using them all. Spending
    // past a day's share (the base model keeps answering) comes out of the savings.
    _dayBudget(cap, cur, date = new Date()) {
        const y = date.getUTCFullYear(), m = date.getUTCMonth(), day = date.getUTCDate();
        const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const daysLeft = days - day + 1; // today included
        const share = cap / days;
        const today = cur.by_day?.[date.toISOString().slice(0, 10)] || 0;
        const saved = share * (day - 1) - (cur.total_usd - today);
        const play = Number(this.budget?.play_days_per_month);
        const spread = saved > 0 && play > 0
            ? Math.max(1, Math.round(daysLeft * Math.min(play, days) / days))
            : daysLeft;
        return Math.max(0, share + saved / spread);
    }

    // The model for the next request: the stronger model while today's spend is under upgrade.share
    // of what today may spend (default half), and the base model after that, so the rest is kept
    // for the cheap model and the bot lasts the whole day.
    _pickModel(date = new Date()) {
        const base = this._baseModel();
        const cap = this._monthlyCap(date);
        if (!this.upgrade?.model || this.upgrade_off_reason || !this.tracker || !cap) return base;
        const cur = this.tracker.current();
        const today = cur.by_day?.[date.toISOString().slice(0, 10)] || 0;
        return today < this._dayBudget(cap, cur, date) * (this.upgrade.share ?? 0.5) ? this.upgrade.model : base;
    }

    // Says in the log when replies move from the stronger model to the base one for the rest of the
    // day, or back (a new UTC day), and why; the chat prompt tells him too (Prompter.turnNotes), so
    // he can answer a friend who asks. Live on 30 Nov from 20:27:43 every reply came from Haiku,
    // nothing said why, and at 20:37 Simon stopped him: "i have no idea what's wrong with you".
    // on_base_since: when replies went to the base model while a stronger one is set, else null.
    _noteModel(model, base, now = Date.now()) {
        const prev = this.last_model;
        this.last_model = model;
        if (!this.upgrade?.model) return;
        const on_base = model === base;
        this.on_base_since = on_base ? (this.on_base_since || now) : null;
        if (prev === model) return;
        let why = '';
        if (on_base && this.upgrade_off_reason) why = `the stronger model is off until a restart (${this.upgrade_off_reason})`;
        else {
            const cap = this._monthlyCap(new Date(now));
            const cur = this.tracker?.current?.();
            if (cap && cur) {
                const today = cur.by_day?.[new Date(now).toISOString().slice(0, 10)] || 0;
                const share = Math.round((this.upgrade.share ?? 0.5) * 100);
                why = `today's spend $${today.toFixed(2)} is ${on_base ? 'past' : 'under'} ${share}% of today's budget $${this._dayBudget(cap, cur, new Date(now)).toFixed(2)}`;
            }
        }
        console.log(`[spend] ${prev ? `switched from ${prev} to` : 'using'} ${model}${on_base ? ' (the cheaper model)' : ''}${why ? ': ' + why : ''}.`);
    }

    _advisorAllowed() {
        if (!this.advisor?.model || this.advisor_off_reason) return false;
        if (this.tracker && this.advisor.monthly_usd !== undefined) {
            const spent = this.tracker.current().advisor_usd;
            if (spent >= this.advisor.monthly_usd) {
                if (!this._advisorBudgetLogged) {
                    console.log(`[advisor] Monthly advisor budget used ($${spent.toFixed(2)} of $${this.advisor.monthly_usd}); continuing without it until next month.`);
                    this._advisorBudgetLogged = true;
                }
                return false;
            }
        }
        return true;
    }

    // Sends the request and follows "pause_turn" stops, which the API uses while a server-side
    // tool such as the advisor is still running: the assistant content goes back unchanged and
    // the request is sent again. Each response's cost is recorded as soon as it arrives, so it
    // still counts if a later continuation fails.
    async _create(body, options, used_advisor) {
        let messages = body.messages;
        const content = [];
        let stop_reason = null;
        for (let i = 0; i <= MAX_PAUSE_TURN_CONTINUES; i++) {
            const resp = await this.anthropic.messages.create({ ...body, messages }, options);
            this._recordSpend([resp.usage], used_advisor, resp.model || body.model);
            content.push(...(resp.content || []));
            stop_reason = resp.stop_reason;
            if (stop_reason !== 'pause_turn') break;
            messages = [...messages, { role: 'assistant', content: resp.content }];
        }
        return { content, stop_reason };
    }

    // After a chat request: the ping that keeps its cache warm (see KEEP_WARM_DEFAULT), sent if no chat
    // request starts within keep_warm.every_ms of this one's start. It is the same request up to the
    // newest turn's cache mark; the turn's situation after the mark (the system message at the end) is
    // left out, so it pays for no uncached input.
    _armKeepWarm(body, options, started, used_advisor) {
        if (!this.keep_warm || this._warm_off) return;
        if (this._warm) clearTimeout(this._warm.timer);
        this._warm = null;
        const messages = (body.messages || []).slice();
        while (messages.length && messages[messages.length - 1].role === 'system') messages.pop();
        let last = messages[messages.length - 1];
        if (!last || last.role !== 'user' || !Array.isArray(last.content)) return;
        // The situation sent inside the last turn instead (system_messages_ok false) comes after its mark.
        const mark = last.content.map(b => !!b?.cache_control).lastIndexOf(true);
        if (mark < 0) return;
        if (mark < last.content.length - 1) messages[messages.length - 1] = last = { ...last, content: last.content.slice(0, mark + 1) };
        const ping = { ...body, messages, max_tokens: 0 };
        delete ping.stream;
        const w = { ping, options, used_advisor, count: 0, since: started, timer: null };
        w.arm = (at) => {
            w.timer = setTimeout(() => { this._keepWarmPing(w).catch(() => {}); }, Math.max(10, at - Date.now()));
            w.timer.unref?.();
        };
        this._warm = w;
        w.arm(started + this.keep_warm.every_ms);
    }

    async _keepWarmPing(w) {
        if (this._warm !== w || this._warm_off) return;
        if (w.count >= this.keep_warm.max) {
            console.log(`[cache] letting the chat cache go: no chat request for ${Math.round((Date.now() - w.since) / 60000)} min`);
            this._warm = null;
            return;
        }
        if (this._overMonthlyBudget()) { this._warm = null; return; }
        w.count++;
        const started = Date.now();
        try {
            const resp = await this.anthropic.messages.create(w.ping, w.options);
            this._recordSpend([resp.usage], w.used_advisor, resp.model || w.ping.model);
            this.cache_touched_at = started; // the cache lives 5 min from here (Prompter.heldSlowParts)
            const u = resp.usage || {};
            console.log(`[cache] kept the chat cache warm (${w.count} of ${this.keep_warm.max}, ${Math.round((started - w.since) / 1000)} s since the last chat request): read ${u.cache_read_input_tokens || 0}, write ${u.cache_creation_input_tokens || 0}, uncached ${u.input_tokens || 0}`);
            if (this._warm === w) w.arm(started + this.keep_warm.every_ms); // else a chat request came meanwhile
        } catch (err) {
            if (err?.status === 400) {
                this._warm_off = err.message || 'refused';
                if (this._warm === w) this._warm = null;
                console.warn(`[cache] the API refused the keep-warm request (${err.message}); not keeping the cache warm until restart.`);
                return;
            }
            console.warn(`[cache] keep-warm request failed (${err?.status ?? 'no status'}: ${err?.message}); trying again later.`);
            if (this._warm === w) w.arm(Date.now() + Math.min(30000, this.keep_warm.every_ms));
        }
    }

    _recordSpend(usages, used_advisor, model) {
        if (!this.tracker) return;
        for (const usage of usages) {
            const r = this.tracker.record(model, used_advisor ? this.advisor.model : null, usage);
            const m = r.month;
            let line = `[spend] ${model} $${r.executor_usd.toFixed(5)}`;
            // Output tokens too (thinking included): the line has to show whether a code request's
            // cost is its prompt or its answer.
            const w1h = usage.cache_creation?.ephemeral_1h_input_tokens || 0;
            if (usage.cache_read_input_tokens || usage.cache_creation_input_tokens)
                line += ` (cache read ${usage.cache_read_input_tokens || 0}, write ${usage.cache_creation_input_tokens || 0}${w1h ? ` (1h ${w1h})` : ''}, uncached ${usage.input_tokens || 0}, out ${usage.output_tokens || 0})`;
            else
                line += ` (in ${usage.input_tokens || 0}, out ${usage.output_tokens || 0})`;
            const web = usage.server_tool_use || {};
            if (web.web_search_requests || web.web_fetch_requests)
                line += ` (web searches ${web.web_search_requests || 0}, pages read ${web.web_fetch_requests || 0})`;
            if (r.advisor_calls > 0)
                line += ` + advisor x${r.advisor_calls} $${r.advisor_usd.toFixed(5)}`;
            line += ` | ${m.month}: $${m.total_usd.toFixed(4)}`;
            if (this._monthlyCap()) line += ` of $${this._monthlyCap()}`;
            if (this.advisor?.monthly_usd !== undefined) line += ` (advisor $${m.advisor_usd.toFixed(4)} of $${this.advisor.monthly_usd})`;
            console.log(line);
        }
    }

    // What the bot says when a spend limit stops it from using the AI. It says so at most once
    // every 10 minutes, so it does not repeat itself (or keep answering another bot); otherwise
    // the answer is empty, which Mindcraft treats as "say nothing". A utility prompt (sent with no
    // turns, such as saving memories) always gets an empty answer, so the notice is never stored
    // as the bot's memory.
    _budgetReply(turns) {
        if (turns.length === 0) return '';
        const now = Date.now();
        if (this._last_budget_notice && now - this._last_budget_notice < BUDGET_NOTICE_INTERVAL_MS) return '';
        this._last_budget_notice = now;
        return this.budget?.message || DEFAULT_BUDGET_MESSAGE;
    }

    // The final answer is the text after the last advisor result; text before it is the
    // model's preamble from before it consulted the advisor.
    _extractText(content) {
        let start = 0;
        for (let i = 0; i < content.length; i++) {
            if (content[i]?.type === 'advisor_tool_result') start = i + 1;
        }
        let texts = content.slice(start).filter(c => c?.type === 'text').map(c => c.text);
        if (texts.length === 0)
            texts = content.filter(c => c?.type === 'text').map(c => c.text);
        return texts.length ? texts.join(' ').trim() : null;
    }

    // A system prompt with a cache split goes as two blocks: the unchanging start, cached (cache reads
    // cost a tenth of the input price on Haiku 5.5, a twentieth on Sonnet and Opus 5.5), and the
    // part that changes every turn (memory, stats, inventory, examples). Without a split, as before.
    _system(text) {
        const i = typeof text === 'string' ? text.indexOf(CACHE_SPLIT) : -1;
        if (i < 0) return text;
        const stable = text.slice(0, i), rest = text.slice(i + CACHE_SPLIT.length);
        const blocks = [{ type: 'text', text: stable, cache_control: EPHEMERAL }];
        if (rest.trim()) blocks.push({ type: 'text', text: rest });
        return blocks;
    }

    // Lays out a request. A system prompt with two cache splits has three parts that change at
    // different speeds: the start never changes; the middle (goal, memory, saved skills) changes
    // now and then; the end (lessons for the moment, stats, surroundings, inventory, examples)
    // changes every turn. The first two are cached system blocks, and the conversation is cached
    // too, marked at its newest turn, so the next request reads all of it from the cache and pays
    // full price only for the turns added since. The end goes after the conversation as a system
    // message, so it no longer sits in front of the conversation and breaks its cache every turn.
    // Fewer splits are laid out as before.
    _layout(text, turns) {
        const parts = typeof text === 'string' ? text.split(CACHE_SPLIT) : [text];
        if (parts.length < 3)
            return { system: this._system(text), messages: endOnUser(strictFormat(turns.map(t => ({ ...t })))), system_message: false };
        const [stable, slow, ...rest] = parts;
        const fast = rest.join('\n').trim();
        // A start too short to be cached on its own (the code prompt's) gets no mark of its own,
        // which leaves one more of the API's four marks for the conversation.
        const system = [stable.length >= MIN_CACHED_CHARS || !slow.trim()
            ? { type: 'text', text: stable, cache_control: this.stable_cache } : { type: 'text', text: stable }];
        if (slow.trim()) system.push({ type: 'text', text: slow, cache_control: EPHEMERAL });
        const messages = endOnUser(turnBlocks(turns));
        const last = messages[messages.length - 1];
        last.content[last.content.length - 1] = { ...last.content[last.content.length - 1], cache_control: EPHEMERAL };
        // A request reads an earlier one's cache only at a block where that one put a mark, and it
        // looks for one at most 20 blocks back from each of its own marks. A code request comes
        // after many more turns than that (a minute or more of chat and commands since the last
        // one), and its last turns are the code job's own, which the next job doesn't have. So the
        // conversation also gets anchors at fixed blocks, the last multiples of ANCHOR_EVERY: the
        // next request puts its anchors on the same blocks, or further on, still in reach of these.
        // Marks left after the system ones and the newest turn's (four at most) are anchors.
        const blocks = messages.flatMap(m => m.content.map((b, i) => [m, i]));
        const marked = system.filter(b => b.cache_control).length + 1;
        let anchor = Math.floor((blocks.length - 2) / ANCHOR_EVERY) * ANCHOR_EVERY;
        for (let n = marked; n < 4 && anchor > 0; n++, anchor -= ANCHOR_EVERY) {
            const [m, i] = blocks[anchor];
            m.content[i] = { ...m.content[i], cache_control: EPHEMERAL };
        }
        let system_message = false;
        if (fast) {
            if (this.system_messages_ok) {
                messages.push({ role: 'system', content: fast });
                system_message = true;
            } else {
                last.content.push({ type: 'text', text: '\nSYSTEM: ' + fast }); // after the cache mark
            }
        }
        return { system, messages, system_message };
    }

    // What the last reply to these turns (the array sent) was: 'text', 'blank' (only whitespace: the
    // model chose to say nothing), 'none' (no text at all), 'budget' or 'error'. Prompter.emptyReason,
    // and a utility prompt's caller (its own empty array), which gets '' for an error too.
    replyKind(turns) {
        return (turns && this.reply_kinds?.get(turns)) || null;
    }

    // opts.upgrade: a utility prompt (no turns) that may use the stronger model like a chat turn,
    // while the budget allows. Memory notes do: Haiku's notes lost or bent what the player had said
    // (live on 30 Nov: "NO digging unless told" stayed after the player narrowed it at 16:31:42).
    async sendRequest(turns, systemMessage, opts = null) {
        let res = null;
        const kind = k => { if (turns) (this.reply_kinds ||= new WeakMap()).set(turns, k); };

        if (this._overMonthlyBudget()) {
            console.warn('[spend] Monthly budget reached; not calling the API.');
            kind('budget');
            return this._budgetReply(turns);
        }

        if (!this.params.max_tokens) {
            if (this.params.thinking?.budget_tokens) {
                this.params.max_tokens = this.params.thinking.budget_tokens + 1000;
                // max_tokens must be greater than thinking.budget_tokens
            } else {
                this.params.max_tokens = 4096;
            }
        }

        const base = this._baseModel();
        // Utility prompts (sent with no turns) are simple: the base model, unless opts.upgrade.
        let model = turns.length === 0 && !opts?.upgrade ? base : this._pickModel();
        if (turns.length > 0) this._noteModel(model, base);
        let upgraded = model !== base;
        let params = upgraded ? { ...this.params, ...(this.upgrade.params || {}) } : this.params;
        const toBase = () => { model = base; params = this.params; upgraded = false; };
        let sent_system_message = false;
        const buildBody = (with_advisor) => {
            const { system, messages, system_message } = this._layout(with_advisor
                ? `${systemMessage}\n\n${this.advisor.instructions || DEFAULT_ADVISOR_INSTRUCTIONS}`
                : systemMessage, turns);
            sent_system_message = system_message;
            const body = { model, system, messages, ...(params || {}) };
            if (with_advisor) {
                const tool = {
                    type: ADVISOR_TOOL_TYPE,
                    name: 'advisor',
                    model: this.advisor.model,
                    max_uses: this.advisor.max_uses ?? 1,
                };
                if (this.advisor.max_tokens) tool.max_tokens = this.advisor.max_tokens;
                body.tools = [...(body.tools || []), tool];
            }
            return body;
        };

        // Offer the advisor only in conversations (chat and coding prompts). A prompt sent with no
        // turns is one of Mindcraft's utility prompts (saving memories, deciding whether to answer
        // another bot), which are simple and must keep their exact answer format.
        let use_advisor = turns.length > 0 && this._advisorAllowed();
        let dropped_upgrade = false, dropped_advisor = false;
        let tried_in_turn = false; // asked again with the turn's situation inside the last turn
        let tried_low = false;     // asked again at low effort after a reply that was all thinking
        // Up to five tries: the upgrade, the advisor and the system message after the conversation can
        // each be dropped once.
        // A chat request renews the cache itself: no ping while it is on its way (re-armed after it).
        if (turns.length > 0 && this._warm) { clearTimeout(this._warm.timer); this._warm = null; }
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                console.log(`Awaiting anthropic response from ${model}${upgraded ? ' (upgrade: under budget pace)' : ''}${use_advisor ? ` (advisor: ${this.advisor.model})` : ''}...`);
                const options = use_advisor ? { headers: { 'anthropic-beta': ADVISOR_BETA } } : undefined;
                const body = buildBody(use_advisor);
                const started = Date.now();
                const { content, stop_reason } = await this._create(body, options, use_advisor);
                if (turns.length > 0) { this.cache_touched_at = started; this._armKeepWarm(body, options, started, use_advisor); }

                console.log('Received.')
                if (tried_in_turn && !this.system_messages_ok && !this._in_turn_noted) {
                    this._in_turn_noted = true;
                    console.warn(`[claude] ${model} answered with the situation inside the last turn; sending it that way until restart.`);
                }
                if (stop_reason === 'refusal' && upgraded) {
                    // The stronger model's safety check declined this one (fighting talk can trip it):
                    // ask the base model instead, and keep the upgrade for later requests.
                    console.warn(`[upgrade] ${model} declined this request (stop_reason refusal); asking ${base} instead.`);
                    toBase();
                    continue;
                }
                if (stop_reason === 'pause_turn')
                    console.warn('Response was still paused after the maximum number of continues.');
                const text = this._extractText(content);
                kind(text ? 'text' : text === '' ? 'blank' : 'none');
                if (text) {
                    res = text;
                } else if (text === '') {
                    // Only whitespace: the model chose to say nothing (the prompt asks for a tab then).
                    // Mindcraft reads an empty answer as "say nothing"; never put a filler line in chat.
                    res = '';
                } else {
                    // All of max_tokens went on thinking: once more at low effort, which thinks far
                    // less. Live on 1 Dec at 14:58:55 a code request for the lava tunnel thought for 2
                    // minutes and 16,000 tokens ($0.19), wrote nothing, and the next try did the same.
                    if (stop_reason === 'max_tokens' && !tried_low && (params?.output_config?.effort || 'high') !== 'low') {
                        tried_low = true;
                        console.warn(`[claude] ${model} used all ${params?.max_tokens} tokens thinking and wrote no text; asking again at low effort.`);
                        params = { ...params, output_config: { ...(params?.output_config || {}), effort: 'low' } };
                        continue;
                    }
                    // No text block at all. Seen live at 13:33:55 right after "Agent stopped.": the old
                    // filler "No response from Claude." went to chat as if Yosi had said it.
                    console.warn(`[claude] The reply had no text (stop_reason ${stop_reason}); saying nothing.`);
                    res = '';
                }
                break;
            }
            catch (err) {
                if (isSpendLimitError(err)) {
                    console.warn('[spend] The API refused the request because a spend limit was reached.');
                    kind('budget');
                    res = this._budgetReply(turns);
                    break;
                }
                if (err?.status === 400 && this.stable_cache.ttl && /ttl/i.test(err.message || '')) {
                    // The 1-hour cache was refused: the 5-minute cache works everywhere, so keep every
                    // request working with it rather than fail them all.
                    console.warn(`[claude] ${model} refused the ${this.stable_cache.ttl} cache (${err.message}); using the 5-minute cache until restart.`);
                    this.stable_cache = EPHEMERAL;
                    continue;
                }
                if (err?.status === 400 && sent_system_message && !tried_in_turn) {
                    // A model that does not take a system message after the conversation would refuse
                    // every request, whatever its error says: try the turn's situation inside the last
                    // turn instead (cached the same way) before blaming anything else.
                    tried_in_turn = true;
                    this.system_messages_ok = false;
                    console.warn(`[claude] ${model} refused the request (${err.message}); asking again with the situation inside the last turn.`);
                    continue;
                }
                if (err?.status === 400 && tried_in_turn && !this.system_messages_ok) {
                    // It failed that way too, so the system message was not the problem.
                    this.system_messages_ok = true;
                }
                if (upgraded) {
                    // The stronger model failed: answer with the base model now, so the bot never goes
                    // quiet because of the upgrade. A request it rejects (a setting it does not accept,
                    // no access to the model) turns the upgrade off until restart; an overload or a
                    // network error only skips it for this request.
                    if ([400, 403, 404].includes(err?.status)) {
                        this.upgrade_off_reason = err.message;
                        dropped_upgrade = true;
                        console.warn(`[upgrade] ${model} rejected the request (${err.status}: ${err.message}); retrying with ${base} and using ${base} until restart.`);
                    } else {
                        console.warn(`[upgrade] ${model} failed (${err?.status ?? 'no status'}: ${err?.message}); retrying this request with ${base}.`);
                    }
                    toBase();
                    continue;
                }
                if (use_advisor && err?.status === 400) {
                    // The beta may have changed or the pairing may be invalid: keep playing without it.
                    this.advisor_off_reason = err.message;
                    dropped_advisor = true;
                    console.warn(`[advisor] Request with the advisor failed (${err.message}); retrying without it and turning it off until restart.`);
                    use_advisor = false;
                    continue;
                }
                if (err?.status === 400) {
                    // It failed on the base model without the advisor too, so whatever was dropped
                    // above was not the problem: turn it back on.
                    if (dropped_advisor) this.advisor_off_reason = null;
                    if (dropped_upgrade) {
                        this.upgrade_off_reason = null;
                        console.warn('[upgrade] The base model rejected it too, so the upgrade was not the problem; it stays on.');
                    }
                }
                if (turns.length === 0) {
                    // A utility prompt (such as saving memories): an error text must not become its answer.
                    res = '';
                } else if (err?.message?.includes("does not support image input")) {
                    res = "Vision is only supported by certain models.";
                } else {
                    res = "My brain disconnected, try again.";
                }
                kind('error');
                console.log(err);
                break;
            }
        }
        return res;
    }

    // One request outside the conversation, for research and for stepping back to plan: its own
    // system prompt and question, no history, and its own model, effort, tools and length. The
    // spend is recorded and the month's cap kept like any other request; "pause_turn" (the
    // server's web tools still running) is followed by _create. A stronger model that fails
    // (other than a refused request) hands it to the base model once. Returns { text, sources,
    // content, stop_reason, model } or { error, status }.
    async ask({ system, user, model = null, max_tokens = 4000, effort = null, tools = null, label = 'ask' }) {
        if (this._overMonthlyBudget()) return { error: "this month's AI budget is used up" };
        const base = this._baseModel();
        let use = model || base;
        for (let attempt = 0; attempt < 2; attempt++) {
            const body = { model: use, max_tokens, system, messages: [{ role: 'user', content: user }] };
            if (effort) body.output_config = { effort };
            if (tools?.length) body.tools = tools;
            try {
                console.log(`Awaiting anthropic response from ${use} (${label})...`);
                const { content, stop_reason } = await this._create(body, undefined, false);
                console.log('Received.');
                return { text: finalText(content), sources: sourcesOf(content), content, stop_reason, model: use };
            } catch (err) {
                if (isSpendLimitError(err)) return { error: 'the API spend limit was reached', status: err?.status };
                if (use !== base && err?.status !== 400) {
                    console.warn(`[${label}] ${use} failed (${err?.status ?? 'no status'}: ${err?.message}); asking ${base} instead.`);
                    use = base;
                    continue;
                }
                console.warn(`[${label}] ${use} failed (${err?.status ?? 'no status'}: ${err?.message})`);
                return { error: String(err?.message || err), status: err?.status };
            }
        }
        return { error: 'no answer' };
    }

    // One question about pictures (JPEG buffers), on the base model, with no conversation, no
    // advisor and no upgrade: the cheapest way to look (about 900 input tokens a picture grid).
    // Spend is recorded like any other request.
    async sendImageRequest(systemMessage, text, imageBuffers, maxTokens = 1200) {
        if (this._overMonthlyBudget()) return 'The monthly budget is used up, so the pictures were not read.';
        const content = imageBuffers.map(b => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } }));
        content.push({ type: 'text', text });
        const body = { model: this._baseModel(), system: systemMessage, messages: [{ role: 'user', content }], max_tokens: maxTokens };
        if (this.params?.thinking) body.thinking = this.params.thinking;
        console.log(`Awaiting anthropic picture answer from ${body.model}...`);
        const { content: out, stop_reason } = await this._create(body, undefined, false);
        const t = this._extractText(out);
        if (!t) throw new Error(`no answer (stop_reason ${stop_reason})`);
        return t.trim();
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        const imageMessages = [...turns];
        imageMessages.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: systemMessage
                },
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: "image/jpeg",
                        data: imageBuffer.toString('base64')
                    }
                }
            ]
        });

        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Claude.');
    }
}
