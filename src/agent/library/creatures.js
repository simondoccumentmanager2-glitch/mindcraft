// What Yosi sees of the creatures, players and dropped items around him, and what happens to the
// creatures he is working with: ones he used something on (fed, bred) or put on his lead. Nothing
// here is about one kind of creature.
// On 1 Dec (11:55 to 12:03 UTC) his radar said "1 cow(s)": no distance, no direction, no lead. He
// walked 330 blocks with a cow on a lead that broke on the way, lost it twice more by walking faster
// than it could follow, said "the cow isn't following" while it was 2 blocks away, and learned each
// time only from Simon.
import { readFileSync, writeFileSync, mkdirSync } from 'fs';

export const RANGE = 32;          // the radar and !entities reach as far as !searchForEntity's smallest search did
const MAX_LINES = 8;              // nearest first, his own creatures before them; the rest as counts
const IN_PLAY_MS = 10 * 60000;    // a creature he fed or put on his lead is one he works with for 10 minutes
const GONE_MS = 5 * 60000;        // "out of view" lines for 5 minutes
export const FALL_BEHIND = 7;     // a walk stops for a follower farther than this (a lead breaks past 10)
const CAUGHT_UP = 4.5;
export const WAIT_MS = 10000;     // how long a walk waits for a follower to catch up
const LIVING = new Set(['mob', 'animal', 'hostile', 'passive', 'water_creature', 'ambient', 'living']);
const KEEP_MS = 24 * 3600000;     // the creatures he worked with are kept for a day, across restarts
const TEMPT_RANGE = 10;           // farm animals walk after the food they like in a player's hand within 10 blocks

// What each kind walks after in a player's hand, fed before or not (Minecraft's tempt items). Live on
// 1 Dec at 13:00 he led a cow he had never fed by holding wheat, and his walks didn't pace for it.
const HORSE_TREATS = ['golden_carrot', 'golden_apple', 'enchanted_golden_apple'];
const TEMPTED_BY = {
    cow: ['wheat'], mooshroom: ['wheat'], sheep: ['wheat'], goat: ['wheat'],
    pig: ['carrot', 'potato', 'beetroot', 'carrot_on_a_stick'],
    chicken: ['wheat_seeds', 'melon_seeds', 'pumpkin_seeds', 'beetroot_seeds', 'torchflower_seeds', 'pitcher_pod'],
    rabbit: ['carrot', 'golden_carrot', 'dandelion'],
    horse: HORSE_TREATS, donkey: HORSE_TREATS, mule: HORSE_TREATS,
    cat: ['cod', 'salmon'], ocelot: ['cod', 'salmon'],
    turtle: ['seagrass'], panda: ['bamboo'], frog: ['slime_ball'], camel: ['cactus'],
    sniffer: ['torchflower_seeds'], armadillo: ['spider_eye'], axolotl: ['tropical_fish_bucket'],
    strider: ['warped_fungus', 'warped_fungus_on_a_stick'],
};
export function tempts(name, item) {
    return !!item && !!TEMPTED_BY[name]?.includes(item);
}

// Following him now: on his lead, or near enough while he holds food it walks after (one he fed it,
// or one its kind likes).
function lured(bot, e, info, d, held = bot.heldItem?.name || null) {
    return isLeashedTo(bot, e) || (!!held && d <= TEMPT_RANGE && (info?.item === held || tempts(e.name, held)));
}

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
            if (p) { p.lead = false; saveSoon(bot); }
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
            saveSoon(bot);
        } catch { /* ignore */ }
    });
}

// A creature he works with from now: item is what he had in hand (a lead counts as no food).
export function noteInPlay(bot, entity, item = null) {
    if (!entity?.id || entity.type === 'player' || entity.name === 'item' || entity.id === bot.entity?.id) return;
    bot._in_play ??= new Map();
    const prev = bot._in_play.get(entity.id);
    const food = item && item !== 'lead' ? item : (prev?.item ?? null);
    bot._in_play.set(entity.id, { id: entity.id, uuid: entity.uuid || prev?.uuid || null, name: entity.name, item: food,
        lead: prev?.lead || false, t: Date.now(), gone: null, last: entity.position?.clone?.() || null, heading: null });
    if (bot._in_play.size > 50) {
        const oldest = [...bot._in_play.values()].sort((a, b) => a.t - b.t)[0];
        bot._in_play.delete(oldest.id);
    }
    saveSoon(bot);
}

// The creatures he worked with are kept in bots/<name>/creatures.json by each creature's lasting id
// (its uuid), and known again when they come into view: after a restart, or when one comes back
// with a new entity number (its chunk unloaded and loaded again). Live on 1 Dec at 12:59, right
// after a restart, "!searchForEntity cow" walked him back to the two cows stuck in a pit that he had
// worked with before it.
export function init(bot, name) {
    if (!bot || bot._creatures_file) return;
    bot._creatures_file = `./bots/${name}/creatures.json`;
    bot._in_play ??= new Map();
    bot._in_play_saved = new Map();
    try {
        const data = JSON.parse(readFileSync(bot._creatures_file, 'utf8'));
        for (const p of data.worked || []) {
            if (!p?.uuid || !(Date.now() - p.t < KEEP_MS)) continue;
            bot._in_play_saved.set(p.uuid, { ...p, id: null, gone: null, heading: null });
        }
        if (bot._in_play_saved.size) console.log(`Creatures: remembered ${bot._in_play_saved.size} you worked with.`);
    } catch { /* none yet */ }
    if (typeof bot.on === 'function') bot.on('entitySpawn', (e) => { try { adopt(bot, e); } catch { /* ignore */ } });
    for (const e of Object.values(bot.entities || {})) adopt(bot, e);
}

function adopt(bot, e) {
    if (!e?.uuid || e.type === 'player' || !bot._in_play) return;
    if (bot._in_play.get(e.id)?.uuid === e.uuid) return;
    let p = bot._in_play_saved?.get(e.uuid);
    if (p) bot._in_play_saved.delete(e.uuid);
    else {
        for (const q of bot._in_play.values()) {
            if (q.uuid === e.uuid && q.id !== e.id) { p = q; bot._in_play.delete(q.id); break; }
        }
    }
    if (!p) return;
    Object.assign(p, { id: e.id, name: e.name || p.name, gone: null, heading: null });
    bot._in_play.set(e.id, p);
}

function saveSoon(bot) {
    if (!bot._creatures_file || bot._creatures_save) return;
    bot._creatures_save = setTimeout(() => { bot._creatures_save = null; save(bot); }, 2000);
    bot._creatures_save.unref?.();
}

export function save(bot) {
    if (!bot?._creatures_file) return;
    const now = Date.now();
    const all = [...(bot._in_play?.values() || []), ...(bot._in_play_saved?.values() || [])]
        .filter(p => p.uuid && now - p.t < KEEP_MS)
        .sort((a, b) => b.t - a.t).slice(0, 50)
        .map(p => ({ uuid: p.uuid, name: p.name, item: p.item || null, lead: !!p.lead, t: p.t,
            last: p.last ? { x: Math.floor(p.last.x), y: Math.floor(p.last.y), z: Math.floor(p.last.z) } : null }));
    try {
        mkdirSync(bot._creatures_file.replace(/\/[^/]+$/, ''), { recursive: true });
        writeFileSync(bot._creatures_file, JSON.stringify({ v: 1, worked: all }));
    } catch (err) { console.log('Creatures: could not save:', err.message); }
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

// The creatures he works with that are in view: on his lead, used something on (or gone to) in the
// last 10 minutes, or following the food in his hand however long ago he started with it.
export function inPlay(bot, now = Date.now()) {
    const out = [];
    const me = bot.entity?.position;
    for (const p of bot._in_play?.values() || []) {
        const e = bot.entities?.[p.id];
        if (!e?.position || p.gone) continue;
        const leashed = isLeashedTo(bot, e);
        if (!leashed && now - p.t > IN_PLAY_MS && !(me && lured(bot, e, p, e.position.distanceTo(me)))) continue;
        out.push({ e, info: p, leashed });
    }
    return out;
}

// Creatures of his following him now: on his lead, or within `near` blocks while he holds food they
// walk after (farm animals follow it in a player's hand within 10 blocks, fed before or not). A walk
// counts only ones close by (6), so a cow he fed and left grazing doesn't hold up his next walk.
export function followers(bot, { near = 10 } = {}) {
    const me = bot.entity?.position;
    if (!me) return [];
    return inPlay(bot).filter(({ e, info, leashed }) => leashed || (e.position.distanceTo(me) <= near && lured(bot, e, info, e.position.distanceTo(me))));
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
        const held = bot.heldItem?.name || null;
        const fresh = p && Date.now() - p.t <= IN_PLAY_MS && p.item;
        if (lured(bot, e, p, d, held)) state.push(`following you (it follows the ${held} in your hand within ${TEMPT_RANGE} blocks)`);
        else if (fresh) state.push(`you used ${p.item} on it ${ago(p.t)}${held === p.item ? '' : `; it follows only while you hold ${p.item}`}`);
        if (p && !fresh) state.push(`one you ${howWorked(p)} ${ago(p.t)}`); // still his, after the 10 minutes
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
    const held = bot.heldItem?.name || null;
    bot._creatures_start = { t: Date.now(), pos: me?.clone?.() || null, held,
        list: me ? inPlay(bot).map(({ e, info, leashed }) => {
            const d = e.position.distanceTo(me);
            const following = lured(bot, e, info, d, held);
            if (following) markFollowed(info);
            return { id: e.id, name: e.name, d, leashed, following, fed: info.item || null };
        }) : [] };
}

function markFollowed(info) {
    info.followed = Date.now();
    info.searchHeld = false; // a new loss of it may hold a search again
}

// A creature that was following him (on his lead, or after the food in his hand) in the last 10
// minutes and is out of view now: the one he was leading, lost. The most recent one of that kind.
const LOST_MS = 10 * 60000;
export function lostLead(bot, name, now = Date.now()) {
    let best = null;
    for (const p of bot._in_play?.values() || []) {
        if (p.name !== name || !p.followed || now - p.followed > LOST_MS) continue;
        const e = bot.entities?.[p.id];
        if (e?.position && !p.gone) continue; // in view
        if (!best || p.followed > best.followed) best = p;
    }
    return best;
}

export function lostWords(bot, p, now = Date.now()) {
    const me = bot.entity?.position;
    const where = p.last && me
        ? `last seen at ${fmt(p.last)}${p.gone ? ` ${ago(p.gone, now)}` : ''}, ${Math.round(Math.hypot(p.last.x - me.x, p.last.z - me.z))} blocks ${compass(p.last.x - me.x, p.last.z - me.z)} of you${p.heading ? `, heading ${p.heading}` : ''}`
        : 'where it went is not known';
    return `the ${p.name} you were leading (it was following you ${ago(p.followed, now)}) is out of view now: ${where}`;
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
        // Only creatures that were following him when he set off get "kept up" or "fell behind". One
        // that stood by him but wasn't following (not the food it follows in his hand) is said once,
        // with what he held. Live on 1 Dec the line said "it did not keep up" five times (13:00-13:01)
        // for a cow he had left in a pit on purpose, 32 to 81 blocks back, and at 13:15 for a cow he
        // walked off from holding an axe, and he decided "I outran the cow again".
        const stayed = start && !start.following && start.d <= TEMPT_RANGE && endD !== null && moved >= 6 && endD - start.d >= 4;
        const notable = myLeads.length > 0 || stayed || (start?.following && (endD === null || moved >= 6 || endD - start.d >= 4));
        if (!notable) continue;
        const bits = [];
        if (start) bits.push(`${Math.round(start.d)} blocks from you at the start${start.leashed ? ' (on your lead)' : ''}`);
        if (endD !== null) bits.push(`${Math.round(endD)} at the end${isLeashedTo(bot, e) ? ' (on your lead)' : ''}`);
        else bits.push(`out of view now${p?.last ? `, last at ${fmt(p.last)}` : ''}${p?.heading ? ` heading ${p.heading}` : ''}`);
        for (const l of myLeads)
            bits.push(l.on ? `you put it on your lead${l.at ? ` at ${fmt(l.at)}` : ''}`
                : `its lead came off${l.at ? ` at ${fmt(l.at)}` : ''}${l.dist != null ? ` when it was ${Math.round(l.dist)} blocks from you${l.dist > 9 ? ' (a lead breaks past 10 blocks)' : ''}` : ''}`);
        const lure = start?.fed || TEMPTED_BY[name]?.slice(0, 3).join(' or ');
        const verdict = stayed ? `: it was not following you when you set off (you held ${s.held || 'nothing'}${lure ? `; it follows ${lure} in your hand` : ''})`
            : start?.following && endD !== null && moved >= 6 ? (endD <= FALL_BEHIND ? ': it kept up' : ': it was following you and fell behind') : '';
        parts.push(`${name}: ${bits.join(', ')}${verdict}`);
    }
    return parts.length ? `\nCREATURES you are working with (you moved ${Math.round(moved)} blocks): ${parts.join('; ')}.` : '';
}

// Walks with a follower: watch it, and stop the walk (onBehind) when it falls more than FALL_BEHIND
// behind. Never in water: live on 1 Dec at 13:00 a hop that stopped for the cow left him on a lake
// floor until his air was nearly gone. Returns { stop }.
export function watchFollowers(bot, tow, onBehind) {
    const timer = setInterval(() => {
        try {
            const me = bot.entity?.position;
            if (!me || bot.entity.isInWater) return;
            for (const f of tow) {
                const e = bot.entities?.[f.e.id];
                if (!e?.position) continue; // out of view: the action's CREATURES line says so
                const d = e.position.distanceTo(me);
                if (d <= FALL_BEHIND && f.info) markFollowed(f.info);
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

// Stands still until the follower is back within CAUGHT_UP blocks (true), or WAIT_MS pass, he is
// told to stop, or he is in water (false).
export async function waitForFollower(bot, e, ms = WAIT_MS) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (bot.interrupt_code || bot.entity?.isInWater) return false;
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
