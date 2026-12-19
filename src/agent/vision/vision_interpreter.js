import { Vec3 } from 'vec3';
import fs from 'fs';

// Sight. With "allow_vision" on, the bot can take real pictures of the world (rendered with the
// game's textures) and have the vision model describe them or answer a question about them.
// !lookAtArea photographs an area from four sides at once from outside, the way a player walks
// around a build to judge it. Every look is one small request to the base chat model with no
// conversation attached: about half a cent on Sonnet 5.5. Looks per day are capped
// (profile "vision": { "looks_per_day": 40 }).

const LOOKS_PER_DAY = 40;
const IMAGE_SYSTEM = 'You are the eyes of $NAME, a Minecraft player. You get rendered pictures of the world (game textures; the sky is always light blue, there is no lighting or weather, dropped items and mobs may be missing, blocks below y=0 are not drawn). Describe only what the pictures show. Be concrete: name blocks, shapes, sizes in blocks, which side (north, south, east, west; north is -z, east is +x), and what looks unfinished, plain, broken, floating, uneven, or out of place. Start your answer with one line that answers what was asked: about a build or anything made, "MOST IMPORTANT FIX: ..." naming the single thing that would improve it most (or "MOST IMPORTANT FIX: none" if nothing needs fixing); about anything else (a way through, where something is, what is there), "ANSWER: ..." with the direct answer, and no advice to build anything. Then the rest of the answer. When asked to judge, judge honestly like a demanding player would. If something is hidden, blurry or not loaded, say so instead of guessing. No greetings, no filler.';

export class VisionInterpreter {
    constructor(agent, allow_vision) {
        this.agent = agent;
        this.allow_vision = allow_vision;
        this.fp = './bots/'+agent.name+'/screenshots/';
        this.camera = null;
        this.camera_ready = null;
    }

    // The camera starts at the first look, not at spawn: once running it keeps the world around
    // the bot meshed for pictures, which costs the server CPU and memory all the time.
    _startCamera() {
        if (this.camera_ready) return this.camera_ready;
        // WebGL first, before anything loads the canvas package: canvas ships an older libstdc++
        // of its own, and once that is loaded WebGL's native module fails to load ("GLIBCXX_3.4.29
        // not found"). Loaded in this order both use the system's.
        this.camera_ready = import('gl').then(() => import('./camera.js')).then(({ Camera }) => {
            this.camera = new Camera(this.agent.bot, this.fp, this.agent.prompter?.profile?.vision?.view_chunks ?? 4);
            return this.camera.ready;
        }).catch(err => {
            this.camera_error = err?.message || String(err);
            console.warn('[vision] could not load the camera:', this.camera_error);
        });
        return this.camera_ready;
    }

    _model() {
        return this.agent.prompter?.vision_model;
    }

    // Why sight can't be used right now, or '' when it can.
    async unavailable() {
        if (!this.allow_vision) return 'Vision is off (allow_vision is false). Use !viewArea for a free text view of an area instead.';
        const m = this._model();
        if (!m || (!m.sendImageRequest && !m.sendVisionRequest)) return 'Vision is off: the model can\'t read pictures. Use !viewArea instead.';
        await this._startCamera();
        if (!this.camera?.ok) return `Vision is not working on this server (${this.camera?.error || this.camera_error || 'the camera did not start'}). Use !viewArea instead.`;
        return '';
    }

    _limit() {
        const n = this.agent.prompter?.profile?.vision?.looks_per_day;
        return Number.isFinite(n) ? n : LOOKS_PER_DAY;
    }

    // Counts a look against the daily cap (kept with research's daily counts, so a restart doesn't
    // reset it). Returns a refusal or ''.
    _spendLook() {
        const r = this.agent.research;
        if (!r) return '';
        if (r.used('look') >= this._limit())
            return `You have used all ${this._limit()} looks for today (they reset at midnight UTC). Use !viewArea instead, which is free.`;
        r.count('look');
        return '';
    }

    async _ask(question, images) {
        const m = this._model();
        const system = IMAGE_SYSTEM.replace('$NAME', this.agent.name);
        if (m.sendImageRequest) return await m.sendImageRequest(system, question, images);
        // Another provider: its own vision request, with the question as the prompt.
        return await m.sendVisionRequest([], `${system}\n\n${question}`, images[0]);
    }

    async lookAtPlayer(player_name, direction) {
        const why = await this.unavailable();
        if (why) return why;
        const bot = this.agent.bot;
        const player = bot.players[player_name]?.entity;
        if (!player) {
            return `Could not find player ${player_name}`;
        }
        let result;
        if (direction === 'with') {
            await bot.look(player.yaw, player.pitch);
            result = `Looking in the same direction as ${player_name}\n`;
        } else {
            await bot.lookAt(new Vec3(player.position.x, player.position.y + player.height, player.position.z));
            result = `Looking at player ${player_name}\n`;
        }
        return result + await this._describeOwnView();
    }

    async lookAtPosition(x, y, z) {
        const why = await this.unavailable();
        if (why) return why;
        const bot = this.agent.bot;
        await bot.lookAt(new Vec3(x, y + 2, z));
        return `Looking at coordinate ${x}, ${y}, ${z}\n` + await this._describeOwnView();
    }

    async _describeOwnView() {
        const refused = this._spendLook();
        if (refused) return refused;
        try {
            const filename = await this.camera.capture();
            const buf = fs.readFileSync(`${this.fp}/${filename}.jpg`);
            const answer = await this._ask('This is what you see from your own eyes right now. Describe it briefly, focusing on what matters for what you are doing.', [buf]);
            return `Image analysis: "${answer}"\n${this.getCenterBlockInfo()}`;
        } catch (error) {
            console.warn('Error reading image:', error);
            return `Could not take a picture: ${error.message}`;
        }
    }

    getCenterBlockInfo() {
        const bot = this.agent.bot;
        const targetBlock = bot.blockAtCursor(128);
        if (targetBlock) {
            return `Block at center view: ${targetBlock.name} at (${targetBlock.position.x}, ${targetBlock.position.y}, ${targetBlock.position.z})`;
        }
        return "No block in center view";
    }

    // Four pictures of a box from outside (from the north-east, north-west, south-east and south-west,
    // above it), put together in one image, and the vision model's answer to `question` about them.
    async lookAtArea(x1, y1, z1, x2, y2, z2, question) {
        const why = await this.unavailable();
        if (why) return why;
        const views = areaViews(x1, y1, z1, x2, y2, z2, (x, y, z) => this.agent.bot.blockAt(new Vec3(x, y, z)));
        if (views.error) return views.error;
        const me = this.agent.bot.entity.position;
        const far = Math.hypot(views.center.x - me.x, views.center.z - me.z);
        if (far > 56) return `That area is ${Math.round(far)} blocks away; pictures only show what is loaded around you, so go within 50 blocks of it first.`;
        const refused = this._spendLook();
        if (refused) return refused;
        let image;
        try {
            const shots = await this.camera.captureViews(views.list, views.center);
            image = await tileImages(shots, views.list.map(v => v.label));
            await fs.promises.mkdir(this.fp, { recursive: true });
            const name = `area_${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
            await fs.promises.writeFile(`${this.fp}/${name}`, image);
        } catch (err) {
            console.warn('[vision] area pictures failed:', err);
            return `Could not take the pictures: ${err.message}`;
        }
        const box = `x${views.box.xa}..${views.box.xb} y${views.box.ya}..${views.box.yb} z${views.box.za}..${views.box.zb}`;
        const q = `Four views of the area ${box}, each from outside and above it, from the direction in its label (north is -z, east is +x). ${question ? 'Question: ' + question : 'Describe what is built there and how it looks.'}`;
        try {
            const answer = await this._ask(q, [image]);
            return `LOOK at ${box} (from 4 sides):\n${answer}`;
        } catch (err) {
            return `The pictures were taken but could not be read: ${err.message}`;
        }
    }
}

// Where to put the camera for each of four views of a box: outside it, diagonally, high enough to
// see the top. A camera point inside solid ground or leaves is raised until it is in the open.
export function areaViews(x1, y1, z1, x2, y2, z2, blockAt) {
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)].map(Math.floor);
    const [ya, yb] = [Math.min(y1, y2), Math.max(y1, y2)].map(Math.floor);
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)].map(Math.floor);
    const dx = xb - xa + 1, dy = yb - ya + 1, dz = zb - za + 1;
    if (Math.max(dx, dz) > 96 || dy > 64) return { error: `That area is ${dx} x ${dy} x ${dz}; look at most 96 blocks across and 64 high at a time.` };
    const center = new Vec3(xa + dx / 2, ya + dy / 2, za + dz / 2);
    const radius = 0.5 * Math.sqrt(dx * dx + dy * dy + dz * dz);
    // Field of view 75 degrees up and down (wider across): the box fits when it is this far away.
    const dist = radius / Math.sin((75 / 2) * Math.PI / 180) + 1;
    const elev = 30 * Math.PI / 180;
    const open = (p) => {
        const b = blockAt?.(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
        return !b || b.boundingBox === 'empty' && !/leaves/.test(b.name);
    };
    const list = [['north-west', -1, -1], ['north-east', 1, -1], ['south-west', -1, 1], ['south-east', 1, 1]].map(([label, sx, sz]) => {
        const h = dist * Math.cos(elev) / Math.SQRT2;
        const eye = new Vec3(center.x + sx * h, center.y + dist * Math.sin(elev), center.z + sz * h);
        for (let i = 0; i < 24 && !open(eye); i++) eye.y += 1;
        return { label: `from the ${label}`, eye, target: center };
    });
    return { list, center, box: { xa, xb, ya, yb, za, zb } };
}

// Puts JPEG pictures in a 2x2 grid with a label on each. Returns one JPEG.
export async function tileImages(buffers, labels, tileW = 512, tileH = 328) {
    const { createCanvas, loadImage } = await import('canvas');
    const cols = 2, rows = Math.ceil(buffers.length / cols);
    const canvas = createCanvas(tileW * cols, tileH * rows);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < buffers.length; i++) {
        const img = await loadImage(buffers[i]);
        const x = (i % cols) * tileW, y = Math.floor(i / cols) * tileH;
        ctx.drawImage(img, x, y, tileW - 2, tileH - 2);
        ctx.font = 'bold 18px sans-serif';
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(x, y, ctx.measureText(labels[i]).width + 12, 26);
        ctx.fillStyle = '#fff';
        ctx.fillText(labels[i], x + 6, y + 19);
    }
    return canvas.toBuffer('image/jpeg', { quality: 0.85 });
}
