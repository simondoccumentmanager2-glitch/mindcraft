// Standing orders: what a friend told him to always or never do, kept in a list of their own, apart
// from the memory notes. The memory is rewritten on every save and trimmed to fit, and the look-back
// drops notes that look stale, so an order could vanish: live on 30 Nov at 19:56:36 Simon said
// "remember. dont kill them. you're making a cow pen", and by 20:35 neither the memory nor anything
// else had it, while the look-back had dropped "slaughter only when many, keep >=2" as stale.
//
// This list survives restarts and is never trimmed. It is shown in every chat and coding prompt and
// when he steps back to think, and a command whose words touch an order is held once so he checks
// it first. Only a friend's words add, change or lift an order: a line with an order word in it
// ("don't", "never", "always", "from now on", "remember"...), or one about the same things as an
// order already kept, goes to a short check by the chat model, which answers ADD, REPLACE, DROP or
// NONE. The friend's own words are kept with each order, so a paraphrase can't drift from them.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';

// Words that often start a lasting order, or lift one. The check decides; these only pick the lines to ask about.
export const ORDER_WORDS = /\b(don'?t|dont|do not|never|always|from now on|remember|rule|unless|no more|any ?more|no longer|whenever|every ?time|each time|make sure|stop \w+ing|no \w+ing|you can|you may|allowed|forget|(?:it'?s|its) (?:ok|okay|fine|alright) to)\b/i;
export const SHOW_AGAIN_MS = 20 * 60 * 1000; // an order is shown again before the same command after this long
export const FULL_AT = 25; // past this many, the check is asked to merge rather than add (none is ever dropped by itself)
const SAID_CHARS = 300;
const TEXT_CHARS = 220;
const CONVO_TURNS = 8;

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

function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${mon} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// Reads the check's answer: one change per line. Lines it can't read are skipped.
export function parseOrderAnswer(text) {
    const changes = [];
    for (const raw of String(text || '').split('\n')) {
        const line = raw.trim().replace(/^[-*\d.)\s]+(?=[A-Za-z])/, '');
        let m;
        if ((m = line.match(/^ADD\s*:\s*(.+)$/i))) changes.push({ op: 'add', text: clip(m[1], TEXT_CHARS) });
        else if ((m = line.match(/^REPLACE\s+#?(\d+)\s*:\s*(.+)$/i))) changes.push({ op: 'replace', n: Number(m[1]), text: clip(m[2], TEXT_CHARS) });
        else if ((m = line.match(/^DROP\s+#?(\d+)\b/i))) changes.push({ op: 'drop', n: Number(m[1]) });
    }
    return changes;
}

export const CHECK_PROMPT = `You keep the standing orders that $NAME, a Minecraft bot, has from its friends: lasting rules about what it must or must not do, which hold until the friend who gave one changes it. They are kept apart from its memory so they are never lost.

A friend just said something. Decide whether it gives a new standing order, changes or lifts one of the orders below, or neither.

A standing order is meant to hold from now on, not just for the job in hand. It often says never, always, don't (as a rule), from now on, every time, whenever, or remember. For example: "never dig near the cottage", "always close the gate behind you", "from now on ask me before you give items away", "remember: don't kill the cows", or "don't kill them" when the conversation shows that "them" are the cows being kept.
Not a standing order: an instruction about what is happening right now ("don't let it finish", "stop", "don't go there yet", "get wheat"), a goal or a task, a question, a complaint, an insult, or a fact about the world.
A friend lifts an order by allowing what it forbade ("you can kill the cows now"), or by saying to forget it.

Current standing orders:
$ORDERS

Recent conversation, oldest first:
$CONVO

What $FROM just said: "$MESSAGE"

Answer with one line per change, and nothing else:
ADD: <the order as one short sentence in the friend's terms, spelling out what words like "them" or "there" mean>
REPLACE <number>: <the new wording, when the message changes, narrows or widens that order>
DROP <number>: <why>, when the friend lifts that order
NONE, when the message gives no standing order and changes none.$FULL`;

export class StandingOrders {
    // agent: needs name, prompter.chat_model.sendRequest (utility prompts) and history.getHistory; all optional in tests.
    constructor(agent, { dir = null } = {}) {
        this.agent = agent;
        this.dir = dir || `./bots/${agent?.name || 'bot'}/learned`;
        this.fp = `${this.dir}/standing_orders.json`;
        this.orders = this._load();
        this.shown = {}; // `${order id}|${command}` -> when it was last shown before that command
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

    async _check(from, message, now) {
        const model = this.agent?.prompter?.chat_model;
        if (typeof model?.sendRequest !== 'function') return null;
        const prompt = CHECK_PROMPT
            .replaceAll('$NAME', this.agent?.name || 'the bot')
            .replaceAll('$FULL', () => this.orders.length >= FULL_AT ? `\nThe list is long (${this.orders.length}): if the new order overlaps one already kept, REPLACE that one with a wording that covers both rather than ADD.` : '')
            .replaceAll('$ORDERS', () => this._listText())
            .replaceAll('$CONVO', () => this._convo())
            .replaceAll('$FROM', () => from)
            .replaceAll('$MESSAGE', () => clip(message, SAID_CHARS));
        const answer = String(await model.sendRequest([], prompt) ?? '');
        const changes = parseOrderAnswer(answer);
        if (!changes.length) {
            console.log(`[orders] not a standing order: ${from}: "${clip(message, 120)}"`);
            return null;
        }
        return this.apply(changes, from, message, now);
    }

    // Applies the check's changes; positions are the list's numbers (1-based) as the check saw it.
    // Returns what changed, for the log and the bot's note.
    apply(changes, from, said, now = Date.now()) {
        const at = new Date(now).toISOString();
        const before = this.orders.slice();
        const byPos = n => (Number.isInteger(n) && n >= 1 && n <= before.length ? before[n - 1] : null);
        const done = [];
        for (const c of changes) {
            if (c.op === 'add' && c.text) {
                if (this.orders.some(o => o.text.toLowerCase() === c.text.toLowerCase())) continue;
                const o = { id: this.next_id++, text: c.text, said: clip(said, SAID_CHARS), from, at };
                this.orders.push(o);
                done.push({ op: 'add', order: o });
            } else if (c.op === 'replace' && c.text) {
                const o = byPos(c.n);
                if (!o || !this.orders.includes(o)) continue;
                const old = o.text;
                Object.assign(o, { text: c.text, said: clip(said, SAID_CHARS), from, at });
                done.push({ op: 'replace', order: o, old });
            } else if (c.op === 'drop') {
                const o = byPos(c.n);
                if (!o || !this.orders.includes(o)) continue;
                this.orders = this.orders.filter(x => x !== o);
                done.push({ op: 'drop', order: o });
            }
        }
        if (!done.length) return null;
        this._save();
        for (const d of done) {
            const mark = d.op === 'add' ? '+' : d.op === 'replace' ? '~' : '-';
            console.log(`[orders] ${mark} ${d.order.text}${d.op === 'replace' ? ` (was: ${d.old})` : ''} (${from}: "${clip(said, 120)}")`);
            this.agent?.experience?.record?.('order', { op: d.op, text: d.order.text, old: d.old, from, said: clip(said, SAID_CHARS) });
        }
        // Not awaited (the check runs beside his replies), so a failure must not go unhandled.
        Promise.resolve(this.agent?.history?.add?.('system', this.noteFor(done, from))).catch(() => {});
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

    // Before an action, !newAction or !goal runs: the orders whose words its call shares, each once
    // per command every 20 minutes. Returns the note (the command is held, like a lesson check), or null.
    checkCommand(commandName, message, now = Date.now()) {
        if (!this.orders.length || !commandName) return null;
        const text = String(message || '');
        const at = text.indexOf(commandName);
        const call = at >= 0 ? text.slice(at) : commandName;
        const words = keyWords(call);
        if (!words.size) return null;
        const hits = this.orders.filter(o => {
            if (now - (this.shown[`${o.id}|${commandName}`] || 0) < SHOW_AGAIN_MS) return false;
            return [...keyWords(o.text)].some(w => words.has(w));
        });
        if (!hits.length) return null;
        for (const o of hits) this.shown[`${o.id}|${commandName}`] = now;
        console.log(`[orders] held ${clip(call, 120)} to check ${hits.length === 1 ? 'a standing order' : `${hits.length} standing orders`}: ${hits.map(o => o.text).join(' | ')}`);
        this.agent?.experience?.record?.('order_check', { command: clip(call, 200), orders: hits.map(o => o.text) });
        const one = hits.length === 1;
        return `Standing order check (your command has not run yet, and your friend has not seen your message): ${one ? 'this order' : 'these orders'} from your friends may apply to ${clip(call, 160)}:\n`
            + hits.map(o => `- ${o.text} (${o.from}: "${clip(o.said, 120)}")`).join('\n')
            + `\nIf your command keeps to ${one ? 'it' : 'them'}, reply with just SAME and it goes out as it was. If it would break ${one ? 'it' : 'one'}, don't run it: do the job another way, or ask the friend. Only a friend's newer words can lift an order. Don't mention this check.`;
    }
}
