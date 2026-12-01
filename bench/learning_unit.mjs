// Checks learning fixes without any API: no twin skills for the same job, lessons that see both
// commands, and the "done" self-check on real messages.   node bench/learning_unit.mjs
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';

// Runs from the repo (skill checks lint with its eslint config); test bots live in bots/_unit_*.
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(repo);
const { Learning, lessonNames, isDoneClaim, normalizeWhen, whenText, lessonApplies, isTwinLesson, repeatedFailures, repeatNote, looksFailed, lessonWorth, notALesson, failLine, SKILL_FAIL_SHOW_MS, nearTwinScore, goalLessons, keepWorth, LESSON_GRACE_MS, LESSON_FADE_MS, LESSON_FRESH_MS } = await import(path.join(repo, 'src/agent/learning.js'));
const { Reflection, parseReflection } = await import(path.join(repo, 'src/agent/reflection.js'));
const made = [];
process.on('exit', () => { for (const n of made) rmSync(`./bots/${n}`, { recursive: true, force: true }); });

let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function makeAgent(delayMs = 0) {
    const calls = [];
    const skillJson = (name) => JSON.stringify({ name, description: 'Collect wheat seeds by breaking grass near the farm.', params: [], code: "await skills.wait(bot, 1);\nlog(bot, 'ok');\nreturn {ok: true};" });
    const model = {
        sendRequest: async (turns, system) => {
            calls.push({ system, user: turns[0]?.content || '' });
            if (delayMs) await sleep(delayMs);
            if (system.includes('reusable skill')) return skillJson('seedSkill' + calls.length);
            return 'Give the y of the farmland block, not the air above it.';
        },
    };
    const name = '_unit_' + Math.random().toString(36).slice(2, 7);
    made.push(name);
    const agent = { name, prompter: { code_model: model, chat_model: { sendRequest: async () => { throw new Error('chat model must not be used'); } } }, history: { add: () => {} } };
    return { agent, calls };
}
const quiet = console.log;
const logs = [];
console.log = (...a) => logs.push(a.join(' '));

try {
    // 1. An existing skill made for the same job covers it; an unrelated job is not covered.
    let { agent, calls } = makeAgent();
    let L = new Learning(agent);
    L.skills.huntWheatSeeds = { name: 'huntWheatSeeds', description: 'Break grass to get seeds.', params: [], code: 'return 1;', task: 'Break tall grass around the farm to collect wheat seeds until I have 10', uses: 0, fails: 0 };
    const covered = L.coveringSkill('Break grass near the farm to get more wheat seeds');
    const notCovered = L.coveringSkill('Build a 5x5 cobblestone wall next to the cottage');
    // 2. The job worked twice, but a skill already does it: no second skill, no API call.
    L.onCodeSuccess({ task: 'Break grass near the farm to collect wheat seeds', code: 'x', goal_passed: true, time: Date.now() });
    L.onCodeSuccess({ task: 'Break the grass near the farm to get more wheat seeds', code: 'y', goal_passed: true, time: Date.now() });
    await sleep(50);
    console.log = quiet;
    check(covered === 'huntWheatSeeds', `a skill made for the same job covers it (got ${covered})`);
    check(notCovered === null, `an unrelated job is not covered (got ${notCovered})`);
    check(calls.length === 0 && logs.some(l => l.includes('not auto-saving: huntWheatSeeds')), 'same job twice with a covering skill: no twin saved, no API call');
    console.log = (...a) => logs.push(a.join(' '));

    // 3. Same job twice and no covering skill: it is saved (one generation).
    ({ agent, calls } = makeAgent());
    L = new Learning(agent);
    L.onCodeSuccess({ task: 'Smelt iron ore in the furnace until I have 8 iron ingots', code: 'x', goal_passed: true, time: Date.now() });
    L.onCodeSuccess({ task: 'Smelt the iron ore in a furnace to get iron ingots', code: 'y', goal_passed: true, time: Date.now() });
    await sleep(100);
    const saved = L.skillNames().filter(n => n.startsWith('seedSkill'));
    console.log = quiet;
    check(calls.length === 1 && saved.length === 1, `same job twice, nothing covers it: one skill saved (${saved.join(', ') || 'none'})`);
    console.log = (...a) => logs.push(a.join(' '));

    // 4. Race seen live: a hand save is still being generated when the auto-save fires for the same job.
    ({ agent, calls } = makeAgent(150));
    L = new Learning(agent);
    const handSave = L.generalizeAndSave({ task: 'Break tall grass around the farm to collect wheat seeds', code: 'z' }, 'huntWheatSeeds', 'Get seeds from grass.');
    await sleep(20);
    L.onCodeSuccess({ task: 'Break grass near the farm to collect wheat seeds', code: 'x', goal_passed: true, time: Date.now() });
    L.onCodeSuccess({ task: 'Break the grass near the farm to get wheat seeds', code: 'y', goal_passed: true, time: Date.now() });
    await handSave;
    await sleep(200);
    console.log = quiet;
    check(calls.length === 1 && L.skillNames().includes('huntWheatSeeds') && !L.skillNames().some(n => n.startsWith('seedSkill')),
        `hand save in progress: the auto-save waits it out instead of making a twin (${L.skillNames().join(', ')})`);
    console.log = (...a) => logs.push(a.join(' '));

    // 5. Lessons go to the code model and see both commands, settings included.
    ({ agent, calls } = makeAgent());
    L = new Learning(agent);
    L.autoLesson('skill plantSeedsOnFarmland',
        'Command: !runSkill("plantSeedsOnFarmland", "x1=-646 y=64 z1=-781 x2=-638 z2=-779")\nGOAL CHECK FAIL: 0/15 have wheat',
        'Command: !runSkill("plantSeedsOnFarmland", "x1=-646 y=63 z1=-781 x2=-638 z2=-779")\nGOAL CHECK PASS: 15 of 15 right');
    await sleep(50);
    console.log = quiet;
    check(calls.length === 1 && calls[0].system.includes('Compare the two commands first'), 'lesson writer is told to compare the commands first, on the code model');
    check(calls[0]?.user.includes('y=64') && calls[0]?.user.includes('y=63'), 'lesson writer sees both commands with their settings');

    // 6. The "done" self-check, on Yosi's own messages from the live log of 30 Nov (12:30-12:49 UTC).
    console.log = quiet;
    ({ agent } = makeAgent());
    L = new Learning(agent);
    const fresh = () => { L._whole_claim_note_at = 0; };
    const bot = { last_outcome: { ok: 2, already: 0, failed: 0, pass: 1, fail: 0, time: Date.now() } };
    const fullyPlanted = "Farm's fully planted now, all 16 spots in those last two rows have wheat. Sorry Backcraft_, I'll stop hopping around on the soil. I'll get off the rows and head back toward the cottage. !goToRememberedPlace(\"cottage\")";
    let note = L.checkDoneClaim(fullyPlanted, bot);
    check(note?.includes('whole job') && note.includes('covered 2 action(s) and 1 passing goal check(s)') && note.includes('not sent'),
        `"fully planted" after a check of 2 spots is stopped, and the note says what the check covered (${note})`);
    check(L.checkDoneClaim(fullyPlanted, bot) === null, 'the same claim again within 5 minutes goes through, so it can never loop');
    fresh();
    bot.last_scan = { x1: -646, x2: -638, y1: 62, y2: 64, z1: -780, z2: -778, time: Date.now() };
    note = L.checkDoneClaim("That spot's fixed and planted, all checks pass. The north chunk is now full of wheat, all 24 spots. Nice work spotting that trampled tile, Backcraft_.", bot);
    check(note?.includes('Your last !scan covered x -646..-638, y 62..64, z -780..-778'), `"full of wheat, all 24 spots" is stopped and the note names the last scan's box (${note})`);
    fresh();
    check(L.checkDoneClaim('The scan confirms it: every spot in this box is wheat on farmland, with no air gaps left. The north chunk is fully planted.', bot) !== null, '"every spot ... fully planted" is stopped');
    fresh();
    check(L.checkDoneClaim('Every spot is planted, nothing missing.', bot) !== null, '"nothing missing" counts as a claim, not a doubt');
    const honest = [
        "All 16 are in, and the check passed for every spot. That brings it to about 37 of 80 planted (the water block doesn't count), and the z=-777 row still needs x-645 to -638 minus the water at -642.",
        'That worked, 15 more planted: the whole z-781 row and most of z-780. Still empty: (-638,-780) and the full z-779 row from x-644 to -638, 8 spots, plus the corner at (-638,-773).',
        "That one's planted and confirmed. That should leave the north chunk fully planted, with one spot of the 24 still short if Backcraft_'s count was right. I'll verify the whole area with a final scan.",
        'The y68 wall ring is finished and the goal check passes. Next up is the y67 roof, which still has gaps.',
        'Placed the torch.',
        'My inventory is full of dirt.',
        "Got 36 of the 63 floor spots placed. I'm out of logs to craft from, so I need 27 more planks",
    ];
    for (const h of honest) { fresh(); check(L.checkDoneClaim(h, bot) === null, `goes through: "${h.slice(0, 60)}..."`); }
    fresh();
    const failedBot = { last_outcome: { ok: 5, already: 0, failed: 3, pass: 0, fail: 0, time: Date.now() } };
    note = L.checkDoneClaim('Done, the wall is built.', failedBot);
    check(note?.includes('3 failed action(s)') && L.checkDoneClaim('Done, the wall is built.', failedBot) === null, 'a "done" after 3 failed actions is stopped once per result');
    failedBot.last_outcome = { ok: 5, already: 0, failed: 3, pass: 0, fail: 0, time: Date.now() };
    check(L.checkDoneClaim("I haven't finished the wall yet, 3 spots failed.", failedBot) === null, '"haven\'t finished" is honest and goes through');
    check(L.checkDoneClaim("Got 36 of the 63 floor spots placed. I'm out of logs to craft from, so I need 27 more planks", failedBot) === null,
        'a partial count after failed spots goes through (stopped live at 12:50 by the old check)');
    check(L.checkDoneClaim('Done, the wall is built.', failedBot) !== null, 'and a plain "done" after those failures is still stopped');
    fresh();
    note = L.checkDoneClaim('The whole farm is planted.', { last_outcome: { ok: 0, already: 0, failed: 0, pass: 1, fail: 0, time: Date.now() } });
    check(note?.includes('Your last RESULT CHECK covered 1 passing goal check(s).') && !note.includes('0 action'), `a goal check with no actions is described without "0 actions" (${note})`);
    // Seen live at 13:21: a true claim with its count, right after a check of exactly that many spots.
    const y70 = 'The y70 layer checks out: all 35 spots are already oak_planks, so nothing needed filling. That means the stepped roof is complete through y70 and the peak is in place.';
    fresh();
    check(L.checkDoneClaim(y70, { last_outcome: { ok: 0, already: 35, failed: 0, pass: 0, fail: 0, time: Date.now() } }) === null,
        'a claim of "all 35 spots" right after a check that covered 35 goes through (stopped live at 13:21)');
    fresh();
    check(L.checkDoneClaim(y70, { last_outcome: { ok: 0, already: 10, failed: 0, pass: 0, fail: 0, time: Date.now() } }) !== null,
        'the same claim after a check of only 10 spots is still stopped');
    fresh();
    check(L.checkDoneClaim(fullyPlanted, { last_outcome: { ok: 2, already: 0, failed: 0, pass: 1, fail: 0, time: Date.now() } }) !== null,
        '"all 16 spots" after a check of 2 is still stopped');
    const oldBot = { last_outcome: { ok: 80, already: 0, failed: 0, pass: 1, fail: 0, time: Date.now() - 10 * 60 * 1000 } };
    fresh();
    note = L.checkDoneClaim('The whole farm is planted.', oldBot);
    check(note?.includes('No result check or scan ran in the last 3 minutes. Check the whole area first') && !note.includes('If that covers'), `with no recent check, the note says so and asks for one (${note})`);

    // 7. Lessons come up right before the moment they are about (a command, a saved skill, or a
    // "done" claim), and his look-back picks the moments. Lessons and messages from the live log of 30 Nov.
    const eaveLesson = 'Clear only the interior (inset 1): a full-footprint fillBox air also removes the wall ring at that height.';
    const craftLesson = 'Before crafting, make sure you hold enough ingredients for the full count: the count is the number of recipe crafts (one log makes 4 planks), and each craft uses up its inputs.';
    check(lessonNames(eaveLesson, 'fillBox') && lessonNames(craftLesson, 'craftRecipe'), 'a lesson is about a command it names, or whose words it uses ("crafting ... recipe")');
    check(!lessonNames('Walk to the coordinates before placing', 'goToCoordinates') && !lessonNames('Stay near the farm at night', 'stay') && lessonNames('Use !stay(60) while waiting', 'stay'),
        'everyday words don\'t count: "go", "to", or "stay" without its "!"');
    check(normalizeWhen(['!fillBox', 'claims', 'bad name!', 'fillbox', 'newAction']).join() === 'fillBox,claim,newAction', 'moments are cleaned: no "!", no duplicates, no junk');
    check(normalizeWhen(['fillBox Air', '!fillBox("farmland")', 'claim farm', 'fillBox a b c d']).join() === 'fillBox air,fillBox farmland,claim farm',
        'a moment can name words its command must contain ("fillBox air")');
    check(whenText({ when: ['fillBox air', 'claim'] }) === 'before !fillBox (air), saying a job is finished', 'narrowed moments read clearly');
    {
        // Live 14:26:22 and 14:29:31: the same discard lesson went in twice in other words.
        const d1 = 'To free inventory slots, discard whole stacks of your most plentiful junk item. Dropping part of a stack leaves the slot occupied, so the inventory stays full.';
        const d2 = "To free inventory slots, discard an item's entire stack or full count. Dropping only part of a stack leaves the slot occupied and the inventory stays full.";
        const c1 = 'Free an inventory slot before crafting that needs a table, or craft beside an already placed table, so a placed crafting table isn\'t left behind when your inventory is full.';
        const c2 = 'If collecting fails with "Inventory full", free some slots first or ask for only as many blocks as there is room for. A large count can fail and collect nothing.';
        check(isTwinLesson(d1, d2) && !isTwinLesson(d1, c1) && !isTwinLesson(c1, c2) && !isTwinLesson(d2, c2),
            'the two live discard lessons are twins; the live lessons about crafting with a full bag and collecting with a full bag are not');
        check(!isTwinLesson('Check the ground before building.', 'Check the ground with inspectArea before building, the top layer is grass at y63.'),
            'a short lesson is not swallowed by a longer, more specific one');
        // Twins saved before they were recognized are folded together when the lessons load.
        const { agent: ta } = makeAgent();
        mkdirSync(`./bots/${ta.name}/learned`, { recursive: true });
        writeFileSync(`./bots/${ta.name}/learned/lessons.json`, JSON.stringify([
            { text: d1, confirmed: 1, created: '2026-11-30T14:26:22Z', when: ['discard'] },
            { text: c1, confirmed: 1, created: '2026-11-30T14:27:00Z' },
            { text: d2, confirmed: 2, created: '2026-11-30T14:29:31Z' },
            { text: c2, confirmed: 1, created: '2026-11-30T14:30:00Z' }]));
        const TL = new Learning(ta);
        const saved = JSON.parse(readFileSync(`./bots/${ta.name}/learned/lessons.json`, 'utf8'));
        check(TL.lessons.length === 3 && TL.lessons[0].text === d2 && TL.lessons[0].confirmed === 3 && TL.lessons[1].text === c1 && TL.lessons[2].text === c2 && saved.length === 3,
            `twin lessons saved earlier are folded into the more confirmed one, in the older one's place (${TL.lessons.map(l => l.text.slice(0, 30) + ' x' + l.confirmed).join(' | ')})`);
    }
    check(lessonApplies({ when: ['fillBox air'] }, ['fillBox'], '!fillBox("air", 1, 2, 3, 4, 5, 6)') && !lessonApplies({ when: ['fillBox air'] }, ['fillBox'], '!fillBox("farmland", 1, 2, 3, 4, 5, 6)')
        && lessonApplies({ when: ['placeHere plank'] }, ['placeHere'], '!placeHere("oak_planks")') && !lessonApplies({ when: ['fillBox air'] }, ['fillBox'], '!fillBox("stairs", 1, 2, 3, 4, 5, 6)'),
        'a narrowed lesson comes up only for commands with its words (air, not farmland or stairs)');
    {
        // The live hoe loop (14:33 to 14:35, 30 Nov): discards in between, the same craft failing the same way.
        const t0 = Date.parse('2026-11-30T14:33:00Z');
        const craft = 'Command: !craftRecipe("diamond_hoe", 1)\n';
        const noRoom = 'Crafting diamond_hoe failed because my inventory has no room for the diamond_hoe. You have 0 diamond_hoe.\n- craft diamond_hoe: inventory still has 0 diamond_hoe.';
        const runs = [];
        const run = (ok, kind, output, s) => runs.push({ ok, kind, output, time: t0 + s * 1000 });
        run(false, 'craftRecipe', craft + noRoom, 0);
        run(false, 'discard', 'Command: !discard("salmon", 1)\nYour inventory is full (0 free slots).', 10);
        run(false, 'craftRecipe', craft + noRoom + '\nINVENTORY CHANGES during this action: -1 salmon.', 20);
        check(repeatedFailures(runs, t0 + 20000).n === 2 && repeatNote(runs, t0 + 20000) === '', 'a second identical failure is left alone (a retry can be fair)');
        run(true, 'craftRecipe', 'Command: !craftRecipe("stick", 4)\nSuccessfully crafted stick, you now have 9 stick.', 30);
        run(false, 'craftRecipe', craft + noRoom, 95);
        const note = repeatNote(runs, t0 + 95000);
        check(repeatedFailures(runs, t0 + 95000).n === 3 && note.includes('this exact command has now failed the same way 3 times in a row in 2 minutes'),
            `the third, with other commands and other crafts in between, is said plainly (${JSON.stringify(note)})`);
        run(false, 'craftRecipe', craft + 'Crafting diamond_hoe failed: no crafting table within 16 blocks.', 100);
        check(repeatedFailures(runs, t0 + 100000).n === 1, 'a different failure starts a new count');
        run(false, 'craftRecipe', craft + noRoom, 110);
        run(true, 'craftRecipe', craft + 'Successfully crafted diamond_hoe, you now have 1 diamond_hoe.', 120);
        check(repeatedFailures(runs, t0 + 120000).n === 0 && repeatNote(runs, t0 + 120000) === '', 'a success says nothing');
        // The shaft by the lava (14:51-14:56): every !discard, whatever the item, came back.
        const drops = [];
        const drop = (item, n, s) => drops.push({ ok: !looksFailed(`${n} of the ${n} ${item} came back into your inventory.`), kind: 'discard',
            output: `Command: !discard("${item}", ${n})\nDropped ${n} ${item} at (-650, 17, -800).\n${n} of the ${n} ${item} came back into your inventory.`, time: t0 + s * 1000 });
        drop('granite', 10, 0); drop('iron_helmet', 1, 60); drop('wooden_pickaxe', 1, 90);
        const dnote = repeatNote(drops, t0 + 90000);
        check(drops.every(d => !d.ok) && dnote.includes('!discard has now failed the same way, with other settings, 3 times in a row in 2 minutes'),
            `drops that all came back are failures, and the third with other items is said too (${JSON.stringify(dnote)})`);
        drops.push({ ok: true, kind: 'discard', output: 'Command: !discard("dirt", 5)\nDropped 5 dirt at (-640, 64, -790).', time: t0 + 120000 });
        drop('gravel', 7, 150);
        check(repeatNote(drops, t0 + 150000) === '', 'a drop that worked in between starts the count again');
        const old = [0, 60, 17 * 60].map(s => ({ ok: false, kind: 'craftRecipe', output: craft + noRoom, time: t0 + s * 1000 }));
        check(repeatedFailures(old, t0 + 17 * 60000).n === 1, 'failures from over 15 minutes ago don\'t count');
    }
    {
        // Not running a command again while nothing has changed (repeatBlock). The live wheat loop:
        // 20:33:56-20:34:29 on 30 Nov, !collectBlocks("wheat", 8, 4, 1) said "No wheat nearby" 7 times.
        const { repeatBlock, failureKey, situation } = await import(path.join(repo, 'src/agent/learning.js'));
        const t0 = Date.parse('2026-11-30T20:33:56Z');
        const here = { pos: { x: -640, y: 64, z: -775 }, inv: 'diamond_hoe:1,wheat_seeds:3' };
        const noWheat = (n) => `Command: !collectBlocks("wheat", ${n})\nAction output:\nNo wheat nearby to collect.\nCollected 0 wheat.\nRESULT CHECK (read from the world, not from the messages above): 1 action: 0 confirmed, 1 FAILED.\n- collect ${n} wheat: No wheat nearby to collect.`;
        const runs = [];
        const run = (n, s, at = here) => runs.push({ ok: looksFailed(noWheat(n)) === false, kind: 'collectBlocks', output: noWheat(n), time: t0 + s * 1000, at });
        run(8, 0); run(4, 0.5);
        check(repeatBlock(runs, '!collectBlocks("wheat", 4)', here, 0, t0 + 2000) === '', 'two failures: a retry is still fair');
        run(4, 6);
        const why = repeatBlock(runs, '!collectBlocks("wheat", 1)', here, 0, t0 + 11000);
        check(why.startsWith('Not run: !collectBlocks has failed the same way 3 times in a row, the last time 5 s ago ("No wheat nearby to collect."), and nothing has changed since')
            && why.includes('another command, or code with !newAction') && why.includes('!think'), `the 4th try, with another count, in the same spot with the same items: not run (${why})`);
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', here, t0 + 7000, t0 + 11000) === '', 'a player spoke since the last failure: it may run');
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', { ...here, pos: { x: -637, y: 64, z: -775 } }, 0, t0 + 11000) === '', 'he moved 3 blocks: it may run');
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', { ...here, pos: { x: -641, y: 64, z: -774 } }, 0, t0 + 11000) !== '', 'a step to the next block is no change');
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', { ...here, inv: 'diamond_hoe:1,wheat_seeds:3,bone_meal:4' }, 0, t0 + 11000) === '', 'his items changed: it may run');
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', here, 0, t0 + 6000 + 121000) === '', 'over 2 minutes since the last failure: it may run');
        check(repeatBlock(runs, '!searchForBlock("wheat", 32)', here, 0, t0 + 11000) === '', 'another command is not held back for it');
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', { pos: null, inv: null }, 0, t0 + 11000) === '', 'when where he is can\'t be told, it runs');
        const noAt = runs.map(r => ({ ...r, at: undefined }));
        check(repeatBlock(noAt, '!collectBlocks("wheat", 1)', here, 0, t0 + 11000) === '', 'runs with no record of the situation (a restart, older code) hold nothing back');
        runs.push({ ok: true, kind: 'collectBlocks', output: 'Command: !collectBlocks("wheat", 1)\nCollected 1 wheat.', time: t0 + 20000, at: here });
        check(repeatBlock(runs, '!collectBlocks("wheat", 1)', here, 0, t0 + 21000) === '', 'once it worked, nothing is held back');
        const k1 = failureKey([{ ok: false, kind: 'collectBlocks', output: noWheat(8) }]);
        const k2 = failureKey([{ ok: false, kind: 'collectBlocks', output: noWheat(1) }]);
        const k3 = failureKey([{ ok: false, kind: 'collectBlocks', output: 'Command: !collectBlocks("wheat", 1)\nDon\'t have right tools to harvest wheat.' }]);
        check(k1 && k1 === k2 && k1 !== k3 && k1.startsWith('collectBlocks|') && failureKey([{ ok: true, kind: 'x', output: 'y' }]) === '',
            'a failure\'s key is the same for other counts, differs for another reason, and is empty for a success');
        // A saved skill's runs are kept under "skill <name>".
        const skillOut = 'Command: !runSkill("huntWheatSeeds", "radius=12")\n- go to: stopped 13 blocks away. Pathfinding stopped.\nGOAL CHECK FAIL: have at least 8 wheat_seeds';
        const sk = [0, 10, 20].map(s => ({ ok: false, kind: 'skill huntWheatSeeds', output: skillOut, time: t0 + s * 1000, at: here }));
        const skWhy = repeatBlock(sk, '!runSkill("huntWheatSeeds", "radius=20")', here, 0, t0 + 25000);
        check(skWhy.startsWith('Not run: the skill huntWheatSeeds has failed the same way 3 times') && skWhy.includes('("GOAL CHECK FAIL: have at least 8 wheat_seeds")')
            && repeatBlock(sk, '!runSkill("plantWheat", "")', here, 0, t0 + 25000) === '', `a skill that keeps failing the same way is held back too, another skill is not (${skWhy})`);
        const s1 = situation({ entity: { position: { x: -639.4, y: 64.0, z: -774.6 } }, inventory: { items: () => [{ name: 'wheat_seeds', count: 3 }, { name: 'diamond_hoe', count: 1 }] } });
        check(JSON.stringify(s1) === JSON.stringify({ pos: { x: -640, y: 64, z: -775 }, inv: 'diamond_hoe:1,wheat_seeds:3' }) && situation(null).pos === null,
            `the situation: the block he stands in and his items in a fixed order (${JSON.stringify(s1)})`);
    }
    check(isDoneClaim('The eave is closed up now, all oak planks around y68, with the birch gone') && !isDoneClaim('Got 36 of the 63 floor spots placed.'),
        'a "closed up" message is a done claim; an honest partial count is not');

    ({ agent } = makeAgent());
    const recorded = [];
    agent.experience = { record: (kind, data) => recorded.push({ kind, ...data }) };
    L = new Learning(agent);
    L.addLesson(eaveLesson, ['fillBox']);
    L.addLesson(craftLesson); // from before moments existed: matched by its words
    L.addLesson('Before saying a part is finished, check every spot of it with !scan and name what is still missing.', ['claim']);
    L.addLesson('Build walls with fillWalls, one ring per layer, never with newAction.', ['buildWalls']);
    L.addLesson('Never use !stop in the middle of a fill; wait for the RESULT CHECK.');
    const t0 = Date.now();
    const wipe = 'Clearing the birch off the eave. !fillBox("air", -579, 68, -749, -569, 68, -741)'; // live 13:29:14
    note = L.checkCommandLessons('!fillBox', wipe, t0);
    check(note?.includes('has not run yet') && note.includes(eaveLesson) && !note.includes(craftLesson), `the 13:29 fillBox is held once with its lesson (${note})`);
    check(note.includes('reply with just SAME and it goes out as it was') && note.includes("Don't mention this check"), 'the player never sees the check: he answers SAME to send his message as it was, or improves it');
    check(L.checkCommandLessons('!fillBox', wipe, t0 + 5000) === null, 'sent again right after the reminder, it runs: no loop');
    check(L.checkCommandLessons('!fillBox', wipe, t0 + 21 * 60 * 1000) !== null, 'after 20 minutes the lesson comes up again');
    const M = 60 * 1000;
    check(L.checkCommandLessons('!craftRecipe', '!craftRecipe("oak_planks", 2)', t0 + 21 * M + 30000) === null, 'within 2 minutes of a hold, no other command is held');
    check(L.checkCommandLessons('!craftRecipe', '!craftRecipe("oak_planks", 2)', t0 + 24 * M)?.includes(craftLesson), 'an old lesson with no moments set still comes up before the command it names');
    check(L.checkCommandLessons('!runSkill', '!runSkill("buildWalls", "y=65")', t0 + 27 * M)?.includes('about !buildWalls'), 'a lesson about a saved skill comes up before !runSkill of that skill');
    check(L.checkCommandLessons('!newAction', '!newAction("fill the box with fillBox")', t0 + 30 * M) === null && L.checkCommandLessons('!stop', '!stop', t0 + 30 * M) === null,
        'code jobs (lessons go in the code prompt) and !stop are never held');
    const eave = L.lessons.find(l => l.text === eaveLesson);
    check(eave.reminded === 2 && recorded.filter(r => r.kind === 'lesson_check').length === 4 && recorded[0].command === wipe && recorded[0].lessons[0] === eaveLesson,
        'each reminder is counted on the lesson and written to the experience log for the look-back');
    {
        // Live 14:08: one fillBox("air") held three times in 2 s, three lessons at a time, farm and water lessons included.
        const farm = 'Farmland dries out without water within 4 blocks: place the water before tilling.';
        L.addLesson(farm, ['fillBox farmland']);
        ['Before clearing a shaft upward, check for gravel or sand above that will fall.',
         'Clearing next to water lets it flow in; seal the water side first.',
         'A one-column shaft needs a block to stand on at the top, or you fall back down.',
         'Never clear the block you stand on while underground over a cave.',
         'Torch the shaft every 8 blocks so mobs do not spawn behind you.'].forEach(t => L.addLesson(t, ['fillBox air']));
        const shaft = 'Digging up through the stone. !fillBox("air", -930, 58, -781, -930, 61, -781)';
        note = L.checkCommandLessons('!fillBox', shaft, t0 + 45 * M);
        const shownNow = (note || '').split('\n').filter(x => x.startsWith('- ')).length;
        check(shownNow === 5 && !note.includes(farm), `one hold shows up to 5 due lessons at once, and not the farmland one before a fillBox of air (${shownNow} shown)`);
        check(L.checkCommandLessons('!fillBox', shaft, t0 + 45 * M + 1000) === null, 'the same command sent again a second later runs: no chain of holds');
        check(L.checkCommandLessons('!fillBox', '!fillBox("farmland", 0, 63, 0, 3, 63, 3)', t0 + 48 * M)?.includes(farm), 'the farmland lesson comes up before a fillBox of farmland');
    }
    const gone = 'The eave is closed up now, all oak planks around y68, with the birch gone'; // live 13:30:12, a birch leaf was still there
    const fillDone = { last_outcome: { ok: 9, already: 0, failed: 0, pass: 1, fail: 0, time: t0 - 10000 } };
    check(L.checkClaimLessons('!scan(-579, 68, -749, -569, 68, -741)', fillDone, t0) === null, 'a bare command after a result is not a report: not held, and it doesn\'t use up the moment');
    note = L.checkClaimLessons(gone, fillDone, t0);
    check(note?.includes('was not sent yet') && note.includes('closed up now') && note.includes('check every spot'), `the 13:30 claim, right after a fill's result, is held with the lesson about claims (${note})`);
    check(L.checkClaimLessons(gone, fillDone, t0 + 5000) === null, 'said again right after, it goes out: only the first message after each result');
    const upTop = { last_outcome: { ok: 0, already: 0, failed: 1, pass: 0, fail: 1, time: t0 + 60 * 60 * 1000 - 5000 } }; // live 13:40:05, after goToSurface FAILED
    check(L.checkClaimLessons("Okay, I'm up top now", upTop, t0 + 60 * 60 * 1000)?.includes("I'm up top now"), 'a claim with no "done" word ("I\'m up top now" after a failed result) is held too');
    check(L.checkClaimLessons("Hello world! I'm Andy, ready to play.", {}, t0 + 2 * 60 * 60 * 1000) === null
        && L.checkClaimLessons('The roof is done.', { last_outcome: { ok: 5, time: t0 - 10 * 60 * 1000 } }, t0 + 2 * 60 * 60 * 1000) === null,
        'no result in the last 3 minutes, no hold (a greeting with "ready" was held in the fake-server run)');
    const L2 = new Learning(agent);
    check(L2.lessons.find(l => l.text === eaveLesson)?.reminded === eave.reminded && eave.reminded >= 2 && L2.lessons.find(l => l.text === eaveLesson).when.join() === 'fillBox',
        'moments and reminders are saved with the lessons, so they survive a restart');
    L.addLesson('Clear only the interior (inset 1): a full footprint fillBox air also removes the wall ring at that height', ['fillWalls']);
    check(L.lessons.filter(l => l.text.startsWith('Clear only')).length === 1 && eave.when.join() === 'fillBox,fillWalls', 'a twin lesson adds its moments to the lesson it repeats');
    {
        // No holds in an emergency (15:19:34: a goToSurface held while he sank in a lake).
        const { agent: ea } = makeAgent();
        const EL = new Learning(ea);
        EL.addLesson('Before going to the surface, check the way up is open.', ['goToSurface']);
        EL.addLesson('Before saying a part is finished, check every spot of it with !scan.', ['claim']);
        EL.addLesson('Collect only as many blocks as there is room for in the inventory.', ['collectBlocks']);
        const te = Date.parse('2026-11-30T15:19:34Z');
        ea.bot = { oxygenLevel: 12, health: 20, entity: {} };
        check(EL.checkCommandLessons('!goToSurface', 'Swimming up now! !goToSurface()', te) === null, 'losing air: the command runs without a lesson check');
        // Air counts only with his head under water (18:32-18:33: four checks skipped as "losing air"
        // a minute after he left the river). The reading can stay low after he surfaces.
        const at = { offset: (dx, dy, dz) => ({ x: dx, y: 64 + dy, z: dz }) };
        ea.bot = { oxygenLevel: 12, health: 20, entity: { position: at }, blockAt: () => ({ name: 'water' }) };
        check(EL.checkCommandLessons('!goToSurface', 'Swimming up now! !goToSurface()', te) === null, 'losing air with his head in water: no lesson check');
        ea.bot = { oxygenLevel: 12, health: 20, entity: { position: at }, blockAt: () => ({ name: 'air' }) };
        const dry = EL.checkCommandLessons('!goToSurface', '!goToSurface()', te);
        check(dry?.includes('check the way up'), `a low air reading with his head in the air is no emergency: the lesson comes up (${JSON.stringify(dry)})`);
        EL._last_command_hold = 0;
        EL.lessons.forEach(l => { delete l.reminded_at; });
        ea.bot = { oxygenLevel: 20, health: 9, entity: {} };
        check(EL.checkCommandLessons('!goToSurface', '!goToSurface()', te) === null, 'badly hurt: no lesson check');
        ea.bot = { oxygenLevel: 20, health: 20, entity: {} };
        ea.last_player_message = { text: "QUICK YOU'RE GONNA DIE", time: te - 2000 };
        check(EL.checkCommandLessons('!goToSurface', '!goToSurface()', te) === null, 'the player shouting: no lesson check');
        ea.last_player_message = { text: 'follow me up', time: te - 2000 };
        check(EL.checkCommandLessons('!goToSurface', '!goToSurface()', te)?.includes('check the way up'), 'out of danger, the lesson comes up as before');
        // One hold for a reply that is both a report and a command (15:17:02 and 15:17:04).
        const res = { last_outcome: { ok: 0, failed: 1, time: te + 5 * M - 5000 } };
        const both = EL.checkClaimLessons('Inventory is full, so I will collect a few blocks of stone. !collectBlocks("stone", 64)', res, te + 5 * M);
        check(both?.includes('check every spot') && both.includes('about !collectBlocks') && both.includes('room for in the inventory'), `the claim hold shows the command's lessons too (${both})`);
        check(EL.checkCommandLessons('!collectBlocks', '!collectBlocks("stone", 64)', te + 5 * M + 2000) === null, 'so the command is not held again right after');
    }

    // The look-back sets moments: new lessons come with theirs, and old ones get retagged.
    const R = Object.create(Reflection.prototype);
    R.agent = { learning: L, history: { memory: '' } };
    const before = L.lessons.length;
    const answer = parseReflection(JSON.stringify({ summary: 's',
        new_lessons: [{ text: 'After a fill says it left spots alone, scan for them before saying the layer is done.', when: ['fillWalls', 'claim'] }, 'A plain string lesson still works fine here.'],
        retag: [{ num: 2, when: ['craftRecipe'] }, { num: 99, when: ['x'] }] }));
    const ch = R.apply(answer);
    check(L.lessons[1].when?.join() === 'craftRecipe' && ch.retagged.length === 1, `retag sets the moments of current lessons by number (${JSON.stringify(ch.retagged)})`);
    check(L.lessons.length === before + 2 && L.lessons.at(-2).when.join() === 'fillWalls,claim' && !L.lessons.at(-1).when, 'new lessons keep the moments the look-back gave them');
    const prompt = R.buildPrompt([{ t: '2026-11-30T13:29:14Z', kind: 'lesson_check', command: wipe, lessons: [eaveLesson] }]);
    check(prompt.includes(`[before !fillBox, !fillWalls; came up ${eave.reminded}x] Clear only`) && prompt.includes('[no moments set]') && prompt.includes('LESSON CHECK before Clearing the birch') && prompt.includes('before !fillBox (air)'),
        'the look-back sees each lesson\'s moments, how often it came up, and the reminders in the log');
    L.addLesson('In code, wait for each placement to be confirmed before the next one.', ['newAction']);
    check(L.codingPromptText('build a cobblestone tower 5 high').includes('wait for each placement'), 'a lesson about writing code is in every code prompt, even with no words in common');

    // Commands an update adds are named to him: once in the conversation, and for 2 days in the
    // steady part of the prompt. At 18:14 on 30 Nov, 18 minutes after !getOut came, he was stuck in
    // a shaft and wrote a climbing script instead.
    {
        const NC = await import('../src/agent/new_commands.js');
        const { writeFileSync: wf, mkdirSync: md } = await import('fs');
        const { agent: na } = makeAgent();
        const notes = [];
        na.history = { add: (role, text) => notes.push([role, text]) };
        na.blocked_actions = ['!stfu'];
        const NL = new Learning(na);
        na.learning = NL;
        const dir = `./bots/${na.name}/learned`;
        md(dir, { recursive: true });
        const baseline = `./bots/${na.name}/baseline.json`;
        wf(baseline, JSON.stringify({ commands: ['stats', 'goToSurface', 'stfu'] }));
        const cmds = [
            { name: '!stats', description: 'Get your bot\'s location, health, hunger, and time of day.' },
            { name: '!goToSurface', description: 'Moves the bot to the highest block above it (usually the surface).' },
            { name: '!getOut', description: 'Get out of water, a hole, a shaft or a cave onto dry open ground nearby. Swims to the nearest dry ground.' },
            { name: '!enchant', description: 'Enchant an item at the nearest enchanting table with option 1, 2 or 3 (see !enchantOptions). Needs lapis_lazuli.' },
            { name: '!stfu', description: 'Blocked here.' },
        ];
        const t0 = '2026-11-30T17:56:30.000Z';
        let r = await NC.noteNewCommands(na, { dir, baseline, commands: cmds, now: t0 });
        check(r.added.join() === 'getOut,enchant' && NL.command_record.getOut === t0 && NL.command_record.stats === '' && !('stfu' in NL.command_record),
            `first start with a record: the commands missing from the baseline are new, blocked ones are left out (${JSON.stringify(r)})`);
        check(notes.length === 1 && notes[0][0] === 'system' && notes[0][1].startsWith('New commands since you last played: !getOut (Get out of water, a hole, a shaft or a cave onto dry open ground nearby.); !enchant (Enchant an item')
            && !notes[0][1].includes('Swims to'), `they are named once in the conversation, with the first sentence of their docs (${JSON.stringify(notes[0]?.[1])})`);
        const known = NL.knownPromptText(Date.parse('2026-11-30T19:00:00Z'));
        check(known.includes('Commands added in the last 2 days (docs in your command list): !enchant, !getOut.'), `the steady part of the prompt lists them (${JSON.stringify(known)})`);
        r = await NC.noteNewCommands(na, { dir, baseline, commands: cmds, now: '2026-11-30T19:10:00.000Z' });
        check(r.added.length === 0 && notes.length === 1 && NL.command_record.getOut === t0, 'the next start: nothing new, no second note, and the first-seen time is kept');
        r = await NC.noteNewCommands(na, { dir, baseline, commands: cmds.filter(c => c.name !== '!enchant'), now: '2026-12-01T10:00:00.000Z' });
        check(r.removed.join() === 'enchant' && r.recent.join() === 'getOut', `a command that is gone is dropped (${JSON.stringify(r)})`);
        check(NC.recentCommands({ a: '2026-11-30T17:00:00Z', b: '', c: '2026-11-27T10:00:00Z' }, Date.parse('2026-12-01T12:00:00Z')).join() === 'a',
            'after 2 days a command is no longer new, and one from before the record never was');
        NL.command_record = { getOut: '2026-11-20T10:00:00Z', stats: '' };
        check(!NL.knownPromptText(Date.parse('2026-11-30T19:00:00Z')).includes('Commands added'), 'an old record shows nothing');
    }

    // A full list drops what is worth least: learned again counts 2, coming up before acting counts 1.
    // Live on 1 Dec it dropped the oldest once-confirmed lessons, though they had come up 3 and 4 times.
    check(lessonWorth({ confirmed: 1 }) === 0 && lessonWorth({ confirmed: 3, reminded: 1 }) === 5 && lessonWorth({ reminded: 4 }) === 4 && lessonWorth(null) === 0,
        'what a lesson is worth: 2 per time learned again, 1 per time it came up');
    // Lessons that say different things (no two are twins or near twins).
    const tag2 = (i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
    const distinct = (i) => `Keep the fo${tag2(i)} near the ba${tag2(i)} and the qu${tag2(i)}.`;
    {
        ({ agent } = makeAgent());
        const FL = new Learning(agent);
        FL.lessons = Array.from({ length: 30 }, (_, i) => ({ text: distinct(i), confirmed: 1, created: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
            ...(i < 3 ? { reminded: 4 - i } : {}) }));
        FL.addLesson('A brand new lesson about crafting tables needed first.');
        check(FL.last_dropped?.text === distinct(3) && FL.lessons.length === 30 && FL.lessons.slice(0, 3).every((l, i) => l.text === distinct(i)),
            `a full list keeps the oldest lessons that came up, and drops the oldest that never did (${FL.last_dropped?.text})`);
        FL.lessons[3].confirmed = 2;
        FL.addLesson('Another new lesson about discarding in open space.');
        check(FL.last_dropped?.text === distinct(5), `one learned twice stays too (${FL.last_dropped?.text})`);
    }
    // Live on 1 Dec at 13:28:44 and 13:32:14 the lessons on placing and fixing a pen gate went, as the
    // oldest that had not come up yet, while his goal was to walk the cow in and close the gate.
    {
        const GATE_FIX = 'Before closing or fixing a pen gate while an animal is inside, check the gap block itself. Never put a block next to the gap, and don\'t break the gate unless the cow is already inside.';
        const GATE_PLACE = 'Place a gate or fence at the exact gap coordinates with fillBox, not placeHere. placeHere puts the block at your feet or in front of you and can land one block off the gap.';
        const AREA = 'When coding a job over an area (harvest, replant, clear), take the full bounds from memory notes or a fresh scan. Never use a guessed smaller box, or parts are left undone.';
        const LEGS = 'When leading an animal, travel in short legs of about 6 blocks and check it is still close. On a longer trip of about 11 blocks it fell behind.';
        const FOOD = 'When moving with an animal, it won\'t follow just because you walk away. Hold its food to lead it, and check its distance after moving.';
        check(nearTwinScore(LEGS, FOOD) === 0 && nearTwinScore(GATE_FIX, GATE_PLACE) === 0, 'lessons on one topic with different advice are not near twins');
        const goal = 'Backcraft_ said: build straight bridges across the lake like before (2 bridges, or 1 if done smart) so I can lead this cow on foot to the pen gate at (-631,64,-733). Bridge ahead of the cow, lead it across in hops of about 6 blocks holding wheat, walk in through the gate, confirm with !entities, close the gate. Never kill cows, never lead them into the pit at (-580,60,-591), and check the bridge is solid (no water or air gaps) before the cow crosses.';
        ({ agent } = makeAgent());
        agent.self_prompter = { isStopped: () => false, prompt: goal, origins: [{ from: 'Backcraft_', said: 'you should build straight bridges like the one you did before', at: 0 }] };
        const GL = new Learning(agent);
        GL.lessons = [GATE_PLACE, GATE_FIX, AREA, ...Array.from({ length: 27 }, (_, i) => distinct(i))]
            .map((text, i) => ({ text, confirmed: 1, created: `2026-12-01T11:${String(i).padStart(2, '0')}:00Z` }));
        const near = goalLessons(GL.lessons.map(l => l.text), goal);
        check(near.has(0) && near.has(1) && !near.has(2), `the gate lessons bear on the goal, the area lesson doesn't (${[...near]})`);
        const logs = []; const log0 = console.log; console.log = (m) => logs.push(String(m));
        try { GL.addLesson(FOOD); } finally { console.log = log0; }
        check(GL.last_dropped?.text === AREA && GL.lessons.some(l => l.text === GATE_FIX) && GL.lessons.some(l => l.text === GATE_PLACE),
            `the gate lessons stay while his goal is to close the gate; the oldest unrelated one goes (${GL.last_dropped?.text?.slice(0, 40)})`);
        check(logs.some(m => m.includes('the oldest of the least used') && m.endsWith('. 2 that bear on the goal stayed')), 'the log says why: ' + logs.join(' | ').slice(0, 300));
        GL.agent.self_prompter = { isStopped: () => true, prompt: '' };
        GL.addLesson(LEGS);
        check(GL.last_dropped?.text === GATE_PLACE, 'with no goal the oldest least used goes, as before');
    }
    {
        // Live on 1 Dec at 13:49:22, 41 s into a practice drill, the lesson the drill rehearses went.
        const TREE = 'A gather job that times out on path-finding in a tree canopy (collectBlocks oak_log) needs a change. Collect fewer logs per call, from trunks you can reach from the ground.';
        const drillGoal = 'collect 10 oak_log from ground-reachable trunks in batches of 4, craft planks, and check the inventory counts match';
        const prompt = `Practise on your own (nobody asked for this): ${drillGoal}. First go to your practice spot with !goToCoordinates(10, 64, 10, 2). It is away from your base and your builds: practise only there, and never place or break blocks near your base, your farm or a protected area. Keep it small and use cheap blocks such as dirt or cobblestone.`;
        ({ agent } = makeAgent());
        agent.self_prompter = { isStopped: () => false, prompt, origins: [] };
        agent.practice = { current: { goal: drillGoal, prompt } };
        const BASE = 'Never break blocks near your base or the farm when a protected area is close; use cheap dirt for practice builds.';
        const PL = new Learning(agent);
        PL.lessons = [TREE, BASE, ...Array.from({ length: 28 }, (_, i) => distinct(i))]
            .map((text, i) => ({ text, confirmed: 1, created: `2026-12-01T12:${String(i).padStart(2, '0')}:00Z` }));
        const log0 = console.log; console.log = () => {};
        try { PL.addLesson('When you ask for closeness 1, the walk can stop short; use closeness 2 or more for hops.'); } finally { console.log = log0; }
        check(PL.lessons.some(l => l.text === TREE) && PL.last_dropped?.text === BASE,
            `a running drill counts as the goal, by its own words: the lesson it rehearses stays, and one that only shares the practice rules' words goes (${PL.last_dropped?.text?.slice(0, 50)})`);
    }
    {
        // Live on 1 Dec at 14:03:43 the look-back added 5 lessons to the full list and 4 of them went in
        // the same second, with the auto lesson from 14:03:27: each new one came up 0x, so it was "the
        // oldest of the least used" and the next new one pushed it out. One from the last 2 hours
        // counts as having come up once.
        const now = Date.now();
        const ago = (h) => new Date(now - h * 3600000).toISOString();
        check(keepWorth({ confirmed: 1, created: ago(0.1) }, now) === 1 && keepWorth({ confirmed: 1, created: ago(3) }, now) === 0
            && keepWorth({ confirmed: 2, reminded: 1, created: ago(0.1) }, now) === 3 && keepWorth({ confirmed: 1 }, now) === 0,
            `a lesson from the last ${LESSON_GRACE_MS / 3600000} hours counts as having come up once; an older one (or one with no date) by what it did`);
        const NEW = ['fillBox only fills empty spots: a spot that has a block in it stays as it is, so clear it first.',
            'Before roofing, make sure you stand outside the walls, or you build yourself in.',
            '!placeHere puts the block at your own feet, so step to the spot first, or use fillBox for exact spots.',
            'Placing a door with !placeHere needs two free blocks of height in front of you.',
            'Crafting that needs a table fails in the inventory grid; place a crafting table and stand next to it.',
            'When a fillBox of water fails, check for a water bucket first: the bucket comes back empty after each fill.'];
        ({ agent } = makeAgent());
        const RL = new Learning(agent);
        // 10 that came up again and again, then 20 that came up once, all from the day before.
        RL.lessons = Array.from({ length: 30 }, (_, i) => ({ text: distinct(i), confirmed: 1, created: ago(30 - i * 0.5), reminded: i < 10 ? 3 : 1 }));
        const log0 = console.log; console.log = () => {};
        try { for (const t of NEW) RL.addLesson(t); } finally { console.log = log0; }
        const gone = Array.from({ length: 30 }, (_, i) => distinct(i)).filter(t => !RL.lessons.some(l => l.text === t));
        check(NEW.every(t => RL.lessons.some(l => l.text === t)) && RL.lessons.length === 30,
            `six new lessons in a row are all kept (${NEW.filter(t => !RL.lessons.some(l => l.text === t)).length} went)`);
        check(gone.join() === [10, 11, 12, 13, 14, 15].map(distinct).join() && RL.lessons.filter(l => l.reminded === 3).length === 10,
            `the oldest that came up only once went, and the ones that came up again and again stayed (${gone.length} went)`);
        RL.lessons.find(l => l.text === distinct(29)).created = ago(30); RL.lessons.find(l => l.text === distinct(29)).reminded = 0;
        try { console.log = () => {}; RL.addLesson('Sleep in a bed at night so phantoms never spawn and the night passes.'); } finally { console.log = log0; }
        check(RL.last_dropped?.text === distinct(29) && NEW.every(t => RL.lessons.some(l => l.text === t)),
            `one that has had its hours and never came up goes before a new one (${RL.last_dropped?.text})`);
    }
    {
        // Near twins: one goes into the other before a lesson nothing else says, with its counts.
        const T1 = 'Craft beside a placed crafting table; place one first if none is near.';
        const T2 = 'Before crafting tools, place a crafting table nearby first, then craft.';
        check(nearTwinScore(T1, T2) > 0 && !isTwinLesson(T1, T2), `much the same advice in other words: near twins, not twins (${nearTwinScore(T1, T2).toFixed(2)})`);
        ({ agent } = makeAgent());
        const NL2 = new Learning(agent);
        NL2.lessons = [...Array.from({ length: 28 }, (_, i) => distinct(i)), T1, T2]
            .map((text, i) => ({ text, confirmed: 1, created: `2026-12-01T09:${String(i).padStart(2, '0')}:00Z`, ...(text === T1 ? { reminded: 2, reminded_at: '2026-12-01T09:40:00Z', when: ['craftRecipe'] } : {}) }));
        NL2.addLesson('Sleep in a bed at night so phantoms never spawn and the night passes.');
        const kept = NL2.lessons.find(l => l.text === T1);
        check(NL2.last_dropped?.text === T2 && kept && kept.reminded === 2 && NL2.lessons.length === 30 && NL2.lessons.some(l => l.text === distinct(0)),
            `of two near twins the one worth less goes into the other, before the oldest lesson nothing else says (${NL2.last_dropped?.text})`);
        NL2.lessons[NL2.lessons.indexOf(kept)].confirmed = 1;
        const T3 = 'Put a crafting table down first and craft beside it.';
        check(nearTwinScore(T1, T3) > 0 && !isTwinLesson(T1, T3), 'a new lesson much like an old one');
        NL2.addLesson(T3);
        const fresh = NL2.lessons.at(-1);
        check(NL2.last_dropped?.text === T1 && fresh.text === T3 && fresh.reminded === 2 && fresh.when?.join() === 'craftRecipe' && fresh.reminded_at === '2026-12-01T09:40:00Z',
            `an old near twin of the new lesson goes into it, with its counts, when they last came up, and its moments (${NL2.last_dropped?.text})`);
    }
    // A saved skill that failed the last time it ran is shown with when and why before it runs again
    // (live 1 Dec: fixFenceGateOrientation broke a gate that was right at 12:16:45, and again at 12:20:34).
    {
        ({ agent } = makeAgent());
        const SL = new Learning(agent);
        SL.skills.fixFenceGateOrientation = { name: 'fixFenceGateOrientation', description: 'Break the fence gate and place it back facing the wall', params: [], code: 'return {ok: true};', uses: 1, fails: 0 };
        const out = 'Broke oak_fence_gate at (-631,64,-733).\nThe server refused to place oak_fence_gate at (-631,64,-733).\nGOAL CHECK FAIL: gate at (-631,64,-733) facing south';
        check(failLine(out) === 'The server refused to place oak_fence_gate at (-631,64,-733).' && failLine('All 9 placed. FAILED: none') === '' && failLine('') === '',
            `the line that says what failed (${failLine(out)})`);
        const t = Date.parse('2026-12-01T12:16:45Z');
        SL.noteSkillRun('fixFenceGateOrientation', false, out, t);
        const call = 'Closing the gate. !runSkill("fixFenceGateOrientation", "")';
        const n = SL.skillCheck(call, t + 4 * 60000);
        check(n && n.startsWith('Skill check (your command has not run yet') && n.includes('failed the last time it ran, at 12:16 UTC: "The server refused to place oak_fence_gate')
            && n.includes('What it does: Break the fence gate and place it back facing the wall.') && n.includes('it can undo what is there') && n.includes('SAME'), `the 12:20:34 run is held with the 12:16 failure: ${n}`);
        check(SL.skillCheck(call, t + 5 * 60000) === null, 'once per failure: SAME runs it');
        SL.noteSkillRun('fixFenceGateOrientation', false, out, t + 6 * 60000);
        check(SL.skillCheck(call, t + 7 * 60000) !== null, 'a new failure is shown again');
        check(SL.skillCheck(call, t + 6 * 60000 + SKILL_FAIL_SHOW_MS + 1) === null, 'a failure over 3 hours old is not');
        SL.noteSkillRun('fixFenceGateOrientation', true, 'Gate placed facing the wall.', t + 8 * 60000);
        check(SL.skillCheck(call, t + 9 * 60000) === null && SL.skills.fixFenceGateOrientation.last_run.ok, 'after a run that worked, nothing is held');
        check(SL.skillCheck('!runSkill("noSuchSkill", "")', t) === null && SL.skillCheck('!stay(3)', t) === null, 'no saved skill by that name, or no skill: nothing held');
        SL.skills.fixFenceGateOrientation.problem = 'Breaks an open gate when the cow is near.';
        SL.noteSkillRun('fixFenceGateOrientation', false, out, t + 10 * 60000);
        check((SL.skillCheck(call, t + 11 * 60000) || '').includes('Known problem: Breaks an open gate when the cow is near.'), 'the look-back\'s note on the skill is shown too');
        const src = readFileSync(path.join(repo, 'src/agent/learning.js'), 'utf8');
        check(src.includes('Start with the check the code ends with') && src.includes('return {ok: true, already: true} without changing anything'), 'a new skill starts by checking whether the job is already done');
    }
    // A saved skill has the console its code had as !newAction (live 1 Dec 12:23:47: the saved skill
    // fixFenceGateFacing threw "Cannot read properties of undefined (reading 'log')" at its first
    // console.log), and when a skill throws, the model is told where, with the line of code.
    {
        ({ agent } = makeAgent());
        const CL = new Learning(agent);
        agent.bot = { output: '' };
        CL.skills.fixFenceGateFacing = { name: 'fixFenceGateFacing', description: 'Fix a gate', params: [], uses: 1, fails: 0,
            code: "const gate = { name: 'oak_fence_gate' };\nconsole.log('gate before: ' + gate.name, { open: true });\nconsole.warn('a warning');\nreturn { ok: true };" };
        const r = await CL.callable().fixFenceGateFacing(agent.bot, {});
        check(r?.ok === true && agent.bot.output.includes('gate before: oak_fence_gate {"open":true}') && agent.bot.output.includes('a warning'),
            `a skill's console.log and console.warn write to the output like log(bot, ...) (${JSON.stringify(agent.bot.output)})`);
        const { whereThrown } = await import(path.join(repo, 'src/agent/library/code_where.js'));
        CL.skills.brokenSkill = { name: 'brokenSkill', description: 'x', params: [], uses: 0, fails: 0, code: "const props = undefined;\nlog(bot, 'start');\nconst open = props.open;\nreturn { ok: open };" };
        let thrown = null;
        try { await CL.callable().brokenSkill(agent.bot, {}); } catch (e) { thrown = e; }
        const where = whereThrown(thrown?.stack, { skills: CL.skills });
        check(where === 'in your skill brokenSkill, line 3: const open = props.open;', `a skill that throws is reported with its own line of code (${where})`);
        const live = "TypeError: Cannot read properties of undefined (reading 'log')\n    at fixFenceGateFacing (eval at <anonymous> (eval at makeEvaluate (file:///app/node_modules/ses/src/make-evaluate.js:92:27)), <anonymous>:3:9)";
        check(whereThrown(live, { skills: CL.skills }) === "in your skill fixFenceGateFacing, line 2: console.log('gate before: ' + gate.name, { open: true });", 'the live stack of 12:23:47 points at the line');
        // !newAction code comes after the "javascript" of its fence, so it starts with an empty line;
        // lines are counted as the model wrote them (fake world, 1 Dec 12:48: row 6 of what ran).
        const ranCode = '\nconsole.warn("reading the gate");\nconst props = undefined;\nlog(bot, "open: " + props.open);\nawait skills.wait(bot, 10);';
        const ran = "TypeError: Cannot read properties of undefined (reading 'open')\n    at eval (eval at <anonymous> (eval at makeEvaluate (file:///app/node_modules/ses/src/make-evaluate.js:92:27)), <anonymous>:6:31)";
        check(whereThrown(ran, { main: { code: ranCode, first_line: 3 } }) === 'in your code, line 3: log(bot, "open: " + props.open);', `code of !newAction: the line as the model counts it (${whereThrown(ran, { main: { code: ranCode, first_line: 3 } })})`);
        const am = readFileSync(path.join(repo, 'src/agent/action_manager.js'), 'utf8');
        check(!am.includes("'Stack trace:\\n' + err.stack") && am.includes('Where it threw'), 'the error the model reads no longer has "Stack trace: undefined"');
    }
    // A lesson over 200 characters keeps its whole first sentences (live 1 Dec 12:22:44: "...before
    // closing the gate. Don't close it just").
    {
        const { fitLesson } = await import(path.join(repo, 'src/agent/learning.js'));
        const long = "To lead an animal into a pen, walk in through the gate first, then deep into the pen, past the entrance, and check with !entities that the animal is inside before closing the gate. Don't close it just because it followed you.";
        check(fitLesson(long) === 'To lead an animal into a pen, walk in through the gate first, then deep into the pen, past the entrance, and check with !entities that the animal is inside before closing the gate.',
            `cut at the last whole sentence (${fitLesson(long)})`);
        const one = 'When a fill leaves spots ' + 'and more words '.repeat(15) + 'end';
        const f1 = fitLesson(one);
        check(f1.length <= 200 && f1.endsWith('…') && !/\s…$/.test(f1), `one long sentence is cut at a word, marked with … (${f1.length})`);
        check(fitLesson('Short one.') === 'Short one.', 'a short lesson is untouched');
        ({ agent } = makeAgent());
        const FL2 = new Learning(agent);
        FL2.addLesson(long, ['claim']);
        check(FL2.lessons.at(-1).text.endsWith('before closing the gate.') && FL2.last_cut?.whole === long, 'addLesson keeps whole sentences and says what it cut');
    }
    // !saveLesson takes a friend's praise as proof, like a retry that worked (live 1 Dec: tips the
    // memory notes sent to !saveLesson could not be saved without a retry).
    {
        await import(path.join(repo, 'src/agent/commands/index.js')); // first, as the agent loads them (see think_unit)
        const { actionsList } = await import(path.join(repo, 'src/agent/commands/actions.js'));
        const save = actionsList.find(a => a.name === '!saveLesson');
        ({ agent } = makeAgent());
        const PL = new Learning(agent);
        agent.learning = PL;
        agent.coder = { retryProven: () => false, recent_runs: [] };
        const refused = save.perform(agent, 'Lead a cow by holding wheat; walk deep into the pen before closing the gate.');
        check(refused.startsWith('Not saved') && refused.includes('a friend praising how it went'), `no retry and no praise: not saved (${refused})`);
        PL.onPraise('Backcraft_', { last_action: null });
        const ok1 = save.perform(agent, 'Lead a cow by holding wheat; walk deep into the pen before closing the gate.');
        check(ok1 === 'Lesson saved.' && PL.lessons.at(-1).text.startsWith('Lead a cow by holding wheat'), `after a friend's praise it is saved (${ok1})`);
        check(save.perform(agent, 'A second lesson from the same praise is one too many.').startsWith('Not saved'), 'one lesson for each praise');
        PL.last_praise = { from: 'Backcraft_', at: Date.now() - 16 * 60 * 1000 };
        check(!PL.praisedRecently() && save.perform(agent, 'Praise from 16 minutes ago is too old to prove this.').startsWith('Not saved'), 'praise over 15 minutes old is no proof');
        agent.coder.retryProven = () => true;
        check(save.perform(agent, 'A retry that worked still proves a lesson, as before.') === 'Lesson saved.', 'a retry that worked still does');
        const cutMsg = save.perform(agent, "To lead an animal into a pen, walk in through the gate first, then deep into the pen, past the entrance, and check with !entities that the animal is inside before closing the gate. Don't close it just because it followed you.");
        check(cutMsg.startsWith('Lesson saved, cut to whole sentences') && cutMsg.includes('before closing the gate."'), `a cut lesson is shown as saved (${cutMsg})`);
    }
    // A walk the result check confirmed is not a failure because a follower lagged, and an auto lesson
    // is an instruction, not the comparison of the tries (live 1 Dec 13:03:57 and 13:04:02).
    {
        const { autoLessonText } = await import(path.join(repo, 'src/agent/learning.js'));
        const walk = 'Found a way on foot (no digging or building).\nStopped 1.2 blocks from -640, 64, -515 (closeness asked: 1); you are at (-639.6, 63.0, -514.5), not on that spot.\n\n'
            + 'RESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\n'
            + 'CREATURES you are working with (you moved 10 blocks): cow: 90 blocks from you at the start, 96 at the end: it did not keep up; cow: 2 blocks from you at the start, 8 at the end: it did not keep up.\n'
            + 'No goal check ran, so only these actions are confirmed, not the whole job.';
        check(!looksFailed(walk), 'the walk of 13:03:57 worked: its CREATURES line is about the cow, not the walk');
        check(!looksFailed('Placed oak_fence_gate.\nWORLD CHANGES within 6 blocks of you during this action (from the server): gone 1 oak_fence_gate at (-631,64,-733).\n1 of the blocks that are gone or changed had appeared during your own earlier actions: 1 oak_fence_gate at (-631,64,-733).\nINVENTORY CHANGES during this action: +1 oak_fence_gate.'),
            'the lines about what changed around him are facts, not failures');
        check(looksFailed('Could not find any oak_log within 32 blocks.\nCREATURES you are working with (you moved 0 blocks): cow: 3 blocks from you at the start, 3 at the end.')
            && looksFailed('RESULT CHECK (read from the world, not from the messages above): 3 actions: 2 confirmed, 1 FAILED.\n- place dirt: nothing to place on at (1,2,3)')
            && looksFailed('RESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\nGOAL CHECK FAIL: gate faces north/south and closed'),
            'the command\'s own failure words, a FAILED action and a failed goal check still count');
        const live = 'The commands differ in the target position: the failed one asked for y=64 and ended up at y=63.0, 1.2 blocks away, while the successful one asked for y=63, the standing level, and arrived. The lesson is about choosing the y value.';
        check(notALesson(live) && notALesson('The try that worked waited for the cow first.') && !notALesson('Give the y of the farmland block, not the air above it.')
            && !notALesson('If the first try of a path times out, pick a nearer waypoint at a reachable height.'), 'a comparison of the tries is no lesson; an instruction is');
        check(autoLessonText('The two commands differ only in y.\n\nLESSON: Give goToCoordinates the y you stand at, not the block below it.') === 'Give goToCoordinates the y you stand at, not the block below it.'
            && autoLessonText('Compared.\n**LESSON:** NONE') === 'NONE' && autoLessonText('Give the y of the farmland block, not the air above it.') === 'Give the y of the farmland block, not the air above it.',
            'the lesson is read from its LESSON: line, or from the first line of an answer in the old form');
        const asked = [];
        const answers = ['The commands differ in the target position: the failed one asked for y=64.\nThe successful one asked for y=63.\nLESSON: Give goToCoordinates the y you stand at, not the block below it.', live];
        ({ agent } = makeAgent());
        agent.prompter.code_model = { sendRequest: async (turns, system) => { asked.push(system); return answers.shift(); } };
        const AL = new Learning(agent);
        AL.autoLesson('goToCoordinates', 'Command: !goToCoordinates(-640, 64, -515, 1)\nCould not reach it', 'Command: !goToCoordinates(-633, 63, -515, 1)\nYou have reached -633, 63, -515.');
        await sleep(30);
        check(asked[0]?.includes('end with one line: LESSON: the lesson') && asked[0].includes('It is not a\ndescription of the two tries') && AL.lessons.at(-1)?.text === 'Give goToCoordinates the y you stand at, not the block below it.',
            `the auto lesson is the instruction on its LESSON: line (${AL.lessons.at(-1)?.text})`);
        const n = AL.lessons.length;
        AL.lesson_times = [];
        AL.autoLesson('goToCoordinates', 'Command: !goToCoordinates(-640, 64, -515, 1)\nCould not reach it', 'Command: !goToCoordinates(-633, 63, -515, 1)\nYou have reached it.');
        await sleep(30);
        check(AL.lessons.length === n, 'an answer that only compares the tries is not kept');
    }
    {
        // A plan that followed a lesson counts toward keeping it: live on 1 Dec at 14:47:04 "Discard drops
        // items at your feet..." went as "came up 0x", though his 14:39:33 plan had followed it.
        check(lessonWorth({ confirmed: 1, used: 1 }) === 1 && lessonWorth({ confirmed: 2, reminded: 1, used: 2 }) === 5,
            'each plan that followed a lesson counts 1, like coming up before acting');
        ({ agent } = makeAgent());
        const UL = new Learning(agent);
        const DISCARD = 'Discard drops items at your feet. Discard junk away from your work site, or walk off before the next collect.';
        UL.lessons = [{ text: DISCARD, confirmed: 1, created: new Date(Date.now() - 5 * 3600000).toISOString() }, { text: distinct(1), confirmed: 1 }];
        check(UL.noteLessonsUsed([UL.lessons[0], UL.lessons[0], { text: 'not his' }]) === 1 && UL.lessons[0].used === 1 && !!UL.lessons[0].used_at && !UL.lessons[1].used,
            'a plan that follows a lesson counts once for it, and nothing for a lesson he does not have');
        UL.lessons = [UL.lessons[0], ...Array.from({ length: 29 }, (_, i) => ({ text: distinct(i + 1), confirmed: 1, created: new Date(Date.now() - 5 * 3600000 + i).toISOString() }))];
        const log1 = console.log; const seen = []; console.log = (...a) => seen.push(a.join(' '));
        try { UL.addLesson('Sleep in a bed at night so phantoms never spawn and the night passes.'); } finally { console.log = log1; }
        check(UL.lessons.some(l => l.text === DISCARD) && UL.last_dropped?.text !== DISCARD, `with the list full, the lesson a plan followed stays (${UL.last_dropped?.text?.slice(0, 40)} went)`);
        UL.lessons[0].used = 2; UL.lessons[0].created = new Date(Date.now() - 50 * 3600000).toISOString();
        UL.lessons.slice(1).forEach(l => { l.reminded = 3; });
        try { console.log = (...a) => seen.push(a.join(' ')); UL.addLesson('Put a torch on every sixth block of a long tunnel so mobs cannot spawn in it.'); } finally { console.log = log1; }
        check(seen.some(m => m.includes('followed by 2 plans')), 'the log names the plans that followed one that went');
        // An auto lesson sees the lessons it could go against: live at 14:47:04 one from code said water
        // beside an ore is no reason to skip it, 11 minutes after his air ran out in a shaft dug beside water.
        const SHAFT = "Before digging down to ore beside water, scan the column and confirm the ore's real y. Don't open a shaft next to a water pocket: it floods and traps you.";
        const BL = new Learning(makeAgent().agent);
        BL.lessons = [{ text: SHAFT }, { text: 'Sleep in a bed at night so phantoms never spawn.' }, { text: 'Craft beside a placed crafting table.' }];
        const tries = "// skip the ore when water is next to it\nif (nextToWater(ore)) continue;\nawait skills.breakBlockAt(bot, ore.x, ore.y, ore.z); // dig down to the iron ore\nlog(bot, 'scan the column first');";
        const near = BL.bearingLessons(`writing code for: mine the iron ore\n${tries}`, 5);
        check(near.length === 1 && near[0].text === SHAFT, 'the lessons most of whose words are in the tries bear on them: ' + near.map(l => l.text.slice(0, 30)).join(' | '));
        let ab; ({ agent: ab, calls } = makeAgent());
        const AL2 = new Learning(ab);
        AL2.lessons = [{ text: SHAFT }];
        AL2.autoLesson('writing code for: mine the iron ore', tries + '\nCode threw: no path', tries.replace('if (nextToWater(ore)) continue;\n', '') + '\nGOAL CHECK PASS: 1 raw_iron');
        await sleep(30);
        check(calls.length === 1 && calls[0].user.includes('HIS LESSONS THAT BEAR ON IT:\n- ' + SHAFT)
            && calls[0].system.includes('one try that worked doesn\'t make them wrong. If your lesson would go against one of them, end with\nLESSON: NONE'),
            'the auto lesson is asked with the lessons it could go against, and says NONE rather than contradict one the tries do not show wrong');
    }
    {
        // Live on 1 Dec at 15:10:29 the full list held 26 lessons that had come up twice or more, and the
        // look-back's 4 new lessons shared the 4 slots left: one went in the same second it was learned,
        // with the auto lesson from 15:02. A lesson from the last half hour stays while an older one can
        // go, and how often a lesson came up counts for less the longer ago that was.
        const now = Date.now();
        const ago = (h) => new Date(now - h * 3600000).toISOString();
        check(LESSON_FRESH_MS === 30 * 60000 && LESSON_FADE_MS === 12 * 3600000, 'a lesson is fresh for half an hour, and its counts halve every 12 hours');
        check(keepWorth({ confirmed: 1, reminded: 2, reminded_at: ago(0.5), created: ago(30) }, now) > 1.9
            && Math.abs(keepWorth({ confirmed: 1, reminded: 2, reminded_at: ago(24), created: ago(30) }, now) - 0.5) < 0.01
            && keepWorth({ confirmed: 1, reminded: 2, created: ago(30) }, now) === 2 && lessonWorth({ confirmed: 1, reminded: 2, reminded_at: ago(24) }) === 2,
            'came up twice half an hour ago is worth about 2, a day ago 0.5 (no date: 2, and the plain worth does not fade)');
        ({ agent } = makeAgent());
        const FL3 = new Learning(agent);
        // 26 that came up twice (half of them not since yesterday), one from 14:36 that came up once,
        // the auto lessons from 14:47 and 15:02, and room for none.
        FL3.lessons = [
            ...Array.from({ length: 13 }, (_, i) => ({ text: distinct(i), confirmed: 1, reminded: 2, reminded_at: ago(0.3), created: ago(20 + i) })),
            ...Array.from({ length: 13 }, (_, i) => ({ text: distinct(13 + i), confirmed: 1, reminded: 2, reminded_at: ago(22), created: ago(26 + i) })),
            { text: 'If boxed in water by a rim, pillarUp cannot place into your own water cell; open one rim block, swim out, put it back.', confirmed: 1, reminded: 1, reminded_at: ago(0.5), created: ago(0.57) },
            { text: 'If the ore is within reach, break it from where you stand instead of digging a long tunnel.', confirmed: 1, created: ago(0.38) },
            { text: 'Before discarding, move to a spot with open space around you, and check that the inventory count dropped.', confirmed: 1, created: ago(0.14) },
            distinct(40),
        ].map(l => typeof l === 'string' ? { text: l, confirmed: 1, created: ago(40) } : l);
        const PASS = ['After pouring a water bucket on lava it becomes an empty bucket; scoop water again before the next pour.',
            'Before mining a needed item like obsidian, free several slots by discarding whole junk stacks first.',
            'Keep code attempts short and single-purpose; do risky lava work in small commands, scanning between steps.',
            'Safe obsidian method: stop above the lava pocket, pour water from solid footing, then mine one block at a time.'];
        // His look-back is told which lessons its new ones would push out (live 1 Dec at 15:21:27 one
        // that had come up 4 times went).
        check(FL3.nextToGo(5).join() === '29,25,24,23,22' && FL3.nextToGo(0).length === 0,
            `the look-back is told which lessons five new ones would push out, the first to go first: the one that never came up, then the oldest that came up only yesterday (${FL3.nextToGo(5).join()})`);
        const roomy = new Learning(agent);
        roomy.lessons = FL3.lessons.slice(0, 27);
        check(roomy.nextToGo(5).join() === '25,24' && roomy.nextToGo(3).length === 0, `with room for some, only the rest push lessons out (${roomy.nextToGo(5).join()})`);
        const log3 = console.log; console.log = () => {};
        try { for (const t of PASS) FL3.addLesson(t); } finally { console.log = log3; }
        const has = (t) => FL3.lessons.some(l => l.text.startsWith(t));
        check(PASS.every(t => has(t)) && has('If the ore is within reach') && has('Before discarding, move to a spot') && FL3.lessons.length === 30,
            `the look-back's four new lessons all stay, and so do the two from the last half hour (${PASS.filter(t => !has(t)).length} new ones went)`);
        check(!has(distinct(40)) && has('If boxed in water by a rim') && Array.from({ length: 13 }, (_, i) => distinct(i)).every(t => has(t))
            && [23, 24, 25].every(i => !has(distinct(i))) && Array.from({ length: 10 }, (_, i) => distinct(13 + i)).every(t => has(t)),
            'the one that never came up went first, then the oldest that came up only yesterday; the ones that came up today stayed, and so did the one from 14:36 that came up once');
    }
    // The same kind of job is judged by key words: live on 1 Dec at 15:26:50, 15:28:06 and 15:31:41 jobs
    // that worked twice were not saved, as checkItemEnchantments "already does this kind of job":
    // the old word overlap counted the empty words left where coordinates were cut out, and every "the".
    {
        const { sameJobScore, describesJob, SAME_JOB } = await import(path.join(repo, 'src/agent/learning.js'));
        const { wordOverlapScore } = await import(path.join(repo, 'src/utils/text.js'));
        const mine = 'Mine the ancient_debris at (-67,15,-74) and (-67,14,-73) with the diamond_pickaxe. I\'m at (-68,14,-84). Dig a 1x2 tunnel at y14 (feet y14, head y15) south along x=-68 from z=-83 to z=-74, one step at a time. Before breaking any block, check it and its 6 neighbours with bot.blockAt; if any is lava or magma_block, stop and log the position. Then from (-68,14,-74) mine the debris at (-67,15,-74) (east, head level), and from (-68,14,-73) mine the debris at (-67,14,-73) (east, feet level), picking up drops. Never dig at y12 or below. Log inventory (ancient_debris count) and position at the end.';
        const mine2 = 'Tunnel to the ancient_debris at (-44,13,-109) with the diamond_pickaxe equipped. I\'m at (-65.5,22,-104.4) in my y22 tunnel. Step 2: dig a 1x2 tunnel at y22 east along z=-107 from x=-65 to x=-45, one step at a time. Before breaking ANY block, check it and its 6 neighbours with bot.blockAt; if any is lava, flowing_lava or magma_block, stop and log the position. Never dig at y12 or below. Pick up the debris, log inventory counts and position, and check ancient_debris count is at least 4.';
        const ench = 'Stand at the enchanting table at (-573,64,-744) (I\'m at (-575,64,-746)). For each of diamond_helmet (-1), diamond_chestplate, diamond_leggings and diamond_boots in my inventory or worn: check it with bot.inventory and the armor slots at (5,6,7,8), read its enchantments, and log the name and the enchantments of each one, then log the lapis count (10) and the XP level (2) at the end.';
        check(wordOverlapScore(ench, mine) >= 0.3 && sameJobScore(ench, mine) < SAME_JOB && sameJobScore(mine, mine2) >= SAME_JOB,
            `checking enchantments is not tunnelling to debris (was ${wordOverlapScore(ench, mine).toFixed(2)}, now ${sameJobScore(ench, mine).toFixed(2)}), and two debris tunnels are one kind of job (${sameJobScore(mine, mine2).toFixed(2)})`);
        check(describesJob('Check the enchantments on an item in the inventory or worn armor and log them', mine) < 0.8 && describesJob('Break grass to get seeds.', 'Break grass near the farm to get more wheat seeds') === 1,
            'a skill\'s description is the job only when nearly all its key words are in it');
        ({ agent } = makeAgent());
        const SJ = new Learning(agent);
        SJ.skills.checkItemEnchantments = { name: 'checkItemEnchantments', description: 'Check the enchantments on an item in the inventory or worn armor and log them', params: [], code: 'return 1;', task: ench, uses: 1, fails: 0 };
        const said = [];
        const covered_before = SJ.coveringSkill(mine2);
        const log4 = console.log; console.log = (...a) => said.push(a.join(' '));
        try {
            SJ.onCodeSuccess({ task: mine, code: 'x', goal_passed: true, time: Date.now() });
            SJ.onCodeSuccess({ task: mine2, code: 'y', goal_passed: true, time: Date.now() });
            await sleep(50);
        } finally { console.log = log4; }
        check(covered_before === null && !said.some(l => l.includes('not auto-saving')) && said.some(l => l.includes('auto-saved skill')),
            'the second debris tunnel that worked is saved, not called an enchantment check');
        for (const n of Object.keys(SJ.skills)) if (n !== 'checkItemEnchantments') delete SJ.skills[n]; // the one just saved
        SJ.skills.tunnelToDebris = { name: 'tunnelToDebris', description: 'Dig a lava-checked tunnel to ancient debris and mine it', params: [], code: 'return 1;', task: mine, uses: 0, fails: 0 };
        SJ.success_history = [];
        said.length = 0;
        console.log = (...a) => said.push(a.join(' '));
        try {
            SJ.onCodeSuccess({ task: mine, code: 'x', goal_passed: true, time: Date.now() });
            SJ.onCodeSuccess({ task: mine2, code: 'y', goal_passed: true, time: Date.now() });
        } finally { console.log = log4; }
        check(said.some(l => /not auto-saving: tunnelToDebris already does this kind of job \(the task it was made for shares \d+% of the key words: "Mine the ancient_debris/.test(l)),
            `a skill made for the same job covers it, and the log says how well it matched: ${said.find(l => l.includes('not auto-saving'))}`);
    }
    // A command that failed at a job, then code that did it, is a lesson for that command (live 1 Dec:
    // !smeltItem refused ancient_debris at 15:24:10, code smelted it at 15:25:55, and at 15:31:41 he ran
    // the same !smeltItem again).
    {
        const { workaroundOf } = await import(path.join(repo, 'src/agent/learning.js'));
        const now = Date.parse('2026-12-01T15:25:55Z');
        const runs = [
            { ok: false, kind: 'goToCoordinates', output: 'Command: !goToCoordinates(-60, 20, -100, 1)\nPath not found', time: now - 300000 },
            { ok: false, kind: 'smeltItem', output: 'Command: !smeltItem("ancient_debris", 5)\nCannot smelt ancient_debris.', time: now - 105000 },
            { ok: true, kind: 'code', output: '', time: now - 60000, learned: true },
        ];
        const task = 'Smelt my 5 ancient_debris into netherite_scrap. Place the furnace from my inventory on a safe netherrack spot next to me, then open it with bot.openFurnace, putFuel coal and putInput the ancient_debris, wait, take the netherite_scrap.';
        check(workaroundOf(runs, task, now)?.kind === 'smeltItem' && workaroundOf(runs, 'Build a cobblestone wall at the cottage', now) === null
            && workaroundOf(runs, task, now + 20 * 60000) === null && workaroundOf(runs.map(r => ({ ...r, learned: true })), task, now) === null,
            'code that did the job a command failed at finds that command; not for another job, after 15 minutes, or twice');
        const coder = readFileSync(path.join(repo, 'src/agent/coder.js'), 'utf8');
        check(coder.includes('workaroundOf(this.recent_runs, task)') && coder.includes("autoLesson(refused.kind, refused.output, 'Code (!newAction) that did the same job:"),
            'code that worked asks for a lesson for the command that failed at the same job');
    }
    // A lesson about what can kill him outlasts a routine one (live 1 Dec at 15:36:14 the lava-route
    // lesson went for "Before goToCoordinates, make sure the target is open air...").
    {
        const { isDangerLesson } = await import(path.join(repo, 'src/agent/learning.js'));
        const now = Date.parse('2026-12-01T18:00:00Z');
        const lava = { text: 'Before tunnelling toward a distant target in lava-prone terrain, scan the whole area around the route for lava and pick the safest height.', confirmed: 1, created: '2026-12-01T15:28:00Z' };
        const routine = { text: 'Before goToCoordinates, make sure the target is open air and not inside a block.', confirmed: 1, created: '2026-12-01T15:28:00Z' };
        check(isDangerLesson(lava.text) && !isDangerLesson(routine.text) && isDangerLesson('Never dig straight down: a fall into a cave can kill you, and you can die in lava.')
            && !isDangerLesson('Drop the dirt in open space.') && keepWorth(lava, now) === 1 && keepWorth(routine, now) === 0,
            'a lesson about lava, falls or drowning counts as having come up once more; a routine one does not');
        ({ agent } = makeAgent());
        const DL = new Learning(agent);
        DL.lessons = [lava, routine, ...Array.from({ length: 28 }, (_, i) => ({ text: distinct(i), confirmed: 1, reminded: 2, reminded_at: new Date(now - 600000).toISOString(), created: '2026-12-01T12:00:00Z' }))];
        check(DL.nextToGo(1, now).join() === '1', `the routine lesson goes before the lava one (${DL.nextToGo(1, now).join()})`);
    }
    // A discard of food, fuel or what his goal needs is held once, with what it is for (live 1 Dec at
    // 15:02:14 he threw away 70 coal, and at 15:18:15 78 wheat, 26 bread's worth, at the start of a long trip).
    {
        const { createRequire } = await import('module');
        const reg = createRequire(import.meta.url)('minecraft-data')('1.21.1');
        const { discardNote, keepReasons, DISCARD_HOLD_MS } = await import(path.join(repo, 'src/agent/discard_check.js'));
        const goal = 'upgrade all your diamond gear to netherite. at the end you must have: full netherite armor (netherite: helmet, chestplate, leggings boots) and full netherite tools (netherite: sword, pickaxe, axe, shovel) and 3 extra netherite ingots';
        const items = [{ name: 'wheat', count: 64 }, { name: 'wheat', count: 14 }, { name: 'netherrack', count: 64 }, { name: 'netherrack', count: 30 }, { name: 'cobblestone', count: 40 },
            { name: 'coal', count: 70 }, { name: 'gold_ingot', count: 5 }, { name: 'diamond_pickaxe', count: 1 }, { name: 'gravel', count: 12 }, { name: 'bread', count: 3 }];
        const held = {};
        const t = Date.parse('2026-12-01T15:18:15Z');
        const wheat = discardNote({ reg, item: 'wheat', num: 78, items, goal, held, now: t });
        check(wheat && wheat.startsWith('Discard check (your command has not run yet') && wheat.includes('wheat makes food: 3 make 1 bread (your 78 make 26)')
            && wheat.includes('nothing here needs these: 94 netherrack, 40 cobblestone, 12 gravel') && wheat.includes('reply with just SAME'),
            `the wheat is held with the bread it makes and what he could throw away instead: ${wheat}`);
        check(discardNote({ reg, item: 'wheat', num: 78, items, goal, held, now: t + 60000 }) === null && discardNote({ reg, item: 'wheat', num: 78, items, goal, held, now: t + DISCARD_HOLD_MS + 1 }) !== null,
            'once: sent again (SAME) it is thrown away, and after 20 minutes it is held again');
        check((discardNote({ reg, item: 'coal', num: 70, items, goal, held, now: t }) || '').includes('coal is fuel: each one smelts 8 items (your 70 smelt 560)'), 'coal is held as fuel');
        check(discardNote({ reg, item: 'netherrack', num: 64, items, goal, held, now: t }) === null && discardNote({ reg, item: 'gravel', num: 12, items, goal: '', held, now: t }) === null
            && keepReasons(reg, 'rotten_flesh', 4, '').length === 0, 'junk, and food that hurts, go without a word');
        check(keepReasons(reg, 'gold_ingot', 5, goal).join() === 'your goal or plan needs netherite_ingot, which is made from gold_ingot'
            && keepReasons(reg, 'netherite_scrap', 4, goal).join() === 'your goal or plan needs netherite_ingot, which is made from netherite_scrap'
            && keepReasons(reg, 'gold_nugget', 9, goal)[0] === 'your goal or plan needs netherite_ingot, which is made from gold_nugget',
            'what the goal\'s items are made from, two steps down, is held for the goal');
        check(discardNote({ reg: null, item: 'wheat', num: 3, items, goal, held: {}, now: t }) === null && discardNote({ reg, item: '', num: 3, items, goal, held: {}, now: t }) === null,
            'with no game data or no item, nothing is held');
        const src = readFileSync(path.join(repo, 'src/agent/agent.js'), 'utf8');
        check(src.includes("command_name === '!discard'") && src.includes('discardNote({ reg: this.bot.registry, item: parsed.args?.[0], num: parsed.args?.[1]')
            && src.includes('held: (this.bot.discard_held ||= {})'), 'the agent holds a !discard with the check before it runs, in the list skills.discard reads');
        // Code calls skills.discard, which no command check sees: live at 15:46:34 his code threw away 6
        // apples and 14 wheat seeds as junk. Food and fuel are kept the first time, with why.
        const skillsLib = await import(path.join(repo, 'src/agent/library/skills.js'));
        const inv = [{ name: 'apple', count: 6, type: 1 }, { name: 'blackstone', count: 30, type: 2 }, { name: 'wheat_seeds', count: 14, type: 3 }];
        const tossed = [];
        const fake = { registry: reg, output: '', inventory: { items: () => inv.filter(i => i.count > 0), findInventoryItem: (n) => inv.find(i => i.name === n && i.count > 0) || null },
            toss: async (type, _m, n) => { const it = inv.find(i => i.type === type); it.count -= n; tossed.push(`${n} ${it.name}`); } };
        const first = await skillsLib.discard(fake, 'apple', 6);
        const junk = await skillsLib.discard(fake, 'blackstone', -1);
        const seeds = await skillsLib.discard(fake, 'wheat_seeds', -1);
        check(first === false && fake.output.includes('Kept the apple: apple is food (each fills 4 hunger). Thrown away, it is gone for good; if it really is junk, discard it again and it goes.')
            && junk && seeds && tossed.join() === '30 blackstone,14 wheat_seeds', `code that throws away food keeps it the first time and says why; junk goes (${tossed.join()}): ${fake.output.trim()}`);
        const again = await skillsLib.discard(fake, 'apple', 6);
        check(again === true && tossed.join() === '30 blackstone,14 wheat_seeds,6 apple', 'a second call throws it away');
    }
    // His lessons last: live on 1 Dec the full list dropped 40 lessons from 13:04 to 16:12 (about 13 an
    // hour), and what went was his broad knowledge that had come up 4 and 5 times. A lesson that goes is
    // kept in his archive and comes back when it is needed.
    {
        const { MAX_ARCHIVED, RESTORE_GAP_MS, GOAL_RESTORES } = await import(path.join(repo, 'src/agent/learning.js'));
        const now = Date.parse('2026-12-01T16:20:00Z');
        const ago = (h) => new Date(now - h * 3600000).toISOString();
        const CRAFT = 'Before crafting, check that you hold the ingredients multiplied by the count you want, not just one set.';
        ({ agent } = makeAgent());
        const said = [];
        agent.history = { add: (who, text) => said.push(text) };
        const AL = new Learning(agent);
        AL.lessons = [{ text: CRAFT, confirmed: 1, reminded: 5, reminded_at: ago(30), created: ago(40), when: ['craftRecipe'] },
            ...Array.from({ length: 29 }, (_, i) => ({ text: distinct(i), confirmed: 1, reminded: 3, reminded_at: ago(0.5), created: ago(10) }))];
        const quietLog = console.log; const logs = []; console.log = (...a) => logs.push(a.join(' '));
        try { AL.addLesson('A brand new lesson about lighting a nether portal with flint and steel.'); } finally { console.log = quietLog; }
        check(AL.last_dropped?.text === CRAFT && AL.archive.length === 1 && AL.archive[0].text === CRAFT && AL.archive[0].reminded === 5 && AL.archive[0].archived
            && logs.some(l => l.includes('it is kept in his archive, and a failure at its command or a goal it bears on brings it back')),
            'the lesson that goes is kept in his archive with its counts, and the log says so');
        check(readFileSync(`./bots/${agent.name}/learned/lessons_archive.json`, 'utf8').includes('Before crafting, check that you hold'), 'the archive is saved to its own file');
        // A failure at its command brings it back, once per 20 minutes for that command.
        console.log = () => {};
        let back;
        try { back = AL.noteCommandResult('craftRecipe', false, 'Command: !craftRecipe("netherite_ingot", 2)\nYou do not have the resources to craft 2 netherite_ingot.', now); } finally { console.log = quietLog; }
        check(back?.text === CRAFT && AL.lessons.some(l => l.text === CRAFT) && !AL.archive.some(a => a.text === CRAFT) && AL.lessons.length === 30
            && said.some(t => t === `A lesson about !craftRecipe that you had put away came back: ${CRAFT}`),
            'a failed !craftRecipe brings back the archived lesson about it, and he is told: ' + said.join(' | '));
        check(!AL.nextToGo(30, now + 60000).includes(AL.lessons.findIndex(l => l.text === CRAFT)), 'a lesson just brought back is fresh again, so it is not the next to go');
        const gone = AL.archive.at(-1);
        check(gone && AL.noteCommandResult('craftRecipe', false, 'Command: !craftRecipe("stick", 4)\nno planks', now + 60000) === null, 'the next failure of the same command within 20 minutes brings nothing back');
        // An archived lesson whose twin is in the list already (learned again since) does not come back as a second copy.
        const TWIN = AL.lessons.find(l => l.text === CRAFT);
        AL.archive.push({ text: 'Before crafting, check that you hold the ingredients multiplied by the count you want, not only one set.', confirmed: 1, when: ['craftRecipe'], archived: ago(1) });
        console.log = () => {};
        try { back = AL.noteCommandResult('craftRecipe', false, 'Command: !craftRecipe("stick", 4)\nno planks', now + RESTORE_GAP_MS + 60000); } finally { console.log = quietLog; }
        check(TWIN && back === null && AL.lessons.filter(l => isTwinLesson(l.text, CRAFT)).length === 1, 'an archived lesson already in the list again is not brought back twice');
        AL.archive.pop();
        // Learned again while it was in the archive: it comes back, learned once more, with its counts.
        const PORTAL = 'Light a nether portal from inside the frame with flint and steel, never from outside it.';
        AL.archive.push({ text: PORTAL, confirmed: 2, reminded: 4, created: ago(50), archived: ago(5) });
        console.log = () => {};
        try { AL.addLesson('Light a nether portal from inside the frame with flint and steel; never from outside.'); } finally { console.log = quietLog; }
        const relit = AL.lessons.find(l => l.text === PORTAL);
        check(relit && relit.confirmed === 3 && relit.reminded === 4 && relit.restored && !AL.archive.some(a => a.text === PORTAL),
            'a lesson learned again while archived comes back confirmed once more, with its counts');
        // A new goal brings back what bears on it.
        const GOLD = ['Smelt raw gold in a furnace with coal before crafting gold ingots into blocks.', 'Mine nether gold ore with any pickaxe; it drops gold nuggets, nine make a gold ingot.',
            'Gold ingots and netherite scrap make a netherite ingot at a crafting table, four of each.', 'Ancient debris needs a diamond pickaxe and smelts into netherite scrap.'];
        AL.archive.push(...GOLD.map((text, i) => ({ text, confirmed: 1, reminded: 2, created: ago(30 + i), archived: ago(3) })));
        console.log = () => {};
        let brought;
        try { brought = AL.onNewGoal('Make 3 netherite ingots: smelt ancient debris into netherite scrap, then combine the scrap with gold ingots.', now); } finally { console.log = quietLog; }
        check(brought.length === 2 && brought[0].text === GOLD[3] && brought[1].text === GOLD[2] && brought.every(l => AL.lessons.includes(l)) && !AL.archive.some(a => a.text === GOLD[3]),
            `a new goal brings back the archived lessons that bear on it, the closest first (${brought.map(l => l.text.slice(0, 30)).join(' | ')})`);
        // Many archived lessons bear on the goal, among many that don't: the closest GOAL_RESTORES come back.
        AL.archive = [...Array.from({ length: 40 }, (_, i) => ({ text: distinct(500 + i), confirmed: 1, created: ago(30), archived: ago(3) })),
            ...Array.from({ length: 8 }, (_, i) => ({ text: `Netherite scrap from ancient debris: tip ${tag2(i)} about smelting it.`, confirmed: 1, created: ago(30), archived: ago(3) }))];
        console.log = () => {};
        try { brought = AL.onNewGoal('Smelt the ancient debris into netherite scrap for the netherite ingots.', now + 1000); } finally { console.log = quietLog; }
        check(brought.length === GOAL_RESTORES, `a new goal brings back at most ${GOAL_RESTORES} (${brought.length})`);
        // The archive keeps at most MAX_ARCHIVED; the one worth least goes for good.
        AL.archive = Array.from({ length: MAX_ARCHIVED }, (_, i) => ({ text: distinct(100 + i), confirmed: 1, reminded: 1, archived: ago(10 + i / 100) }));
        AL._archive({ text: distinct(400), confirmed: 1 }, now);
        AL._archive({ text: distinct(401), confirmed: 1, reminded: 6 }, now);
        check(AL.archive.length === MAX_ARCHIVED && !AL.archive.some(a => a.text === distinct(400)) && AL.archive.some(a => a.text === distinct(401))
            && !AL.archive.some(a => a.text === distinct(100 + MAX_ARCHIVED - 1)), 'a full archive drops what is worth least, the longest archived first');
        check(RESTORE_GAP_MS === 20 * 60000, 'one restore per command every 20 minutes');
    }
    // A goal set with !goal, running or paused for a conversation, brings back archived lessons that
    // bear on it, with the friend's words that gave it; the same goal again, or resumed, does not.
    {
        const { SelfPrompter } = await import(path.join(repo, 'src/agent/self_prompter.js'));
        const goals = [];
        const sp = new SelfPrompter({ learning: { onNewGoal: (g) => goals.push(g) } });
        sp.loop_active = true; // no goal loop in a test
        const log6 = console.log; console.log = () => {};
        try {
            sp.noteOrigin('Simon', 'get me netherite gear');
            sp.start('Make 3 netherite ingots.');
            sp.start('Make 3 netherite ingots.');
            sp.start();
            sp.setPromptPaused('Build a cottage by the lake.');
            sp.setPromptPaused('Build a cottage by the lake.');
            sp.start();
        } finally { console.log = log6; }
        check(goals.length === 2 && goals[0] === 'Make 3 netherite ingots. get me netherite gear' && goals[1].startsWith('Build a cottage by the lake.'),
            `a new goal, running or paused, brings back archived lessons once, by its words and the friend's (${goals.join(' | ')})`);
    }
    // A command that works right after a lesson came up before it counts for that lesson.
    {
        ({ agent } = makeAgent());
        const WL = new Learning(agent);
        const ROOM = 'Before collectBlocks, make sure the inventory has free slots for what you collect.';
        WL.lessons = [{ text: ROOM, confirmed: 1, when: ['collectBlocks'], created: '2026-12-01T10:00:00Z' }];
        const t = Date.parse('2026-12-01T16:00:00Z');
        const note = WL.checkCommandLessons('!collectBlocks', '!collectBlocks("netherrack", 8)', t);
        WL.noteCommandResult('goToCoordinates', true, 'Command: !goToCoordinates(1,2,3,1)\nArrived', t + 1000);
        check(note && !WL.lessons[0].worked, 'another command\'s result does not count');
        WL.noteCommandResult('collectBlocks', true, 'Command: !collectBlocks("netherrack", 8)\nCollected 8 netherrack.', t + 5000);
        check(WL.lessons[0].worked === 1 && WL.lessons[0].worked_at && lessonWorth(WL.lessons[0]) === 2, `the command worked after the lesson came up: it counts (worth ${lessonWorth(WL.lessons[0])})`);
        WL.noteCommandResult('collectBlocks', true, 'Command: !collectBlocks("netherrack", 8)\nCollected 8 netherrack.', t + 9000);
        check(WL.lessons[0].worked === 1, 'only the result right after the check counts');
        WL.lessons[0].reminded_at = null;
        WL._last_command_hold = 0;
        WL.checkCommandLessons('!collectBlocks', '!collectBlocks("netherrack", 8)', t + 30 * 60000);
        WL.noteCommandResult('collectBlocks', false, 'Command: !collectBlocks("netherrack", 8)\nInventory is full.', t + 30 * 60000 + 5000);
        check(WL.lessons[0].worked === 1, 'a failure after it does not count');
        // A saved skill: only a run of the same skill counts.
        const GATE = 'Before runSkill gateFix, stand outside the pen so the gate closes behind you.';
        WL.lessons.push({ text: GATE, confirmed: 1, when: ['gateFix'], created: '2026-12-01T10:00:00Z' });
        WL._last_command_hold = 0;
        const held = WL.checkCommandLessons('!runSkill', '!runSkill("gateFix")', t + 60 * 60000);
        WL.noteCommandResult('skill penWalk', true, 'Command: !runSkill("penWalk")\nDone.', t + 60 * 60000 + 3000);
        check(held && !WL.lessons[1].worked, 'another skill working does not count for a lesson about this one');
        WL.noteCommandResult('skill gateFix', true, 'Command: !runSkill("gateFix")\nDone.', t + 60 * 60000 + 6000);
        check(WL.lessons[1].worked === 1, 'the same skill working does');
    }
    // Lessons that give the same advice in other words become one (his look-back names them).
    {
        ({ agent } = makeAgent());
        const ML = new Learning(agent);
        const D1 = { text: 'Discard in open space, or the items land at your feet and come straight back.', confirmed: 1, reminded: 2, reminded_at: '2026-12-01T15:00:00Z', created: '2026-12-01T14:36:00Z', when: ['discard'] };
        const D2 = { text: 'Before discarding, move to a spot with open space around you, and check that the inventory count dropped.', confirmed: 2, reminded: 1, reminded_at: '2026-12-01T15:30:00Z', created: '2026-12-01T15:02:00Z', when: ['newAction'] };
        const D3 = { text: 'Dropping items in a tight shaft fails: they get picked back up.', confirmed: 1, used: 1, created: '2026-12-01T14:51:00Z' };
        const OTHER = { text: distinct(7), confirmed: 1, created: '2026-12-01T13:00:00Z' };
        ML.lessons = [OTHER, D1, D2, D3];
        const log5 = console.log; console.log = () => {};
        let one;
        try { one = ML.mergeLessons([D3, D1, D2], 'Discard only where there is open space around you, then check the count dropped: in a tight spot the items come straight back.', Date.parse('2026-12-01T16:00:00Z')); } finally { console.log = log5; }
        check(one === D1 && ML.lessons.length === 2 && ML.lessons[1] === D1 && D1.confirmed === 4 && D1.reminded === 3 && D1.used === 1 && D1.reminded_at === '2026-12-01T15:30:00Z'
            && D1.created === '2026-12-01T14:36:00Z' && D1.when.join() === 'discard,newAction' && D1.text.startsWith('Discard only where there is open space'),
            'three lessons with one piece of advice are one, in the first one\'s place, learned 4 times in all, with their counts and moments');
        check(ML.mergeLessons([OTHER], 'x'.repeat(20)) === null && ML.mergeLessons([OTHER, D1], 'short') === null && ML.mergeLessons([OTHER, D1], 'It is unclear why the first try failed.') === null,
            'one lesson, a text too short, or an answer that is no lesson merges nothing');
    }
    // At most a third of the list is kept for the goal (half was 15 of 30 on the netherite goal).
    {
        const goal = 'upgrade all your diamond gear to netherite with netherite ingots from ancient debris and gold';
        const texts = Array.from({ length: 30 }, (_, i) => `Netherite ingots need ancient debris and gold; lesson number ${tag2(i)} on it.`);
        check(goalLessons(texts, goal).size <= 10, `at most a third of the list bears on the goal (${goalLessons(texts, goal).size})`);
    }
    // An answer that isn't one short lesson with a cause is not kept (live 1 Dec 11:50:05).
    check(notALesson('The cause isn\'t shown in the output, but the second try used a different block.') && notALesson('It is unclear why the first try failed.')
        && notALesson('x'.repeat(250)) && !notALesson('Wheat must be ripe (age 7) before breaking it, or it drops only seeds.') && !notALesson(''),
        'an answer that says the cause isn\'t shown, or is far too long, is no lesson; a short one with a cause is');
} finally {
    console.log = quiet;
}
console.log(bad ? `\n${bad} problem(s)` : '\nAll learning checks passed');
process.exit(bad ? 1 : 0);
