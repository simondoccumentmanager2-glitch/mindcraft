// Checks for readings that were wrong in the nether, where a roof covers everything: the ground is
// found from the floor up (live on 19 Dec at 11:12 the radar said "deep underground" and !getOut dug
// 31 blocks up through a bastion toward "open ground" at y=128), a box too big to scan shows the
// part near him, and the chests he opened are kept with what was in them.
import { Vec3 } from 'vec3';
import * as world from '../src/agent/library/world.js';
import { __insideGroundNoteForTest as insideGroundNote, stepAvoider, nextStepNode, nextStepWords, standingSpot } from '../src/agent/library/skills.js';
import * as containers from '../src/agent/library/containers.js';

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };

// The nether: netherrack up to y=69 (a trench 4 deep along z at x=0), open from 70 to 100, a
// netherrack ceiling from 101 up, the bedrock roof at 127, open above it.
const solid = (name, p) => ({ name, boundingBox: 'block', position: p, shapes: [[0, 0, 0, 1, 1, 1]] });
const air = (p) => ({ name: 'air', boundingBox: 'empty', position: p, shapes: [] });
function netherAt(p) {
    const { x, y, z } = p;
    if (y >= 128) return air(p);
    if (y === 127) return solid('bedrock', p);
    if (y >= 101) return solid('netherrack', p);
    if (x === 0 && z >= -5 && z <= 5 && y >= 66) return y <= 100 ? air(p) : solid('netherrack', p);
    return y <= 69 ? solid('netherrack', p) : air(p);
}
const fakeBot = (pos, dimension, blockAt) => ({
    entity: { position: pos, isInWater: false, height: 1.8 }, game: { dimension }, oxygenLevel: 20,
    blockAt: (p) => blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))),
    findBlocks: () => [], entities: {}, players: {}, registry: { blocksByName: {} }, inventory: { items: () => [] },
});

{
    const bot = fakeBot(new Vec3(0.5, 66, 0.5), 'minecraft:the_nether', netherAt);
    const g = world.getGroundInfo(bot);
    ok(g.nether && g.land === 70 && g.depth === 4, `in a trench in the nether the ground around is y=70, 4 above him (got land ${g.land}, depth ${g.depth})`);
    let radar = '';
    try { radar = world.describeRadar(bot, []); } catch (err) { radar = 'threw: ' + err.message; }
    ok(!/Underground|open sky/.test(radar) && /4 blocks below the ground around you/.test(radar), `the radar does not call it underground: ${radar.split('\n')[0]}`);
    bot.entity.position = new Vec3(10.5, 70, 10.5);
    const g2 = world.getGroundInfo(bot);
    ok(g2.land === 70 && g2.depth === 0, 'on the nether floor: on the ground, not 30 blocks under it');
    try { radar = world.describeRadar(bot, []); } catch (err) { radar = 'threw: ' + err.message; }
    ok(/On open ground/.test(radar) && /no sky/.test(radar), `the radar says open ground with no sky: ${radar.split('\n')[0]}`);
    ok(world.floorUp(bot, 0, 0, 63, 80) === 66 && world.floorUp(bot, 3, 0, 63, 80) === 70, 'floorUp finds each column\'s floor from below');
    const note = insideGroundNote(bot, 10, 110, 10);
    ok(/bedrock roof at y=127/.test(note) && !/y=128/.test(note), `a spot in the ceiling is solid up to the roof, no open space at y=128: ${note.trim()}`);
}
{
    // The overworld is read as before: the first solid block from the sky down.
    const flat = (p) => p.y <= 63 ? solid('grass_block', p) : air(p);
    const bot = fakeBot(new Vec3(0.5, 64, 0.5), 'minecraft:overworld', flat);
    const g = world.getGroundInfo(bot);
    ok(!g.nether && g.land === 64 && g.depth === 0 && g.roof == null, 'the overworld ground is read from the sky down, as before');
    let radar = '';
    try { radar = world.describeRadar(bot, []); } catch (err) { radar = 'threw: ' + err.message; }
    ok(/open sky above/.test(radar), 'the overworld radar still says open sky');
}
{
    // A box too big for one scan: the level of his feet, around him, and what was left out.
    const bot = fakeBot(new Vec3(0.5, 73, 0.5), 'minecraft:the_nether', netherAt);
    let out = world.renderBox(bot, -10, 66, -12, 10, 80, 13);
    ok(/^That box is 8190 blocks, more than the 600 one scan shows, so this is y73 only \(your feet are at y73\)\. Not shown: y66\.\.72 and y74\.\.80/.test(out)
        && /y73 x-10 z-12\.\.13:/.test(out), `a too-big box shows its y73 level: ${out.split('\n')[0]}`);
    out = world.renderBox(bot, -50, 60, -50, 50, 80, 50);
    ok(/so this is x-12\.\.11 z-12\.\.11 at y73, the part nearest you, only/.test(out) && /the rest of the area/.test(out), `a box too wide for one level shows the 24x24 around him: ${out.split('\n')[0]}`);
    out = world.renderBox(bot, -3, 72, -3, 3, 74, 3);
    ok(!/That box is/.test(out) && /y74/.test(out) && /y72/.test(out), 'a box that fits is scanned whole, as before');
}
{
    // The chests he opened.
    const bot = { username: 'TestBot', _containers: [], _containers_no_save: true, game: { dimension: 'minecraft:the_nether' },
        entity: { position: new Vec3(0, 64, 0) }, registry: { blocksByName: { chest: { id: 1 }, barrel: { id: 2 } } },
        blockAt: (p) => ({ name: 'chest', position: p }),
        findBlocks: () => [new Vec3(2, 64, 1), new Vec3(10, 64, 10), new Vec3(11, 64, 10), new Vec3(-20, 64, 0)] };
    containers.noteOpened(bot, { position: new Vec3(1, 64, 1), name: 'chest' },
        { containerItems: () => [{ name: 'gold_ingot', count: 3 }, { name: 'gold_ingot', count: 2 }, { name: 'ancient_debris', count: 1 }], inventoryStart: 54 });
    ok(!!containers.openedRecord(bot, new Vec3(2, 64, 1)) && !containers.openedRecord(bot, new Vec3(3, 64, 1)), 'the other half of an opened double chest counts as opened');
    ok(/You opened this chest just now too \(it had: 5 gold_ingot, 1 ancient_debris\)/.test(containers.openedBeforeWords(bot, new Vec3(1, 64, 1))), 'opening it again says when and what it had');
    const near = containers.unopenedNearText(bot, 32);
    ok(/\(10, 64, 10\)/.test(near) && !/\(11, 64, 10\)/.test(near) && !/\(2, 64, 1\)/.test(near) && /\(-20, 64, 0\)/.test(near), `the chests not opened yet are listed once each: ${near}`);
    const list = containers.openedListText(bot);
    ok(/chest at \(1, 64, 1\) in the nether, opened just now: 5 gold_ingot, 1 ancient_debris/.test(list), `the thinker gets the list: ${list}`);
    const turn = containers.openedNearText(bot, 64);
    ok(/^Chests you opened near here \(from your own record\): \(1, 64, 1\) just now: 5 gold_ingot, 1 ancient_debris\.$/.test(turn), `his turn notes name the chests he opened nearby: ${turn}`);
    bot.game.dimension = 'minecraft:overworld';
    ok(containers.openedNearText(bot, 64) === '', 'not those of another dimension');
    bot.game.dimension = 'minecraft:the_nether';
    containers.noteOpened(bot, { position: new Vec3(1, 64, 1), name: 'chest' }, { containerItems: () => [], inventoryStart: 54 });
    ok(bot._containers.length === 1 && /empty/.test(containers.openedListText(bot)), 'opening it again replaces its record');
}

{
    // What !explore can look for: only names a block, creature or biome has (live 19 Dec 11:35:58,
    // !explore("nether_fortress") in the overworld walked him 71 blocks down into a cave).
    const sightings = await import('../src/agent/library/sightings.js');
    const registry = (await import('prismarine-registry')).default('1.21.6');
    const bot = { registry };
    const can = (w) => sightings.canMatch(bot, w);
    ok(!can('nether_fortress').ok && !can('bastion').ok, 'a structure name no block, creature or biome has can never be seen');
    ok(can('nether_bricks').ok && can('gilded_blackstone').ok && can('cow').ok && can('village').ok && can('diamond').ok, 'blocks, creatures, aliases and parts of names can');
    const b = can('crimson_forest');
    ok(b.ok && b.biomeDims?.length === 1 && /nether/.test(b.biomeDims[0]), `a nether biome is known as one: ${JSON.stringify(b)}`);
}

{
    // A swamp: water down to y=56 with a lily pad on it at x=1 and oak leaves over it at x=2 (y=66),
    // and a grass bank from x=5 (top at y=63). Live on 19 Dec at 12:21 !getOut called the lily pad and
    // the leaves dry ground.
    const water = (p) => ({ name: 'water', type: 26, boundingBox: 'empty', position: p, shapes: [] });
    const swamp = (p) => {
        const { x, y, z } = p;
        if (x >= 5) return y <= 63 ? solid('grass_block', p) : air(p);
        if (y <= 55) return solid('dirt', p);
        if (y <= 62) return water(p);
        if (x === 1 && z === 0 && y === 63) return { name: 'lily_pad', boundingBox: 'block', position: p, shapes: [[0.0625, 0, 0.0625, 0.9375, 0.09375, 0.9375]] };
        if (x === 2 && z === 0 && y === 66) return solid('oak_leaves', p);
        return air(p);
    };
    const bot = fakeBot(new Vec3(0.5, 62, 0.5), 'minecraft:overworld', swamp);
    const spots = world.dryStandingSpots(bot, new Vec3(0, 62, 0), 8, 54, 66, 200);
    ok(spots.length && spots[0].x === 5 && spots[0].y === 64, `the nearest dry ground is the bank, not the lily pad or the leaves: ${JSON.stringify(spots[0])}`);
    ok(!spots.some(s => (s.x === 1 && s.z === 0 && s.y === 64) || (s.x === 2 && s.z === 0 && s.y === 67)), 'no spot on the lily pad or on the leaves');
    ok(world.isGround(solid('stone', new Vec3(0, 0, 0)), water(new Vec3(0, -1, 0))), 'a full block over water is ground (a bridge)');
    const spot = standingSpot(bot, 4, 62, 0, 1);
    ok(spot && spot.x === 5 && !/here of it/.test(spot.note), `a spot over water goes to the bank, worded right: ${spot?.note}`);
    const top = standingSpot(bot, 5, 62, 0, 1);
    ok(top && top.y === 64 && !/0 blocks/.test(top.note), `inside the bank: the open ground above it: ${top?.note}`);
}
{
    // A hill: a spot 13 blocks inside it goes to its top (live on 19 Dec at 12:23:22 it went to the stone).
    const hill = (p) => p.y <= 82 ? solid('stone', p) : air(p);
    const bot = fakeBot(new Vec3(30.5, 83, 30.5), 'minecraft:overworld', hill);
    const s2 = standingSpot(bot, 0, 70, 0, 3);
    ok(s2 && s2.y === 83 && /open ground above it at y=83/.test(s2.note), `a guessed height 13 blocks inside a hill goes to its top: ${s2?.note}`);
}
{
    // Steps a walk stood still on, and what its next step was.
    const av = stepAvoider();
    const m = { exclusionAreasStep: [] };
    av.on(m); av.on(m);
    ok(m.exclusionAreasStep.length === 1, 'the avoider goes into the movements once');
    ok(av.add({ x: 1.2, y: 63, z: -4.5 }) && !av.add({ x: 1, y: 63, z: -5 }) && av.size() === 1, 'a step is kept by its block');
    ok(m.exclusionAreasStep[0]({ position: new Vec3(1, 63, -5) }) === 1000 && m.exclusionAreasStep[0]({ position: new Vec3(1, 64, -5) }) === 0, 'that block costs a 1000-block detour, others nothing');
    ok(av.passes([{ x: 0, y: 63, z: 0 }, { x: 1, y: 63, z: -5 }]) && !av.passes([{ x: 0, y: 63, z: 0 }]), 'a way through it is told apart');
    const flat = (p) => p.y <= 62 ? (p.x >= 1 ? { name: 'water', boundingBox: 'empty', position: p, shapes: [] } : solid('grass_block', p)) : (p.y === 66 ? solid('oak_leaves', p) : air(p));
    const bot = fakeBot(new Vec3(0.5, 63, 0.5), 'minecraft:overworld', flat);
    const path = [{ x: 0, y: 63, z: 0 }, { x: 1, y: 62, z: 0 }, { x: 2, y: 62, z: 0 }];
    ok(JSON.stringify(nextStepNode(bot, path)) === '{"x":1,"y":62,"z":0}', 'the next step is the first one not where he stands');
    const w = nextStepWords(bot, path);
    ok(/^\. Its next step was to 1, 62, 0 \(1 down\): water at feet height, air at head height, water under it; over your own head is air$/.test(w), `its words say what is there: ${w}`);
}
{
    // A chest the block says is single is not taken for half of a double one.
    const bot = { username: 'TestBot', _containers: [], _containers_no_save: true, game: { dimension: 'minecraft:overworld' },
        entity: { position: new Vec3(0, 64, 0) }, registry: { blocksByName: { chest: { id: 1 } } },
        blockAt: (p) => ({ name: 'chest', position: p }), findBlocks: () => [] };
    containers.noteOpened(bot, { position: new Vec3(5, 64, 5), name: 'chest', getProperties: () => ({ type: 'single' }) }, { containerItems: () => [], inventoryStart: 27 });
    containers.noteOpened(bot, { position: new Vec3(9, 64, 9), name: 'chest', getProperties: () => ({ type: 'left' }) }, { containerItems: () => [], inventoryStart: 54 });
    ok(!containers.openedRecord(bot, new Vec3(6, 64, 5)) && !containers.openedRecord(bot, new Vec3(4, 64, 5)), 'a single chest: the chest beside it is not counted as opened');
    ok(bot._containers.find(c => c.x === 9)?.double === true, 'a chest whose block says left is double');
}

console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
