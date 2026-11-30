// Minimal RCON client (the Source RCON protocol that Minecraft and Paper speak).
// Turn it on in server.properties: enable-rcon=true, rcon.port=25575, rcon.password=<something>.
// Protocol: https://minecraft.wiki/w/RCON
import net from 'net';

const LOGIN = 3, COMMAND = 2;

export class Rcon {
    constructor({ host = '127.0.0.1', port = 25575, password = '', timeout_ms = 10000 } = {}) {
        this.host = host;
        this.port = port;
        this.password = password;
        this.timeout_ms = timeout_ms;
        this.next_id = 1;
        this.pending = new Map(); // id -> { resolve, reject, timer, parts }
        this.buf = Buffer.alloc(0);
        this.queue = Promise.resolve();
    }

    connect() {
        return new Promise((resolve, reject) => {
            this.sock = net.createConnection({ host: this.host, port: this.port }, async () => {
                try {
                    await this._send(LOGIN, this.password, true);
                    resolve(this);
                } catch (err) {
                    reject(err);
                }
            });
            this.sock.on('data', (d) => this._onData(d));
            this.sock.on('error', (err) => {
                for (const p of this.pending.values()) p.reject(err);
                this.pending.clear();
                reject(err);
            });
            this.sock.on('close', () => {
                for (const p of this.pending.values()) p.reject(new Error('RCON connection closed'));
                this.pending.clear();
            });
        });
    }

    close() {
        this.sock?.end();
    }

    // Runs one console command (without the leading slash) and returns the server's reply as
    // plain text. Commands run one at a time, so replies never get mixed up.
    run(command) {
        const job = this.queue.then(() => this._send(COMMAND, command.replace(/^\//, '')));
        this.queue = job.catch(() => {});
        return job;
    }

    _packet(id, type, body) {
        const payload = Buffer.from(body, 'utf8');
        const p = Buffer.alloc(14 + payload.length);
        p.writeInt32LE(10 + payload.length, 0);
        p.writeInt32LE(id, 4);
        p.writeInt32LE(type, 8);
        payload.copy(p, 12);
        // two zero bytes at the end (body terminator + packet terminator) are already 0
        return p;
    }

    _send(type, body, is_login = false) {
        return new Promise((resolve, reject) => {
            const id = this.next_id++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`RCON timed out on: ${body.slice(0, 80)}`));
            }, this.timeout_ms);
            this.pending.set(id, { resolve, reject, timer, parts: [], is_login });
            this.sock.write(this._packet(id, type, body));
        });
    }

    _onData(data) {
        this.buf = Buffer.concat([this.buf, data]);
        while (this.buf.length >= 4) {
            const len = this.buf.readInt32LE(0);
            if (this.buf.length < 4 + len) return;
            const id = this.buf.readInt32LE(4);
            const body = this.buf.toString('utf8', 12, 4 + len - 2);
            this.buf = this.buf.subarray(4 + len);
            if (id === -1) {
                // a failed login answers with id -1
                for (const [pid, p] of this.pending) {
                    if (p.is_login) {
                        clearTimeout(p.timer);
                        this.pending.delete(pid);
                        p.reject(new Error('RCON login refused: wrong rcon.password?'));
                    }
                }
                continue;
            }
            const p = this.pending.get(id);
            if (!p) continue;
            clearTimeout(p.timer);
            this.pending.delete(id);
            p.resolve(stripFormatting(body));
        }
    }
}

// Paper can send legacy colour codes (§a ...) in console replies.
export function stripFormatting(text) {
    return String(text || '').replace(/§[0-9a-fk-orx]/gi, '').trim();
}
