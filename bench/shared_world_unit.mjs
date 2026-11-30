// Checks the runner's shared-world mode (courses built in the main world) with no server.
//   node bench/shared_world_unit.mjs
import { resolveTest, resetCommands, checkSharedWorld, nearbySelector, main } from './run.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

let bad = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'BAD  ') + msg); if (!cond) bad++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };

const cfg = { bot: 'YosiTest', coach: 'Coach', shared_world: true, never_test: ['Yosi', 'Backcraft_'],
    region: [[3000, 3000], [3400, 3100]], scratch: [3350, -40, 3050] };
const course = { id: 'parkour', absolute: true, area: [[3010, 70, 3010], [3040, 85, 3040]], pristine: [3100, 70, 3010],
    start: [3012, 71, 3012], points: { gold: [3038, 80, 3038] }, task: 'get to the gold block.', checks: [{ type: 'near', pos: 'gold', radius: 1.5 }] };
const t = resolveTest(course, cfg, 0);

checkSharedWorld(cfg, [t]);
check(true, 'a course inside the region, with its spare copy beside it, is accepted');
check(throws(() => checkSharedWorld({ ...cfg, bot: 'Yosi' }, [t]), /never_test/), 'testing the real Yosi is refused (the runner clears the tested bot\'s inventory)');
check(throws(() => checkSharedWorld({ ...cfg, region: undefined }, [t]), /region/), 'no region, no runs');
check(throws(() => checkSharedWorld(cfg, [resolveTest({ ...course, area: [[-600, 60, -760], [-570, 70, -740]] }, cfg, 0)]), /outside the course region/), 'an area at the cottage is refused');
check(throws(() => checkSharedWorld(cfg, [resolveTest({ ...course, pristine: [3020, 70, 3020] }, cfg, 0)]), /overlaps/), 'a spare copy on top of the course is refused');
check(throws(() => checkSharedWorld(cfg, [resolveTest({ ...course, area: [[3010, 0, 3010], [3060, 100, 3060]] }, cfg, 0)]), /at most 32768/), 'a course too big to reset in one copy is refused');
check(throws(() => checkSharedWorld(cfg, [resolveTest({ ...course, pristine: undefined }, cfg, 0)]), /needs "pristine"/), 'a hand-built course without a spare copy is refused');

const cmds = resetCommands(t, cfg);
check(!cmds.some(c => /^time |^weather /.test(c)) && cmds.includes('spawnpoint YosiTest 3012 71 3012'),
    'shared world: no time or weather change, and the tester respawns at the course: ' + cmds.filter(c => /spawnpoint|time|weather/.test(c)).join(' | '));
check(cmds.some(c => c === 'clone 3100 70 3010 3130 85 3040 3010 70 3010 replace force'), 'the spare copy is cloned over the course before each run');
check(resetCommands(t, { ...cfg, shared_world: false }).includes('weather clear'), 'own test server: time and weather are still set');
check(nearbySelector(t, cfg) === '@a[x=2986,y=-64,z=2986,dx=78,dy=384,dz=78,name=!YosiTest,name=!Coach]', 'players near the course are looked for, leaving out the tester and the coach: ' + nearbySelector(t, cfg));

// --save-pristine overwrites spare copies, so it only runs on courses named one by one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
const cfgFile = path.join(dir, 'config.json');
fs.writeFileSync(cfgFile, JSON.stringify(cfg));
let err = null;
try { await main(['--config', cfgFile, '--save-pristine', '--dry-run']); } catch (e) { err = e; }
check(err && /--only/.test(err.message), `--save-pristine needs the courses named with --only (${err?.message})`);
fs.rmSync(dir, { recursive: true, force: true });

console.log(bad ? `\n${bad} problem(s)` : '\nAll shared-world checks passed');
process.exit(bad ? 1 : 0);
