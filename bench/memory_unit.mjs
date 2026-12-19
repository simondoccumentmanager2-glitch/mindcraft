// Checks for what the memory keeps when it is full, and for !recall: the facts a full memory drops,
// and everything anyone said, stay in his saved log, where !recall finds them. No API calls.
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(repo);
const { History, memoryFacts, keptByOrders, newerLinesText, NEWER_CHARS, FRIEND_WORDS_KEEP_MS, isDangerFact, isWayBackFact } = await import(path.join(repo, 'src/agent/history.js'));
const { searchLog, recallText, quotesIn, whoSaid, chatEntries, logFiles, readTail } = await import(path.join(repo, 'src/agent/saved_log.js'));
const { recallList } = await import(path.join(repo, 'src/agent/commands/recall.js'));
const { Prompter } = await import(path.join(repo, 'src/models/prompter.js'));

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };
const quietSync = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
const quiet = async (fn) => { const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };
const folders = [];
const dir = () => { const d = mkdtempSync(path.join(tmpdir(), 'memory-')); folders.push(d); return d; };
process.on('exit', () => { for (const d of folders) rmSync(d, { recursive: true, force: true }); });
const line = (o) => JSON.stringify({ session: 's', ...o });

// ---------- a friend's words stay one fact ----------
{
    const m = 'Backcraft_: "ill advise when i need"; "I SAID YOU DECIDE." "STOP ASKING ME." Pen x-634..-629,z-733..-738, gate(-631,64,-733).';
    const f = memoryFacts(m);
    ok(f.length === 2 && f[0].trim() === 'Backcraft_: "ill advise when i need"; "I SAID YOU DECIDE." "STOP ASKING ME."', 'the 11:53:33 quotes stay one fact with who said them: ' + JSON.stringify(f));
    ok(f.join('') === m, 'the facts join back exactly');
    const g = memoryFacts('Backcraft_: "do the full job. not just the first step." Wheat at y64.');
    ok(g.length === 2 && g[0].includes('not just the first step."'), 'a sentence end inside a quote does not split it');
    ok(memoryFacts('He said "go. ' + 'x'.repeat(450) + '. Then stop. Farm at (1,2,3).').length >= 3, 'a quote left open does not make the rest one fact');
    ok(memoryFacts('Base at (1,2,3). Cows near the pen. "pause"=hold still.').length === 3, 'plain sentences split as before');
}

// ---------- the saved log ----------
const T = (min) => new Date(Date.parse('2026-12-01T12:00:00Z') + min * 60000).toISOString();
const NOW = Date.parse('2026-12-01T12:00:00Z');
const logDir = dir();
writeFileSync(path.join(logDir, 'experience-2026-11-30-1.jsonl'), [
    line({ t: '2026-11-30T19:56:36Z', kind: 'player', from: 'Backcraft_', text: "remember. dont kill them. you're making a cow pen" }),
    line({ t: '2026-11-30T19:57:00Z', kind: 'said', text: 'Got it, the cows are safe with me.' }),
].join('\n') + '\n');
writeFileSync(path.join(logDir, 'experience.jsonl'), [
    line({ t: T(-120), kind: 'player', from: 'Backcraft_', text: 'i propose the general area for the pen is near x:-627 z:-745' }),
    line({ t: T(-60), kind: 'command', command: '!attack("cow")', ok: true, output: 'feeding time' }),
    line({ t: T(-8), kind: 'player', from: 'Backcraft_', text: 'I SAID YOU DECIDE. STOP ASKING ME.' }),
    line({ t: T(-2), kind: 'player', from: 'Backcraft_', text: 'feeding it is not necessary' }),
    line({ t: T(-2), kind: 'said', text: 'Got it, no more feeding.' }),
    line({ t: T(-1), kind: 'memory_dropped', facts: ['Leading a cow with wheat toward the pen (~-631,-733) via short hops.', 'Cows near base scarce; use !explore.'] }),
    '{"t":"2026-12-01T11:59:50Z","kind":"player","from":"Backc', // half a line
].join('\n') + '\n');
{
    ok(logFiles(logDir).join() === 'experience.jsonl,experience-2026-11-30-1.jsonl', 'the log files, newest first');
    const all = chatEntries(readTail(path.join(logDir, 'experience.jsonl'), 1 << 20));
    ok(all.length === 6 && all.filter(e => e.kind === 'memory_dropped').length === 2, 'said lines, and each dropped fact, are read; command lines and half a line are not');
    ok(readTail(path.join(logDir, 'experience.jsonl'), 200).startsWith('{') , 'a tail starts at a whole line');
    const r = searchLog(logDir, 'feed', { now: NOW, botName: 'Yosi' });
    ok(r.lines.length === 2 && r.lines[0].includes('you: "Got it, no more feeding."') && r.lines[1].includes('Backcraft_: "feeding it is not necessary"') && r.lines[1].includes('(2 min ago)'), 'what was said about feeding, newest first, with when: ' + JSON.stringify(r.lines));
    ok(!r.lines.some(l => l.includes('feeding time')), 'a command\'s output is not searched');
    const t = recallText(logDir, 'feeding Backcraft_', { now: NOW, botName: 'Yosi' });
    ok(t.startsWith('Your saved log has 1 line with "feeding Backcraft_":') && t.includes('1 Dec 11:58 UTC (2 min ago) Backcraft_: "feeding it is not necessary"'), '!recall("feeding Backcraft_"): ' + t);
    const p = recallText(logDir, '-631 pen', { now: NOW });
    ok(p.includes('dropped from your memory: Leading a cow with wheat toward the pen (~-631,-733) via short hops.'), 'a fact the memory dropped is found, by a coordinate too: ' + p);
    const old = recallText(logDir, 'kill cows', { now: NOW });
    ok(old.includes('30 Nov 19:56 UTC') && old.includes("remember. dont kill them. you're making a cow pen"), 'older log files are searched too: ' + old);
    const part = recallText(logDir, 'decide gate', { now: NOW });
    ok(part.startsWith('No line in your saved log has all of "decide gate". The newest with most of it:') && part.includes('I SAID YOU DECIDE'), 'no line has every word: the ones with most of them: ' + part);
    ok(recallText(logDir, 'diamond enchanting', { now: NOW }).startsWith('Nothing in your saved log has "diamond enchanting" (it goes back to 30 Nov 19:56 UTC)'), 'nothing found says how far back the log goes');
    ok(recallText(logDir, 'the a of', { now: NOW }).startsWith('Give a few words'), 'no words to look for');
    const many = dir();
    writeFileSync(path.join(many, 'experience.jsonl'), Array.from({ length: 25 }, (_, i) => line({ t: T(-30 + i), kind: 'player', from: 'Simon', text: `cow number ${i}` })).join('\n') + '\n');
    const mt = recallText(many, 'cow', { now: NOW });
    ok(mt.startsWith('Your saved log has 25 lines with "cow", the 10 newest:') && mt.split('\n').length === 11 && mt.includes('cow number 24') && !mt.includes('cow number 14'), '25 matches: the 10 newest');
    const cmd = recallList[0];
    ok(cmd.name === '!recall' && cmd.params.words.type === 'string', 'the !recall command takes the words');
    const out = cmd.perform({ name: 'Yosi', experience: { dir: logDir } }, 'feeding');
    ok(out.includes('Backcraft_: "feeding it is not necessary"') && out.startsWith('\n'), '!recall searches his own log: ' + out.trim().split('\n')[0]);
}
{
    const q = quotesIn('Backcraft_: "you can lead it with wheat." "you dont have to feed it" (hold wheat to lead). “ok”');
    ok(q.length === 2 && q[0] === 'you can lead it with wheat.' && q[1] === 'you dont have to feed it', 'the quotes in a fact (4 or more letters): ' + JSON.stringify(q));
    const entries = chatEntries(readTail(path.join(logDir, 'experience.jsonl'), 1 << 20));
    ok(whoSaid(entries, 'Feeding it is not necessary!')?.t === T(-2), 'who said a quote: case and stops don\'t matter');
    ok(whoSaid(entries, 'no more feeding', 'Yosi') === null, 'his own words are not a friend\'s');
}

// ---------- which facts stay when the memory drops some ----------
{
    const name = '_unit_mem_' + Math.random().toString(36).slice(2, 7);
    const recorded = [];
    let asked = null, pick = '';
    const agent = { name, experience: { dir: logDir, record: (kind, data) => recorded.push({ kind, ...data }) },
        orders: { orders: [{ text: 'Decide yourself; stop asking Backcraft_ what to do.', said: 'I SAID YOU DECIDE. STOP ASKING ME.' }] },
        prompter: { promptMemFactsToDrop: async (facts, limit, cut, length, notes) => { asked = { facts, cut, notes }; return typeof pick === 'function' ? pick(facts) : pick; } } };
    const h = new History(agent);
    folders.push(path.join(repo, 'bots', name));
    const old = ['Base farm x-646..-638,z-781..-773 wheat; water(-642,63,-777).', 'Cottage x-578..-570,z-748..-742, bed(-575,64,-746).',
        'Backcraft_ praised the farm work.', 'Gate fixed (praised).', 'Backcraft_: "I SAID YOU DECIDE." "STOP ASKING ME."',
        'Crafting tables: (-572,66,-739),(-611,63,-757),(-647,63,-829).', 'Clear interiors only, keep furniture.',
        'Backcraft_: "i propose the general area for the pen is near x:-627 z:-745."', 'Cows last seen ~(-661,64,-716), (-693,66,-709).',
        'Pen x-634..-629,z-733..-738, gate(-631,64,-733).', 'Enchanting table at midpoint (-609,64,-762), halfway farm-cottage.',
        'Furnace(-577,64,-747).', 'Dock(-575,62,-739).', 'Chests(-571,64,-747).', 'Diamond run: stay 100+ blocks from base, no digging near base.',
        'Lava pool near (-650,-53,-808) now obsidian.', 'Field furnace (-648,19,-799).', 'Eave y68 x-579..-569 z-749..-741 oak_planks; never clear.',
        'Scan before fillBox; confirm coords; verify position before claiming arrival.', 'goToCoordinates range>0 may stop short; use range 0 for exact spots.',
        'Sugar cane by the river at (-560,62,-700); bring paper for books.', 'Iron farm planned east of the dock, near (-560,64,-739).',
        'Sheep pen north of the farm, 5 sheep, gate on the south side.', 'Backcraft_ shouts when upset; come when called; stop immediately when told.',
        'Hand over items only when told; keep diamonds, books and gear for enchanting.', 'Peaceful server: no hostile mobs at night.'].join(' ');
    h.memory = old;
    const fresh = 'Backcraft_: "feeding it is not necessary". Leading a cow with wheat toward the pen hops; lead snapped twice near the river.';
    const summary = old + ' ' + fresh;
    const facts = memoryFacts(summary);
    const notes = h.factNotes(facts, NOW);
    const at = (s) => facts.findIndex(f => f.includes(s));
    ok(notes[at('feeding it is not necessary')].keep && notes[at('feeding it is not necessary')].text === 'Backcraft_ said this 2 min ago, new in this save, so it stays', 'Simon\'s words from 2 minutes ago stay: ' + notes[at('feeding it is not necessary')].text);
    ok(notes[at('lead snapped twice')].keep && notes[at('lead snapped twice')].text === 'new in this save, so it stays', 'a fact new in this save stays: ' + notes[at('lead snapped twice')].text);
    ok(!notes[at('STOP ASKING ME')].keep && notes[at('STOP ASKING ME')].text === 'one of your standing orders already keeps this', 'a quote a standing order keeps can go: it is safe there');
    ok(!notes[at('i propose the general area')].keep && notes[at('i propose the general area')].text === 'Backcraft_ said this 2 h ago', 'a friend\'s words from 2 hours ago say so, and may go');
    ok(notes[at('Gate fixed')].text === '' && !notes[at('Gate fixed')].keep, 'an old fact gets no note');
    ok(FRIEND_WORDS_KEEP_MS === 30 * 60 * 1000, 'a friend\'s words stay for half an hour');

    // The AI names them anyway, first: they stay, and the next ones go.
    pick = (fs) => [at('feeding it is not necessary'), at('lead snapped'), at('Gate fixed'), at('praised the farm'), at('STOP ASKING'), at('Cows last seen'), at('Crafting tables'), at('Lava pool'), at('Field furnace'), at('Dock'), at('Chests')].map(i => i + 1).join(', ');
    const m = await quiet(() => h.fitMemory(summary));
    ok(asked && asked.notes.length === facts.length && asked.notes[at('feeding it is not necessary')].endsWith('so it stays'), 'the AI sees the notes');
    ok(m.includes('feeding it is not necessary') && m.includes('lead snapped twice'), 'the fresh friend words and the new fact stay though the AI named them first');
    ok(summary.length > 1400 && !m.includes('Gate fixed') && !m.includes('praised the farm') && m.length < 1400, `the next ones it named went instead (${summary.length} to ${m.length} characters)`);
    const rec = recorded.find(r => r.kind === 'memory_dropped');
    ok(rec && rec.facts.includes('Gate fixed (praised).') && !rec.facts.some(f => f.includes('feeding')), 'the dropped facts are kept in his saved log, for !recall: ' + JSON.stringify(rec?.facts));

    // Still over 1400 without them: they go too, in the AI's order, only down to 1400.
    recorded.length = 0;
    const feed = facts[at('feeding it is not necessary')];
    const base = old.slice(0, 600) + '. ' + fresh;
    const big = base + ' ' + 'P'.repeat(1400 + feed.length - 5 - base.length - 1);
    const bf = memoryFacts(big);
    pick = () => [bf.findIndex(f => f.includes('feeding it is not')), bf.findIndex(f => f.includes('lead snapped'))].map(i => i + 1).join(', ');
    const m2 = await quiet(() => h.fitMemory(big));
    ok(big.length > 1400 && !m2.includes('feeding it is not necessary') && m2.includes('lead snapped twice') && m2.length <= 1400, `only facts that were to stay named, and over 1400 without them: the first goes, the next stays (${big.length} to ${m2.length})`);
}
{
    // Live on 1 Dec at 13:01:23 and 13:12:05: a fact with several quotes was marked kept by an order
    // when one quote was in an order, and the AI dropped it first, with the wishes no order keeps.
    const orders = [
        { text: "Digging is allowed except inside the cottage or when it doesn't make sense to dig; Yosi may get XP however it wants (including mining coal or smelting) without asking first.",
            said: 'go get XP however you want. i only said dont dig inside the cottage and dont dig when it doesnt make sense to dig', from: 'Backcraft_' },
        { text: "Always replant trees after chopping them down, so the area doesn't get deforested and Yosi keeps a source of trees (saplings go back in for each tree cut).",
            said: 'remember to replant trees. you dont want deforestration to ruin your source of trees here', from: 'Backcraft_' },
        { text: "The diamond gear and items are Yosi's own to keep and use; don't hand them over to Backcraft_ (the enchanting table and diamond gear are for Yosi, not for him).",
            said: "this stuff is for you, by the way. the enchanting table, diamond gear, and so on. it's not for me, it's for you", from: 'Backcraft_' },
        { text: "Don't kill or hunt the cows at all until the cow pen is built; build the pen first, then get the cows into it, breed them with wheat, and only slaughter once there are a lot of cows in the pen, always leaving at least 2.",
            said: 'THE WHOLE POINT IS FIRST PEN AND THEN COWS. dont kill them', from: 'Backcraft_' },
        { text: 'Decide yourself; stop asking Backcraft_ what to do.', said: 'I SAID YOU DECIDE. STOP ASKING ME.', from: 'Backcraft_' },
    ];
    const name = '_unit_mem3_' + Math.random().toString(36).slice(2, 7);
    const h = new History({ name, experience: { dir: logDir, record: () => {} }, orders: { orders } });
    folders.push(path.join(repo, 'bots', name));
    const facts = [
        `Backcraft_: "Shouts when upset; come when called; stop instantly when told; obey 'go back up'; never toward cottage when told stay away; 'pause'=hold until 'go'; hand items only when told; 'you decide'=decide, end with next action." "i only said dont dig inside the cottage and dont dig when it doesnt make sense to dig"; "remember to replant trees". `,
        `"it's not for me, it's for you"; "you also need to enchant your diamond stuff with the best enchants possible"; "you're independent to do it in the best way you think". `,
        `"THE WHOLE POINT IS FIRST PEN AND THEN COWS": don't kill/hunt cows until pen built; slaughter only when many in pen, leave at least 2. `,
        `Also Backcraft_: enchanting table, diamond gear etc. are Yosi's own, "not for me, it's for you". `,
        `"remember to replant trees"; the sapling chest at (-571,64,-747) holds birch saplings for the farm hedge. `,
        'Backcraft_: "I SAID YOU DECIDE." "STOP ASKING ME." ',
    ];
    h.memory = facts.join('');
    const notes = h.factNotes(facts, NOW);
    const kept = (i) => notes[i].text === 'one of your standing orders already keeps this';
    ok(!kept(0), 'his wishes no order keeps are not marked kept because two other quotes in the fact are in orders: ' + JSON.stringify(notes[0].text));
    ok(!kept(1), 'the enchanting goal is not marked kept because "it\'s not for me, it\'s for you" beside it is in an order');
    ok(kept(2), 'a quote an order keeps, with the rest of the fact in that order too, is kept');
    ok(kept(3), 'a fact in the order\'s words with its quote in the order is kept');
    ok(!kept(4), 'a quote an order keeps beside more that no order says is not kept');
    ok(kept(5), 'quotes that are all in an order are kept');
    ok(keptByOrders('a farm at (1,2,3)', [], []) === false, 'no orders: nothing is kept');
}
{
    // Live on 1 Dec he worked out at 13:12:54 that the pen "is north of here", and the memory saved at
    // 13:13:03, from the turns before it, said the pen "is far to the south".
    const newer = [
        { role: 'system', content: 'SCAN: ' + 'water '.repeat(200) },
        { role: 'assistant', content: 'The pen is at z-733, which is north of here (more negative z), so I head north around the lake.' },
        { role: 'user', content: 'Backcraft_: ' + 'build a bridge across, '.repeat(20) },
    ];
    const nl = newerLinesText(newer);
    ok(nl.startsWith('\nNewer lines, still in your conversation (shortened, without command results; they are saved next time): don\'t add their facts yet, but where they show that something you are saving is wrong or out of date, leave it out or fix it.\n')
        && nl.includes('Your output: The pen is at z-733, which is north of here') && !nl.includes('SCAN') && nl.includes('User input: Backcraft_: build a bridge') && nl.endsWith('…'),
        'the lines after the saved ones: his and his friends\' words, shortened, no command results: ' + JSON.stringify(nl.slice(-60)));
    const many = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `line ${i} ` + 'x'.repeat(150) }));
    const ml = newerLinesText(many);
    ok(ml.length < NEWER_CHARS + 300 && ml.includes('line 29 ') && !ml.includes('line 0 '), `only the newest that fit in ${NEWER_CHARS} characters (${ml.length})`);
    ok(newerLinesText([]) === '' && newerLinesText([{ role: 'system', content: 'x' }]) === '', 'none: nothing is added');

    const { stringifyTurns } = await import(path.join(repo, 'src/utils/text.js'));
    const pp = Object.create(Prompter.prototype);
    let asked = '';
    Object.assign(pp, { agent: { name: 'Yosi' }, profile: { saving_memory: "Old Memory: 'm'\nRecent conversation: \n$TO_SUMMARIZE\nSummarize your old memory and recent conversation into a new memory:" },
        checkCooldown: async () => {}, _saveLog: async () => {}, replaceStrings: async (q, m, e, ts) => q.replace('$TO_SUMMARIZE', () => stringifyTurns(ts)),
        _memoryRequest: async (q) => { asked = q; return 'new memory'; } });
    await pp.promptMemSaving([{ role: 'assistant', content: 'The pen (-631,64,-733) is far to the south.' }], newer);
    ok(asked.includes('Your output:\nThe pen (-631,64,-733) is far to the south.\nNewer lines, still in your conversation') && asked.indexOf('Newer lines') < asked.indexOf('Summarize your old memory'),
        'the save sees the newer lines after the ones it summarizes, before it is asked to write');
    await pp.promptMemSaving([{ role: 'user', content: 'Backcraft_: hi' }]);
    ok(!asked.includes('Newer lines'), 'with no newer lines the prompt is as before');

    const name = '_unit_mem4_' + Math.random().toString(36).slice(2, 7);
    const got = [];
    const h = new History({ name, self_prompter: { state: 0, prompt: '', isStopped: () => true }, task: {},
        prompter: { promptMemSaving: async (turns, later) => { got.push([turns.length, later.map(t => t.content)]); return 'memory'; } } });
    folders.push(path.join(repo, 'bots', name));
    h.max_messages = 8; h.summary_chunk_size = 5;
    for (let i = 0; i < 8; i++) await h.add(i % 2 ? name : 'system', 'turn ' + i);
    ok(got.length === 1 && got[0][0] === 6 && got[0][1].join() === 'turn 6,turn 7', 'a save is given the turns after its chunk (which ends before a system turn): ' + JSON.stringify(got));
}
{
    const name = '_unit_mem2_' + Math.random().toString(36).slice(2, 7);
    const recorded = [];
    let pick = '';
    const agent = { name, experience: { dir: dir(), record: (kind, data) => recorded.push({ kind, ...data }) },
        prompter: { promptMemFactsToDrop: async (facts) => pick(facts) } };
    const h = new History(agent);
    folders.push(path.join(repo, 'bots', name));
    h.memory = 'Old fact one is here. Old fact two is here.';
    const news = Array.from({ length: 22 }, (_, i) => `Brand new place number ${i} at (${100 + i},64,${200 + i}) with chests and a furnace nearby.`).join(' ');
    pick = (fs) => fs.map((_, i) => i + 1).join(', ');
    const m = await quiet(() => h.fitMemory(news));
    ok(news.length > 1400 && m.length <= 1400 && m.length > 1300, `all new, far over: new facts go too, in the AI's order, until it is under 1400 (${news.length} to ${m.length})`);
    ok(recorded.some(r => r.kind === 'memory_dropped' && r.facts.length >= 1), 'and are kept in the saved log');
}
{
    // The question shows the notes after the facts.
    const pp = Object.create(Prompter.prototype);
    let question = '';
    Object.assign(pp, { agent: { name: 'Yosi' }, profile: {}, checkCooldown: async () => {}, _saveLog: async () => {}, _memoryRequest: async (q) => { question = q; return '2'; } });
    await pp.promptMemFactsToDrop(['Farm at (1,2,3).', 'Backcraft_: "feed it".'], 1200, 300, 1500, ['', 'Backcraft_ said this 2 min ago, so it stays']);
    ok(question.includes('1. [16] Farm at (1,2,3).\n2. [22] Backcraft_: "feed it". (Backcraft_ said this 2 min ago, so it stays)'), 'each fact\'s note follows it in the question');
    ok(question.includes('Facts marked "so it stays" are kept whatever you answer') && question.includes('!recall finds it') && question.includes('one of your standing orders already keeps'), 'the question says what the notes mean');
    ok(question.includes('facts marked "one of your standing orders already keeps this" (only those: you don\'t see the orders') && question.includes('how they want you to act, however long ago they said it'),
        'it drops for an order only what is marked so, and a friend\'s old wish is still among the last to go');
}
{
    const { readFileSync } = await import('fs');
    const profile = JSON.parse(readFileSync(path.join(repo, 'profiles/companion.json'), 'utf8'));
    ok(profile.conversing.includes("Summarized memory (short, so older facts drop out of it; your saved log keeps them and everything anyone said, and !recall searches it: check there before you say what someone did or didn't say):'$MEMORY'"), 'his chat prompt says the memory is short and !recall finds the rest');
    // Live on 1 Dec at 12:37:26 he saved "Pen is west/south; don't drift east", a direction he had
    // worked out wrong, and followed it away from the pen for 10 minutes.
    ok(profile.saving_memory.includes("Don't record a direction, distance or count you worked out yourself") && profile.saving_memory.includes('record the facts it came from (coordinates, what you saw, who said it)'),
        'the memory keeps the facts a direction came from, not the direction he worked out');
}

// ---------- a danger he learned stays when the memory is trimmed ----------
// Live on 1 Dec at 14:54:28 the trim dropped the flooded pit where his air ran out at 14:36:45, the
// water pocket and the lava, and kept "(tour cancelled)"; two minutes later he dug beside a lava pocket.
{
    const live = 'Pen: oak fence box x-634..-629,z-733..-738 y64, gate (-631,64,-733); cows penned, gate closed. Never kill cows. '
        + 'Backcraft_ said "just cancel the tour. pause" (tour cancelled). Lava at (-564,47,-768). Water pocket near (-529,51..53,-791). '
        + 'Old pit near (-550,61,-776) flooded, avoid. Backcraft_ was annoyed by my jumping in place (stuck script); I said sorry. '
        + 'Furnace and crafting table left near (-530,55,-791). Need flint and obsidian.';
    const facts = memoryFacts(live);
    const at = (x) => facts.findIndex(f => f.includes(x));
    ok(isDangerFact(facts[at('Lava at')]) && isDangerFact(facts[at('Water pocket')]) && isDangerFact(facts[at('Old pit')]),
        'the lava, the water pocket and the flooded pit are dangers to stay away from');
    ok(!isDangerFact(facts[at('tour cancelled')]) && !isDangerFact(facts[at('jumping in place')]) && !isDangerFact(facts[at('Furnace and crafting')]) && !isDangerFact(facts[at('Never kill cows')]),
        'a cancelled order, an answered complaint and places are not');
    ok(!isDangerFact('Lava pool near (-650,-53,-808) now obsidian.') && !isDangerFact('never return toward cottage when told to stay away.') && isDangerFact('Creeper hole at x-540..-536,z-790, avoid.'),
        'a danger that is gone, or a wish with no spot, is a fact like any other; a spot to avoid is a danger');
    const h = new History({ name: '_unit_danger', experience: { dir: dir() }, orders: { orders: [] }, prompter: {} });
    h.memory = live;
    const notes = h.factNotes(facts, Date.parse('2026-12-01T14:54:28Z'));
    ok(notes[at('Old pit')].keep && notes[at('Old pit')].text === 'a danger to stay away from, so it stays' && notes[at('Lava at')].keep,
        'the trim keeps a danger and says why: ' + notes[at('Old pit')].text);
    ok(!notes[at('tour cancelled')].keep, 'closed history can go');
    let question = '';
    const pp = Object.create(Prompter.prototype);
    Object.assign(pp, { agent: { name: 'Yosi' }, profile: {}, checkCooldown: async () => {}, _memoryRequest: async (q) => { question = q; return '1'; }, _saveLog: async () => {} });
    await pp.promptMemFactsToDrop(['a.', 'b.'], 1200, 300, 1500, ['', '']);
    ok(question.includes('history that is over and changes nothing now (an order that was cancelled or carried out, a complaint or question you already answered, a one-off event)')
        && question.includes('dangers to stay away from (lava, water pockets, flooded pits, drops)'), 'the trim is told to drop closed history first and keep dangers');
}

// ---------- his way back to where he lives stays when the memory is trimmed ----------
// Live on 1 Dec at 15:15:31, in the nether at the start of a long goal, the trim dropped the overworld
// portal and kept the long quote on building; by 15:19:16 his memory had no portal on either side.
{
    const live = 'Base: wheat x-646..-638,z-781..-773 (don\'t trample crops; water(-642,63,-777) stays); furnace(-577,64,-747); cottage x-578..-570,z-748..-742, bed(-575,64,-746); chests(-571,64,-747); dock: cobble pier x-574,z-739..-737 y63. Never kill cows. '
        + 'Backcraft_ on building: "i want you to build in the area of the cottage. whatever you want." Tour cancelled ("just cancel the tour. pause"). '
        + 'Overworld portal frame x-509,y64..68,z-802..-799 (skill buildNetherPortal); I\'m in the nether. Have flint&steel, bucket. '
        + 'Nether side: portal on small obsidian platform y86 with big drops; netherrack roof at y89.';
    const facts = memoryFacts(live);
    const at = (x) => facts.findIndex(f => f.includes(x));
    ok(isWayBackFact(facts[at('Overworld portal')]) && isWayBackFact(facts[at('Base: wheat')]) && isWayBackFact(facts[at('Nether side')]),
        'the portal on both sides, and his base with his bed, are his way back');
    ok(!isWayBackFact(facts[at('Have flint')]) && !isWayBackFact(facts[at('Tour cancelled')]) && !isWayBackFact(facts[at('Never kill cows')])
        && !isWayBackFact('Old portal at (1,64,2) is broken.') && !isWayBackFact('Need to build a portal.') && !isWayBackFact('Backcraft_ said "go home to (1,2,3)".'),
        'what he has, closed history, a portal that is gone or not built yet, and a friend\'s quoted words are not');
    const h = new History({ name: '_unit_wayback', experience: { dir: dir() }, orders: { orders: [] }, prompter: {} });
    h.memory = live;
    const notes = h.factNotes(facts, Date.parse('2026-12-01T15:15:31Z'));
    ok(notes[at('Overworld portal')].keep && notes[at('Overworld portal')].text === 'your way back to where you live, so it stays' && notes[at('Nether side')].keep && notes[at('Base: wheat')].keep,
        'the trim keeps the way back and says why: ' + notes[at('Overworld portal')].text);
    ok(!notes[at('Have flint')].keep && !notes[at('Tour cancelled')].keep, 'what he has and closed history can go');
    const { readFileSync } = await import('fs');
    const profile = JSON.parse(readFileSync(path.join(repo, 'profiles/companion.json'), 'utf8'));
    ok(profile.saving_memory.includes('Keep your way back home with its coordinates: your base and bed, and while you are away, the portal you came through on each side.'),
        'a memory save keeps the way back home with its coordinates');
}

// ---------- the portals he goes through are saved as places on both sides ----------
// Live on 1 Dec he went through his portal at 15:08, and by 15:19 neither his memory nor his places
// said where it was on either side.
{
    const { WayBack, wayBackLine, otherDimensionText, PORTAL_PLACES, SETTLE_MS, DEATH_MS } = await import(path.join(repo, 'src/agent/way_back.js'));
    const { MemoryBank } = await import(path.join(repo, 'src/agent/memory_bank.js'));
    const bot = { game: { dimension: 'overworld' }, entity: { position: { x: -509.5, y: 64, z: -800.5 } } };
    const bank = new MemoryBank();
    let saves = 0;
    const agent = { bot, memory_bank: bank, history: { save: () => { saves++; } } };
    const wb = new WayBack(agent);
    const log0 = console.log; console.log = () => {};
    let t = Date.parse('2026-12-01T15:08:00Z');
    let out = [];
    try {
        out.push(wb.tick(t));
        out.push(wb.tick(t += 300));
        bot.game.dimension = 'the_nether'; // the dimension comes first, his position a moment later
        out.push(wb.tick(t += 300));
        bot.entity.position = { x: -63.5, y: 86, z: -100.5 };
        out.push(wb.tick(t += 300));
    } finally { console.log = log0; }
    ok(out.slice(0, 3).every(x => x === null) && out[3] && bank.recallPlace('overworld_portal')?.join() === '-509.5,64,-800.5,overworld'
        && bank.recallPlace('nether_portal')?.join() === '-63.5,86,-100.5,the_nether' && saves === 1,
        'through a portal, where he stood last in the overworld and where he came out in the nether are saved, each with its dimension');
    // Far from the portal in the nether, his stats say the way back.
    bot.entity.position = { x: -60, y: 40, z: -300 };
    const line = wayBackLine(bot, bank, (dx, dz) => (dz < 0 ? 'north' : 'south'));
    ok(line === '- Way back: nether_portal, the portal you came out of, 200 blocks south (-64,86,-101); it leads to overworld_portal (-510,64,-801) in the overworld.',
        'in the nether his stats show the portal back, how far and which way, and where it leads: ' + line);
    ok(wayBackLine(bot, new MemoryBank(), () => 'north').includes('no portal back to the overworld is saved in the nether') && wayBackLine({ ...bot, game: { dimension: 'overworld' } }, bank, () => '') === '',
        'with no portal saved it says so and where to look; in the overworld there is no line');
    // A place in the other dimension is not walked to: its numbers are another spot here.
    bank.rememberPlace('debris', -54, 22, -96, 'the_nether');
    bank.rememberPlace('old_spot', 1, 2, 3);
    ok(bank.recallPlace('old_spot').length === 3 && otherDimensionText('old_spot', bank.recallPlace('old_spot'), bank, 'overworld') === ''
        && otherDimensionText('debris', bank.recallPlace('debris'), bank, 'the_nether') === '',
        'a place with no dimension saved, or one in this dimension, is gone to as before');
    const far = otherDimensionText('debris', bank.recallPlace('debris'), bank, 'overworld');
    ok(far.startsWith('"debris" is in the nether and you are in the overworld') && far.includes('!goToRememberedPlace("overworld_portal") (-510,64,-801), then step into it'),
        'a nether place from the overworld says to go through the portal first: ' + far);
    // His respawn after dying in the nether is no portal trip.
    const bank2 = new MemoryBank();
    const bot2 = { game: { dimension: 'the_nether' }, entity: { position: { x: -40, y: 15, z: -81 } } };
    const wb2 = new WayBack({ bot: bot2, memory_bank: bank2 });
    let t2 = Date.parse('2026-12-01T15:30:00Z');
    console.log = () => {};
    try {
        wb2.tick(t2);
        wb2.noteDeath(t2 += 100);
        bot2.game.dimension = 'overworld';
        bot2.entity.position = { x: -575, y: 64, z: -746 };
        wb2.tick(t2 += 300); wb2.tick(t2 += 300); wb2.tick(t2 += SETTLE_MS);
        ok(!bank2.recallPlace('overworld_portal') && !bank2.recallPlace('nether_portal'), 'a respawn after dying saves no portal');
        // A trip whose new position never seems to come is saved after a few seconds anyway.
        wb2.tick(t2 += DEATH_MS);
        bot2.game.dimension = 'the_nether';
        wb2.tick(t2 += 300);
        const early = bank2.recallPlace('nether_portal');
        wb2.tick(t2 += SETTLE_MS);
        ok(!early && bank2.recallPlace('nether_portal')?.join() === '-575,64,-746,the_nether' && bank2.recallPlace('overworld_portal')?.[3] === 'overworld',
            'a trip whose new position comes late is saved once it has had time to come');
    } finally { console.log = log0; }
    ok(PORTAL_PLACES.overworld === 'overworld_portal' && PORTAL_PLACES.the_nether === 'nether_portal', 'the portal places have names he can go to');
    const { readFileSync } = await import('fs');
    const q = readFileSync(path.join(repo, 'src/agent/commands/queries.js'), 'utf8');
    const a = readFileSync(path.join(repo, 'src/agent/commands/actions.js'), 'utf8');
    const ag = readFileSync(path.join(repo, 'src/agent/agent.js'), 'utf8');
    ok(q.includes("wayBackLine(bot, agent.memory_bank, world.directionName16)") && q.includes(".filter(([, p]) => !p?.[3] || !here || p[3] === here)")
        && a.includes('agent.memory_bank.rememberPlace(name, pos.x, pos.y, pos.z, agent.bot.game?.dimension)') && a.includes('otherDimensionText(name, pos, agent.memory_bank, agent.bot.game?.dimension)')
        && ag.includes('this.way_back?.tick()') && ag.includes('this.way_back?.noteDeath()'),
        'his stats show the way back and only this dimension\'s places, !rememberHere saves the dimension, and the agent ticks the way back and notes deaths');
}

// ---------- long results are cut once he has answered them twice ----------
{
    const { cutBigResult, cutAnsweredResults, BIG_RESULT_CHARS } = await import(path.join(repo, 'src/agent/history.js'));
    const grid = 'VIEWS of x-62..-30 y36..67 z-330..-300\n' + Array.from({ length: 200 }, (_, i) => `y${i}: ` + 'A'.repeat(33)).join('\n') + '\nLegend: .=open A=netherrack';
    const c = cutBigResult(grid);
    ok(c.length < 2000 && c.startsWith('VIEWS of x-62..-30') && c.endsWith('Legend: .=open A=netherrack') && /more characters of this result are left out/.test(c),
        `a long result keeps its start and end and says what was left out (${grid.length} to ${c.length})`);
    ok(cutBigResult('short') === 'short', 'a short result stays as it is');
    const plan = 'YOUR PLAN (you made it with !think at 12:46):\n' + 'x'.repeat(BIG_RESULT_CHARS + 10);
    const turns = [
        { role: 'system', content: grid }, { role: 'system', content: plan }, { role: 'user', content: 'Backcraft_: ' + 'y'.repeat(BIG_RESULT_CHARS + 10) },
        { role: 'assistant', content: 'The view shows a cave. !scan()' }, { role: 'system', content: 'scan ' + 'z'.repeat(BIG_RESULT_CHARS + 10) },
    ];
    ok(quietSync(() => cutAnsweredResults(turns)) === 0 && turns[0].content === grid, 'after one reply nothing is cut');
    turns.push({ role: 'assistant', content: 'CHECK OK. !goToCoordinates(1, 2, 3, 1)' });
    ok(quietSync(() => cutAnsweredResults(turns)) === 1 && turns[0].content.length < 2000 && turns[1].content === plan && turns[2].content.length > BIG_RESULT_CHARS
        && turns[4].content.length > BIG_RESULT_CHARS, 'after two replies the grid is cut; the plan, a friend\'s words and the newer result stay whole');
    turns.push({ role: 'assistant', content: 'On my way.' });
    ok(quietSync(() => cutAnsweredResults(turns)) === 1 && turns[4].content.length < 2000 && quietSync(() => cutAnsweredResults(turns)) === 0, 'each is cut once, when its second reply comes');
}

// ---------- the memory save rides on the chat prompt's cache ----------
{
    const { CACHE_SPLIT } = await import(path.join(repo, 'src/models/cache_split.js'));
    const pp = Object.create(Prompter.prototype);
    const sent = [];
    let kind = 'text';
    const chat = { supportsCacheSplit: true, replyKind: () => kind,
        sendRequest: async (turns, prompt) => { sent.push({ turns, prompt }); return kind === 'text' ? 'Base: cottage x-578..-570. Portal (-197,75,-295).' : 'The budget is used up.'; } };
    let alone = 0;
    Object.assign(pp, { agent: { name: 'Yosi' }, chat_model: chat, convo_examples: null,
        profile: { conversing: 'You are $NAME.$COMMAND_DOCS$CACHE_SPLITMemory: \'$MEMORY\'$PLAN$CACHE_SPLIT$SELF_PROMPT$STATS',
            saving_memory: "Update your memory. Old Memory: '$MEMORY'\nRecent conversation: \n$TO_SUMMARIZE\nRespond only with the memory text:" },
        checkCooldown: async () => {}, _saveLog: async () => {},
        replaceStrings: async (q) => q.replaceAll('$NAME', 'Yosi').replaceAll('$COMMAND_DOCS', ' DOCS').replaceAll('$MEMORY', 'old memory').replaceAll('$PLAN', '')
            .replaceAll('$CACHE_SPLIT', CACHE_SPLIT).replaceAll('$SELF_PROMPT', 'GOAL').replaceAll('$STATS', 'STATS'),
        _memoryRequest: async () => { alone++; return 'memory sent on its own'; } });
    const older = [{ role: 'system', content: 'You are self-prompting' }, { role: 'assistant', content: '!viewArea(1,2,3,4,5,6)' }];
    const newer = [{ role: 'system', content: 'VIEWS ...' }, { role: 'assistant', content: 'A cave. !scan()' }];
    const m = await quiet(() => pp.promptMemSaving(older, newer));
    const p = sent[0]?.prompt.split(CACHE_SPLIT) || [];
    ok(m === 'Base: cottage x-578..-570. Portal (-197,75,-295).' && alone === 0 && sent[0].turns.length === 4 && sent[0].turns[3] === newer[1],
        'the save is one more request on the chat prompt, with the whole conversation (the summarized turns and the newer ones)');
    ok(p.length === 3 && p[0] === 'You are Yosi. DOCS' && p[1] === "Memory: 'old memory'" && p[2].startsWith('MEMORY SAVE (this is not a turn of the game')
        && p[2].includes("Old Memory: 'old memory'") && p[2].includes('the conversation above: all of it but its last 2 messages now leaves your context') && !p[2].includes('GOAL') && !p[2].includes('$'),
        'its start and middle are the chat prompt\'s, and its end is the save\'s instructions in place of the turn\'s situation: ' + JSON.stringify(p[2]?.slice(0, 120)));
    kind = 'budget';
    const b = await quiet(() => pp.promptMemSaving(older, newer));
    ok(b === 'memory sent on its own' && alone === 1, 'a spend-limit notice is never taken for the memory: the save goes on its own as before');
    pp.profile = { ...pp.profile, conversing: 'You are $NAME. $MEMORY' };
    kind = 'text'; sent.length = 0;
    await quiet(() => pp.promptMemSaving(older, newer));
    ok(sent.length === 0 && alone === 2, 'a chat prompt with no cached parts: the save goes on its own as before');
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll memory and recall checks passed');
process.exit(bad ? 1 : 0);
