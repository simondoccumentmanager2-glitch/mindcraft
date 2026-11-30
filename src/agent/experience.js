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
