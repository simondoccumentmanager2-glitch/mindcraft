import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { gameFactsText } from './game_facts.js';

// Research: he asks a question and gets a short answer with the pages it came from. Free sources
// first: the game's own data for the server's version (game_facts.js, always added), then his
// saved answers from earlier lookups. Otherwise one request to the code model's base model
// (Sonnet) with the web search and web fetch tools, limited to the trusted sites below (Simon's
// list, 30 Nov: "not the whole web for now. just a bigger basket of trusted sites"), told the
// server's version. The answer is kept for 30 days, so asking again costs nothing.
//
// Settings in the profile, all optional: "research": { "sites": [...], "web_per_day": 20,
// "think_per_day": 12, "effort": "low" }.

export const DEFAULT_SITES = [
    'minecraft.wiki',             // the community wiki
    'minecraft.net',              // Mojang: help.minecraft.net, articles, patch notes
    'bugs.mojang.com',            // known bugs
    'docs.papermc.io',            // the server software
    'github.com/PrismarineJS',    // mineflayer and the libraries the bot runs on
    'prismarinejs.github.io',
    'gaming.stackexchange.com',   // answered questions
    'digminecraft.com',           // recipes and guides
];
const WEB_PER_DAY = 20;
const KEEP_DAYS = 30;
const MAX_SAVED = 300;
const MAX_ANSWER_CHARS = 900;

const STOP = new Set(('a an the to of and or for in on at by with is are be it its your you that this so as from not no if when then than '
    + 'do does did how what which who where why can could should would will i me my we our get got make made need use used there here '
    + 'about into any some much many more most best way ways work works one minecraft java edition version').split(' '));

// The words that carry a question's meaning, singular, for matching saved answers.
export function keyWords(text) {
    const words = String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1 && !STOP.has(w));
    return [...new Set(words.map(w => w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))];
}

// How alike two questions are, 0 to 1: shared meaning words over all of them, or over the
// shorter one's when it has at least 3 (a question asked more briefly is still the same one).
export function questionMatch(a, b) {
    const x = keyWords(a), y = keyWords(b);
    if (!x.length || !y.length) return 0;
    const shared = x.filter(w => y.includes(w)).length;
    const jac = shared / (x.length + y.length - shared);
    const shorter = Math.min(x.length, y.length);
    return Math.max(jac, shorter >= 3 ? shared / shorter * 0.9 : 0);
}

const today = (now) => new Date(now).toISOString().slice(0, 10);

export class Research {
    constructor(agent, dir = null) {
        this.agent = agent;
        this.fp = `${dir || `./bots/${agent.name}/learned`}/research.json`;
        this.state = this._load();
        this.busy = false;
    }

    settings() {
        return this.agent?.prompter?.profile?.research || {};
    }

    sites() {
        const s = this.settings().sites;
        return Array.isArray(s) && s.length ? s.map(String) : DEFAULT_SITES;
    }

    version() {
        return this.agent?.bot?.version || 'unknown';
    }

    _load() {
        try {
            if (existsSync(this.fp)) {
                const s = JSON.parse(readFileSync(this.fp, 'utf8'));
                return { answers: Array.isArray(s.answers) ? s.answers : [], days: s.days && typeof s.days === 'object' ? s.days : {} };
            }
        } catch (err) {
            console.warn('[research] could not read saved answers:', err.message);
        }
        return { answers: [], days: {} };
    }

    _save() {
        try {
            mkdirSync(this.fp.replace(/\/[^/]+$/, ''), { recursive: true });
            writeFileSync(this.fp + '.tmp', JSON.stringify(this.state, null, 2));
            renameSync(this.fp + '.tmp', this.fp);
        } catch (err) {
            console.warn('[research] could not save answers:', err.message);
        }
    }

    // Uses per UTC day, kept on the volume so a restart doesn't reset them: kind is 'web' or 'think'.
    used(kind, now = Date.now()) {
        return this.state.days[today(now)]?.[kind] || 0;
    }

    count(kind, now = Date.now()) {
        const d = today(now);
        this.state.days = Object.fromEntries(Object.entries(this.state.days).filter(([k]) => k >= today(now - 7 * 86400000)));
        this.state.days[d] = { ...(this.state.days[d] || {}), [kind]: this.used(kind, now) + 1 };
        this._save();
    }

    limit(kind) {
        const s = this.settings();
        const n = kind === 'think' ? s.think_per_day : s.web_per_day;
        return Number.isFinite(n) ? n : kind === 'think' ? 12 : WEB_PER_DAY;
    }

    // The saved answer to the same question (same version, under KEEP_DAYS old), or null.
    saved(question, now = Date.now()) {
        const fresh = this.state.answers.filter(a => now - Date.parse(a.t) < KEEP_DAYS * 86400000 && a.version === this.version());
        let best = null, score = 0;
        for (const a of fresh) {
            const s = questionMatch(question, a.q);
            if (s > score) { best = a; score = s; }
        }
        return score >= 0.6 ? best : null;
    }

    // Saved answers that touch on the text, best first, for a step back (free context).
    related(text, n = 3, now = Date.now()) {
        return this.state.answers
            .filter(a => now - Date.parse(a.t) < KEEP_DAYS * 86400000)
            .map(a => ({ a, s: questionMatch(text, a.q) }))
            .filter(x => x.s >= 0.25)
            .sort((x, y) => y.s - x.s)
            .slice(0, n)
            .map(x => x.a);
    }

    _remember(question, answer, sources, cost, now = Date.now()) {
        this.state.answers = this.state.answers.filter(a => questionMatch(a.q, question) < 0.9);
        this.state.answers.push({ q: String(question).slice(0, 300), answer, sources, t: new Date(now).toISOString(), version: this.version(), cost_usd: cost });
        this.state.answers = this.state.answers.slice(-MAX_SAVED);
        this._save();
    }

    static sourcesLine(sources) {
        return sources?.length ? `\nSources: ${sources.map(s => String(s.url).replace(/^https?:\/\//, '')).join(', ')}` : '';
    }

    tools(sites = this.sites()) {
        return [
            { type: 'web_search_20260209', name: 'web_search', max_uses: 3, allowed_domains: sites },
            { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2, allowed_domains: sites, max_content_tokens: 8000, citations: { enabled: true } },
        ];
    }

    system() {
        const v = this.version();
        return `You look things up for a bot that plays Minecraft Java Edition ${v} on a multiplayer server with its friends.
Search only the trusted sites you are given. Read the most relevant page when the search results don't settle it.
Answer the question with facts: numbers, conditions, recipes, how a mechanic works, and anything that differs in ${v} from other versions. When the question asks how something is done, say how it is done in the game.
Write at most 120 words of plain sentences. Don't tell the bot what it should do next; it decides that.
If the sites don't answer it, say what you found and that the rest is unknown. Never guess.`;
    }

    // Answers a question. Returns the text for the bot.
    async ask(question, now = Date.now()) {
        question = String(question || '').trim();
        if (question.length < 4) return 'Research needs a question, like !research("how do bookshelves raise enchanting levels").';
        const version = this.version();
        const facts = version !== 'unknown' ? gameFactsText(version, question, { max: 3, maxChars: 1500 }) : '';
        const hit = this.saved(question, now);
        if (hit) {
            console.log(`[research] saved answer for "${question}" (asked as "${hit.q}" on ${hit.t.slice(0, 10)})`);
            return `Research (your saved answer from ${hit.t.slice(0, 10)}, free): ${hit.answer}${Research.sourcesLine(hit.sources)}${facts ? '\n' + facts : ''}`;
        }
        if (this.used('web', now) >= this.limit('web')) {
            const why = `You have used today's ${this.limit('web')} web lookups.`;
            return facts ? `${why} What the game's own data says:\n${facts}` : `${why} Use what you know, !lookup for game data, or ask your friend.`;
        }
        if (this.busy) return 'A lookup is already running; wait for its answer.';
        const model = this.agent?.prompter?.code_model;
        if (typeof model?.ask !== 'function') return facts || 'Research is not available with this model.';
        this.busy = true;
        this.count('web', now);
        const goal = this.agent?.self_prompter && !this.agent.self_prompter.isStopped() ? this.agent.self_prompter.prompt : '';
        const user = `Question: ${question}\n${goal ? `What the bot is working on: ${String(goal).slice(0, 400)}\n` : ''}${facts ? `\n${facts}\n` : ''}`;
        const spend0 = this.agent?.experience?.spendNow?.();
        try {
            let sites = this.sites();
            let r = await model.ask({ system: this.system(), user, tools: this.tools(sites), max_tokens: 4000, effort: this.settings().effort || 'low', label: 'research' });
            if (r.error && r.status === 400 && sites.some(s => s.includes('/'))) {
                // A site with a path (github.com/PrismarineJS) may not be accepted: ask again without those.
                console.warn(`[research] the request was refused (${r.error}); asking again without the sites that have a path.`);
                sites = sites.filter(s => !s.includes('/'));
                r = await model.ask({ system: this.system(), user, tools: this.tools(sites), max_tokens: 4000, effort: this.settings().effort || 'low', label: 'research' });
            }
            const spend1 = this.agent?.experience?.spendNow?.();
            const cost = spend0 != null && spend1 != null ? Math.round((spend1 - spend0) * 1e4) / 1e4 : null;
            if (r.error || !r.text) {
                console.warn(`[research] "${question}" failed: ${r.error || 'no answer'}`);
                return `Research failed (${r.error || 'no answer'}).${facts ? ` What the game's own data says:\n${facts}` : ''}`;
            }
            const answer = r.text.length > MAX_ANSWER_CHARS ? r.text.slice(0, MAX_ANSWER_CHARS) + '…' : r.text;
            this._remember(question, answer, r.sources || [], cost, now);
            console.log(`[research] "${question}" (${r.model}${cost != null ? `, $${cost}` : ''}): ${answer.replace(/\n/g, ' ')}${Research.sourcesLine(r.sources).replace(/\n/g, ' ')}`);
            return `Research: ${answer}${Research.sourcesLine(r.sources)}${facts ? '\n' + facts : ''}`;
        } finally {
            this.busy = false;
        }
    }
}
