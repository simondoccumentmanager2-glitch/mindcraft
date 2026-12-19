import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { NPCData } from './npc/data.js';
import settings from './settings.js';
import { recentChat, quotesIn, whoSaid, agoText, flat } from './saved_log.js';
import { keyWords } from './standing_orders.js';

// The limit the memory prompt asks for ($MEMORY_LIMIT in the profile's saving_memory prompt), and
// what a shortened memory aims under.
export const MEMORY_CHARS = 1200;
// A new memory up to this is kept as it is: the next save is told that the old memory is over the
// limit ($MEMORY_ROOM) and makes it shorter in the call it makes anyway. Over it, the AI writes a
// shorter version first (fitMemory). Live on 30 Nov, shortening everything over 1200 took a second
// call at every save from 17:59 to 18:07 (1421 to 1658 characters), about 1 cent each.
const MEMORY_SHORTEN_CHARS = 1400;
// Only a memory still over this after shortening loses its end.
const MEMORY_HARD_CHARS = 1600;
// A memory of fewer facts than this (one long sentence) is rewritten shorter instead of losing facts.
const MIN_FACTS_TO_PICK = 4;
// A fact this long is split at every sentence end, so a quote left open (a stray ") can't make the
// rest of the memory one fact.
const LONG_FACT = 400;
// A fact quoting what a friend said less than this ago stays when facts are dropped (unless a
// standing order keeps it), and so does a fact new in this save.
export const FRIEND_WORDS_KEEP_MS = 30 * 60 * 1000;
// A danger he learned, often the hard way, stays when the memory is trimmed (factNotes): live on 1 Dec
// at 14:54:28 the trim dropped "Old pit near (-550,61,-776) flooded, avoid." (where his air ran out at
// 14:36:45), "Water pocket near (-529,51..53,-791)." and "Lava at (-564,47,-768).", and kept "Backcraft_
// said "just cancel the tour. pause" (tour cancelled)."; two minutes later he dug beside a lava pocket.
// It is a place: a danger word with a spot. One that says the danger is gone ("now obsidian", "filled
// in") is a fact like any other, and so are a friend's quoted words and wishes with no spot ("never
// return toward cottage when told to stay away" is theirs, kept as theirs).
const DANGER = /\b(?:avoid|stay away|keep away|danger\w*|hazard\w*|lava|flood\w*|drown\w*|water pocket|trap(?:ped|s)?|cave-?in|drop-?off|cliff|ravine|suffocat\w*)\b/i;
const SPOT = /-?\d+(?:\.\.-?\d+)?\s*,\s*[xyz]?\s*-?\d+/i;
const SAFE_NOW = /\b(?:now (?:obsidian|filled|covered|safe|sealed|blocked|gone)|filled in|sealed off|made safe|no longer)\b/i;
const unquoted = (fact) => String(fact || '').replace(/"[^"]*"|\u201c[^\u201d]*\u201d/g, ' ');
export function isDangerFact(fact) {
    const f = unquoted(fact);
    return DANGER.test(f) && SPOT.test(f) && !SAFE_NOW.test(f);
}

// A result this long (a !viewArea grid, a !scan by level, a long code log) is cut down once he has
// answered it BIG_SEEN_REPLIES times: its start and end stay, with a line that says what was left out
// and that sending the command again shows all of it. Every chat request reads the whole conversation
// and every code request writes its own copy of it: live on 19 Dec from 12:46 to 12:50 the grids took
// his conversation from 23k to 74k tokens in 3 minutes, and the memory save sent 52k of it. The
// conversation changes from the cut turn on, so the next request writes those few turns again, once.
export const BIG_RESULT_CHARS = 4000;
export const BIG_SEEN_REPLIES = 2;
const BIG_KEEP_HEAD = 1200;
const BIG_KEEP_TAIL = 300;
// His plan's turn stays whole (Thinker.planTurnIfMissing and the !think answer).
const PLAN_TURN = /^YOUR PLAN\b|Your plan, which stays in your prompt/;
export function cutBigResult(text) {
    const s = String(text ?? '');
    if (s.length <= BIG_RESULT_CHARS) return s;
    let head = s.slice(0, BIG_KEEP_HEAD);
    const nl = head.lastIndexOf('\n');
    if (nl > BIG_KEEP_HEAD / 2) head = head.slice(0, nl);
    let tail = s.slice(-BIG_KEEP_TAIL);
    const nl2 = tail.indexOf('\n');
    if (nl2 >= 0 && nl2 < BIG_KEEP_TAIL / 2) tail = tail.slice(nl2 + 1);
    const left = s.length - head.length - tail.length;
    return `${head}\n[... ${left} more characters of this result are left out now that you have answered it: send the command again to see all of it.]\n${tail}`;
}
// Cuts, in place, the long system turns that BIG_SEEN_REPLIES of his replies have come after.
// Returns how many it cut.
export function cutAnsweredResults(turns) {
    let replies = 0, cut = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        if (t?.role === 'assistant') { replies++; continue; }
        if (replies < BIG_SEEN_REPLIES || t?.role !== 'system' || typeof t.content !== 'string') continue;
        if (t.content.length <= BIG_RESULT_CHARS || PLAN_TURN.test(t.content)) continue;
        const was = t.content.length;
        t.content = cutBigResult(t.content);
        cut++;
        console.log(`[history] cut an answered result from ${was} to ${t.content.length} characters: ${t.content.slice(0, 80).replace(/\n/g, ' ')}`);
    }
    return cut;
}

// His way back to where he lives stays too: live on 1 Dec at 15:15:31, in the nether at the start of
// a long goal, the trim dropped "Overworld portal frame x-509,y64..68,z-802..-799 (skill
// buildNetherPortal...)" and kept the long quote on building; by 15:19:16 his memory had no portal on
// either side. A portal, his base or home, his bed or spawn, with a spot (in the nether a height may be
// all he noted: "portal on small obsidian platform y86"). Not one that says it is gone.
const WAY_BACK = /\b(?:portals?|home|base|beds?|spawn(?:\s*point)?|respawn)\b/i;
const HEIGHT = /(?:^|[^a-z])y\s*=?\s*-?\d+/i;
const GONE = /\b(?:broken|destroyed|removed|gone|no longer)\b/i;
export function isWayBackFact(fact) {
    const f = unquoted(fact);
    return WAY_BACK.test(f) && (SPOT.test(f) || HEIGHT.test(f)) && !GONE.test(f);
}

// The facts of a memory, in order: its sentences, or its lines. Each keeps the space or line break
// after it, so what is left when some are dropped reads as before. A sentence ends at . ! or ? (a
// closing quote or bracket may follow) and a space: "x-578..-570" and "bed(-575,64,-746) (goToBed
// works)" stay whole, and "...before claiming arrival. goToCoordinates may stop short" is two facts.
// A friend's words stay one fact with who said them: a sentence end inside quotes doesn't split,
// nor does one between quotes in a row. Live on 1 Dec at 11:53:33, from 'Backcraft_: "ill advise
// when i need"; "I SAID YOU DECIDE." "STOP ASKING ME."' the last two quotes were facts of their
// own, with no name, and the AI picked them to drop; at 11:59 he set out to ask Simon again.
export function memoryFacts(text) {
    const s = String(text ?? '');
    const facts = [];
    const re = /(?<=[.!?]["'”’)\]]?)[ \t]+(?=\S)|\n+/g;
    let start = 0, m;
    while ((m = re.exec(s))) {
        const end = m.index + m[0].length;
        if (!m[0].includes('\n')) {
            const before = s.slice(start, m.index);
            if (openQuote(before)) continue; // a sentence end inside quoted words
            if (/["”]$/.test(before) && /^["“]/.test(s.slice(end))) continue; // the next quote in a row
        }
        if (s.slice(start, end).trim()) facts.push(s.slice(start, end));
        start = end;
    }
    if (s.slice(start).trim()) facts.push(s.slice(start));
    return facts.flatMap(f => (f.length >= LONG_FACT ? plainFacts(f) : [f]));
}

const openQuote = (t) => (t.match(/"/g) || []).length % 2 === 1 || (t.match(/“/g) || []).length > (t.match(/”/g) || []).length;

// Split at every sentence end, quotes or not.
function plainFacts(s) {
    const facts = [];
    const re = /(?<=[.!?]["'”’)\]]?)[ \t]+(?=\S)|\n+/g;
    let start = 0, m;
    while ((m = re.exec(s))) {
        const end = m.index + m[0].length;
        if (s.slice(start, end).trim()) facts.push(s.slice(start, end));
        start = end;
    }
    if (s.slice(start).trim()) facts.push(s.slice(start));
    return facts;
}

// Whether standing orders keep all of a fact, so it is safe to drop (History.factNotes). orders:
// { said, text } flattened, and words, the key words of each. One order has most of its words, or
// every quote in it is in an order and those orders have most of its other words too. One quote in
// an order is not enough: live on 1 Dec at 13:01:23, 'Backcraft_: "Shouts when upset; come when
// called; stop instantly when told; ..." "i only said dont dig inside the cottage..."; "remember to
// replant trees".' was marked kept, as the last two quotes are in orders, and the AI dropped it
// first with the wishes no order keeps. At 13:12:05 "you also need to enchant your diamond stuff..."
// went the same way, beside "it's not for me, it's for you", which an order keeps.
export function keptByOrders(fact, quotes, orders) {
    const most = (words, sets) => words.filter(w => sets.some(s => s.has(w))).length / words.length >= 0.7;
    const words = [...keyWords(fact)];
    if (words.length >= 3 && orders.some(o => most(words, [o.words]))) return true;
    if (!quotes.length) return false;
    const keepers = new Set();
    for (const q of quotes) {
        const f = flat(q);
        const these = orders.filter(o => o.said.includes(f) || o.text.includes(f));
        if (!these.length) return false;
        these.forEach(o => keepers.add(o));
    }
    const rest = [...keyWords(quotes.reduce((t, q) => t.split(q).join(' '), String(fact)))];
    return rest.length < 3 || most(rest, [...keepers].map(o => o.words));
}

// The lines after the ones a memory save summarizes, which stay in the conversation until the next
// save: a friend's words and his own, short, the newest that fit (command results are left out: they
// are long). The save sees what came after the turns it cuts, so it doesn't keep what they corrected.
// Live on 1 Dec at 12:59-13:13 he worked out at 13:12:54 that the pen "is north of here", and the
// memory saved at 13:13:03, from the turns before it, said "pen (-631,64,-733) is far to the south".
export const NEWER_LINE_CHARS = 200;
export const NEWER_CHARS = 1500;
export function newerLinesText(turns) {
    const lines = [];
    for (const t of turns || []) {
        if (t?.role !== 'user' && t?.role !== 'assistant') continue;
        const text = String(t.content ?? '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        lines.push((t.role === 'assistant' ? 'Your output: ' : 'User input: ') + (text.length > NEWER_LINE_CHARS ? text.slice(0, NEWER_LINE_CHARS - 1) + '…' : text));
    }
    const out = [];
    let len = 0;
    for (let i = lines.length - 1; i >= 0 && len + lines[i].length + 1 <= NEWER_CHARS; i--) {
        out.unshift(lines[i]);
        len += lines[i].length + 1;
    }
    if (!out.length) return '';
    return '\nNewer lines, still in your conversation (shortened, without command results; they are saved next time): '
        + "don't add their facts yet, but where they show that something you are saving is wrong or out of date, leave it out or fix it.\n"
        + out.join('\n');
}

// The fact numbers in the AI's answer to promptMemFactsToDrop, most deletable first: the first line
// that is only numbers ("12, 4, 20"), so the numbers in a coordinate or a quoted fact don't count.
export function factNumbers(answer, count) {
    const line = String(answer ?? '').split('\n').map(l => l.trim().replace(/^(delete|drop)[^:\d]*:\s*/i, ''))
        .find(l => /^\d+(\s*[,;]?\s*(and\s+)?\d+)*\.?$/i.test(l)) || '';
    return [...new Set((line.match(/\d+/g) || []).map(Number))].filter(n => n >= 1 && n <= count);
}

// What the memory prompt says about the room left ($MEMORY_ROOM). The AI can't count the characters
// it writes, so it is told the real length of the old memory against the limit. Live on 30 Nov, told
// only "limited to 1200 characters", it kept writing 1421-1658, as the old memory was already that long.
export function memoryRoomText(memory, limit = MEMORY_CHARS) {
    const len = String(memory ?? '').length;
    if (len === 0) return '';
    if (len > limit) {
        const over = len - limit;
        return `Your old memory below is ${len} characters, ${over} over the limit: the new memory must be at least ${over} characters `
            + `(${Math.ceil(over / len * 100)}%) shorter than the old one, with the new facts in it, so merge facts and drop the ones that matter least.`;
    }
    if (len > limit * 0.9)
        return `Your old memory below is ${len} characters, near the limit: to add new facts, merge facts and drop the ones that matter least.`;
    return `Your old memory below is ${len} characters, so about ${limit - len} are left for new facts.`;
}


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';
        // Whether load() has run: only then may an exit save write the file (init_agent.js), so a
        // stop during start-up can't put an empty memory over the saved one.
        this.loaded = false;

        // Maximum number of messages to keep in context before saving chunk to memory
        // (MAX_MESSAGES from the environment arrives as text)
        this.max_messages = Number(settings.max_messages) || 15;

        // Number of messages to remove from current history and save into memory. Ten always stay.
        // Each save changes the start of the conversation and the memory, so the next request can't
        // read the conversation from the cache (claude.js); a bigger chunk means fewer such misses.
        // Live on 30 Nov it was 5 of 15, which saved memory every 10-20 seconds in busy play; at 10 of
        // 20 it was every 20-60 seconds, about 1 reply in 4, each re-reading 2,700-3,400 tokens at
        // write price. At 20 of 30 that halves, and the 10 extra turns are read from the cache.
        // Live on 1 Dec 20 of 30 still saved 118 times in 4.8 hours (every 30 s in busy goal play),
        // about a quarter of the spend: 60 of 70 (settings.js) saves a third as often.
        this.summary_chunk_size = Math.max(5, this.max_messages - 10);
        // Said at start, so the logs show which setting is live (SETTINGS_JSON can override settings.js).
        console.log(`[memory] keeps up to ${this.max_messages} messages and saves memory every ${this.summary_chunk_size}`);
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    getHistory() { // expects an Examples object
        return JSON.parse(JSON.stringify(this.turns));
    }

    // The new memory text for these turns, or null to keep the memory the bot has. newer: the turns
    // after them, which stay in the conversation (newerLinesText).
    async newMemory(turns, newer = []) {
        console.log("Storing memories...");
        const summary = String(await this.agent.prompter.promptMemSaving(turns, newer) || '').trim();
        if (!summary) {
            // The AI could not answer (an API error, or a spend limit was reached): keep the
            // memory the bot has instead of replacing it with nothing.
            console.warn('Memory summary came back empty; keeping the previous memory.');
            return null;
        }
        return await this.fitMemory(summary);
    }

    // A new memory within the limit, without losing its newest facts. The summary adds what just
    // happened at the end, so cutting the end lost exactly that: live on 30 Nov every save from
    // 15:09 to 15:42 was over 1200 characters and cut, the enchanting table he built at 15:21 was
    // cut from it at 15:29, and at 15:33 he told the player he had no table. Far over the limit,
    // the AI writes a shorter version (promptMemShortening); the end is cut, at the end of a
    // sentence, only if that version is still too long.
    async fitMemory(summary) {
        if (summary.length <= MEMORY_SHORTEN_CHARS) {
            console.log(`[memory] the new memory is ${summary.length} characters (the limit is ${MEMORY_CHARS}).`);
            return summary;
        }
        const facts = memoryFacts(summary);
        if (facts.length >= MIN_FACTS_TO_PICK && this.agent.prompter.promptMemFactsToDrop) {
            summary = await this.dropFacts(summary, facts);
        } else {
            let shorter = '';
            try {
                shorter = String(await this.agent.prompter.promptMemShortening(summary, MEMORY_CHARS) || '').trim();
            } catch (err) {
                console.warn('[memory] shortening the memory failed:', err?.message || err);
            }
            console.log(`[memory] the new memory was ${summary.length} characters, over ${MEMORY_SHORTEN_CHARS} (the limit is ${MEMORY_CHARS}), and the AI rewrote it to ${shorter ? shorter.length : '(no answer)'}.`);
            if (shorter && shorter.length < summary.length) summary = shorter;
        }
        if (summary.length <= MEMORY_HARD_CHARS) return summary;
        const cut = summary.slice(0, MEMORY_HARD_CHARS);
        const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf('.\n'));
        const kept = end > MEMORY_HARD_CHARS / 2 ? cut.slice(0, end + 1) : cut;
        this.agent.experience?.record?.('memory_dropped', { facts: [summary.slice(kept.length).trim()] });
        return kept + ` (Memory over ${MEMORY_HARD_CHARS} characters, so its end was cut.)`;
    }

    // Far over the limit: the AI names the facts that matter least, and they go, in its order, until
    // the memory is a tenth under the limit (room for the next saves' new facts). The other facts stay
    // word for word. With no usable answer the memory stays as it is (the hard limit still applies).
    // Facts new in this save, and a friend's words from the last half hour, stay (factNotes) unless
    // the memory would still be over MEMORY_SHORTEN_CHARS without dropping them. Live on 1 Dec, the
    // AI picked Simon's newest words in four of six drops (11:50 to 12:01), "feeding it is not
    // necessary" a minute after he said it. What goes is kept in his saved log, where !recall finds it.
    async dropFacts(summary, facts) {
        const target = Math.round(MEMORY_CHARS * 0.9);
        const need = summary.length - target;
        let notes = facts.map(() => ({ text: '', keep: false }));
        try {
            notes = this.factNotes(facts);
        } catch (err) {
            console.warn('[memory] could not read which facts are new or a friend\'s words:', err?.message || err);
        }
        let answer = '';
        try {
            answer = await this.agent.prompter.promptMemFactsToDrop(facts.map(f => f.trim()), MEMORY_CHARS, need, summary.length, notes.map(n => n.text));
        } catch (err) {
            console.warn('[memory] asking which facts to drop failed:', err?.message || err);
        }
        const order = factNumbers(answer, facts.length).map(n => n - 1);
        const drop = new Set();
        let freed = 0;
        for (const i of order) {
            if (freed >= need) break;
            if (notes[i]?.keep) continue;
            drop.add(i);
            freed += facts[i].length;
        }
        // Still far over: the ones it named that were to stay go too, in its order.
        const kept_back = order.filter(i => notes[i]?.keep && !drop.has(i));
        for (const i of kept_back) {
            if (summary.length - freed <= MEMORY_SHORTEN_CHARS) break;
            drop.add(i);
            freed += facts[i].length;
        }
        const head = `[memory] the new memory was ${summary.length} characters, over ${MEMORY_SHORTEN_CHARS} (the limit is ${MEMORY_CHARS})`;
        if (!drop.size) {
            console.log(`${head}; the AI named no facts to drop${String(answer ?? '').trim() ? ` (it said "${String(answer).trim().slice(0, 80)}")` : ''}, so it was kept.`);
            return summary;
        }
        const left = facts.filter((_, i) => !drop.has(i)).join('').trim();
        const cut = (t) => t.length > 70 ? t.slice(0, 67) + '...' : t;
        const spared = kept_back.filter(i => !drop.has(i));
        console.log(`${head}; dropped ${drop.size} of its ${facts.length} facts the AI said matter least, so it is ${left.length} now: `
            + [...drop].map(i => `"${cut(facts[i].trim())}"`).join(' ')
            + (spared.length ? `. It also named ${spared.length} that stay (${spared.map(i => notes[i].text).join('; ')}): ${spared.map(i => `"${cut(facts[i].trim())}"`).join(' ')}` : ''));
        this.agent.experience?.record?.('memory_dropped', { facts: [...drop].sort((x, y) => x - y).map(i => facts[i].trim()) });
        return left;
    }

    // For each fact of a new memory: a note for the AI that picks what to drop, and whether it stays.
    // A fact that quotes a friend says who said it and how long ago (from his saved log); one a
    // standing order already keeps says so, as it is safe to drop; one that no fact of the memory
    // before covers is new in this save. New facts, and a friend's words from the last half hour, stay.
    factNotes(facts, now = Date.now()) {
        const before = String(this.memory ?? '');
        const termsOf = (t) => [...keyWords(t), ...new Set(String(t).match(/-?\d+/g) || [])];
        const old_facts = memoryFacts(before).map(f => new Set(termsOf(f)));
        const dir = this.agent.experience?.dir || `./bots/${this.name}`;
        const chat = facts.some(f => quotesIn(f).length) ? recentChat(dir) : [];
        const orders = (this.agent.orders?.orders || []).map(o => ({ said: flat(o.said), text: flat(o.text), words: keyWords(`${o.text} ${o.said} ${o.from || ''}`) }));
        return facts.map(f => {
            const quotes = quotesIn(f);
            if (keptByOrders(f, quotes, orders)) return { text: 'one of your standing orders already keeps this', keep: false };
            let said = null;
            for (const q of quotes) {
                const e = whoSaid(chat, q, this.name);
                if (e && (!said || e.t > said.t)) said = e;
            }
            // New: no fact of the memory before has half its words and numbers (the save keeps old
            // facts close to word for word, or merges them).
            const terms = termsOf(f);
            const fresh = old_facts.length > 0 && terms.length >= 2
                && !old_facts.some(o => terms.filter(x => o.has(x)).length / terms.length >= 0.5);
            const age = said ? now - Date.parse(said.t) : Infinity;
            const danger = isDangerFact(f);
            const way_back = !danger && isWayBackFact(f);
            const keep = fresh || age < FRIEND_WORDS_KEEP_MS || danger || way_back;
            const parts = [];
            if (said) parts.push(`${said.from} said this ${agoText(age)}`);
            if (fresh) parts.push('new in this save');
            if (danger) parts.push('a danger to stay away from');
            if (way_back) parts.push('your way back to where you live');
            return { text: parts.length ? parts.join(', ') + (keep ? ', so it stays' : '') : '', keep };
        });
    }

    async summarizeMemories(turns) {
        const memory = await this.newMemory(turns);
        if (memory === null) return;
        this.memory = memory;
        console.log("Memory updated to: ", this.memory);
    }

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
    }

    async add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        this.turns.push({role, content});
        try { cutAnsweredResults(this.turns); } catch (err) { console.warn('[history] could not cut old results:', err?.message || err); }

        if (this.turns.length >= this.max_messages && !this.saving) {
            // The turns being summarized stay in the conversation until their summary is back, then
            // leave it in the same step as the memory changes. Both change the start of the chat
            // prompt, and adds are mostly not awaited: apart, a reply asked for while the summary
            // was being written re-read the conversation once for each (live on 30 Nov, 14:42:28
            // and 14:42:31).
            let n = Math.min(this.summary_chunk_size, this.turns.length);
            while (n < this.turns.length && this.turns[n].role === 'assistant')
                n++; // what stays starts with a system/user message
            const chunk = this.turns.slice(0, n);
            this.saving = true;
            let memory = null;
            try {
                memory = await this.newMemory(chunk, this.turns.slice(n));
            } finally {
                this.saving = false;
            }
            if (this.turns[0] !== chunk[0]) return; // the history was cleared meanwhile
            this.turns.splice(0, n);
            if (memory !== null) {
                this.memory = memory;
                console.log("Memory updated to: ", this.memory);
            }
            // Saved now, not with the next message: live on 30 Nov the memory written at 19:18:08
            // came while he stood frozen, nothing was saved after it, and the restart at 19:47
            // loaded the older memory (dead cane spots back, a player's wording lost).
            this.save();
            await this.appendFullHistory(chunk);
        }
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                turns: this.turns,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                self_prompt_origins: this.agent.self_prompter.isStopped() ? [] : (this.agent.self_prompter.origins || []),
                taskStart: this.agent.task.taskStartTime,
                last_sender: this.agent.last_sender,
                // places saved with !rememberHere, so they survive a restart too
                memory_bank: this.agent.memory_bank ? this.agent.memory_bank.getJson() : {}
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                this.loaded = true;
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this.memory = data.memory || '';
            this.turns = data.turns || [];
            if (data.memory_bank && this.agent.memory_bank)
                this.agent.memory_bank.loadJson(data.memory_bank);
            console.log('Loaded memory:', this.memory);
            this.loaded = true;
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this.memory = '';
    }
}