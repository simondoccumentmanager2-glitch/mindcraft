// The one hand-written skill Yosi starts with: his own cobble pillar code from the Railway logs of
// 2026-11-29, which let him reach the roof. Everything else he learns himself (saved skills) or
// gets from the engine (!fillBox, !scan, result checks). The other early starter skills were
// retired in learning.js (RETIRED_STARTERS). `code` is the body of `async function (bot, args)`.

export const starterSkills = [
    {
        name: 'pillarUp',
        description: 'Jump and place a block under your feet, repeated to rise straight up by height blocks (use height=1 for one block), to reach high spots like a roof. Stand where the pillar should go first. Break the pillar afterwards if you do not want it.',
        params: [
            { name: 'block', type: 'string', description: 'block to stand on, e.g. cobblestone', default: 'cobblestone' },
            { name: 'height', type: 'number', description: 'how many blocks to rise, 1 to 10' },
        ],
        code: `
const height = Math.max(1, Math.min(10, Math.floor(args.height)));
const item = bot.inventory.items().find(i => i.name === args.block);
if (!item) { log(bot, 'pillarUp: no ' + args.block + ' in inventory.'); return { risen: 0, ok: false }; }
await bot.equip(item, 'hand');
const startY = Math.floor(bot.entity.position.y + 0.01);
for (let i = 0; i < height + 2 && Math.floor(bot.entity.position.y + 0.01) < startY + height; i++) {
    const base = Math.floor(bot.entity.position.y + 0.01);
    const fx = Math.floor(bot.entity.position.x), fz = Math.floor(bot.entity.position.z);
    const ref = bot.blockAt(new Vec3(fx, base - 1, fz));
    if (!ref || ref.boundingBox !== 'block') { log(bot, 'pillarUp: nothing solid under me at y' + (base - 1)); break; }
    // Rising one block needs the block over the head free: the head goes there.
    const over = bot.blockAt(new Vec3(fx, base + 2, fz));
    if (over && over.boundingBox === 'block') { log(bot, 'pillarUp: (' + fx + ',' + (base + 2) + ',' + fz + ') above your head is ' + over.name + ', so there is no room to rise.'); break; }
    await bot.lookAt(ref.position.offset(0.5, 1, 0.5), true);
    bot.setControlState('jump', true);
    for (let k = 0; k < 20 && bot.entity.position.y < base + 1.0; k++) await skills.wait(bot, 30);
    try {
        await bot.placeBlock(ref, new Vec3(0, 1, 0));
    } catch (e) {
        log(bot, 'pillarUp place error: ' + e.message);
    }
    bot.setControlState('jump', false);
    await skills.wait(bot, 250);
}
bot.setControlState('jump', false);
const risen = Math.floor(bot.entity.position.y + 0.01) - startY;
log(bot, 'pillarUp: rose ' + risen + ' of ' + height + ', feet now at y' + Math.floor(bot.entity.position.y + 0.01));
return { risen, ok: risen >= height };
`,
    },
];
