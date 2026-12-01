import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'fs';

// The experience log: one JSON line per thing that happened, in bots/<name>/experience.jsonl on
// the volume. It's the raw material for reflection (reading back what failed and what worked),
// for the test course (cost and time per job), and for us when reading what Yosi actually did.
//
// Kinds of lines:
//   player   a player's message, word for word (corrections included)
//   said     what Yosi said in chat
//   command  a !command he ran: label, the full command, ok, time, API cost, output
//   code     one attempt of generated code: the job, attempt number, result, the code, output
//
// Every line has t (ISO time) and session (when this process started), so one play session can
// be read back on its own. Writing never throws: a full disk must not stop Yosi from playing.

const MAX_BYTES = 20 * 1024 * 1024; // then the file is renamed with its date and a new one starts
const SESSION = new Date().toISOString();

export class Experience {
    constructor(agent, dir = null) {
        this.agent = agent;
        this.dir = dir || `./bots/${agent.name}`;
        this.file = `${this.dir}/experience.jsonl`;
        this.session = SESSION;
        this.failed_once = false;
        this.recent = []; // his last commands (code runs are one too: !newAction), to answer a question about what he did (Prompter.turnNotes)
    }

    // Total API spend this month so far, from the models' spend trackers (shared folder).
    spendNow() {
        const p = this.agent.prompter;
        const tracker = p?.chat_model?.tracker || p?.code_model?.tracker;
        try {
            return tracker ? tracker.current().total_usd : null;
        } catch {
            return null;
        }
    }

    record(kind, data = {}) {
        const line = { t: new Date().toISOString(), session: this.session, kind, ...data };
        if (kind === 'command') {
            this.recent.push(line);
            if (this.recent.length > 60) this.recent.shift();
        }
        try {
            mkdirSync(this.dir, { recursive: true });
            if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES)
                renameSync(this.file, `${this.dir}/experience-${line.t.slice(0, 10)}-${Date.now()}.jsonl`);
            appendFileSync(this.file, JSON.stringify(line) + '\n');
        } catch (err) {
            if (!this.failed_once) console.warn('[experience] Could not write the experience log:', err.message);
            this.failed_once = true;
        }
        return line;
    }
}

export function clip(text, max) {
    text = String(text ?? '');
    return text.length > max ? text.slice(0, max) + `… (${text.length - max} more chars)` : text;
}

// The lines an action's result ends with that read the world (library/ledger.js): the RESULT CHECK
// and its GOAL CHECKs, and what changed in the world and the inventory. They may be indented: a
// look-back line indents the result under its command (reflection.js describe).
const WORLD_BLOCK = /\n(?=[ \t]*(?:RESULT CHECK|GOAL CHECK|WORLD CHANGES|INVENTORY CHANGES)\b)/;
// Like clip, but a long result keeps those lines: they come last, so clip cut them first. Live on 1
// Dec the !newAction that hung the barn door kept only the start of its code in his log, and at
// 14:03:43 his look-back dropped "barn (door placed)" from his memory as "only confirmed by code
// output": its "GOAL CHECK PASS: oak_door fills barn doorway" line had been cut. The world's lines
// get up to half of max, the goal checks and the result check's summary first.
export function clipKeepingChecks(text, max, each = 220) {
    text = String(text ?? '');
    if (text.length <= max) return text;
    const at = text.search(WORLD_BLOCK);
    if (at < 0) return clip(text, max);
    const rank = l => /^\s*(GOAL CHECK|RESULT CHECK)|NOT fully done|inventory is full/i.test(l) ? 0 : /^\s*(WORLD|INVENTORY) CHANGES/.test(l) ? 1 : 2;
    const lines = text.slice(at + 1).split('\n').map((l, i) => ({ l: l.length > each ? l.slice(0, each) + '…' : l, i })).filter(x => x.l.trim());
    const kept = [];
    let used = 0;
    for (const x of [...lines].sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i)) {
        if (used + x.l.length + 1 > max / 2) continue;
        kept.push(x);
        used += x.l.length + 1;
    }
    const tail = kept.sort((a, b) => a.i - b.i).map(x => x.l).join('\n');
    const head = text.slice(0, at);
    const room = Math.max(0, max - tail.length - 1);
    return (head.length > room ? clip(head, room) : head) + '\n' + tail;
}
