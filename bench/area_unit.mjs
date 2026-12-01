// Checks for the area check: before code is written for a box the task names, the box is read from
// the world, with what goes on past its edges. No game: the bot is a fake with a wheat field.
import path from 'path';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { boxesIn, readArea, areaCheckText } = await import(path.join(repo, 'src/agent/area_check.js'));

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };

// The field of 1 Dec: wheat at y64 on farmland at y63, x-646..-638, z-781..-773; grass around it.
// Every fifth plant is not ripe yet. Columns past x-700 are not loaded.
function fakeBot({ field = { x1: -646, x2: -638, z1: -781, z2: -773 }, loaded = (x) => x > -700 } = {}) {
    const inField = (x, z) => x >= field.x1 && x <= field.x2 && z >= field.z1 && z <= field.z2;
    const block = (name, props = {}) => ({ name, getProperties: () => props });
    return {
        entity: { position: { x: -640, y: 64, z: -770 } },
        blockAt(v) {
            const { x, y, z } = v;
            if (!loaded(x)) return null;
            if (inField(x, z)) {
                if (y === 64) return block('wheat', { age: (x + z) % 5 === 0 ? 3 : 7 });
                if (y === 63) return block('farmland');
            } else if (y === 64 && x === -641 && z === -770) return block('short_grass');
            else if (y === 63) return block('grass_block');
            return y < 63 ? block('dirt') : block('air');
        },
    };
}

// ---------- the boxes a task names ----------
const TASK = 'Harvest the wheat field at x-644..-638, z-779..-773 and replant it';
ok(JSON.stringify(boxesIn(TASK)) === JSON.stringify([{ x1: -644, x2: -638, z1: -779, z2: -773 }]), 'the 11:42:56 task names x-644..-638, z-779..-773: ' + JSON.stringify(boxesIn(TASK)));
ok(JSON.stringify(boxesIn('fill from (-644,64,-779) to (-638,64,-773)')) === JSON.stringify([{ x1: -644, x2: -638, z1: -779, z2: -773, y: 64 }]), 'corners with a y');
ok(JSON.stringify(boxesIn('!runSkill("harvestCrops", "x1=-638 z1=-773 x2=-644 z2=-779")')) === JSON.stringify([{ x1: -644, x2: -638, z1: -779, z2: -773 }]), 'skill settings, in any order of corners');
ok(boxesIn('x 10 to 20, y 64, z 30 to 40')[0]?.y === 64 && boxesIn('x: 1..3 and z: 4..6').length === 1, 'other ways of writing it');
ok(boxesIn('the field at x-644..-638, z-779..-773, then again x-644..-638, z-779..-773').length === 1, 'the same box twice counts once');
ok(boxesIn('clear x0..100, z0..100').length === 0, 'a box 64 or more wide is not read');
ok(boxesIn('x1..2,z1..2; x3..4,z3..4; x5..6,z5..6; x7..8,z7..8').length === 3, 'at most 3 boxes');
ok(boxesIn('go to -640 64 -770').length === 0 && boxesIn('').length === 0, 'a point or nothing is no box');

// ---------- reading the world ----------
{
    const bot = fakeBot();
    const r = readArea(bot, boxesIn(TASK)[0]);
    ok(r && r.inside.startsWith('wheat 49 (y64, '), 'in the box: 49 wheat at y64: ' + r?.inside);
    const ripe_in = (() => { let n = 0; for (let x = -644; x <= -638; x++) for (let z = -779; z <= -773; z++) if ((x + z) % 5 !== 0) n++; return n; })();
    ok(r.inside.includes(`${ripe_in} of 49 ripe`), `${ripe_in} of them ripe (age 7)`);
    ok(r.past.length === 1 && r.past[0].includes('x-646..-638, z-781..-773 has 81') && r.past[0].includes('32 of them outside the box'), 'the wheat goes on past the box: the whole field, and how much of it is outside: ' + r.past[0]);
    const text = areaCheckText(bot, TASK);
    ok(text.startsWith('AREA CHECK (the world read just now, before you write the code):\nThe task names x-644..-638, z-779..-773. In it now: wheat 49'), 'the note for the code writer: ' + text.split('\n').slice(0, 2).join(' / '));
    ok(text.includes('can be off: if the job is about all of it, work on all of it, and check all of it at the end'), '...with what to do when it goes on past the box');
    const exact = areaCheckText(bot, 'Harvest x-646..-638, z-781..-773');
    ok(exact.includes('In it now: wheat 81') && exact.includes('Nothing in it goes on past its edges.') && !exact.includes('can be off'), 'the right box: nothing goes on past it: ' + exact);
    ok(!/short_grass/.test(areaCheckText(bot, 'x-642..-640, z-771..-769')), 'grass on the ground is not a thing in the box');
}
{
    const bot = fakeBot({ field: { x1: -646, x2: -638, z1: -781, z2: -773 } });
    ok(areaCheckText(bot, 'farm x-750..-740, z-781..-773') === '', 'a box that isn\'t loaded: nothing to say');
    ok(areaCheckText(bot, 'go to the field and harvest it') === '', 'a task with no box: nothing to say');
    ok(areaCheckText({}, TASK) === '' && areaCheckText(null, TASK) === '', 'no world: nothing to say');
    const t0 = Date.now();
    areaCheckText(bot, 'clear x-680..-618, z-800..-740');
    ok(Date.now() - t0 < 2000, `a 63 by 61 box is read in ${Date.now() - t0} ms`);
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll area check checks passed');
process.exit(bad ? 1 : 0);
