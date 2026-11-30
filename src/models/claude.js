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

export class Claude {
    static prefix = 'anthropic';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        // Copy so the companion-only options below can be removed from the request body
        // without changing the profile object Mindcraft saves.
        this.params = { ...(params || {}) };

        this.advisor = this.params.advisor || null; // { model, max_uses, max_tokens, monthly_usd, instructions }
        this.budget = this.params.budget || null;   // { monthly_usd, by_month: {"2026-11": 20}, message, dir }
        // A stronger model to use while this month's spend is below an even pace through the month
        // (cap x share of the month gone by), so budget left over buys better answers, and the
        // cheaper base model takes over again once spending catches up: { model, pace, params }.
        // upgrade.params replace the base params for the stronger model (each model accepts
        // different settings: Sonnet 5.5 rejects thinking "disabled" and wants "between_tools").
        this.upgrade = this.params.upgrade || null;
        this.upgrade_off_reason = null; // set when the stronger model refused a request; base model until restart
        const prices = this.params.prices || {};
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
        this.supportsCacheSplit = true; // see _system()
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

    // The model for the next request. Each UTC day gets an even split of what is left of this
    // month's cap over the days left (today included). The stronger model is used while today's
    // spend is under upgrade.share of that (default half), and the base model after that, so the
    // rest of the day's split is kept for the cheap model and the bot lasts the whole day.
    _pickModel(date = new Date()) {
        const base = this._baseModel();
        const cap = this._monthlyCap(date);
        if (!this.upgrade?.model || this.upgrade_off_reason || !this.tracker || !cap) return base;
        const cur = this.tracker.current();
        const today = cur.by_day?.[date.toISOString().slice(0, 10)] || 0;
        const y = date.getUTCFullYear(), m = date.getUTCMonth();
        const daysLeft = new Date(Date.UTC(y, m + 1, 0)).getUTCDate() - date.getUTCDate() + 1;
        const dayBudget = Math.max(0, cap - (cur.total_usd - today)) / daysLeft;
        return today < dayBudget * (this.upgrade.share ?? 0.5) ? this.upgrade.model : base;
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

    _recordSpend(usages, used_advisor, model) {
        if (!this.tracker) return;
        for (const usage of usages) {
            const r = this.tracker.record(model, used_advisor ? this.advisor.model : null, usage);
            const m = r.month;
            let line = `[spend] ${model} $${r.executor_usd.toFixed(5)}`;
            if (usage.cache_read_input_tokens || usage.cache_creation_input_tokens)
                line += ` (cache read ${usage.cache_read_input_tokens || 0}, write ${usage.cache_creation_input_tokens || 0}, uncached ${usage.input_tokens || 0})`;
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
        const blocks = [{ type: 'text', text: stable, cache_control: { type: 'ephemeral' } }];
        if (rest.trim()) blocks.push({ type: 'text', text: rest });
        return blocks;
    }

    async sendRequest(turns, systemMessage) {
        const messages = strictFormat(turns);
        // Two turns can race (a player's message or a restart notice is added while another
        // turn's reply is being stored), so the history can end on Yosi's own reply. Current
        // Claude models treat a final assistant message as a prefill and reject the request with
        // a 400 ("This model does not support assistant message prefill"), so end on a user turn.
        if (messages.length > 0 && messages[messages.length - 1].role === 'assistant') {
            console.log('[claude] history ended on an assistant turn; added a user turn so the request is valid');
            messages.push({ role: 'user', content: 'SYSTEM: Continue.' });
        }
        let res = null;

        if (this._overMonthlyBudget()) {
            console.warn('[spend] Monthly budget reached; not calling the API.');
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
        // Utility prompts (sent with no turns, such as memory notes) are simple: always the base model.
        let model = turns.length === 0 ? base : this._pickModel();
        let upgraded = model !== base;
        let params = upgraded ? { ...this.params, ...(this.upgrade.params || {}) } : this.params;
        const toBase = () => { model = base; params = this.params; upgraded = false; };
        const buildBody = (with_advisor) => {
            const body = {
                model,
                system: this._system(with_advisor
                    ? `${systemMessage}\n\n${this.advisor.instructions || DEFAULT_ADVISOR_INSTRUCTIONS}`
                    : systemMessage),
                messages: messages,
                ...(params || {})
            };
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
        // Up to three tries: the upgrade and the advisor can each be dropped once.
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                console.log(`Awaiting anthropic response from ${model}${upgraded ? ' (upgrade: under budget pace)' : ''}${use_advisor ? ` (advisor: ${this.advisor.model})` : ''}...`);
                const options = use_advisor ? { headers: { 'anthropic-beta': ADVISOR_BETA } } : undefined;
                const { content, stop_reason } = await this._create(buildBody(use_advisor), options, use_advisor);

                console.log('Received.')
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
                if (text) {
                    res = text;
                } else if (text === '') {
                    // Only whitespace: the model chose to say nothing (the prompt asks for a tab then).
                    // Mindcraft reads an empty answer as "say nothing"; never put a filler line in chat.
                    res = '';
                } else {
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
                    res = this._budgetReply(turns);
                    break;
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
                console.log(err);
                break;
            }
        }
        return res;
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
