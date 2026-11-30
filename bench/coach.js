// The "coach": a plain player account that gives Yosi each task in chat, the way Simon would,
// and records everything Yosi says back. It never plays; the runner puts it in spectator mode.
import mineflayer from 'mineflayer';

export class Coach {
    constructor({ host, port, username = 'Coach', version, password = '', bot }) {
        this.opts = { host, port, username, version: version || undefined, auth: 'offline' };
        this.password = password;   // only for servers with AuthMe
        this.bot_name = bot;
        this.heard = [];            // { t, text } from the bot
        this.listeners = new Set();
    }

    start() {
        return new Promise((resolve, reject) => {
            const b = mineflayer.createBot({ ...this.opts, hideErrors: true });
            this.mc = b;
            let done = false;
            const finish = (err) => {
                if (done) return;
                done = true;
                err ? reject(err) : resolve(this);
            };
            b.once('spawn', () => setTimeout(() => finish(), 1500));
            b.once('error', finish);
            b.once('kicked', (reason) => finish(new Error(`Coach was kicked: ${JSON.stringify(reason)}`)));
            b.on('messagestr', (text) => {
                // AuthMe asks to log in or register; answer it if we have a password
                if (this.password && /\/login/i.test(text) && !this._logged_in) {
                    this._logged_in = true;
                    b.chat(`/login ${this.password}`);
                }
                if (this.password && /\/register/i.test(text) && !this._registered) {
                    this._registered = true;
                    b.chat(`/register ${this.password} ${this.password}`);
                }
            });
            const hear = (username, message) => {
                if (username !== this.bot_name) return;
                const entry = { t: Date.now(), text: message };
                this.heard.push(entry);
                for (const fn of this.listeners) fn(entry);
            };
            b.on('chat', hear);
            b.on('whisper', hear);
        });
    }

    say(text) {
        // Minecraft chat is cut off at 256 characters
        for (let i = 0; i < text.length; i += 240) this.mc.chat(text.slice(i, i + 240));
    }

    since(t) {
        return this.heard.filter((h) => h.t >= t);
    }

    stop() {
        try { this.mc?.quit(); } catch { /* already gone */ }
    }
}
