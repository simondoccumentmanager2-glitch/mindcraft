import { Reflection, parseReflection } from '../src/agent/reflection.js';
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
