// Checks for two safety primitives: walks keep a block from lava (movement_rules.js lavaBeside, used
// as a step cost), and armor he picks up or crafts goes on only where he wears nothing, so a piece he
// chose (golden boots for piglins, 19 Dec 10:12) is not swapped back (mcdata.js).
import { lavaBeside, safeMovements } from '../src/agent/library/movement_rules.js';
import { armorSlotOf } from '../src/utils/mcdata.js';
import { Vec3 } from 'vec3';

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };

// A lava sea at y31 east of x=-56, and a lava pocket 2 below a ledge.
const cols = new Map([['-56,-102', [31, 30]], ['-56,-101', [31]], ['-40,-90', [27]]]);
ok(lavaBeside(null, new Vec3(-57, 32, -102), cols), 'lava at the floor beside him (one below his feet): next to lava');
ok(lavaBeside(null, new Vec3(-57, 31, -101), cols), 'lava at his feet beside him: next to lava');
ok(!lavaBeside(null, new Vec3(-59, 32, -102), cols), 'two blocks from the lava: not next to it');
ok(!lavaBeside(null, new Vec3(-57, 40, -102), cols), 'high above the lava sea: not next to it');
ok(lavaBeside(null, new Vec3(-41, 29, -90), cols) && !lavaBeside(null, new Vec3(-41, 30, -90), cols), 'lava 2 below beside him counts; 3 below does not');
ok(!lavaBeside(null, new Vec3(0, 64, 0), new Map()), 'no lava near: nothing');

// The step cost is part of every walk's movements, and off while he is in lava (getting out first).
{
    const registry = (await import('prismarine-registry')).default('1.21.6');
    const lava = registry.blocksByName.lava.id;
    const bot = { entity: { position: new Vec3(-57, 32, -102), isInLava: false }, game: { dimension: 'the_nether' }, version: '1.21.6',
        registry, findBlocks: ({ matching }) => matching === lava ? [new Vec3(-56, 31, -102)] : [], blockAt: () => null,
        inventory: { items: () => [] } };
    let m = null;
    try { m = safeMovements(bot); } catch (err) { console.log('safeMovements could not be built with a fake bot:', err?.message); }
    ok(!!m, 'the movements of a walk are built');
    if (m) {
        const names = m.scafoldingBlocks.map(id => registry.items[id]?.name);
        ok(names.includes('netherrack') && names.includes('cobblestone') && names.includes('dirt') && !names.includes('sand') && !names.includes('gravel'),
            'a walk that may build can place netherrack (and dirt, cobblestone), never sand or gravel');
    }
    if (m) {
        const cost = (p) => m.exclusionAreasStep.reduce((s, f) => s + (f({ position: p, name: 'air' }) || 0), 0);
        ok(cost(new Vec3(-57, 32, -102)) > cost(new Vec3(-60, 32, -102)), 'a step beside lava costs more than one two blocks away');
        bot.entity.isInLava = true;
        ok(cost(new Vec3(-57, 32, -102)) === cost(new Vec3(-60, 32, -102)), 'in lava, the lava cost is off (getting out comes first)');
    }
}

// Armor slots by name.
ok(armorSlotOf('golden_boots')?.[0] === 8 && armorSlotOf('diamond_helmet')?.[0] === 5 && armorSlotOf('elytra')?.[0] === 6
    && armorSlotOf('netherite_leggings')?.[1] === 'legs' && armorSlotOf('turtle_helmet')?.[1] === 'head', 'armor slots read from the item name');
ok(!armorSlotOf('diamond_pickaxe') && !armorSlotOf('boots_of_nothing'), 'tools and other items are not armor');

// The plugin: equipAll and a pickup put armor on only where nothing is worn.
{
    const { initBot } = await import('../src/utils/mcdata.js');
    void initBot; // the plugin is loaded inside initBot; here it is driven through a fake bot
    const mod = await import('../src/utils/mcdata.js');
    const plug = mod.__wearIfBareForTest;
    if (typeof plug === 'function') {
        const equipped = [];
        const slots = []; slots[8] = { name: 'golden_boots' };
        const items = [{ name: 'diamond_boots', type: 1 }, { name: 'diamond_helmet', type: 2 }, { name: 'diamond_pickaxe', type: 3 }];
        const handlers = {};
        const bot = { username: 'Yosi', inventory: { items: () => items, slots }, on: (ev, f) => { handlers[ev] = f; },
            equip: async (item, dest) => { equipped.push(`${item.name}->${dest}`); if (dest === 'head') slots[5] = item; } };
        plug(bot);
        const put = await bot.armorManager.equipAll();
        ok(put.join() === 'diamond_helmet' && equipped.join() === 'diamond_helmet->head', 'equipAll puts on the helmet (head bare) and leaves his golden boots on');
    } else ok(false, 'the armor plugin is exported for this test');
}

console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
