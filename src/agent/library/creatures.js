// What Yosi sees of the creatures, players and dropped items around him, and what happens to the
// creatures he is working with: ones he used something on (fed, bred) or put on his lead. Nothing
// here is about one kind of creature.
// On 1 Dec (11:55 to 12:03 UTC) his radar said "1 cow(s)": no distance, no direction, no lead. He
// walked 330 blocks with a cow on a lead that broke on the way, lost it twice more by walking faster
// than it could follow, said "the cow isn't following" while it was 2 blocks away, and learned each
// time only from Simon.

export const RANGE = 32;          // the radar and !entities reach as far as !searchForEntity's smallest search did
const MAX_LINES = 8;              // nearest first, his own creatures before them; the rest as counts
const IN_PLAY_MS = 10 * 60000;    // a creature he fed or put on his lead is one he works with for 10 minutes
const GONE_MS = 5 * 60000;        // "out of view" lines for 5 minutes
export const FALL_BEHIND = 7;     // a walk stops for a follower farther than this (a lead breaks past 10)
const CAUGHT_UP = 4.5;
export const WAIT_MS = 10000;     // how long a walk waits for a follower to catch up
const LIVING = new Set(['mob', 'animal', 'hostile', 'passive', 'water_creature', 'ambient', 'living']);

export function compass(dx, dz) {
    const deg = (Math.atan2(dz, dx) * 180 / Math.PI + 360) % 360; // 0 = east (+x), 90 = south (+z)
    return ['east', 'southeast', 'south', 'southwest', 'west', 'northwest', 'north', 'northeast'][Math.round(deg / 45) % 8];
}
const fmt = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
function ago(t, now = Date.now()) {
    const s = Math.round((now - t) / 1000);
    return s < 60 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

function isLeashedTo(bot, e) {
    return !!e?.vehicle && bot.entity?.id !== undefined && e.vehicle.id === bot.entity.id;
}

// Hooks once per bot: what he uses on a creature, leads put on and coming off, and creatures he works
// with going out of view. Called from ledger.reset, at the start of every action.
export function watch(bot) {
    if (!bot || bot._creatures_watch || typeof bot.on !== 'function') return;
    bot._creatures_watch = true;
    bot._in_play ??= new Map();
    bot._lead_log ??= [];
    for (const fname of ['useOn', 'activateEntity', 'activateEntityAt']) {
        const orig = bot[fname];
        if (typeof orig !== 'function') continue;
        bot[fname] = function (entity, ...rest) {
            try { noteInPlay(bot, entity, bot.heldItem?.name || null); } catch { /* must never break the call */ }
            return orig.call(this, entity, ...rest);
        };
    }
    // A lead is the link packet: the creature, and the entity holding it (-1 when it comes off).
    bot.on('entityAttach', (e, holder) => {
        try {
            if (!e || holder?.id === undefined || holder.id !== bot.entity?.id) return;
            noteInPlay(bot, e, null);
            bot._in_play.get(e.id).lead = true;
            bot._lead_log.push({ id: e.id, name: e.name, on: true, at: e.position?.clone?.() || null, t: Date.now() });
        } catch { /* ignore */ }
    });
    bot.on('entityDetach', (e, holder) => {
        try {
            if (!e || holder?.id === undefined || holder.id !== bot.entity?.id) return;
            const d = e.position && bot.entity?.position ? e.position.distanceTo(bot.entity.position) : null;
            bot._lead_log.push({ id: e.id, name: e.name, on: false, at: e.position?.clone?.() || null, dist: d, t: Date.now() });
            if (bot._lead_log.length > 100) bot._lead_log.splice(0, 50);
            const p = bot._in_play.get(e.id);
            if (p) p.lead = false;
        } catch { /* ignore */ }
    });
    bot.on('entityGone', (e) => {
        try {
            const p = bot._in_play.get(e?.id);
            if (!p) return;
            p.gone = Date.now();
            p.last = e.position?.clone?.() || p.last;
            const v = e.velocity;
            p.heading = v && Math.hypot(v.x, v.z) > 0.005 ? compass(v.x, v.z) : null;
        } catch { /* ignore */ }
    });
}

// A creature he works with from now: item is what he had in hand (a lead counts as no food).
export function noteInPlay(bot, entity, item = null) {
    if (!entity?.id || entity.type === 'player' || entity.name === 'item' || entity.id === bot.entity?.id) return;
    bot._in_play ??= new Map();
    const prev = bot._in_play.get(entity.id);
    const food = item && item !== 'lead' ? item : (prev?.item ?? null);
    bot._in_play.set(entity.id, { id: entity.id, name: entity.name, item: food, lead: prev?.lead || false,
        t: Date.now(), gone: null, last: entity.position?.clone?.() || null, heading: null });
    if (bot._in_play.size > 50) {
        const oldest = [...bot._in_play.values()].sort((a, b) => a.t - b.t)[0];
        bot._in_play.delete(oldest.id);
    }
}

// A creature he has worked with this session (on his lead, used something on, or went to with a
// search) is his when he looks for more of its kind. Live on 1 Dec at 12:26, after "get another
// cow", !explore refused because of the cow he had just penned, and !searchForEntity walked him
// back to it and he got stuck at the pen's fence.
export function isMine(bot, e) {
    return !!e && (isLeashedTo(bot, e) || !!bot._in_play?.has(e.id));
}

// How he worked with it, for the lines that name his creatures: "had on your lead", "used wheat on".
function howWorked(p) {
    return p.lead ? 'had on your lead' : p.item ? `used ${p.item} on` : 'went to with a search';
}

// The creatures he works with that are in view: on his lead, or used something on in the last 10 minutes.
export function inPlay(bot, now = Date.now()) {
    const out = [];
    for (const p of bot._in_play?.values() || []) {
        const e = bot.entities?.[p.id];
        if (!e?.position || p.gone) continue;
        const leashed = isLeashedTo(bot, e);
        if (!leashed && now - p.t > IN_PLAY_MS) continue;
        out.push({ e, info: p, leashed });
    }
    return out;
}

// Creatures following him now: on his lead, or within `near` blocks while he holds the food he gave
// them (farm animals follow that food in a player's hand, within 10 blocks). A walk counts only ones
// close by (6), so a cow he fed and left grazing doesn't hold up his next walk.
export function followers(bot, { near = 10 } = {}) {
    const me = bot.entity?.position;
    if (!me) return [];
    const held = bot.heldItem?.name || null;
    return inPlay(bot).filter(({ e, info, leashed }) => leashed || (held && info.item === held && e.position.distanceTo(me) <= near));
}

function isBaby(e) {
    const v = e.metadata?.[16];
    return v === true || v === 1;
}

function droppedName(e) {
    try {
        const it = e.getDroppedItem?.();
        return it ? `${it.name} x${it.count}` : 'item';
    } catch { return 'item'; }
}

function describe(bot, e, d, extra) {
    const me = bot.entity.position;
    const where = d < 1.5 ? 'right by you' : `${Math.round(d)} block${Math.round(d) === 1 ? '' : 's'} ${compass(e.position.x - me.x, e.position.z - me.z)}`;
    if (e.type === 'player') return `player ${e.username || e.name} ${where}`;
    if (e.name === 'item') return `dropped ${droppedName(e)} ${where} at ${fmt(e.position)}`;
    const state = [];
    if (isLeashedTo(bot, e)) state.push('on your lead');
    else {
        const p = bot._in_play?.get(e.id);
        if (p && Date.now() - p.t <= IN_PLAY_MS && p.item) {
            const held = bot.heldItem?.name;
            state.push(held === p.item && d <= 10 ? `following you (it follows the ${p.item} in your hand within 10 blocks)`
                : `you used ${p.item} on it ${ago(p.t)}${held === p.item ? '' : `; it follows only while you hold ${p.item}`}`);
        } else if (p) state.push(`one you ${howWorked(p)} ${ago(p.t)}`); // still his, after the 10 minutes
    }
    if (extra) state.push(extra);
    return `${isBaby(e) ? 'baby ' : ''}${e.name} ${where} at ${fmt(e.position)}${state.length ? ', ' + state.join(', ') : ''}`;
}

// One line per creature, player and dropped item near him, nearest first (his own creatures first,
// even farther out), with distance, direction, position and state; the rest as counts; then the
// creatures he worked with that went out of view. extra(e): more for one entity (a villager's trade).
export function radarLines(bot, { range = RANGE, max = MAX_LINES, players = true, extra = null } = {}) {
    const me = bot.entity?.position;
    if (!me) return [];
    const now = Date.now();
    const near = [];
    for (const e of Object.values(bot.entities || {})) {
        if (!e?.position || e.id === bot.entity.id) continue;
        if (e.type === 'player' ? !players : !(e.name === 'item' || e.name === 'leash_knot' || LIVING.has(e.type))) continue;
        const d = e.position.distanceTo(me);
        const mine = isLeashedTo(bot, e) || (bot._in_play?.has(e.id) && now - bot._in_play.get(e.id).t <= IN_PLAY_MS);
        if (d > range && !(mine && d <= 128)) continue;
        near.push({ e, d, mine: mine ? 1 : 0 });
    }
    near.sort((a, b) => (b.mine - a.mine) || (a.d - b.d));
    const lines = [], rest = new Map();
    for (const { e, d } of near) {
        if (lines.length < max) lines.push(describe(bot, e, d, extra?.(e)));
        else {
            const k = e.type === 'player' ? 'players' : e.name === 'item' ? 'dropped items' : e.name;
            rest.set(k, (rest.get(k) || 0) + 1);
        }
    }
    if (rest.size) lines.push(`farther on: ${[...rest].map(([k, n]) => `${n} ${k}`).join(', ')}`);
    for (const p of bot._in_play?.values() || []) {
        if (!p.gone || now - p.gone > GONE_MS) continue;
        const how = howWorked(p);
        lines.push(`out of view: the ${p.name} you ${how}, since ${ago(p.gone, now)}, last at ${p.last ? fmt(p.last) : 'unknown'}${p.heading ? `, heading ${p.heading}` : ''}`);
    }
    return lines;
}

// At the start of an action (ledger.reset): where he and the creatures he works with are.
export function startAction(bot) {
    const me = bot.entity?.position;
    bot._creatures_start = { t: Date.now(), pos: me?.clone?.() || null,
        list: me ? inPlay(bot).map(({ e, leashed }) => ({ id: e.id, name: e.name, d: e.position.distanceTo(me), leashed })) : [] };
}

// The "CREATURES" line under an action: what happened to each creature he works with, when he moved
// or something happened to it: distance at the start and the end, whether it kept up, a lead put on
// or coming off (and how far it was then), going out of view. Empty when there is nothing to say.
export function actionText(bot) {
    const s = bot._creatures_start;
    const me = bot.entity?.position;
    if (!s || !me) return '';
    const moved = s.pos ? Math.hypot(me.x - s.pos.x, me.z - s.pos.z) : 0;
    const leads = (bot._lead_log || []).filter(l => l.t >= s.t);
    const ids = new Set(s.list.map(c => c.id));
    for (const { e, info } of inPlay(bot)) if (info.t >= s.t) ids.add(e.id);
    for (const l of leads) ids.add(l.id);
    const parts = [];
    for (const id of ids) {
        const start = s.list.find(c => c.id === id);
        const e = bot.entities?.[id];
        const p = bot._in_play?.get(id);
        const name = start?.name || p?.name || e?.name || 'creature';
        const endD = e?.position && !p?.gone ? e.position.distanceTo(me) : null;
        const myLeads = leads.filter(l => l.id === id);
        const notable = myLeads.length > 0 || endD === null || (start && (moved >= 6 || endD - start.d >= 4));
        if (!notable) continue;
        const bits = [];
        if (start) bits.push(`${Math.round(start.d)} blocks from you at the start${start.leashed ? ' (on your lead)' : ''}`);
        if (endD !== null) bits.push(`${Math.round(endD)} at the end${isLeashedTo(bot, e) ? ' (on your lead)' : ''}`);
        else bits.push(`out of view now${p?.last ? `, last at ${fmt(p.last)}` : ''}${p?.heading ? ` heading ${p.heading}` : ''}`);
        for (const l of myLeads)
            bits.push(l.on ? `you put it on your lead${l.at ? ` at ${fmt(l.at)}` : ''}`
                : `its lead came off${l.at ? ` at ${fmt(l.at)}` : ''}${l.dist != null ? ` when it was ${Math.round(l.dist)} blocks from you${l.dist > 9 ? ' (a lead breaks past 10 blocks)' : ''}` : ''}`);
        const verdict = start && endD !== null && moved >= 6 ? (endD <= FALL_BEHIND ? ': it kept up' : ': it did not keep up') : '';
        parts.push(`${name}: ${bits.join(', ')}${verdict}`);
    }
    return parts.length ? `\nCREATURES you are working with (you moved ${Math.round(moved)} blocks): ${parts.join('; ')}.` : '';
}

// Walks with a follower: watch it, and stop the walk (onBehind) when it falls more than FALL_BEHIND
// behind. Returns { stop }.
export function watchFollowers(bot, tow, onBehind) {
    const timer = setInterval(() => {
        try {
            const me = bot.entity?.position;
            if (!me) return;
            for (const f of tow) {
                const e = bot.entities?.[f.e.id];
                if (!e?.position) continue; // out of view: the action's CREATURES line says so
                const d = e.position.distanceTo(me);
                if (d > FALL_BEHIND) {
                    clearInterval(timer);
                    onBehind({ e, d: Math.round(d), name: e.name, leashed: f.leashed, item: f.info.item });
                    bot.pathfinder?.stop?.();
                    return;
                }
            }
        } catch { /* ignore */ }
    }, 400);
    return { stop: () => clearInterval(timer) };
}

// Stands still until the follower is back within CAUGHT_UP blocks (true), or WAIT_MS pass (false).
export async function waitForFollower(bot, e, ms = WAIT_MS) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (bot.interrupt_code) return false;
        const cur = bot.entities?.[e.id];
        if (cur?.position && bot.entity?.position && cur.position.distanceTo(bot.entity.position) <= CAUGHT_UP) return true;
        await new Promise(r => setTimeout(r, 250));
    }
    return false;
}

// "the cow you had on your lead 12 min ago", for a creature of his (isMine), or ''.
export function mineWords(bot, e, now = Date.now()) {
    if (!e) return '';
    if (isLeashedTo(bot, e)) return `the ${e.name} on your lead`;
    const p = bot._in_play?.get(e.id);
    return p ? `the ${e.name} you ${howWorked(p)} ${ago(p.t, now)}` : '';
}

export { fmt as fmtPos };
