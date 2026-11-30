import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from 'fs';
import path from 'path';

// Prices in USD per 1M tokens, copied from https://platform.claude.com/docs/en/about-claude/pricing
// on 2026-11-29. Override them in the profile ("prices") if Anthropic changes them.
// cache_write is the 5-minute cache write, 1.25x input (the prompt-caching docs; Sonnet 5.5's
// $2.50 is listed directly), and cache_write_1h the 1-hour one, 2x input (the code prompt's start
// uses it; see stable_cache_ttl in claude.js).
export const DEFAULT_PRICES = {
    'claude-haiku-5-5': {
        input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125, cache_write_1h: 0.20,
        // "Claude Haiku 5.5 (prompts over 100,000 tokens)"
        long_context_over: 100000,
        long: { input: 0.50, output: 2.50, cache_read: 0.05, cache_write: 0.625, cache_write_1h: 1.00 },
    },
    'claude-sonnet-5-5': { input: 2.00, output: 10.00, cache_read: 0.10, cache_write: 2.50, cache_write_1h: 4.00 },
    'claude-opus-5-5': { input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 5.00, cache_write_1h: 8.00 },
};

// The web search tool costs $10 per 1,000 searches on top of the tokens (the pricing page, and
// the list cost Managed Agents reports). Reading a page costs only its tokens.
export const WEB_SEARCH_USD = 0.01;

// Used for any model without a known price, so the budget errs on the side of stopping early.
const UNKNOWN_MODEL_PRICE = { input: 10.00, output: 50.00, cache_read: 1.00, cache_write: 20.00 };

function monthKey(date = new Date()) {
    return date.toISOString().slice(0, 7); // UTC year-month, e.g. "2026-11"
}

function emptyMonth(month) {
    return { month, total_usd: 0, executor_usd: 0, advisor_usd: 0, requests: 0, advisor_calls: 0, by_day: {} };
}

// Keeps a record of what every API response cost, in one file per month: <dir>/2026-11.jsonl,
// one JSON line per response. Bots only ever append whole lines, so several bots (each runs in
// its own process) can share the files without overwriting each other's records. The month's
// spend is the sum of its file, which each process reads incrementally.
export class SpendTracker {
    constructor(dir = './bots/spend', prices = {}) {
        this.dir = dir;
        this.prices = { ...DEFAULT_PRICES, ...prices };
        this.warned = new Set();
        this._seen = { month: null, offset: 0, partial: '', totals: null };
        this._unsaved = emptyMonth(null); // spend this process could not write to the file
    }

    _file(month) {
        return path.join(this.dir, `${month}.jsonl`);
    }

    _priceFor(model, inputTokens) {
        // The exact name, or else the longest known name it starts with (such as a dated model ID).
        let price = this.prices[model];
        if (!price && model) {
            const known = Object.keys(this.prices).filter((k) => model.startsWith(k));
            known.sort((a, b) => b.length - a.length);
            if (known.length) price = this.prices[known[0]];
        }
        if (!price) {
            if (!this.warned.has(model)) {
                console.warn(`[spend] No price known for ${model}; counting it at $${UNKNOWN_MODEL_PRICE.input}/$${UNKNOWN_MODEL_PRICE.output} per 1M tokens. Add it to "prices" in the profile.`);
                this.warned.add(model);
            }
            return UNKNOWN_MODEL_PRICE;
        }
        if (price.long && price.long_context_over && inputTokens > price.long_context_over)
            return price.long;
        return price;
    }

    // Cost in USD of one block of usage numbers, as the Messages API reports them.
    costOf(model, usage) {
        if (!usage) return 0;
        const input = usage.input_tokens || 0;
        const output = usage.output_tokens || 0;
        const cacheRead = usage.cache_read_input_tokens || 0;
        const cacheWrite = usage.cache_creation_input_tokens || 0;
        // The 1-hour part of the writes (usage.cache_creation splits them by duration).
        const write1h = Math.min(cacheWrite, usage.cache_creation?.ephemeral_1h_input_tokens || 0);
        const p = this._priceFor(model, input + cacheRead + cacheWrite);
        const p1h = p.cache_write_1h ?? 2 * p.input;
        const searches = usage.server_tool_use?.web_search_requests || 0;
        return (input * p.input + output * p.output + cacheRead * p.cache_read
            + (cacheWrite - write1h) * p.cache_write + write1h * p1h) / 1e6
            + searches * (typeof this.prices.web_search_usd === 'number' ? this.prices.web_search_usd : WEB_SEARCH_USD);
    }

    // This month's totals for all bots sharing the folder.
    current() {
        const month = monthKey();
        if (this._seen.month !== month)
            this._seen = { month, offset: 0, partial: '', totals: emptyMonth(month) };
        let fd;
        try {
            fd = openSync(this._file(month), 'r');
        } catch (err) {
            if (err.code !== 'ENOENT') console.warn('[spend] Could not read spend file:', err.message);
            return this._withUnsaved(month);
        }
        try {
            const size = fstatSync(fd).size;
            if (size > this._seen.offset) {
                const buf = Buffer.alloc(size - this._seen.offset);
                const n = readSync(fd, buf, 0, buf.length, this._seen.offset);
                this._seen.offset += n;
                const lines = (this._seen.partial + buf.subarray(0, n).toString('utf8')).split('\n');
                this._seen.partial = lines.pop(); // a line still being written, finished next time
                for (const line of lines) this._add(line);
            }
        } finally {
            closeSync(fd);
        }
        return this._withUnsaved(month);
    }

    _withUnsaved(month) {
        const t = { ...this._seen.totals, by_day: { ...this._seen.totals.by_day } };
        if (this._unsaved.month === month) {
            for (const k of ['total_usd', 'executor_usd', 'advisor_usd', 'requests', 'advisor_calls']) t[k] += this._unsaved[k];
            const today = new Date().toISOString().slice(0, 10); // unsaved spend is counted as today's
            t.by_day[today] = (t.by_day[today] || 0) + this._unsaved.total_usd;
        }
        return t;
    }

    _add(line) {
        if (!line.trim()) return;
        let e;
        try {
            e = JSON.parse(line);
        } catch (err) {
            console.warn('[spend] Skipping an unreadable line in the spend file.');
            return;
        }
        const t = this._seen.totals;
        const cost = (e.executor_usd || 0) + (e.advisor_usd || 0);
        t.executor_usd += e.executor_usd || 0;
        t.advisor_usd += e.advisor_usd || 0;
        t.total_usd += cost;
        const day = String(e.t || '').slice(0, 10); // UTC day, for the daily share in claude.js
        if (day) t.by_day[day] = (t.by_day[day] || 0) + cost;
        t.requests += 1;
        t.advisor_calls += e.advisor_calls || 0;
    }

    // Records one API response. The top-level usage counts only the executor's tokens;
    // advisor sub-inferences are listed in usage.iterations with type "advisor_message"
    // and are billed at the advisor model's rates.
    // https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool
    record(executorModel, advisorModel, usage) {
        const executor_usd = this.costOf(executorModel, usage);
        let advisor_usd = 0;
        let advisor_calls = 0;
        for (const it of usage?.iterations || []) {
            if (it?.type === 'advisor_message') {
                advisor_usd += this.costOf(it.model || advisorModel, it);
                advisor_calls++;
            }
        }
        const entry = { t: new Date().toISOString(), model: executorModel, executor_usd, advisor_usd, advisor_calls };
        try {
            mkdirSync(this.dir, { recursive: true });
            appendFileSync(this._file(monthKey()), JSON.stringify(entry) + '\n'); // one write per line
        } catch (err) {
            // still counted against the budget for as long as this process runs
            console.warn('[spend] Could not save spend file:', err.message);
            const month = monthKey();
            if (this._unsaved.month !== month) this._unsaved = emptyMonth(month);
            this._unsaved.executor_usd += executor_usd;
            this._unsaved.advisor_usd += advisor_usd;
            this._unsaved.total_usd += executor_usd + advisor_usd;
            this._unsaved.requests += 1;
            this._unsaved.advisor_calls += advisor_calls;
        }
        return { executor_usd, advisor_usd, advisor_calls, month: this.current() };
    }
}
