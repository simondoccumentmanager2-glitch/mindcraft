// Standing orders: what a friend told him to always or never do, kept in a list of their own, apart
// from the memory notes. The memory is rewritten on every save and trimmed to fit, and the look-back
// drops notes that look stale, so an order could vanish: live on 30 Nov at 19:56:36 Simon said
// "remember. dont kill them. you're making a cow pen", and by 20:35 neither the memory nor anything
// else had it, while the look-back had dropped "slaughter only when many, keep >=2" as stale.
//
// This list survives restarts and is never trimmed. It is shown in every chat and coding prompt and
// when he steps back to think, and a command an order is about (its FOR line: the commands, and the
// things it names) is held once so he checks it first. Only a friend's words add, change or lift an order: a line with an order word in it
// ("don't", "never", "always", "from now on", "remember"...), or one about the same things as an
// order already kept, goes to a short check by the chat model, which answers ADD, REPLACE, DROP or
// NONE. The friend's own words are kept with each order, so a paraphrase can't drift from them.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync } from 'fs';

// Words that often start a lasting order, or lift one. The check decides; these only pick the lines to ask about.
export const ORDER_WORDS = /\b(don'?t|dont|do not|never|always|from now on|remember|rule|unless|no more|any ?more|no longer|whenever|every ?time|each time|make sure|stop \w+ing|no \w+ing|you can|you may|allowed|forget|(?:it'?s|its) (?:ok|okay|fine|alright) to)\b/i;
export const SHOW_AGAIN_MS = 20 * 60 * 1000; // an order is shown again before the same command after this long
export const FIT_MS = 3 * 60 * 60 * 1000; // after he answers SAME, the order isn't shown before that command (on those things) for this long
// The rules an order was kept under. Orders kept under older ones are checked again once (reviewOnce).
// 3: a warning is not an order, and an order adds nothing the friend didn't say. The review of 2 at
// the first start of 77162cf (1 Dec 12:59:18) kept "...kill the sheep carefully, targeting only
// sheep", made at 12:19:54 from a warning, so the orders kept under 2 are checked once more.
// 4: an order to do something after an action (replant after chopping) gets an AFTER line, and comes
// up after each run of that action (dutyAfter). Live on 1 Dec "Always replant trees after chopping"
// was held only before !placeHere(oak_sapling), where it fitted (SAME at 13:49:48, so not again for
// 3 hours), and at 14:04:13 he cut a birch tree by the barn and left it unplanted.
export const RULES_V = 4;
// An order's duty after an action comes up again after this long (every tree cut, not every log).
export const AFTER_GAP_MS = 60 * 1000;
// Not held: the code prompt shows the orders to the code writer, and a goal's steps are checked as they run.
const UNHELD = new Set(['!newAction', '!goal']);
export const FULL_AT = 25; // past this many, the check is asked to merge rather than add (none is ever dropped by itself)
const SAID_CHARS = 300;
const TEXT_CHARS = 220;
const CONVO_TURNS = 8;
// The first start with this list goes over the friends' lines in his saved log (see backfillOnce).
// A week: he may be away for days before the restart that brings this list. The caps keep the pass
// to a few minutes of small utility prompts (on 30 Nov, 38 of 353 friend lines had order words).
export const BACKFILL_MS = 7 * 24 * 60 * 60 * 1000;
export const BACKFILL_MAX = 150; // the newest lines with order words, at most
export const BACKFILL_TOPIC_MAX = 50; // lines with no order word that name what a kept order is about, at most
const CONTEXT_LINES = 6, CONTEXT_MS = 15 * 60 * 1000;

const STOP = new Set(('the a an and or but nor to of in on at for with by from into onto off up down out over under '
    + 'it its them they their theirs this that these those there here you your yours me my mine i we our us he she him her '
    + 'is are be been being was were am do does did done doing dont don not no never always ever again any all some every each '
    + 'only just when whenever while unless until if then than so too very can cant could should would will wont shall may '
    + 'might must let lets get got go going gone make making made keep use using now more less also what which who whom how '
    + 'why where one ones thing things stuff okay ok yes yeah please remember time times told tell say said ask asked want '
    + 'wants like need needs new action rule rules from yourself myself anything something everything nothing way sure '
    + 'fine alright allowed forget longer anymore whatever unless '
    + 'theyre youre were im ive youve weve theyve ill youll theyll well hes shes isnt arent wasnt werent didnt doesnt '
    + 'wont cant shouldnt wouldnt couldnt thats whats theres heres').split(' '));

// The words that carry meaning, cut to a rough stem ("cows" -> "cow", "digging" -> "dig", "killed" -> "kill"),
// with identifiers split ("collectBlocks" -> collect, block; "oak_log" -> oak, log).
export function keyWords(text) {
    const out = new Set();
    const spaced = String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase();
    for (let w of spaced.split(/[^a-z']+/)) {
        w = w.replace(/'s$/, '').replace(/'/g, '');
        if (w.length < 3 || STOP.has(w)) continue;
        const s = stem(w);
        if (s.length >= 3 && !STOP.has(s)) out.add(s);
    }
    return out;
}

function stem(w) {
    if (w.length > 4 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
    else if (w.length > 4 && /(ss|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
    if (/([b-df-hj-np-tv-z])\1$/.test(w) && !/(ll|ss)$/.test(w)) w = w.slice(0, -1); // digg -> dig, not kill -> kil
    return w;
}

function clip(text, n) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function hhmm(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// The friends' lines and his own (kinds "player" and "said") in his saved log since a time, oldest
// first: the current file and any rotated ones (experience-<date>-<n>.jsonl). Only lines of those
// kinds are parsed: the files can be many megabytes.
const KIND_RE = /"kind"\s*:\s*"(?:player|said)"/;
export function readFriendLines(dir, sinceIso, botName = null) {
    let files = [];
    try {
        files = readdirSync(dir).filter(f => /^experience(-\d{4}-\d{2}-\d{2}-\d+)?\.jsonl$/.test(f));
    } catch {
        return [];
    }
    const since_day = String(sinceIso).slice(0, 10);
    files = files.filter(f => f === 'experience.jsonl' || f.slice(11, 21) >= since_day)
        .sort((a, b) => (a === 'experience.jsonl') - (b === 'experience.jsonl') || a.localeCompare(b, 'en', { numeric: true }));
    const out = [];
    for (const f of files) {
        let text = '';
        try { text = readFileSync(`${dir}/${f}`, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
            if (!KIND_RE.test(line)) continue;
            try {
                const e = JSON.parse(line);
                if (e.t >= sinceIso && typeof e.text === 'string' && (e.kind === 'said' || (e.from && e.from !== botName))) out.push(e);
            } catch { /* half a line */ }
        }
    }
    return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${mon} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// A FOR line: "attack, newAction | cows, the pen" -> { commands: ['attack', 'newAction'], things: ['cows', 'the pen'] }.
// With the command list known, only its names count (any case, with or without "!").
export function parseFor(text, known = []) {
    const [left = '', right = ''] = String(text || '').split('|');
    const none = (w) => /^(none|nothing|no|n\/a|-+)?$/i.test(w);
    const byLower = new Map(known.map(n => [n.toLowerCase(), n]));
    const commands = [];
    for (let w of left.split(/[,;\s]+/)) {
        w = w.replace(/^[!"'`(]+|[)"'`.:]+$/g, '').replace(/\(.*$/, '');
        if (none(w)) continue;
        const name = known.length ? byLower.get(w.toLowerCase()) : w;
        if (name && !commands.includes(name)) commands.push(name);
    }
    const things = right.split(/[,;]/).map(t => clip(t.replace(/^\s*(?:and|or)\s+/i, '').replace(/[."']+$/g, ''), 40)).filter(t => !none(t)).slice(0, 8);
    return { commands, things };
}

// For the log: ", after !collectBlocks (on logs, trees)" for an order with an AFTER line.
function afterText(o) {
    const a = o?.after;
    if (!a?.commands?.length) return '';
    return `, after ${a.commands.map(c => '!' + c).join(', ')}${a.things?.length ? ` (on ${a.things.join(', ')})` : ''}`;
}

// The lines a result ends with that say what changed (library/ledger.js): what an action was done
// to shows there, whatever command did it.
const CHANGE_LINES = /^(?:WORLD CHANGES|INVENTORY CHANGES)\b.*$/gm;

// Reads the check's answer: one change per line, each ADD or REPLACE followed by its FOR line.
// Lines it can't read are skipped.
export function parseOrderAnswer(text, known = []) {
    const changes = [];
    for (const raw of String(text || '').split('\n')) {
        const line = raw.trim().replace(/^[-*\d.)\s]+(?=[A-Za-z])/, '');
        let m;
        if ((m = line.match(/^ADD\s*:\s*(.+)$/i))) changes.push({ op: 'add', text: clip(m[1], TEXT_CHARS) });
        else if ((m = line.match(/^REPLACE\s+#?(\d+)\s*:\s*(.+)$/i))) changes.push({ op: 'replace', n: Number(m[1]), text: clip(m[2], TEXT_CHARS) });
        else if ((m = line.match(/^DROP\s+#?(\d+)\b/i))) changes.push({ op: 'drop', n: Number(m[1]) });
        else if ((m = line.match(/^FOR\s*:\s*(.*)$/i))) {
            const last = changes.at(-1);
            const [forText, afterText] = m[1].split(/\bAFTER\s*:/i);
            if (last && last.op !== 'drop' && !last.for) last.for = parseFor(forText, known);
            const after = afterText !== undefined ? parseFor(afterText, known) : null;
            if (last && last.op !== 'drop' && !last.after && after?.commands.length) last.after = after;
        } else if ((m = line.match(/^AFTER\s*:\s*(.*)$/i))) {
            const last = changes.at(-1);
            const after = parseFor(m[1], known);
            if (last && last.op !== 'drop' && !last.after && after.commands.length) last.after = after;
        }
    }
    return changes;
}

// Reads the review's answer: KEEP <n> FOR: ... or DROP <n>: why, one per line.
export function parseReviewAnswer(text, known = []) {
    const out = [];
    for (const raw of String(text || '').split('\n')) {
        const line = raw.trim().replace(/^[-*\s]+(?=[A-Za-z])/, '');
        let m;
        if ((m = line.match(/^KEEP\s+#?(\d+)\b[\s:.-]*(?:FOR\s*:\s*(.*))?$/i))) {
            const [forText, afterText] = m[2] !== undefined ? m[2].split(/\bAFTER\s*:/i) : [];
            const after = afterText !== undefined ? parseFor(afterText, known) : null;
            out.push({ op: 'keep', n: Number(m[1]), for: forText !== undefined ? parseFor(forText, known) : null, ...(after?.commands.length ? { after } : {}) });
        }
        else if ((m = line.match(/^DROP\s+#?(\d+)\b[\s:.-]*(.*)$/i))) out.push({ op: 'drop', n: Number(m[1]), why: clip(m[2], 160) });
        else if ((m = line.match(/^AFTER\s*:\s*(.*)$/i))) {
            const last = out.at(-1);
            const after = parseFor(m[1], known);
            if (last?.op === 'keep' && !last.after && after.commands.length) last.after = after;
        }
    }
    return out;
}

// What counts as an order (RULES_V 3). Live on 1 Dec the first start kept a goal ("Enchant all of
// your diamond gear..." from "remember. you also need to enchant your diamond stuff"), a threat
// ("Every time you mess up ... Backcraft_ will kill you"), a job ("Build the cow pen in the general
// area near x:-627 z:-745") and "Remember this location as 'the cottage'", made from the conversation
// around a line that said none of it. Shown as orders "over your goal", they pulled him off his work.
// At 12:19:54 Simon's warning "the sheep are the problem. they keep blocking the gate. if you kill them
// wrongly, you might end up killing the cow" was kept as "...kill the sheep carefully, targeting only
// sheep": a permission he never gave.
const WHAT_IS_AN_ORDER = `A standing order is a rule about $NAME's own actions that holds from now on, whatever the job. It often says never, always, don't (as a rule), from now on, every time, whenever, or remember. For example: "never dig near the cottage", "always close the gate behind you", "from now on ask me before you give items away", "remember: don't kill the cows", or "don't kill them" when the conversation shows that "them" are the cows being kept.
Not a standing order: an instruction about what is happening right now ("don't let it finish", "stop", "don't go there yet", "get wheat"); a goal or a job, even one that says remember or always ("remember, you also need to enchant your gear", "build the pen near x -627 z -745"); a threat, a joke or a punishment ("every time you mess up I kill you"); a warning or advice about what could happen ("if you kill them wrongly, you might end up killing the cow"); a name for a place, or a request to remember where something is (that goes in its memory); what the friend will do; a question, praise, a complaint, an insult, or a fact about the world.
An order says only what the friend said: never add an action, a step or a permission they didn't give.`;

const FOR_LINE = 'FOR: <the commands above whose use could break the order or must follow it, comma-separated, or none> | <the things it is about, if it names any (cows, lava, the cottage), or nothing>';
const AFTER_LINE = 'AFTER: <only for an order to do something after an action, or each time it happens (replant after chopping a tree, close the gate after going through it): the commands above that do that action, comma-separated> | <what that action is done to (logs, trees, the gate)>';

export const CHECK_PROMPT = `You keep the standing orders that $NAME, a Minecraft bot, has from its friends: lasting rules about how it must or must not act, which hold until the friend who gave one changes it. They are kept apart from its memory so they are never lost.

A friend just said something. Decide whether it gives a new standing order, changes or lifts one of the orders below, or neither. Only the friend's own words below can do that: the conversation is there only to show what they mean.

${WHAT_IS_AN_ORDER}
A friend lifts an order by allowing what it forbade ("you can kill the cows now"), or by saying to forget it.

Current standing orders:
$ORDERS

Recent conversation, oldest first:
$CONVO

$NAME's commands: $COMMANDS

What $FROM $WHEN: "$MESSAGE"

Answer with one line per change, and nothing else:
ADD: <the order as one short sentence in the friend's terms, spelling out what words like "them" or "there" mean>
REPLACE <number>: <the new wording, when the message changes, narrows or widens that order>
After each ADD or REPLACE line, the line that says when the order matters:
${FOR_LINE}
and, for an order to do something after an action, the line that says which action leaves that to do:
${AFTER_LINE}
DROP <number>: <why>, when the friend lifts that order
NONE, when the message gives no standing order and changes none.$FULL`;

// The once-over for orders kept under older rules (see reviewOnce).
export const REVIEW_PROMPT = `You keep the standing orders that $NAME, a Minecraft bot, has from its friends: lasting rules about how it must or must not act, which hold until the friend who gave one changes it.

The orders below were kept under looser rules. Check each one against these:
${WHAT_IS_AN_ORDER}
Keep an order when you are unsure.

$NAME's commands: $COMMANDS

The orders, each with the friend's words:
$ORDERS

Answer with one line per order, in order, and nothing else:
KEEP <number> ${FOR_LINE}
and after a KEEP line, for an order to do something after an action, the line that says which action leaves that to do:
${AFTER_LINE}
DROP <number>: <what it is instead (a goal, a job, a threat, a place name, ...)>`;

export class StandingOrders {
    // agent: needs name, prompter.chat_model.sendRequest (utility prompts) and history.getHistory; all optional in tests.
    // opts.retry_ms: the wait before asking again when the model failed (tests use 0).
    constructor(agent, { dir = null, retry_ms = 3000 } = {}) {
        this.agent = agent;
        this.retry_ms = retry_ms;
        this.dir = dir || `./bots/${agent?.name || 'bot'}/learned`;
        this.fp = `${this.dir}/standing_orders.json`;
        this.first_start = !existsSync(this.fp); // see backfillOnce
        this.orders = this._load();
        this.shown = {}; // `${order id}|${command}` -> when it was last shown before that command
        this.fits = {};  // `${order id}|${command}|${things}` -> when he answered SAME to it (see noteFits)
        this.commands = []; // his action commands, for the FOR lines (setCommands)
        this.last_hold = null;
        this.queue = Promise.resolve();
        this.next_id = this.orders.reduce((m, o) => Math.max(m, o.id || 0), 0) + 1;
        console.log(`[orders] ${this.orders.length} standing order${this.orders.length === 1 ? '' : 's'} loaded from ${this.fp}`);
    }

    _load() {
        if (!existsSync(this.fp)) return [];
        try {
            const data = JSON.parse(readFileSync(this.fp, 'utf8'));
            return Array.isArray(data) ? data.filter(o => o && typeof o.text === 'string' && o.text.trim()) : [];
        } catch (e) {
            console.error(`[orders] Could not read ${this.fp}: ${e.message}. Starting empty; the old file was kept as .broken.`);
            try { renameSync(this.fp, this.fp + '.broken'); } catch (_) { /* nothing to keep */ }
            return [];
        }
    }

    _save() {
        mkdirSync(this.dir, { recursive: true });
        const tmp = this.fp + '.tmp';
        writeFileSync(tmp, JSON.stringify(this.orders, null, 2));
        renameSync(tmp, this.fp);
    }

    // ---------- which lines go to the check ----------

    // A friend's line goes to the check when it has an order word, or names what a kept order is about.
    worthChecking(message) {
        const m = String(message || '');
        if (!m.trim()) return false;
        if (ORDER_WORDS.test(m)) return true;
        if (!this.orders.length) return false;
        const words = keyWords(m);
        return this.orders.some(o => [...keyWords(o.text)].some(w => words.has(w)));
    }

    // A friend's line (not another bot's). The check runs one at a time, in order, in the background:
    // the reply doesn't wait for it. Returns the promise, for tests.
    notePlayerMessage(from, message) {
        if (!this.worthChecking(message)) return Promise.resolve(null);
        const run = () => this._check(from, message, Date.now()).catch(err => {
            console.warn(`[orders] the check failed: ${err?.message || err}`);
            return null;
        });
        this.queue = this.queue.then(run, run);
        return this.queue;
    }

    // His action commands (no "!"), which an order's FOR line names.
    setCommands(names) {
        this.commands = [...new Set((names || []).map(n => String(n || '').replace(/^!/, '')).filter(Boolean))];
    }

    _commandsText() {
        return this.commands.length ? this.commands.join(', ') : '(not known)';
    }

    _convo() {
        const turns = this.agent?.history?.getHistory?.() || [];
        // A player's turn already starts with their name; the bot's own turns don't.
        return turns.filter(t => t.role === 'user' || t.role === 'assistant').slice(-CONVO_TURNS)
            .map(t => clip(t.role === 'assistant' ? `${this.agent?.name || 'bot'}: ${t.content}` : t.content, 240))
            .join('\n') || '(nothing yet)';
    }

    _listText() {
        return this.orders.length ? this.orders.map((o, i) => `${i + 1}. ${o.text} (${o.from}: "${clip(o.said, 140)}")`).join('\n') : '(none yet)';
    }

    // opts.convo: the conversation to show instead of his current one, and opts.when: "said at ..."
    // instead of "just said" (both for the first-start pass); opts.quiet: no note in his history.
    async _check(from, message, now, opts = {}) {
        const model = this.agent?.prompter?.chat_model;
        if (typeof model?.sendRequest !== 'function') return null;
        const prompt = CHECK_PROMPT
            .replaceAll('$NAME', this.agent?.name || 'the bot')
            .replaceAll('$FULL', () => this.orders.length >= FULL_AT ? `\nThe list is long (${this.orders.length}): if the new order overlaps one already kept, REPLACE that one with a wording that covers both rather than ADD.` : '')
            .replaceAll('$ORDERS', () => this._listText())
            .replaceAll('$CONVO', () => opts.convo ?? this._convo())
            .replaceAll('$COMMANDS', () => this._commandsText())
            .replaceAll('$FROM', () => from)
            .replaceAll('$WHEN', () => opts.when || 'just said')
            .replaceAll('$MESSAGE', () => clip(message, SAID_CHARS));
        // A failed request comes back empty, like an answer with nothing in it; the model's record of
        // the reply tells them apart. A busy API gets one more try in a moment, so it can't lose a
        // friend's order, and a check that failed twice is an error, not "no order".
        const ask = async () => {
            const turns = [];
            const answer = String(await model.sendRequest(turns, prompt) ?? '');
            return { answer, failed: !answer.trim() && ['error', 'budget'].includes(model.replyKind?.(turns)) ? model.replyKind(turns) : null };
        };
        let { answer, failed } = await ask();
        if (failed === 'error') {
            await new Promise(r => setTimeout(r, this.retry_ms));
            ({ answer, failed } = await ask());
        }
        if (failed) throw new Error(failed === 'budget' ? "the month's AI budget is used up" : 'the model failed twice');
        const changes = parseOrderAnswer(answer, this.commands);
        if (!changes.length) {
            console.log(`[orders] not a standing order: ${from}: "${clip(message, 120)}"`);
            return null;
        }
        return this.apply(changes, from, message, now, opts);
    }

    // ---------- the first start ----------

    // The first start with no standing_orders.json: orders a friend gave before this list existed
    // are only in his saved log (live on 1 Dec the memory had lost Simon's "remember. dont kill
    // them. you're making a cow pen" of 30 Nov 19:56). So the friends' lines from the last 7 days
    // go through the same check as live, oldest first: the newest BACKFILL_MAX with order words, and
    // after the first of those, the lines that name what a kept order is about ("go ahead, kill
    // them" lifts one with no order word). Each is shown with the lines just before it (who "them"
    // is), and changes apply in order, so an order lifted later stays lifted. Runs in the
    // background, once. The list is saved only at the end, even when no order is found: a pass cut
    // short by a restart, or one where every check failed, runs again at the next start.
    // opts.skip(name): lines from that name are not a friend's (another bot's).
    backfillOnce({ dir = null, now = Date.now(), since = now - BACKFILL_MS, skip = null } = {}) {
        if (!this.first_start) return Promise.resolve(null);
        this.first_start = false;
        const run = () => this._backfill(dir || this.agent?.experience?.dir || `./bots/${this.agent?.name || 'bot'}`, since, now, skip)
            .catch(err => { console.warn(`[orders] the first-start pass failed: ${err?.message || err}`); return null; });
        this.queue = this.queue.then(run, run);
        return this.queue;
    }

    async _backfill(dir, since, now, skip = null) {
        const lines = readFriendLines(dir, new Date(since).toISOString(), this.agent?.name);
        const friends = lines.filter(e => e.kind === 'player');
        const worded = friends.filter(e => ORDER_WORDS.test(e.text));
        const first = worded.length > BACKFILL_MAX ? worded[worded.length - BACKFILL_MAX] : worded[0];
        console.log(`[orders] first start: going over ${friends.length} friend lines from the last ${Math.round((now - since) / 3600000)} hours in his saved log (${worded.length} with order words)`);
        let checked = 0, topic = 0, failed = 0;
        for (const e of first ? friends.slice(friends.indexOf(first)) : []) {
            const isOrderWord = ORDER_WORDS.test(e.text);
            if (!isOrderWord && (topic >= BACKFILL_TOPIC_MAX || !this.worthChecking(e.text))) continue;
            if (skip?.(e.from)) continue;
            if (!isOrderWord) topic++;
            checked++;
            const at = Date.parse(e.t);
            const i = lines.indexOf(e);
            const before = lines.slice(Math.max(0, i - CONTEXT_LINES), i).filter(x => at - Date.parse(x.t) <= CONTEXT_MS);
            const convo = before.map(x => `${hhmm(x.t)} ${x.kind === 'said' ? this.agent?.name || 'bot' : x.from}: ${clip(x.text, 220)}`).join('\n') || '(nothing just before)';
            const opts = { convo, when: `said at ${when(e.t)} UTC`, quiet: true, defer_save: true };
            try {
                await this._check(e.from, e.text, at, opts);
            } catch (err) {
                failed++;
                console.warn(`[orders] the order check failed on a saved line: ${err?.message || err}`);
            }
        }
        if (failed && failed === checked) return null; // nothing got through: try again next start
        this._save();
        console.log(`[orders] first start done: checked ${checked} lines (${topic} about a kept order${failed ? `, ${failed} failed` : ''}); ${this.orders.length} standing order${this.orders.length === 1 ? '' : 's'} kept`);
        if (this.orders.length)
            Promise.resolve(this.agent?.history?.add?.('system', `From what your friends said before (your saved log of the last ${Math.round((now - since) / 86400000)} days), you now keep these standing orders: they stay across restarts until the friend who gave one changes it:\n${this.orders.map(o => `- ${o.text}`).join('\n')}`)).catch(() => {});
        return this.orders.slice();
    }

    // ---------- orders kept under older rules ----------

    // Once, when some orders were kept under older rules (before RULES_V): one check of those
    // against the rules of what an order is, which also gives each kept one its FOR line. Without
    // FOR lines, every order was checked before every command that shared a word with it (live on
    // 1 Dec "wheat" in "breed them with wheat" held !useOn("wheat_seeds", "farmland")). An order the
    // review doesn't answer for stays as it was, and is looked at again next start.
    reviewOnce() {
        if (!this.orders.some(o => (o.rules_v || 0) < RULES_V)) return Promise.resolve(null);
        const run = () => this._review().catch(err => { console.warn(`[orders] the review of the kept orders failed: ${err?.message || err}`); return null; });
        this.queue = this.queue.then(run, run);
        return this.queue;
    }

    async _review() {
        const old = this.orders.filter(o => (o.rules_v || 0) < RULES_V);
        const model = this.agent?.prompter?.chat_model;
        if (!old.length || typeof model?.sendRequest !== 'function') return null;
        const prompt = REVIEW_PROMPT
            .replaceAll('$NAME', this.agent?.name || 'the bot')
            .replaceAll('$COMMANDS', () => this._commandsText())
            .replaceAll('$ORDERS', () => old.map((o, i) => `${i + 1}. ${o.text} (${o.from}: "${clip(o.said, 160)}")`).join('\n'));
        const turns = [];
        const answer = String(await model.sendRequest(turns, prompt) ?? '');
        if (!answer.trim()) throw new Error(`no answer (${model.replyKind?.(turns) || 'empty'})`);
        const kept = [], dropped = [];
        for (const v of parseReviewAnswer(answer, this.commands)) {
            const o = old[v.n - 1];
            if (!o || kept.includes(o) || dropped.some(d => d.o === o)) continue;
            if (v.op === 'drop') dropped.push({ o, why: v.why });
            else if (v.for) {
                o.for = v.for;
                if (v.after) o.after = v.after; else delete o.after;
                o.rules_v = RULES_V;
                kept.push(o);
            }
        }
        if (dropped.length) this.orders = this.orders.filter(o => !dropped.some(d => d.o === o));
        this._save();
        for (const { o, why } of dropped) {
            console.log(`[orders] - ${o.text} (not a standing order under the clearer rules: ${why || 'no reason given'}) (${o.from}: "${clip(o.said, 120)}")`);
            this.agent?.experience?.record?.('order', { op: 'drop', text: o.text, from: o.from, said: clip(o.said, SAID_CHARS), review: why || true });
        }
        for (const o of kept) console.log(`[orders] kept: ${o.text} -> before ${o.for.commands.length ? o.for.commands.map(c => '!' + c).join(', ') : 'no command'}${o.for.things.length ? ` (about ${o.for.things.join(', ')})` : ''}${afterText(o)}`);
        console.log(`[orders] review of ${old.length} orders kept under older rules: ${kept.length} kept, ${dropped.length} dropped, ${old.length - kept.length - dropped.length} unanswered`);
        if (dropped.length)
            Promise.resolve(this.agent?.history?.add?.('system', `Your standing orders were checked against clearer rules of what counts as one, and these were not lasting orders, so they are no longer kept (a goal, a job, a threat or a place name belongs in your goal or memory instead):\n${dropped.map(d => `- ${d.o.text}`).join('\n')}`)).catch(() => {});
        return { kept: kept.length, dropped: dropped.length };
    }

    // Applies the check's changes; positions are the list's numbers (1-based) as the check saw it.
    // Returns what changed, for the log and the bot's note.
    apply(changes, from, said, now = Date.now(), opts = {}) {
        const at = new Date(now).toISOString();
        const before = this.orders.slice();
        const byPos = n => (Number.isInteger(n) && n >= 1 && n <= before.length ? before[n - 1] : null);
        const done = [];
        for (const c of changes) {
            if (c.op === 'add' && c.text) {
                if (this.orders.some(o => o.text.toLowerCase() === c.text.toLowerCase())) continue;
                const o = { id: this.next_id++, text: c.text, said: clip(said, SAID_CHARS), from, at, ...(c.for ? { for: c.for, rules_v: RULES_V } : {}), ...(c.after ? { after: c.after } : {}) };
                this.orders.push(o);
                done.push({ op: 'add', order: o });
            } else if (c.op === 'replace' && c.text) {
                const o = byPos(c.n);
                if (!o || !this.orders.includes(o)) continue;
                const old = o.text;
                Object.assign(o, { text: c.text, said: clip(said, SAID_CHARS), from, at }, c.for ? { for: c.for, rules_v: RULES_V } : {});
                if (c.after) o.after = c.after; else if (c.for) delete o.after;
                done.push({ op: 'replace', order: o, old });
            } else if (c.op === 'drop') {
                const o = byPos(c.n);
                if (!o || !this.orders.includes(o)) continue;
                this.orders = this.orders.filter(x => x !== o);
                done.push({ op: 'drop', order: o });
            }
        }
        if (!done.length) return null;
        if (!opts.defer_save) this._save(); // the first-start pass saves once, at its end
        for (const d of done) {
            const mark = d.op === 'add' ? '+' : d.op === 'replace' ? '~' : '-';
            console.log(`[orders] ${mark} ${d.order.text}${d.op === 'replace' ? ` (was: ${d.old})` : ''} (${from}: "${clip(said, 120)}")`);
            // From the first-start pass, the friend said it earlier (said_at), not when the line is logged.
            this.agent?.experience?.record?.('order', { op: d.op, text: d.order.text, old: d.old, from, said: clip(said, SAID_CHARS), ...(opts.defer_save ? { said_at: at } : {}) });
        }
        // Not awaited (the check runs beside his replies), so a failure must not go unhandled.
        if (!opts.quiet) Promise.resolve(this.agent?.history?.add?.('system', this.noteFor(done, from))).catch(() => {});
        return done;
    }

    // What the bot is told when its list changed, so its reply can say so.
    noteFor(done, from) {
        const lines = done.map(d => d.op === 'add' ? `- kept: ${d.order.text}`
            : d.op === 'replace' ? `- changed to: ${d.order.text} (was: ${d.old})`
            : `- lifted: ${d.order.text}`);
        return `${from}'s words changed your standing orders, which stay across restarts until ${from} changes them again:\n${lines.join('\n')}`;
    }

    // ---------- shown to him ----------

    // For the chat and coding prompts (in their slow part: it changes only when a friend gives an order).
    promptText() {
        if (!this.orders.length) return '';
        return 'Standing orders from your friends (kept across restarts and never trimmed; each holds until the friend who gave it changes it, over your goal, plan, memory and lessons):\n'
            + this.orders.map((o, i) => `${i + 1}. ${o.text} (${o.from}, ${when(o.at)}: "${clip(o.said, 120)}")`).join('\n') + '\n';
    }

    // For stepping back to think.
    thinkText() {
        if (!this.orders.length) return '';
        return `STANDING ORDERS FROM THE FRIENDS (each holds until the friend changes it, over the goal, memory and lessons; a plan must keep to them):\n`
            + this.orders.map((o, i) => `${i + 1}. ${o.text} (${o.from}: "${clip(o.said, 160)}")`).join('\n');
    }

    // ---------- checked before acting ----------

    // Before an action runs: the orders it may break, each once per command every 20 minutes. An
    // order is checked before the commands its FOR line names, and when it names things, only when
    // the call is about one of them (a saved skill, by its name, description and settings). An order
    // with no FOR line yet, by the words the call shares with it. Not before !newAction or !goal
    // (UNHELD). Live on 1 Dec every hold for an hour was answered SAME: !goal and !newAction for up
    // to 10 orders, !useOn("wheat_seeds") for the cow order. An order he answered SAME to before a
    // command isn't shown before it again, on the same things, for FIT_MS. Returns the note (the
    // command is held, like a lesson check), or null; last_hold says what was held, for noteFits.
    checkCommand(commandName, message, now = Date.now()) {
        this.last_hold = null;
        if (!this.orders.length || !commandName || UNHELD.has(commandName)) return null;
        const text = String(message || '');
        const at = text.indexOf(commandName);
        const call = at >= 0 ? text.slice(at) : commandName;
        const name = commandName.replace(/^!/, '');
        const args = keyWords(call.slice(commandName.length));
        const hits = [];
        for (const o of this.orders) {
            const on = this._matches(o, name, call, args);
            if (!on) continue;
            const key = `${o.id}|${name}|${on.sort().join(',')}`;
            if (now - (this.shown[`${o.id}|${commandName}`] || 0) < SHOW_AGAIN_MS) continue;
            if (now - (this.fits[key] || 0) < FIT_MS) continue;
            hits.push({ o, key });
        }
        if (!hits.length) return null;
        for (const { o } of hits) this.shown[`${o.id}|${commandName}`] = now;
        this.last_hold = { keys: hits.map(h => h.key), command: commandName, at: now };
        const orders = hits.map(h => h.o);
        console.log(`[orders] held ${clip(call, 120)} to check ${orders.length === 1 ? 'a standing order' : `${orders.length} standing orders`}: ${orders.map(o => o.text).join(' | ')}`);
        this.agent?.experience?.record?.('order_check', { command: clip(call, 200), orders: orders.map(o => o.text) });
        const one = orders.length === 1;
        return `Standing order check (your command has not run yet, and your friend has not seen your message): ${one ? 'this order' : 'these orders'} from your friends may apply to ${clip(call, 160)}:\n`
            + orders.map(o => `- ${o.text} (${o.from}: "${clip(o.said, 120)}")`).join('\n')
            + `\nIf your command keeps to ${one ? 'it' : 'them'}, reply with just SAME and it goes out as it was. If it would break ${one ? 'it' : 'one'}, don't run it: do the job another way, or ask the friend. Only a friend's newer words can lift an order. Don't mention this check.`;
    }

    // Whether order o is about this call: the words it matched on ([] for a command its FOR line
    // names with no things), or null.
    _matches(o, name, call, args) {
        if (!o.for) { // kept before FOR lines: the words the call shares with the order
            const words = keyWords(call);
            const w = [...keyWords(o.text)].filter(x => words.has(x));
            return w.length ? w : null;
        }
        const things = keyWords((o.for.things || []).join(' '));
        const named = (o.for.commands || []).some(c => c.toLowerCase() === name.toLowerCase());
        if (name === 'runSkill' && !named) { // a saved skill can do anything: what it is about says
            if (!things.size) return null;
            const words = this._skillWords(call);
            const w = [...things].filter(x => words.has(x));
            return w.length ? w : null;
        }
        if (!named) return null;
        if (!things.size) return [];
        const w = [...things].filter(x => args.has(x));
        return w.length ? w : null;
    }

    // A !runSkill call's words: the skill's name, its description and the settings.
    _skillWords(call) {
        const m = /runSkill\(\s*"([^"]*)"\s*(?:,\s*"([^"]*)")?/.exec(call);
        if (!m) return keyWords(call);
        const skill = this.agent?.learning?.skills?.[m[1]];
        return keyWords(`${m[1]} ${skill?.description || ''} ${m[2] || ''}`);
    }

    // After an action has run: the orders whose AFTER line names it, and what it was done to (in the
    // call, or in what changed), as a note for its result, so the duty comes up each time it is
    // created: every tree cut, not once in 3 hours. Code and saved skills can do any action, so they
    // count when what changed names the things. Nothing for an action that failed or did nothing.
    dutyAfter(commandName, call, result, now = Date.now()) {
        if (!this.orders.length || !commandName) return '';
        const name = String(commandName).replace(/^!/, '');
        const text = String(result || '');
        if (!text.trim()) return '';
        const lines = text.match(CHANGE_LINES) || [];
        // Without change lines, the call's own words say what it was done to, unless it failed.
        if (!lines.length && /\b(?:could not|couldn'?t|failed|cannot|can'?t|unable|not found|no path)\b/i.test(text)) return '';
        const changed = keyWords(lines.join(' '));
        const args = lines.length ? new Set() : keyWords(String(call || '').replace(/^!?\w+/, ''));
        const due = [];
        for (const o of this.orders) {
            const a = o.after;
            if (!a?.commands?.length) continue;
            const named = a.commands.some(c => c.toLowerCase() === name.toLowerCase());
            const anyAction = name === 'newAction' || name === 'runSkill';
            if (!named && !anyAction) continue;
            const things = keyWords((a.things || []).join(' '));
            const on = [...things].filter(w => changed.has(w) || (named && args.has(w)));
            if (things.size ? !on.length : !named) continue;
            if (now - (this.duty_shown?.[o.id] || 0) < AFTER_GAP_MS) continue;
            due.push(o);
        }
        if (!due.length) return '';
        this.duty_shown ||= {};
        for (const o of due) this.duty_shown[o.id] = now;
        console.log(`[orders] after ${clip(call || commandName, 120)}: reminded of ${due.map(o => `"${o.text}"`).join(' and ')}`);
        this.agent?.experience?.record?.('order_check', { command: clip(call || commandName, 200), orders: due.map(o => o.text), after: true });
        const one = due.length === 1;
        return `\nStanding order${one ? '' : 's'} for after this (from your friends): `
            + due.map(o => `${o.text} (${o.from}: "${clip(o.said, 120)}")`).join(' ')
            + ` What you just did leaves ${one ? 'it' : 'them'} to do: do ${one ? 'it' : 'them'} now, before your next job, unless ${one ? 'it is' : 'they are'} already done.`;
    }

    // He answered SAME to a hold: the orders were about something else, so they aren't shown before
    // that command, on the same things, for FIT_MS. An order he changes his message for is shown again
    // after SHOW_AGAIN_MS as before.
    noteFits(hold, now = Date.now()) {
        if (!hold?.keys?.length) return;
        for (const k of hold.keys) this.fits[k] = now;
        console.log(`[orders] SAME before ${hold.command}: ${hold.keys.length === 1 ? 'that order is' : 'those orders are'} not shown before it again for ${Math.round(FIT_MS / 3600000)} hours`);
    }
}
