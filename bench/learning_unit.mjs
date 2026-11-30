// Checks two learning fixes without any API: no twin skills for the same job, and lessons that
// see both commands.   node bench/learning_unit.mjs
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
} finally {
    console.log = quiet;
}
console.log(bad ? `\n${bad} problem(s)` : '\nAll learning checks passed');
process.exit(bad ? 1 : 0);
