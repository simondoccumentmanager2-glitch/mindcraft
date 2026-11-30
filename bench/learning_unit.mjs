// Checks learning fixes without any API: no twin skills for the same job, lessons that see both
// commands, and the "done" self-check on real messages.   node bench/learning_unit.mjs
import { rmSync } from 'fs';
import path from 'path';

// Runs from the repo (skill checks lint with its eslint config); test bots live in bots/_unit_*.
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(repo);
const { Learning } = await import(path.join(repo, 'src/agent/learning.js'));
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
} finally {
    console.log = quiet;
}
console.log(bad ? `\n${bad} problem(s)` : '\nAll learning checks passed');
process.exit(bad ? 1 : 0);
