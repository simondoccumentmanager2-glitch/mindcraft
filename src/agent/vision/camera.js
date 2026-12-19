import { Viewer } from 'prismarine-viewer/viewer/lib/viewer.js';
import { WorldView } from 'prismarine-viewer/viewer/lib/worldView.js';
import { getBufferFromStream } from 'prismarine-viewer/viewer/lib/simpleUtils.js';

import THREE from 'three';
import fs from 'fs/promises';
import { Vec3 } from 'vec3';
import { EventEmitter } from 'events';

import worker_threads from 'worker_threads';
global.Worker = worker_threads.Worker;

// The viewer's models are of 1.16 mobs: a newer mob (a piglin, say) logs a TypeError with its stack,
// and its stand-in box, with no size, a THREE warning of 40 lines. Live on 19 Dec one look in a
// bastion logged 19 of each, hundreds of lines that buried the bot's own. Those two are dropped.
function viewerNoise(args) {
    const a = args[0];
    if (typeof a === 'string') return a.startsWith('THREE.BufferGeometry.computeBoundingSphere()');
    return a instanceof Error && /prismarine-viewer[\\/]viewer[\\/]lib[\\/]entit/.test(String(a.stack || ''));
}
for (const level of ['log', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { if (!viewerNoise(args)) orig(...args); };
}

// Renders what the bot would see, with the game's textures, on a canvas with no screen (headless
// WebGL; on a server it needs a virtual display, see the Dockerfile's xvfb-run). The renderer is
// loaded only when vision is on, and a failure to start it leaves this.ok false with the reason in
// this.error, so the bot runs on without sight instead of crashing.
export class Camera extends EventEmitter {
    constructor (bot, fp, viewDistanceChunks = 4) {
        super();
        this.bot = bot;
        this.fp = fp;
        // In chunks around the spot looked at. Stock was 12 (625 chunks to mesh), too heavy for a
        // small server; 4 is 64 blocks each way, more than any build he looks at.
        this.viewDistance = viewDistanceChunks;
        this.width = 800;
        this.height = 512;
        this.ok = false;
        this.error = null;
        this.ready = this._start().then(() => { this.ok = true; this.emit('ready'); })
            .catch(err => { this.error = err?.message || String(err); console.warn('[vision] camera could not start:', this.error); });
    }

    async _start () {
        const { createCanvas } = await import('node-canvas-webgl/lib/index.js');
        this.canvas = createCanvas(this.width, this.height);
        this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas });
        this.viewer = new Viewer(this.renderer);
        const botPos = this.bot.entity.position;
        const center = new Vec3(botPos.x, botPos.y + this.bot.entity.height, botPos.z);
        if (!this.viewer.setVersion(this.bot.version)) throw new Error(`no textures for version ${this.bot.version}`);
        // The textures are the newest the viewer has (1.21.4), but the world must be read with the
        // server's own version: block state numbers moved between versions, and read as 1.21.4 a
        // 1.21.11 world shows wrong blocks (stairs came out as other blocks). Blocks newer than the
        // textures show as plain missing-texture cubes.
        if (this.viewer.version !== this.bot.version)
            for (const worker of this.viewer.world.workers) worker.postMessage({ type: 'version', version: this.bot.version });
        const worldView = new WorldView(this.bot.world, this.viewDistance, center);
        this.viewer.listen(worldView);
        worldView.listenToBot(this.bot);
        await worldView.init(center);
        this.worldView = worldView;
    }

    // Waits for the chunks around `center` to be meshed (at most maxMs), so a picture is not taken
    // of a half-built world.
    async _loadAround (center, maxMs = 8000) {
        await this.worldView.updatePosition(center);
        await Promise.race([
            this.viewer.world.waitForChunksToRender(),
            new Promise(r => setTimeout(r, maxMs)),
        ]);
    }

    _jpeg (quality = 0.9) {
        return getBufferFromStream(this.canvas.createJPEGStream({ bufsize: 4096, quality, progressive: false }));
    }

    // A picture from the bot's own eyes, saved like the stock camera did. Returns the file name.
    async capture () {
        await this.ready;
        if (!this.ok) throw new Error(`the camera is not working (${this.error})`);
        const center = new Vec3(this.bot.entity.position.x, this.bot.entity.position.y + this.bot.entity.height, this.bot.entity.position.z);
        await this._loadAround(center);
        this.viewer.camera.position.set(center.x, center.y, center.z);
        this.viewer.camera.rotation.set(this.bot.entity.pitch, this.bot.entity.yaw, 0, 'ZYX');
        this.viewer.update();
        this.renderer.render(this.viewer.scene, this.viewer.camera);
        const buf = await this._jpeg(1);
        const filename = `screenshot_${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await fs.mkdir(this.fp, { recursive: true });
        await fs.writeFile(`${this.fp}/${filename}.jpg`, buf);
        console.log('saved', filename);
        return filename;
    }

    // Pictures from any points, each looking at a target: [{eye: Vec3, target: Vec3}], all near
    // `center`. Returns a JPEG buffer per view. The camera is free: it doesn't move the bot.
    async captureViews (views, center) {
        await this.ready;
        if (!this.ok) throw new Error(`the camera is not working (${this.error})`);
        await this._loadAround(center);
        const out = [];
        for (const v of views) {
            const cam = this.viewer.camera;
            cam.position.set(v.eye.x, v.eye.y, v.eye.z);
            cam.up.set(0, 1, 0);
            cam.lookAt(v.target.x, v.target.y, v.target.z);
            this.viewer.update();
            this.renderer.render(this.viewer.scene, cam);
            out.push(await this._jpeg(0.85));
        }
        return out;
    }
}
