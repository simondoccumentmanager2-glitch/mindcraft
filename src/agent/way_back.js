// His way back: the portals he goes through, saved as places on both sides (MemoryBank), and while he
// is away from the overworld, a line in his stats with the portal back. Live on 1 Dec he went through
// his portal at 15:08 and by 15:19 neither his memory nor his places said where it was, on either side:
// the memory trim had dropped the overworld side, the next save the nether side, and nothing had
// saved either as a place.
//
// A change of dimension between the overworld and the nether is a portal trip, unless he just died
// (he respawns in the overworld). Where he stood last in the dimension he left is the portal there;
// where he stands once the new dimension has sent his position is the portal he came out of.

export const PORTAL_PLACES = { overworld: 'overworld_portal', the_nether: 'nether_portal' };
const DIM_NAMES = { overworld: 'the overworld', the_nether: 'the nether', the_end: 'the end' };
export const dimName = (d) => DIM_NAMES[d] || String(d || 'another dimension').replace(/_/g, ' ');
// After the change, how long to wait for his new position before taking where he is.
export const SETTLE_MS = 3000;
// A change this soon after he died is his respawn, not a portal trip.
export const DEATH_MS = 60000;

// The block it is in: -63.5 is in block -64.
const spot = (q) => `(${Math.floor(q[0] ?? q.x)},${Math.floor(q[1] ?? q.y)},${Math.floor(q[2] ?? q.z)})`;

export class WayBack {
    constructor(agent) {
        this.agent = agent;
        this.dim = null;   // the dimension he was in at the last tick
        this.last = null;  // where he stood at the last tick
        this.trip = null;  // { from, from_pos, to, at }: a portal trip waiting for his new position
        this.died_at = 0;
    }

    noteDeath(now = Date.now()) {
        this.died_at = now;
        this.trip = null;
    }

    // Every update tick (Agent.update). Returns the places it saved, or null.
    tick(now = Date.now()) {
        const bot = this.agent?.bot;
        const dim = bot?.game?.dimension;
        const p = bot?.entity?.position;
        if (!dim || !p || ![p.x, p.y, p.z].every(Number.isFinite)) return null;
        const pos = { x: p.x, y: p.y, z: p.z };
        let saved = null;
        if (this.trip) {
            const t = this.trip;
            if (dim !== t.to) this.trip = null; // he went on, or back, before his position came
            else if (Math.hypot(pos.x - t.from_pos.x, pos.y - t.from_pos.y, pos.z - t.from_pos.z) > 1 || now - t.at >= SETTLE_MS) {
                saved = this._save(t, pos);
                this.trip = null;
            }
        }
        if (this.dim && dim !== this.dim && this.last && PORTAL_PLACES[this.dim] && PORTAL_PLACES[dim] && now - this.died_at > DEATH_MS)
            this.trip = { from: this.dim, from_pos: this.last, to: dim, at: now };
        this.dim = dim;
        this.last = pos;
        return saved;
    }

    _save(trip, pos) {
        const bank = this.agent?.memory_bank;
        if (!bank) return null;
        const a = PORTAL_PLACES[trip.from], b = PORTAL_PLACES[trip.to];
        bank.rememberPlace(a, trip.from_pos.x, trip.from_pos.y, trip.from_pos.z, trip.from);
        bank.rememberPlace(b, pos.x, pos.y, pos.z, trip.to);
        console.log(`[places] he went through a portal from ${dimName(trip.from)} ${spot(trip.from_pos)} to ${dimName(trip.to)} ${spot(pos)}: saved as ${a} and ${b}`);
        // memory.json keeps the places, so they outlast a restart right after the trip
        try { this.agent.history?.save?.(); } catch (err) { console.log('[places] saving failed:', err?.message || err); }
        return { [a]: trip.from_pos, [b]: pos };
    }
}

// The way back while he is away from the overworld, for his stats: the portal he came out of, how far
// and which way, and where it leads. dirName: a compass name for (dx, dz) (world.directionName16).
export function wayBackLine(bot, bank, dirName) {
    const here = bot?.game?.dimension;
    const p = bot?.entity?.position;
    if (!here || here === 'overworld' || !PORTAL_PLACES[here] || !p) return '';
    const name = PORTAL_PLACES[here];
    const back = bank?.recallPlace?.(name);
    if (!Array.isArray(back) || (back[3] && back[3] !== here))
        return `- Way back: no portal back to the overworld is saved in ${dimName(here)} (portals you go through are saved as places); !recall portal finds what you noted about it.`;
    const dx = back[0] - p.x, dz = back[2] - p.z;
    const dist = Math.hypot(dx, dz);
    const to = bank.recallPlace(PORTAL_PLACES.overworld);
    return `- Way back: ${name}, the portal you came out of, ${dist < 2 ? 'here' : `${Math.round(dist)} blocks ${dirName ? dirName(dx, dz) : ''}`.trim()} ${spot(back)}`
        + (Array.isArray(to) && (!to[3] || to[3] === 'overworld') ? `; it leads to ${PORTAL_PLACES.overworld} ${spot(to)} in the overworld.` : '.');
}

// For !goToRememberedPlace: a place saved in another dimension, whose numbers mean another spot here.
export function otherDimensionText(name, place, bank, here) {
    const there = place?.[3];
    if (!there || !here || there === here) return '';
    const portal = PORTAL_PLACES[here] && bank?.recallPlace?.(PORTAL_PLACES[here]);
    const via = Array.isArray(portal) && (!portal[3] || portal[3] === here)
        ? ` To go there, go through the portal: !goToRememberedPlace("${PORTAL_PLACES[here]}") ${spot(portal)}, then step into it.`
        : '';
    return `"${name}" is in ${dimName(there)} and you are in ${dimName(here)}, where its coordinates are another spot, so you did not move.${via}`;
}
