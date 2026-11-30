import { Reflection, parseReflection, dropFromMemory } from '../src/agent/reflection.js';
const saved = [];
const L = { lessons: [{text:'a lesson one'},{text:'b lesson two'},{text:'c lesson three'}],
  skills: { good: {uses:5, fails:2}, bad: {uses:0, fails:3}, newish: {uses:0, fails:1} },
  forgetLesson(n){ this.lessons.splice(n-1,1); return true; }, addLesson(t){ this.lessons.push({text:t}); return null; },
  _saveSkills(){ saved.push(1); } };
const r = Object.create(Reflection.prototype); r.agent = { learning: L };
const p = parseReflection('blah {"summary":"s","new_lessons":["x lesson new"],"wrong_lessons":[{"num":1},{"num":3},{"num":2}],"skills":[{"name":"good","action":"hide","problem":"p"},{"name":"bad","action":"hide","problem":"q"},{"name":"newish","action":"hide"},{"name":"nope","action":"hide"}],"practice":["a","b","c","d"]} trailing');
const c = r.apply(p);
const ok = (cond, m) => console.log(cond ? 'ok  ' : 'BAD ', m);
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
