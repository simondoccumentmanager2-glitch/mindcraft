import { Reflection, parseReflection, dropFromMemory } from '../src/agent/reflection.js';
const saved = [];
const L = { lessons: [{text:'a lesson one'},{text:'b lesson two'},{text:'c lesson three'}],
  skills: { good: {uses:5, fails:2}, bad: {uses:0, fails:3}, newish: {uses:0, fails:1} },
  forgetLesson(n){ this.lessons.splice(n-1,1); return true; }, addLesson(t){ this.lessons.push({text:t}); return null; },
  _saveSkills(){ saved.push(1); } };
const r = Object.create(Reflection.prototype); r.agent = { learning: L };
const p = parseReflection('blah {"summary":"s","new_lessons":["x lesson new"],"wrong_lessons":[{"num":1},{"num":3},{"num":2}],"skills":[{"name":"good","action":"hide","problem":"p"},{"name":"bad","action":"hide","problem":"q"},{"name":"newish","action":"hide"},{"name":"nope","action":"hide"}],"practice":["a","b","c","d"]} trailing');
const c = r.apply(p);
let bad = 0;
const ok = (cond, m) => { console.log(cond ? 'ok  ' : 'BAD ', m); if (!cond) bad++; };
ok(c.forgot.length === 2 && c.forgot.map(f=>f.text).join() === 'c lesson three,b lesson two', 'forgets at most 2, highest number first: ' + c.forgot.map(f=>f.text));
ok(c.hidden.join() === 'bad', 'hides only the skill whose counts are bad: ' + c.hidden);
ok(L.skills.good.problem === 'p' && !L.skills.good.hidden, 'good skill flagged with its problem, not hidden');
ok(p.practice.length === 3, 'practice capped at 3');
ok(parseReflection('no json') === null, 'bad answer gives null');

// Memory notes: wrong facts are cut out word for word. The notes are Yosi's real memory at 12:59 UTC on 30 Nov.
const live = "Backcraft=friend, teases, praised farm, fixes bugs. Peaceful server. No hand digging/tilling. Walk farm edges, don't jump rows. Farm x-646..-638,z-781..-773 tilled y63; water(-642,63,-777). Furnace(-577,64,-747). Cottage x-578..-570,z-748..-742, bed(-575,64,-746). Chests(-571,-572,64,-747). Dock(-575,62,-739). Wheat only, plant y64. Cottage: y68 ring, y67 roof done. Floor y63 needs 27 more planks; logs at ~(-574,72,-759); 23 logs in inventory, crafting planks.";
let saves = 0;
const r2 = Object.create(Reflection.prototype);
r2.agent = { learning: { lessons: [], skills: {}, _saveSkills() {} }, history: { memory: live, save() { saves++; } } };
const p2 = parseReflection(JSON.stringify({ summary: 's', wrong_memory: [
  { text: 'No hand digging/tilling.', evidence: 'he tilled by hand at 12:20 and the player asked for it' },
  { text: 'plant y64', evidence: 'lesson: give the y of the farmland block (63)' },
  { text: 'Cottage: y68 ring, y67 roof done', evidence: 'player: the roof is flat' },
  { text: 'Furnace(-577,64,-747)', evidence: 'the furnace moved' },
  { text: 'not in the notes at all', evidence: 'x' },
  { text: 'Dock(-575,62,-739).', evidence: 'f5' }, { text: 'bed(-575,64,-746)', evidence: 'f6' },
  { text: 'Peaceful server.', evidence: 'over the cap of 6' } ] }));
const c2 = r2.apply(p2);
const mem = r2.agent.history.memory;
ok(c2.unremembered.length === 6 && saves === 1, 'drops at most 6 wrong facts (a phrase not in the notes uses no place) and saves the notes once: ' + c2.unremembered.map(u => u.text).join(' | '));
ok(!mem.includes('No hand digging') && !mem.includes('plant y64') && !mem.includes('y68 ring') && !mem.includes('Furnace(') && !mem.includes('Dock(') && mem.includes('Peaceful server.'), 'the wrong facts are gone, the 7th (over the cap) stays');
ok(mem.includes('Peaceful server. Walk farm edges') && mem.includes('Wheat only. Floor y63 needs 27 more planks') && mem.includes('x-646..-638,z-781..-773'), 'the text around each cut still reads well, and ranges like x-646..-638 are untouched: ' + mem);
ok(dropFromMemory(live, 'plant y65') === null && dropFromMemory(live, 'y6') === null, 'a phrase that is not there word for word, or is too short, changes nothing');
const note2 = r2.noteFor({ summary: 's', practice: [] }, c2);
ok(note2 && note2.includes('removed from your memory notes because they were wrong: "No hand digging/tilling."'), 'Yosi is told what left his memory: ' + note2);
const r3 = Object.create(Reflection.prototype);
r3.agent = { learning: { lessons: [{ text: 'l1' }], skills: {}, skillNames() { return []; } }, history: { memory: 'Peaceful server.' } };
ok(r3.buildPrompt([{ t: '2026-11-30T12:00:00Z', kind: 'player', from: 'simon', text: 'hi' }]).includes('MEMORY NOTES:\nPeaceful server.'), 'the look-back sees the memory notes');
// The notes that came with an update reach the look-back while his older notes are flagged, so a lesson
// or memory note learned from what a command did before (live 1 Dec: "inside the ground" for a gate's
// tile, fixed in 0b04f46) can be retired with the change as its evidence.
{
    const { describe } = await import('../src/agent/reflection.js');
    const changed = 'WHAT CHANGED IN HIS TOOLS at 13:47 UTC on 1 Dec (notes that came with the update; ...):\n1. A gate or door tile is a place to stand.';
    r3.agent.updates = { changesText: () => changed };
    const withNotes = r3.buildPrompt([{ t: '2026-12-01T14:00:00Z', kind: 'player', from: 'simon', text: 'hi' }]);
    ok(withNotes.startsWith(changed + '\n\nCURRENT LESSONS:'), 'the look-back sees what changed in his tools first, while it is flagged');
    r3.agent.updates = { changesText: () => '' };
    ok(r3.buildPrompt([{ t: '2026-12-01T14:00:00Z', kind: 'player', from: 'simon', text: 'hi' }]).startsWith('CURRENT LESSONS:'), 'with no notes (or after the window), the prompt is as before');
    r3.agent.updates = { changesText: () => { throw new Error('bad file'); } };
    ok(r3.buildPrompt([{ t: '2026-12-01T14:00:00Z', kind: 'player', from: 'simon', text: 'hi' }]).startsWith('CURRENT LESSONS:'), 'a broken notes file never stops a look-back');
    delete r3.agent.updates;
    // On a full list the look-back sees which lessons its new ones would push out (live 1 Dec at 15:21:27
    // "If a search repeats the same failure, make only one change..." went, though it had come up 4 times).
    {
        const { Learning } = await import('../src/agent/learning.js');
        const FL = Object.create(Learning.prototype);
        FL.agent = {};
        FL.lessons = Array.from({ length: 30 }, (_, i) => ({ text: `lesson ${i + 1}`, confirmed: 1, reminded: i < 25 ? 3 : 0, reminded_at: new Date().toISOString(),
            created: new Date(Date.now() - (40 - i) * 3600000).toISOString() }));
        const r5 = Object.create(Reflection.prototype);
        r5.agent = { learning: Object.assign(FL, { skillNames() { return []; }, skills: {} }), history: { memory: '' } };
        const full = r5.buildPrompt([{ t: '2026-12-01T15:20:00Z', kind: 'player', from: 'simon', text: 'hi' }]);
        ok(full.startsWith('CURRENT LESSONS (30; he keeps at most 30, so each new lesson pushes out one marked "next to go", the first to go first):')
            && full.includes('26. [no moments set; next to go] lesson 26') && full.includes('30. [no moments set; next to go, 5th] lesson 30') && full.includes('25. [no moments set; came up 3x] lesson 25'),
            'on a full list the look-back sees the lessons that would go next, the first to go first');
        FL.lessons = FL.lessons.slice(0, 20);
        ok(r5.buildPrompt([{ t: '2026-12-01T15:20:00Z', kind: 'player', from: 'simon', text: 'hi' }]).startsWith('CURRENT LESSONS:\n1. '), 'with room for five more, nothing is marked');
        const { readFileSync: rf } = await import('fs');
        ok(rf(new URL('../src/agent/reflection.js', import.meta.url), 'utf8').includes('add a lesson only where it matters more than the one it would push out'), 'the look-back is told to weigh a new lesson against the one it pushes out');
    }
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok((src.match(/a change listed under WHAT CHANGED IN HIS TOOLS replaced/g) || []).length === 2, 'wrong lessons and wrong memory both may name a listed change as their evidence');
    const line = describe({ t: '2026-12-01T13:50:00Z', kind: 'tools_updated', build: 'b', changes: ['gates are opened and left open', 'x'.repeat(200)] });
    ok(line.includes('TOOLS UPDATED') && line.includes('2 changes: gates are opened and left open | ') && line.length < 400, 'the log line names the changes, each cut short: ' + line.slice(0, 160));
    ok(describe({ t: '2026-12-01T13:50:00Z', kind: 'tools_updated', build: 'b' }).includes('may be out of date (see what the log shows since)'), 'an update without notes reads as before');
}

// Live on 1 Dec at 14:03:43 the look-back dropped "Done+protected: garden, well, lamp posts, plank
// walkway, barn (door placed)" from his memory because "the final door was only confirmed by code
// output". The !newAction that hung the door ended with "GOAL CHECK PASS: oak_door fills barn doorway"
// (14:02:10), but its result was kept and shown from the start only, which was the code.
{
    const { describe, onlyMissingProof } = await import('../src/agent/reflection.js');
    const { clipKeepingChecks, clip } = await import('../src/agent/experience.js');
    const code = "Agent wrote this code: ```// Plan: walk onto the plank step (-566,64,-750) so I stand at y65, then place the door\n"
        + "// on top of the barn floor block (-566,64,-751) so it lands in the gap at (-566,65,-751).\nawait skills.equip(bot, 'oak_door');\n"
        + "await skills.goToCoordinates(bot, -566, 65, -750, 0);\n\nconst pos = bot.entity.position;\n".repeat(8)
        + "skills.check(bot, 'oak_door fills barn doorway at x-566 z-751 y65..66',\n    !!lower && !!upper && lower.name === 'oak_door' && upper.name === 'oak_door');```\n";
    const live = code + 'Code Output:\nAction output:\nEquipped oak_door.\nFound a way on foot (no digging or building).\nYou have reached -566, 65, -750.\nlower=oak_door upper=oak_door\nCode finished.\n'
        + '\nRESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.'
        + '\nWORLD CHANGES within 6 blocks of you during this action (from the server): new 2 oak_door at (-566,65,-751) (-566,66,-751).'
        + '\nINVENTORY CHANGES during this action: -1 oak_door.'
        + '\nGOAL CHECK PASS: oak_door fills barn doorway at x-566 z-751 y65..66 (lower=oak_door, upper=oak_door)'
        + '\nIf a goal check passed and you could need this again, save it with !saveSkill.';
    ok(live.length > 1500 && !clip(live, 1500).includes('GOAL CHECK PASS'), `the live result (${live.length} chars) lost its goal check when it was clipped`);
    const kept = clipKeepingChecks(live, 1500);
    ok(kept.length <= 1500 + 40 && kept.includes('GOAL CHECK PASS: oak_door fills barn doorway') && kept.includes('RESULT CHECK (read from the world') && kept.includes('new 2 oak_door at') && kept.startsWith('Agent wrote this code'),
        'a long result keeps its start and the lines that read the world');
    ok(clipKeepingChecks('short', 1500) === 'short' && clipKeepingChecks('x'.repeat(2000), 1500) === clip('x'.repeat(2000), 1500), 'a short result, or one without checks, is as before');
    const line = describe({ t: '2026-12-01T14:02:10Z', kind: 'command', command: '!newAction("place the barn door")', ok: true, ms: 1500, output: kept });
    ok(line.includes('GOAL CHECK PASS: oak_door fills barn doorway') && line.length < 900, 'the look-back sees the goal check of a long result: ' + line.length + ' chars');
    ok(describe({ t: '2026-12-01T14:02:10Z', kind: 'command', command: '!stats', ok: true, ms: 10, output: 'x'.repeat(390) }).endsWith('x'.repeat(390)), 'a result of up to 400 characters is shown whole, as before');
    ok(describe({ t: '2026-12-01T14:02:10Z', kind: 'code', attempt: 1, task: 'place the door', result: 'goal_passed', code: 'x', output: 'lower=oak_door' }).includes('goal_passed (its GOAL CHECK read the blocks in the world and passed)'),
        "a code attempt whose goal check passed reads as a check of the world, not as the code's own word");
    // Live on 1 Dec the iron pickups at 14:33:07 and 14:34:39 failed on a full inventory, 40 minutes
    // after it filled: the cause is named on the command's line.
    const fullOut = 'Mined 1 iron_ore at (-540,40,-760).\nRESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\nYour inventory is full (0 free slots): new items cannot be picked up.\nNo goal check ran, so only these actions are confirmed, not the whole job.';
    const fullLine = describe({ t: '2026-12-01T14:33:07Z', kind: 'command', command: '!collectBlocks("iron_ore", 1)', ok: false, ms: 9000, output: fullOut });
    ok(fullLine.startsWith('14:33:07 COMMAND !collectBlocks("iron_ore", 1) -> FAILED (HIS INVENTORY WAS FULL: what he picked up was lost or left on the ground) (9s)'),
        'a result that says the inventory was full names it as the cause: ' + fullLine.slice(0, 140));
    ok(!describe({ t: '2026-12-01T14:33:07Z', kind: 'command', command: '!stats', ok: true, ms: 1, output: 'fine' }).includes('INVENTORY WAS FULL'), '...and only then');
    const longFull = 'x'.repeat(1400) + '\nRESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\n' + '- detail line\n'.repeat(40) + 'Your inventory is full (0 free slots): new items cannot be picked up.';
    ok(clipKeepingChecks(longFull, 1500).includes('Your inventory is full (0 free slots)'), 'a long result keeps the full-inventory line');
    ok(onlyMissingProof('the final door was only confirmed by code output') && onlyMissingProof('not verified by any scan') && onlyMissingProof('no evidence it was finished'),
        'evidence that only says a note was not proven is no evidence');
    ok(!onlyMissingProof('the scan at 14:02 shows the door spot empty') && !onlyMissingProof('player said the roof is flat') && !onlyMissingProof('not confirmed, and the goal check FAIL says the door is missing')
        && !onlyMissingProof('he scooped the pond into the well at 13:57:47') && !onlyMissingProof(''),
        'evidence that shows the note wrong still counts');
    let saves2 = 0;
    const r5 = Object.create(Reflection.prototype);
    const mem5 = 'Garden fenced, protected, done. Done+protected: garden, well, lamp posts, plank walkway, barn (door placed). Wheat only.';
    r5.agent = { learning: { lessons: [], skills: {}, _saveSkills() {} }, history: { memory: mem5, save() { saves2++; } } };
    const logs = []; const log0 = console.log; console.log = (m) => logs.push(String(m));
    let c5;
    try {
        c5 = r5.apply(parseReflection(JSON.stringify({ summary: 's', wrong_memory: [
            { text: 'Done+protected: garden, well, lamp posts, plank walkway, barn (door placed).', evidence: 'the final door was only confirmed by code output' },
            { text: 'Wheat only.', evidence: 'player said at 14:00 to plant carrots too' }] })));
    } finally { console.log = log0; }
    ok(r5.agent.history.memory.includes('barn (door placed)') && !r5.agent.history.memory.includes('Wheat only') && c5.unremembered.length === 1 && saves2 === 1,
        'a note whose evidence only says it was not proven stays; one a line shows wrong goes: ' + r5.agent.history.memory);
    ok(logs.some(m => m.includes("kept in his memory, since the evidence only says it wasn't proven")), 'the log says why it stayed');
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok(src.includes('Missing proof is not evidence') && src.includes('a CODE attempt whose goal check passed, read the blocks in the world'), 'the look-back is told missing proof is not evidence');
}

// A long play day keeps its look-backs: 8 a day covered only 4 hours of play (live on 30 Nov the
// 8th ran at 17:04, and the 3.5 hours after it had none). 16 cover 8 hours at the 30-minute gap.
const r4 = Object.create(Reflection.prototype);
Object.assign(r4, { running: false, last_activity: Date.now(), agent: { actions: {} },
  state: { runs: [{ t: new Date(Date.now() - 40 * 60 * 1000).toISOString() }] },
  newLines: () => new Array(30).fill({ kind: 'said' }), reflect: async () => 'ran' });
r4.runsToday = () => 8;
ok(await r4.maybeReflect() === 'ran', 'the 9th look-back of a day runs');
r4.runsToday = () => 16;
ok(await r4.maybeReflect() === null, 'the 17th does not');

{
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok(src.includes('finally went right, or a player praised how it went, the method that made it work'), 'the look-back learns the method behind what finally worked or was praised, not only from failures');
}

// Each new lesson is replayed on the log lines it came from before it is kept. The lines are the
// live ones of 1 Dec 12:20, and the lesson is the one the look-back learned from them at 12:22:44.
{
    const { describe, fromTimes, sourceLines, checkPrompt, parseChecks, CHECK_SYSTEM } = await import('../src/agent/reflection.js');
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    const T = s => `2026-12-01T${s}.000Z`;
    const log = [
        { t: T('12:19:52'), kind: 'player', from: 'Backcraft_', text: 'the sheep are the problem. they keep blocking the gate. if you kill them wrongly, you might end up killing the cow' },
        { t: T('12:20:07'), kind: 'player', from: 'Backcraft_', text: 'you need to go deeper into the pen' },
        { t: T('12:20:15'), kind: 'command', command: '!goToCoordinates(-631, 64, -737, 1)', ok: true, ms: 2000, output: 'You have reached -631, 64, -737.' },
        { t: T('12:20:25'), kind: 'player', from: 'Backcraft_', text: 'now un-equip the wheat, and close the gate' },
        { t: T('12:20:27'), kind: 'said', text: "Cow's in, nice. Unequipping the wheat now, then I'll close the gate." },
        { t: T('12:20:41'), kind: 'command', command: '!runSkill("fixFenceGateOrientation", "gateX=-631 gateY=64 gateZ=-733")', ok: false, ms: 5000,
          output: 'place failed: Server refused to place oak_fence_gate at (-631, 64, -733): the block is still air\nGate before: oak_fence_gate {"open":true,"facing":"north"}; after: air {}; ok=false\nGOAL CHECK FAIL: gate at -631,64,-733 faces north/south and closed ({})' },
        { t: T('12:20:46'), kind: 'command', command: '!placeHere("oak_fence_gate")', ok: true, ms: 1500, output: 'Placed oak_fence_gate at (-631, 64, -732).' },
        { t: T('12:20:47'), kind: 'player', from: 'Backcraft_', text: "you're breaking the gate. jesus you idiot" },
        { t: T('12:20:50'), kind: 'player', from: 'Backcraft_', text: 'the cow escaped' },
        { t: T('12:21:10'), kind: 'command', command: '!fillBox("oak_fence_gate", -631, 64, -733, -631, 64, -733)', ok: true, ms: 1600, output: 'WORLD CHANGES: new 1 oak_fence_gate at (-631,64,-733).' },
        { t: T('12:21:45'), kind: 'memory_dropped', facts: ['Use fillBox on exact spot to place gate.', '"you dont have to feed it".'] },
    ];
    const backwards = "Before closing or fixing a pen gate while an animal is inside, check the gap block itself. Never put a block next to the gap, and don't break the gate unless the cow is already inside.";

    ok(src.includes('"from":["12:20:41","12:20:50"]') && src.includes('replay it yourself first and check each "not", "unless" and "only" in it'), 'the look-back gives each lesson the times it came from and replays it first');
    ok(CHECK_SYSTEM.includes('"backwards": following it there would have led to the same failure') && CHECK_SYSTEM.includes('"replay"'), 'the check replays the lines and names a backwards lesson');
    ok(JSON.stringify(fromTimes(['12:20:41', 'at 12:20:50 UTC', 'nonsense'])) === '["12:20:41","12:20:50"]' && JSON.stringify(fromTimes('9:05, 12:20:41')) === '["09:05","12:20:41"]'
        && fromTimes(undefined) === null && fromTimes([]) === null, 'times are read from a list or a string, and none is null');
    const p0 = parseReflection(JSON.stringify({ summary: 's', new_lessons: [{ text: backwards, when: ['runSkill'], from: ['12:20:41', '12:20:50'] }, { text: 'no times given here', when: [] }, 'a plain string lesson'] }));
    ok(JSON.stringify(p0.new_lessons.map(l => l.from)) === '[["12:20:41","12:20:50"],null,null]', 'parseReflection keeps the times of each lesson');

    const lines = sourceLines(log, ['12:20:41', '12:20:50']);
    ok(lines.includes('12:20:25 PLAYER Backcraft_: now un-equip the wheat') && lines.includes('12:20:41 COMMAND !runSkill') && lines.includes('12:20:50 PLAYER Backcraft_: the cow escaped')
        && !lines.includes('12:19:52'), 'the check sees the cited lines with a few around them');
    const apart = sourceLines(log, ['12:19:52', '12:21:45']);
    ok(apart.includes('12:20:27 BOT SAID') && apart.includes('\n…\n12:20:50 PLAYER') && !apart.includes('12:20:41'), 'lines far apart are shown with a gap marked between them');
    ok(sourceLines(log, ['13:00:00']) === '' && sourceLines(log, null) === null, 'times that are not in the log give nothing, no times give null');
    ok(sourceLines(log, ['12:20']).includes('12:20:07') && sourceLines(log, ['12:20']).includes('12:20:50'), 'a time without seconds matches the whole minute');
    ok(describe(log.at(-1)) === '12:21:45 MEMORY DROPPED (left his memory notes to keep them short): "Use fillBox on exact spot to place gate." ""you dont have to feed it"."', 'the look-back sees the facts the memory dropped');

    const long = 'x'.repeat(205);
    const q = checkPrompt([{ lesson: { text: backwards, when: ['runSkill fixFenceGateOrientation'] }, src: lines }, { lesson: { text: long, when: [] }, src: 'L' }]);
    ok(q.startsWith('LESSON 1 (comes up before: runSkill fixFenceGateOrientation): Before closing') && q.includes('LINES IT WAS LEARNED FROM:\n') && q.includes('LESSON 2 TOO LONG (205 characters)'), 'the check is asked about each lesson with its lines');
    const pc = parseChecks('```json\n{"checks":[{"num":1,"replay":"r","verdict":"backwards","fixed":" Never  break a gate "},{"num":2,"verdict":"maybe"},{"verdict":"keep"}]}\n```');
    ok(pc.length === 1 && pc[0].fixed === 'Never break a gate' && pc[0].why === 'r' && parseChecks('no json') === null, 'checks are read, and unknown verdicts or numbers left out');

    // checkLessons: one request for all the lessons that have lines, in their order.
    const fixedText = 'Never break or remove a pen gate while an animal is inside: the gap lets it out. To close an open gate, use it, don\'t replace it.';
    let asked = [];
    const answer = (checks) => ({ sendRequest: async (turns, system) => { asked.push({ system, user: turns[0].content }); return JSON.stringify({ checks }); } });
    const R5 = Object.create(Reflection.prototype);
    R5.agent = {};
    const lessons = [
        { text: backwards, when: ['runSkill'], from: ['12:20:41', '12:20:50'] },
        { text: 'Place a gate at the exact gap coordinates with fillBox, not placeHere, which can land one block off.', when: ['placeHere'], from: ['12:20:46', '12:21:10'] },
        { text: 'Kill the sheep that block a gate so the cow can get in.', when: [], from: ['12:19:52'] },
        { text: 'A lesson that gives no times at all.', when: [], from: null },
        { text: 'A lesson that cites a time nobody saw.', when: [], from: ['03:00:00'] },
        { text: 'L'.repeat(230) + '.', when: [], from: ['12:21:10'] },
    ];
    let res = await R5.checkLessons(answer([
        { num: 1, replay: 'At 12:20:41 the cow was inside, so the lesson allows breaking the gate; the cow escaped at 12:20:50.', verdict: 'backwards', fixed: fixedText },
        { num: 2, replay: 'fillBox put the gate in the gap at 12:21:10', verdict: 'keep', fixed: '' },
        { num: 3, replay: 'nothing killed sheep here; a friend warned about it', verdict: 'unsupported', fixed: '' },
        { num: 4, replay: 'r', verdict: 'keep', fixed: 'A shorter lesson that fits in under 180 characters.' },
    ]), lessons, log);
    ok(asked.length === 1 && asked[0].system === CHECK_SYSTEM && asked[0].user.includes('LESSON 4 TOO LONG (231 characters)') && !asked[0].user.includes('gives no times'), 'one request, only for the lessons with lines in the log');
    ok(JSON.stringify(res.lessons.map(l => l.text)) === JSON.stringify([fixedText, lessons[1].text, 'A lesson that gives no times at all.', 'A shorter lesson that fits in under 180 characters.']),
        'the backwards lesson is turned the right way round, the supported one kept, the unsupported and unseen ones left out, the unchecked kept, the long one shortened, in order');
    ok(res.lessons[0].when.join() === 'runSkill' && res.report.turned[0].text === backwards && res.report.turned[0].why.startsWith('At 12:20:41 the cow was inside'), 'a turned lesson keeps its moments, and the report says why');
    ok(res.report.left_out.length === 2 && res.report.left_out[1].why.startsWith('none of the times it gives (03:00:00)') && res.report.unchecked[0].why === 'no log lines given' && res.report.kept.length === 1 && res.report.shortened.length === 1 && res.report.asked === 4,
        'the report counts what happened to each');
    asked = [];
    res = await R5.checkLessons(answer([{ num: 1, replay: 'same failure', verdict: 'backwards', fixed: '' }]), lessons.slice(0, 1), log);
    ok(res.lessons.length === 0 && res.report.left_out[0].why.startsWith('backwards, and the check gave no fix'), 'a backwards lesson with no fix is left out');
    res = await R5.checkLessons({ sendRequest: async () => { throw new Error('overloaded'); } }, lessons.slice(0, 2), log);
    ok(res.lessons.length === 2 && res.report.unchecked.every(u => u.why === 'the check failed'), 'when the check fails, the lessons are kept as they were');
    res = await R5.checkLessons({ sendRequest: async () => 'My brain disconnected, try again.' }, lessons.slice(0, 1), log);
    ok(res.lessons.length === 1 && res.lessons[0].text === backwards, 'an answer that is not a check keeps them too');
    asked = [];
    res = await R5.checkLessons(answer([]), [lessons[3]], log);
    ok(asked.length === 0 && res.lessons.length === 1, 'no lesson with lines: no request');

    // The whole look-back: the backwards lesson of 12:22:44 is learned the right way round.
    const added = [], logs = [];
    const R6 = Object.create(Reflection.prototype);
    Object.assign(R6, { running: false, state: { last_t: null, runs: [], practice: [], corrections: [] }, _save() {}, newLines: () => log });
    const reflection = JSON.stringify({ summary: 'The cow got out when the gate was broken.', new_lessons: [{ text: backwards, when: ['runSkill'], from: ['12:20:41', '12:20:50'] }] });
    let n = 0;
    R6.agent = {
        learning: { lessons: [], skills: {}, skillNames: () => [], addLesson(t, w) { added.push({ t, w }); this.lessons.push({ text: t, when: w }); return null; }, _saveSkills() {} },
        history: { memory: 'Pen: oak fence box.', add() {} },
        prompter: { code_model: { sendRequest: async (turns, system) => (++n === 1 ? reflection
            : JSON.stringify({ checks: [{ num: 1, replay: 'the cow was inside at 12:20:25, so the lesson lets the bot break the gate, and the cow escaped at 12:20:50', verdict: 'backwards', fixed: fixedText }] })) } },
    };
    const quiet = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    let out;
    try { out = await R6.reflect('test'); } finally { console.log = quiet; }
    ok(n === 2 && added.length === 1 && added[0].t === fixedText && out.added[0] === fixedText, `the look-back keeps the lesson turned the right way round (${added[0]?.t})`);
    ok(logs.some(l => l.startsWith('[reflection] replayed 1 new lesson(s) on the lines they came from: 0 kept, 1 turned the right way, 0 left out.'))
        && logs.some(l => l.startsWith(`[reflection] lesson turned the right way: "${backwards}" -> "${fixedText}"`)), 'and the log says so');
    ok(R6.state.runs[0].checked?.turned?.length === 1, 'the run record keeps what the check did');
}

// What his reflexes did is in his log, and the look-back and the replay see it: live on 1 Dec the
// self_preservation mode pulled him up for air at 14:33:03 (5 of 20) out of the shaft he had dug
// beside water, the replay of "don't open a shaft next to a water pocket" found "no shaft being dug
// and no flood" and left it out, and "Have diamond pickaxe." went for evidence that he crafted one.
{
    const { describe, sourceLines, showsComingTrue } = await import('../src/agent/reflection.js');
    const { modeRecord } = await import('../src/agent/modes.js');
    const air = 'Action output:\nCame up for air (air was 5 of 20).\nGot out of the water onto dry ground at (-546, 63, -778), 3 blocks from (-548, 61, -778).\n\n'
        + 'RESULT CHECK (read from the world, not from the messages above): 1 action: 1 confirmed.\nYour inventory is full (0 free slots): new items cannot be picked up.\n'
        + 'No goal check ran, so only these actions are confirmed, not the whole job.';
    const rec = modeRecord('self_preservation', 'action:newAction', { message: air, interrupted: false }, 3200);
    ok(rec && rec.mode === 'self_preservation' && rec.stopped === 'action:newAction' && rec.ok === true && rec.output.startsWith('Came up for air (air was 5 of 20).'),
        'a mode that did something is recorded, with what it stopped and what it did: ' + JSON.stringify(rec).slice(0, 120));
    ok(modeRecord('item_collecting', '', { message: '', interrupted: false }, 10) === null, 'a mode that did nothing and stopped nothing leaves no line');
    const stuck = modeRecord('unstuck', 'action:getOut', { message: 'Could not get out of the water (took too long). You are at (-550, 61, -776), head above the water.\nRESULT CHECK (read from the world, not from the messages above): 1 action: 0 confirmed, 1 FAILED.', interrupted: false }, 30000);
    ok(stuck.ok === false, 'a mode that failed reads as failed');
    const cut = modeRecord('unstuck', '', { message: 'Progress before the stop:\nRESULT CHECK ...', interrupted: true, stopped_by: 'mode:self_preservation' }, 20000);
    ok(cut.interrupted && cut.stopped_by === 'mode:self_preservation', 'a mode stopped by another says which');
    const t = '2026-12-01T14:33:03.000Z';
    const modeLine = describe({ t, kind: 'mode', ...rec });
    ok(modeLine.startsWith('14:33:03 MODE self_preservation (a reflex, not a command he chose; it stopped !newAction) -> ok (3s)') && modeLine.includes('Came up for air (air was 5 of 20).'),
        'the look-back reads it as a reflex, with what it stopped: ' + modeLine.slice(0, 110));
    ok(describe({ t, kind: 'mode', ...cut }).includes('-> interrupted by the self_preservation mode'), 'and which mode stopped a mode');
    const dig = describe({ t: '2026-12-01T14:33:01.000Z', kind: 'command', label: 'newAction', command: 'Dig down to the iron at y 62 beside the water', ok: false, interrupted: true, stopped_by: 'mode:self_preservation', ms: 10000, output: '' });
    ok(dig.startsWith('14:33:01 COMMAND Dig down to the iron at y 62 beside the water -> interrupted by the self_preservation mode (10s)'), 'a command a mode stopped names the mode: ' + dig.slice(0, 120));
    ok(describe({ t, kind: 'command', command: '!goToCoordinates(1, 2, 3)', ok: false, interrupted: true, stopped_by: 'action:collectBlocks', ms: 1, output: '' }).includes('-> interrupted by !collectBlocks'), 'or the command that took over');
    ok(describe({ t, kind: 'command', command: '!stop', ok: false, interrupted: true, ms: 1, output: '' }).includes('-> interrupted ('), 'and nothing when nobody is named');
    // 14:34:39: the closing lines took the place of the WORLD CHANGES line, the shaft he dug.
    const out = 'Gave up on the iron_ore at (-549,56,-777): getting it and its drop took over 60 s.\nCollected 0 iron_ore.\nInto your inventory: 2 dirt, 54 leaf_litter.\n\n'
        + 'RESULT CHECK (read from the world, not from the messages above): 1 action: 0 confirmed, 1 FAILED.\n- collect 1 iron_ore: Gave up on the iron_ore: getting it and its drop took over 60 s.\n'
        + 'WORLD CHANGES within 6 blocks of you during this action (from the server): gone 4 stone at (-551,61,-776) (-550,61,-777) (-550,61,-776) (-550,62,-776); gone 2 dirt at (-550,62,-777) (-550,63,-776).\n'
        + 'INVENTORY CHANGES during this action: +2 dirt, +54 leaf_litter; tools worn: diamond_pickaxe used 4 times (1556 uses left). You now hold diamond_pickaxe in your hand (you held torch when this action began).\n'
        + 'Your inventory is full (0 free slots): new items cannot be picked up.\nThe job is NOT fully done. Do not say it is; fix or report what failed.';
    const collect = { t: '2026-12-01T14:34:39.000Z', kind: 'command', command: '!collectBlocks("iron_ore", 1)', ok: false, ms: 70000, output: out };
    const line = describe(collect);
    ok(line.includes('WORLD CHANGES within 6 blocks of you during this action (from the server): gone 4 stone') && line.includes('(HIS INVENTORY WAS FULL') && line.includes('1 action: 0 confirmed, 1 FAILED'),
        'a long result shows what changed in the world, since its line already says FAILED and the full inventory');
    const said = { t: '2026-12-01T14:32:50.000Z', kind: 'said', text: 'The iron is at y 62 right beside the water, so I will dig straight down to it.' };
    const air2 = { t: '2026-12-01T14:36:45.000Z', kind: 'mode', ...modeRecord('self_preservation', 'action:goToCoordinates', { message: 'Came up for air (air was 0 of 20).\nCould not get out of the water (took too long). You are at (-550, 61, -777), head under water, air 20 of 20.' }, 20000) };
    const src = sourceLines([said, { t, kind: 'mode', ...rec }, collect, air2], ['14:32:50', '14:33:03', '14:36:45']);
    ok(src.includes('Came up for air (air was 5 of 20)') && src.includes('Came up for air (air was 0 of 20)') && src.includes('gone 4 stone'),
        'the replay of a lesson sees the reflexes and the world lines of its moments');
    const long = { t: '2026-12-01T14:40:00.000Z', kind: 'command', command: '!newAction("' + 'build the wall '.repeat(13) + '")', ok: false, ms: 1000,
        output: 'y'.repeat(380) + '\nRESULT CHECK (read from the world, not from the messages above): 3 actions: 1 confirmed, 2 FAILED.\nWORLD CHANGES within 6 blocks of you during this action (from the server): new 1 cobblestone at (1,2,3).' };
    ok(sourceLines([long], ['14:40:00']).includes('WORLD CHANGES within 6 blocks'), 'a long line keeps its world lines in the replay');
    // The pickaxe: crafted at 14:31:30, and the notes written after.
    ok(showsComingTrue('Have diamond pickaxe.', 'At 14:31:06 the bot said it had no pickaxe, held a diamond_axe, and crafted a new diamond_pickaxe at 14:31:30.'),
        'evidence that shows a note coming true backs it up');
    ok(showsComingTrue('Barn built (door placed)', 'built the barn and placed the door at 14:02'), 'a build too');
    ok(!showsComingTrue('Have diamond pickaxe.', 'crafted a diamond_pickaxe at 13:00 but it broke at 14:00') && !showsComingTrue('Have diamond pickaxe.', 'At 14:31 the inventory shows no diamond_pickaxe.')
        && !showsComingTrue('Have diamond pickaxe.', 'crafted a diamond_pickaxe at 13:00, then gave it to Backcraft_ at 13:05') && !showsComingTrue('Have diamond pickaxe.', ''),
        'not when it was undone after, or never came true');
    ok(!showsComingTrue('Iron ore seen at (-549,62,-777) (dirt pit beside water, grass above)', 'At 14:33:29 collectBlocks located the iron_ore at (-549,56,-777), not y=62.'),
        'a long note about a place is judged as before');
    let saves3 = 0;
    const r7 = Object.create(Reflection.prototype);
    r7.agent = { learning: { lessons: [], skills: {}, _saveSkills() {} }, history: { memory: 'Have diamond pickaxe. Iron ore seen at (-549,62,-777).', save() { saves3++; } } };
    const logs7 = []; const log7 = console.log; console.log = (m) => logs7.push(String(m));
    let c7;
    try {
        c7 = r7.apply(parseReflection(JSON.stringify({ summary: 's', wrong_memory: [
            { text: 'Have diamond pickaxe.', evidence: 'At 14:31:06 the bot said it had no pickaxe, held a diamond_axe, and crafted a new diamond_pickaxe at 14:31:30.' },
            { text: 'Iron ore seen at (-549,62,-777).', evidence: 'At 14:33:29 collectBlocks located the iron_ore at (-549,56,-777), not y=62.' }] })));
    } finally { console.log = log7; }
    ok(r7.agent.history.memory === 'Have diamond pickaxe.' && c7.unremembered.length === 1 && saves3 === 1, 'the pickaxe stays in his memory, the wrong ore spot goes: ' + r7.agent.history.memory);
    ok(logs7.some(m => m.includes('kept in his memory, since the evidence shows it coming true: "Have diamond pickaxe."')), 'the log says why it stayed');
    const { readFileSync } = await import('fs');
    const text = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok(text.includes('A MODE line is a reflex that ran on its own, not a command the bot chose') && text.includes('so learn from what the bot was doing that led to it'),
        'the look-back is told what a MODE line is');
    ok(text.includes('A note says how things are now, so judge it by the newest lines about it'), 'and to judge a note by the newest lines about it');
    // Reflex lines alone don't call a look-back.
    const r8 = Object.create(Reflection.prototype);
    Object.assign(r8, { running: false, last_activity: Date.now(), agent: { actions: {} }, state: { runs: [] }, reflect: async () => 'ran' });
    r8.runsToday = () => 0;
    r8.newLines = () => [...new Array(20).fill({ kind: 'mode' }), ...new Array(24).fill({ kind: 'said' })];
    ok(await r8.maybeReflect() === null, 'reflex lines do not count toward a look-back');
    r8.newLines = () => [...new Array(20).fill({ kind: 'mode' }), ...new Array(25).fill({ kind: 'said' })];
    ok(await r8.maybeReflect() === 'ran', 'the other lines do, as before');
    const modes = readFileSync(new URL('../src/agent/modes.js', import.meta.url), 'utf8');
    ok(modes.includes("if (line) agent.experience?.record?.('mode', line);"), 'each mode action goes in his log');
    const acts = readFileSync(new URL('../src/agent/commands/actions.js', import.meta.url), 'utf8');
    ok((acts.match(/stopped_by: (?:code_return|ret)\.interrupted \? (?:code_return|ret)\.stopped_by \|\| null : null,/g) || []).length === 2
        && acts.includes('output: clipKeepingChecks((ret.interrupted && !result ? ret.message : result) || \'\', 1500),'),
        'commands record who stopped them, and a stopped !newAction what it got done');
    const coder = readFileSync(new URL('../src/agent/coder.js', import.meta.url), 'utf8');
    ok((coder.match(/output: clipKeepingChecks\(code_output, 1500\) \}\);/g) || []).length === 2, "a code attempt's record keeps its check lines");
}

// Same advice in other words: the look-back names the lessons, and they become one. The numbers are
// the ones the model saw, even when a wrong lesson before them goes in the same answer.
{
    const merges = [];
    const ML = { lessons: [{ text: 'a discard in open space or it comes back' }, { text: 'b wrong lesson' }, { text: 'c drop items where there is room' }, { text: 'd other lesson' }, { text: 'e toss items in the open' }],
        skills: {},
        forgetLesson(n) { this.lessons.splice(n - 1, 1); return true; },
        addLesson(t) { this.lessons.push({ text: t }); return null; },
        mergeLessons(ls, text) { merges.push(ls.map(l => l.text)); this.lessons = this.lessons.filter(l => l === ls[0] || !ls.includes(l)); ls[0].text = text; return ls[0]; },
        _saveSkills() {} };
    const rm = Object.create(Reflection.prototype); rm.agent = { learning: ML };
    const pm = parseReflection(JSON.stringify({ summary: 's', wrong_lessons: [{ num: 2, evidence: 'it failed' }],
        merge: [{ nums: [1, 3, 5], text: 'Discard only where there is open space, or the items come straight back.' }, { nums: [4], text: 'one alone' }, { nums: [2, 4], text: 'the wrong one with another' }, 'junk'] }));
    ok(pm.merge.length === 2, 'parseReflection keeps the groups of two or more numbers with a text: ' + pm.merge.length);
    const cm = rm.apply(pm);
    ok(merges.length === 1 && merges[0].join() === 'a discard in open space or it comes back,c drop items where there is room,e toss items in the open' && cm.merged.length === 1 && cm.merged[0].from === 3,
        'the lessons the model numbered become one, and a group left with one lesson is skipped: ' + JSON.stringify(merges));
    ok(cm.forgot.length === 1 && cm.forgot[0].text === 'b wrong lesson' && ML.lessons.map(l => l.text).join('|') === 'Discard only where there is open space, or the items come straight back.|d other lesson',
        'the wrong lesson goes, found by the number the model saw: ' + ML.lessons.map(l => l.text).join('|'));
    ok(rm.noteFor(pm, cm).includes('lessons that said the same thing, now one each: Discard only where there is open space'), 'his note says which lessons became one');
    const { readFileSync } = await import('fs');
    const text = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok(text.includes('- merge: current lessons that give the same advice in other words') && text.includes('"merge":[{"nums":[2,5],"text":"..."}]'), 'the look-back is asked for merges');
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll reflection checks passed');
process.exit(bad ? 1 : 0);
