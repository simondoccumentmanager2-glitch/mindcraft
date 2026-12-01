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
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../src/agent/reflection.js', import.meta.url), 'utf8');
    ok((src.match(/a change listed under WHAT CHANGED IN HIS TOOLS replaced/g) || []).length === 2, 'wrong lessons and wrong memory both may name a listed change as their evidence');
    const line = describe({ t: '2026-12-01T13:50:00Z', kind: 'tools_updated', build: 'b', changes: ['gates are opened and left open', 'x'.repeat(200)] });
    ok(line.includes('TOOLS UPDATED') && line.includes('2 changes: gates are opened and left open | ') && line.length < 400, 'the log line names the changes, each cut short: ' + line.slice(0, 160));
    ok(describe({ t: '2026-12-01T13:50:00Z', kind: 'tools_updated', build: 'b' }).includes('may be out of date (see what the log shows since)'), 'an update without notes reads as before');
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

console.log(bad ? `\n${bad} problem(s)` : '\nAll reflection checks passed');
process.exit(bad ? 1 : 0);
