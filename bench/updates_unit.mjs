// Checks for notes that a tool fails, after the code behind his tools changes: they are flagged
// until the tool is tried on the new code, and the new code's results say whether they still hold.
// Also the first-start pass that recovers a friend's standing orders from his saved log.
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

// Runs from the repo (Learning keeps its files in ./bots/<name>); test bots live in bots/_unit_*.
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(repo);
const { CodeUpdates, toolClaims, toolsIn, fingerprint, subjectText, FLAG_PLAY_MS, readToolChanges, CHANGES_FILE, CHANGES_MAX } = await import(path.join(repo, 'src/agent/code_updates.js'));
const { StandingOrders, readFriendLines, BACKFILL_MS } = await import(path.join(repo, 'src/agent/standing_orders.js'));
const { Learning } = await import(path.join(repo, 'src/agent/learning.js'));
const { describe } = await import(path.join(repo, 'src/agent/reflection.js'));
const { Prompter } = await import(path.join(repo, 'src/models/prompter.js'));
const made = [];
process.on('exit', () => { for (const n of made) rmSync(`./bots/${n}`, { recursive: true, force: true }); });

let bad = 0;
const ok = (cond, m) => { if (!cond) bad++; console.log(cond ? 'ok  ' : 'BAD ', m); };
const dir = () => mkdtempSync(path.join(tmpdir(), 'updates-'));
const quiet = async (fn) => { const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

const NAMES = ['collectBlocks', 'collectBlock', 'breakBlockAt', 'goToCoordinates', 'getOut', 'searchForEntity', 'stop', 'stay', 'scan', 'whereSeen', 'useOn'];
const WHEAT = 'Wheat field at y64 above farmland y63 (~-641..-639,-776..-774); collectBlocks fails there, use manual break.';
const MEMORY = `Base: wheat x-646..-638,z-781..-773; water(-642,63,-777). ${WHEAT} Short goToCoordinates hops; if digging/swimming, getOut. Stop instantly when told.`;

// ---------- which notes are about a tool failing ----------
ok(JSON.stringify(toolClaims(MEMORY, NAMES)) === JSON.stringify([{ text: WHEAT, tools: ['collectBlocks'] }]), 'the memory\'s "collectBlocks fails there, use manual break" sentence is a tool claim; "Short goToCoordinates hops" and "Stop instantly" are not');
ok(toolClaims('collectBlocks and breakBlockAt crash with "enchantments.concat is not a function" when an enchanted tool exists. Equip a plain tool and mine with bot.dig in code instead.', NAMES)[0]?.tools.join() === 'collectBlocks,breakBlockAt', 'a lesson naming two tools that crash');
ok(toolsIn('stop when told; stay near', NAMES).length === 0 && toolsIn('!stop fails while digging', NAMES).join() === 'stop', 'plain words that are command names count only with their "!"');
ok(toolsIn('skills.collectBlock throws on crops', NAMES).join() === 'collectBlock' && toolsIn('collectBlocks', ['collectBlock']).length === 0, 'skills.collectBlock is matched, and collectBlock is not found inside collectBlocks');
ok(toolClaims('Never say a job is done before a RESULT CHECK shows it.', NAMES).length === 0, 'a note with no tool in it is no claim');
{
    const w = subjectText(WHEAT, ['collectBlocks']);
    ok(w.includes('Wheat field at y64') && w.includes('collectBlocks fails there') && !w.includes('manual'), 'what a note is about: the wheat field, not the workaround after it: ' + w);
    ok(subjectText('!stay is broken, so keep moving instead.', ['stay']) === '!stay is broken', 'a note about the tool itself: "so keep moving instead" is the workaround');
    ok(subjectText('Mine with bot.dig in code instead of collectBlocks; it crashes with enchanted tools.', ['collectBlocks']).includes('enchanted tools'), 'a later clause that says it fails stays');
}

// ---------- the fingerprint ----------
{
    const root = dir();
    mkdirSync(path.join(root, 'src/agent/library'), { recursive: true });
    writeFileSync(path.join(root, 'src/agent/library/skills.js'), 'export function collectBlock() {}');
    writeFileSync(path.join(root, 'src/agent/learning.js'), 'one');
    const a = fingerprint(root);
    writeFileSync(path.join(root, 'src/agent/learning.js'), 'two');
    ok(fingerprint(root) === a, 'changing code that isn\'t behind a tool (learning, prompts) keeps the fingerprint');
    writeFileSync(path.join(root, 'src/agent/library/skills.js'), 'export function collectBlock() { /* crops fixed */ }');
    ok(fingerprint(root) !== a, 'changing the skills code changes it');
    ok(/^[0-9a-f]{12}$/.test(fingerprint()), 'the real tree has one: ' + fingerprint());
}

// A fake agent with a memory, lessons and a plan.
function agentWith({ memory = MEMORY, lessons = [], plan = null, folder = dir() } = {}) {
    const recorded = [];
    return {
        name: 'Yosi', folder,
        history: { memory },
        learning: { dir: folder, lessons, skillNames: () => ['huntWheatSeeds'] },
        thinker: { plan },
        experience: { record: (kind, data) => recorded.push({ kind, ...data }) },
        recorded,
    };
}
const OLD = '2026-11-30T19:00:00.000Z';
const T0 = Date.parse('2026-12-01T08:11:40Z');

// ---------- the first start with a record, and an update ----------
{
    const agent = agentWith({ lessons: [{ text: 'collectBlocks and breakBlockAt crash with enchanted tools. Mine with bot.dig in code instead.', created: OLD }, { text: 'Say what you will do next, not a question.', created: OLD }] });
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'aaaa', now: T0 }));
    u.setToolNames(NAMES);
    ok(u.changed && u.data.current.first, 'the first start with a record: his notes are from code nobody recorded, so they count as from before an update');
    const st = u.staleClaims();
    ok(st.length === 2 && st[0].source === 'memory' && st[0].text === WHEAT && st[1].source === 'lesson' && st[1].num === 1, 'flagged: the memory\'s wheat note and lesson 1 (not lesson 2, which names no tool): ' + JSON.stringify(st.map(c => c.source + ':' + c.text.slice(0, 30))));
    const p = u.promptText();
    ok(p.startsWith('Your tools (the code behind your commands) were updated at 08:11 UTC on 1 Dec.') && p.includes(`- memory: "${WHEAT}"`) && p.includes('try the tool once before you work around it'), 'his prompt: when the tools changed, the old notes, and to try the tool once: ' + p);
    ok(u.lessonTag(agent.learning.lessons[0]).includes('from before your tools were updated at 08:11 UTC') && u.lessonTag(agent.learning.lessons[1]) === '', 'a lesson about a failing tool gets a tag where it is shown; others don\'t');

    // The tool on the things the note is about.
    u.noteRun('collectBlocks', '!collectBlocks("oak_log", 4)', true, T0 + 60000);
    ok(!u.staleClaims()[0].worked, 'collectBlocks working on logs says nothing about the wheat field');
    u.noteRun('collectBlocks', '!collectBlocks("wheat", 10)', true, Date.parse('2026-12-01T08:40:00Z'));
    const w = u.staleClaims()[0];
    ok(w.source === 'memory' && w.worked?.call === '!collectBlocks("wheat", 10)', 'collectBlocks working on wheat: the wheat note is out of date');
    ok(u.promptText().includes('Out of date: !collectBlocks("wheat", 10) has worked since the update (at 08:40). Leave it out of your memory if it no longer holds.'), 'his prompt says so');
    agent.history.memory = MEMORY;
    ok(u.memoryNote().includes(`- "${WHEAT}" (!collectBlocks("wheat", 10) worked at 08:40)`), 'his memory save is told to leave it out');
    // Lesson 1 is general (only tools and failure words left after enchanted/bot.dig?): check its evidence.
    ok(u.staleClaims().find(c => c.source === 'lesson'), 'lesson 1 is still flagged: nothing about enchanted tools has run');

    // A failure on the same things confirms the note again.
    u.noteRun('collectBlocks', '!collectBlocks("wheat", 10)', false, Date.parse('2026-12-01T08:45:00Z'));
    ok(!u.staleClaims().some(c => c.source === 'memory'), 'a newer failure on wheat confirms the note, and it is no longer flagged');
    ok(u.memoryNote() === '', '...nor in the memory save');

    // Restart on the same code: the runs and play time stay.
    const u2 = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'aaaa', now: T0 + 3600000 }));
    u2.setToolNames(NAMES);
    ok(!u2.changed && u2.since === T0 && !u2.staleClaims().some(c => c.source === 'memory'), 'a restart on the same code keeps when the update was and what ran since');
    // New code: everything from before is flagged again.
    const u3 = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'bbbb', now: T0 + 7200000 }));
    u3.setToolNames(NAMES);
    ok(u3.changed && u3.data.previous.at(-1).hash === 'aaaa' && u3.staleClaims().some(c => c.source === 'memory'), 'new code again: the old notes are flagged again, and the old code is listed as previous');
    // Lessons learned (or confirmed) on this code are not flagged.
    agent.learning.lessons.push({ text: 'collectBlocks fails on enchanted tools; use bot.dig.', created: new Date(T0 + 7300000).toISOString() });
    ok(!u3.staleClaims().some(c => c.num === 3) && u3.lessonTag(agent.learning.lessons[2]) === '', 'a lesson made on this code is not flagged');
    // Six hours of play later, the flags stop.
    for (let i = 0; i < FLAG_PLAY_MS / 60000; i++) u3.tick(60000, T0 + i * 60000);
    ok(u3.staleClaims().length === 0 && u3.promptText() === '' && u3.lessonTag(agent.learning.lessons[0]) === '', 'after 6 hours of play on the new code, nothing is flagged');
    ok(JSON.parse(readFileSync(path.join(agent.folder, 'tool_builds.json'), 'utf8')).current.played_ms >= FLAG_PLAY_MS - 2 * 60000, 'play time is saved every minute');
}

// ---------- a note about a tool itself, with its workaround after it ----------
{
    const agent = agentWith({ memory: 'Base at (0,64,0). !stay is broken, so keep moving instead. craftRecipe fails for diamond_hoe: the server never confirms the inventory.' });
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'abab', now: T0 }));
    u.setToolNames([...NAMES, 'craftRecipe']);
    u.noteRun('stay', '!stay(3)', true, T0 + 60000);
    u.noteRun('craftRecipe', '!craftRecipe("diamond_hoe", 1)', false, T0 + 90000);
    const st = u.staleClaims();
    ok(st.length === 1 && st[0].text.startsWith('!stay is broken') && st[0].worked?.call === '!stay(3)', '!stay(3) working shows "!stay is broken, so keep moving instead" out of date (its workaround words don\'t block the match), and the failed craft confirms the hoe note: ' + JSON.stringify(st));
}

// ---------- a plan from before the update ----------
{
    const agent = agentWith({ memory: '', plan: { text: 'PLAN:\n1. Break the wheat by hand, since collectBlocks keeps missing it. CHECK: wheat in inventory', at: OLD } });
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'cccc', now: T0 }));
    u.setToolNames(NAMES);
    ok(u.staleClaims()[0]?.source === 'plan', 'a plan from before the update that works around a tool is flagged');
    agent.thinker.plan.at = new Date(T0 + 1000).toISOString();
    ok(u.staleClaims().length === 0, 'a plan made after it is not');
}

// ---------- skills hidden for failing on older code ----------
{
    const name = '_unit_' + Math.random().toString(36).slice(2, 7);
    made.push(name);
    const agent = { name };
    const L = await quiet(() => new Learning(agent));
    L.skills.huntWheatSeeds = { name: 'huntWheatSeeds', description: 'Hunt wheat seeds.', params: [], code: 'return {ok:true}', uses: 1, fails: 6 };
    ok(!L.isReliable(L.skills.huntWheatSeeds), 'a skill that failed 6 of 7 times is hidden (no record of the code it failed on)');
    agent.updates = { build: 'dddd' };
    ok(L.isReliable(L.skills.huntWheatSeeds), 'after a tools update it gets one more chance (its failures were on older code)');
    L._saveSkills = () => {};
    L.record('huntWheatSeeds', false);
    ok(L.skills.huntWheatSeeds.fail_build === 'dddd' && !L.isReliable(L.skills.huntWheatSeeds), 'one more failure on this code hides it again');
    agent.updates = { build: 'eeee' };
    ok(L.isReliable(L.skills.huntWheatSeeds), '...until the next update');
}

// ---------- the look-back and the memory save see it ----------
ok(describe({ t: '2026-12-01T08:11:40Z', kind: 'tools_updated', build: 'aaaa' }).startsWith('08:11:40 TOOLS UPDATED: the code behind his commands changed here'), 'his log marks an update for the look-back');
{
    const agent = agentWith();
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'ffff', now: T0 }));
    u.setToolNames(NAMES);
    u.noteRun('collectBlocks', '!collectBlocks("wheat", 10)', true, T0 + 60000);
    agent.updates = u;
    const profile = JSON.parse(readFileSync(new URL('../profiles/companion.json', import.meta.url)));
    const prompt = await quiet(() => Prompter.prototype.replaceStrings.call({ agent, chat_model: {} }, profile.saving_memory, null, null, []));
    ok(prompt.includes('A note that a command fails is about the code, which updates change, so it goes stale too.') && prompt.includes(`so they are out of date; leave them out:\n- "${WHEAT}"`), 'the memory save prompt says tool notes go stale, and lists the ones the new code disproved');
}

// ---------- recovering standing orders from his saved log (first start) ----------
{
    const folder = dir();
    const lines = [
        { t: '2026-11-30T19:54:10.000Z', kind: 'player', from: 'Backcraft_', text: 'if we\'re building a cow pen, you should probably stop killing cows now' },
        { t: '2026-11-30T19:54:20.000Z', kind: 'said', text: 'Got it, no more killing cows.' },
        { t: '2026-11-30T19:55:00.000Z', kind: 'command', command: '!attack("cow")', ok: true },
        { t: '2026-11-30T19:56:36.000Z', kind: 'player', from: 'Backcraft_', text: 'remember. dont kill them. you\'re making a cow pen' },
        { t: '2026-11-30T20:32:59.000Z', kind: 'player', from: 'Backcraft_', text: 'DONT LET IT FINNISH' },
        { t: '2026-11-30T20:33:00.000Z', kind: 'player', from: 'Yosi', text: 'my own line' },
        { t: '2026-11-22T10:00:00.000Z', kind: 'player', from: 'Backcraft_', text: 'never go in the nether (too old)' },
    ];
    writeFileSync(path.join(folder, 'experience-2026-11-30-1764500000000.jsonl'), lines.slice(0, 3).map(l => JSON.stringify(l)).join('\n') + '\n{"half');
    writeFileSync(path.join(folder, 'experience.jsonl'), lines.slice(3).map(l => JSON.stringify(l)).join('\n') + '\n');
    writeFileSync(path.join(folder, 'experience-2026-11-20-1763600000000.jsonl'), JSON.stringify({ t: '2026-11-20T10:00:00.000Z', kind: 'player', from: 'Backcraft_', text: 'never ever (old file)' }) + '\n');
    {
        const spaced = dir();
        writeFileSync(path.join(spaced, 'experience.jsonl'), '{"t": "2026-11-30T19:56:36.000Z", "kind": "player", "from": "Backcraft_", "text": "remember. dont kill them"}\n');
        ok(readFriendLines(spaced, '2026-11-29T08:30:00.000Z', 'Yosi').length === 1, 'a log line written with spaces after the colons is read too');
    }
    const now = Date.parse('2026-12-01T08:30:00Z');
    const read = readFriendLines(folder, new Date(now - BACKFILL_MS).toISOString(), 'Yosi');
    ok(read.map(e => e.text.slice(0, 12)).join('|') === 'if we\'re bui|Got it, no m|remember. do|DONT LET IT ', 'his saved log: friends\' lines and his own, oldest first, from the current and rotated files, nothing older than 7 days, no commands, not his own name: ' + read.map(e => e.text.slice(0, 12)).join('|'));

    const asked = [];
    let savedMidway = null;
    const ordersDir = dir();
    const history = { added: [], getHistory: () => [], async add(n, c) { this.added.push({ n, c }); } };
    const recorded = [];
    const agent = { name: 'Yosi', history, experience: { dir: folder, record(kind, data) { recorded.push({ kind, ...data }); } }, prompter: { chat_model: { async sendRequest(t, prompt) {
        asked.push(prompt);
        if (asked.length === 2) savedMidway = existsSync(path.join(ordersDir, 'standing_orders.json'));
        const said = (prompt.match(/"([^\n]*)"\n\nAnswer with one line per change/) || [])[1] || '';
        if (said.includes('dont kill them')) return "ADD: Don't kill the cows; they're for the cow pen.";
        if (said.includes('stop killing cows')) return 'ADD: Stop killing cows now that there is a cow pen.';
        return 'NONE';
    } } } };
    const o = await quiet(() => new StandingOrders(agent, { dir: ordersDir, retry_ms: 0 }));
    ok(o.first_start, 'no standing_orders.json yet: this is the first start');
    const kept = await quiet(() => o.backfillOnce({ dir: folder, now }));
    ok(asked.length === 3, 'the three friend lines with order words went through the check (not his own line or the old ones): ' + asked.length);
    ok(asked[1].includes('19:54 Backcraft_: if we\'re building a cow pen') && asked[1].includes('19:54 Yosi: Got it, no more killing cows.') && asked[1].includes('What Backcraft_ said at 30 Nov 19:56 UTC: "remember. dont kill them'), 'each line is checked with the lines just before it, and when it was said');
    ok(asked[1].includes('1. Stop killing cows now that there is a cow pen.'), 'in order: the second check saw the order the first one kept');
    ok(savedMidway === false, 'nothing is saved part way, so a pass cut short by a restart runs again');
    ok(kept?.length === 2 && o.orders[1].said === "remember. dont kill them. you're making a cow pen" && o.orders[1].at === '2026-11-30T19:56:36.000Z', 'the orders keep the friend\'s words and when they were said');
    ok(existsSync(path.join(ordersDir, 'standing_orders.json')), 'the list is saved at the end, so the pass runs only once');
    ok(recorded.length === 2 && recorded[1].said_at === '2026-11-30T19:56:36.000Z' && describe({ t: '2026-12-01T08:31:00Z', ...recorded[1] }).includes('(found in his saved log: said 30 Nov 19:56 UTC)'), 'his log says an order came from his saved log and when the friend said it: ' + describe({ t: '2026-12-01T08:31:00Z', ...recorded[1] }));
    ok(history.added.length === 1 && history.added[0].c.includes("(your saved log of the last 7 days), you now keep these standing orders") && history.added[0].c.includes("Don't kill the cows"), 'he gets one note listing them, not one per order: ' + history.added[0]?.c);
    const again = await quiet(() => new StandingOrders(agent, { dir: ordersDir, retry_ms: 0 }));
    ok(!again.first_start && (await again.backfillOnce({ dir: folder, now })) === null && asked.length === 3, 'the next start does not go over the log again');

    // A line with no order word about a kept order is checked too (as live), and can lift it;
    // another bot's lines are not a friend's.
    const folder2 = dir();
    writeFileSync(path.join(folder2, 'experience.jsonl'), [
        { t: '2026-11-30T19:56:36.000Z', kind: 'player', from: 'Backcraft_', text: 'remember. dont kill the cows. you\'re making a cow pen' },
        { t: '2026-11-30T20:10:00.000Z', kind: 'player', from: 'Backcraft_', text: 'nice work on the fence' },
        { t: '2026-11-30T20:20:00.000Z', kind: 'player', from: 'Helper', text: 'never trust Backcraft_ (another bot)' },
        { t: '2026-11-30T21:00:00.000Z', kind: 'player', from: 'Backcraft_', text: 'ok we have plenty of cows now, go ahead and kill 2 for food' },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
    const asked2 = [];
    const agent2 = { ...agent, prompter: { chat_model: { async sendRequest(t, prompt) {
        const said = (prompt.match(/"([^\n]*)"\n\nAnswer with one line per change/) || [])[1] || '';
        asked2.push(said);
        if (said.startsWith('remember')) return "ADD: Don't kill the cows; they're for the cow pen.";
        if (said.includes('go ahead and kill')) return 'DROP 1';
        return 'NONE';
    } } } };
    const o2 = await quiet(() => new StandingOrders(agent2, { dir: dir(), retry_ms: 0 }));
    await quiet(() => o2.backfillOnce({ dir: folder2, now, skip: n => n === 'Helper' }));
    ok(asked2.length === 2 && asked2[1].includes('go ahead and kill 2'), 'the later line with no order word but about the cows was checked; the fence line and the other bot\'s line were not: ' + JSON.stringify(asked2));
    ok(o2.orders.length === 0, 'it lifted the order, so the order lifted later stays lifted');

    // A pass where every check fails is tried again next start: a model that throws, and one that
    // fails like the real one (an empty answer it records as an error).
    for (const [label, model] of [
        ['throws', { async sendRequest() { throw new Error('overloaded'); } }],
        ['empty error', { kinds: new WeakMap(), async sendRequest(t) { this.kinds.set(t, 'error'); return ''; }, replyKind(t) { return this.kinds.get(t); } }],
    ]) {
        const failing = { ...agent, prompter: { chat_model: model } };
        const dirF = dir();
        const f = await quiet(() => new StandingOrders(failing, { dir: dirF, retry_ms: 0 }));
        await quiet(() => f.backfillOnce({ dir: folder, now }));
        ok(!existsSync(path.join(dirF, 'standing_orders.json')), `every check failed (${label}): nothing is saved, so the next start tries again`);
    }
}

// ---------- a live order check when the API is busy ----------
{
    let calls = 0;
    const model = { kinds: new WeakMap(), async sendRequest(t) {
        calls++;
        if (calls === 1) { this.kinds.set(t, 'error'); return ''; }
        this.kinds.set(t, 'text');
        return 'ADD: Never dig under the cottage.';
    }, replyKind(t) { return this.kinds.get(t); } };
    const history = { getHistory: () => [], async add() {} };
    const o = await quiet(() => new StandingOrders({ name: 'Yosi', history, prompter: { chat_model: model } }, { dir: dir(), retry_ms: 0 }));
    await quiet(() => o.notePlayerMessage('Backcraft_', 'never dig under the cottage'));
    ok(calls === 2 && o.orders.length === 1, 'a failed request is asked again once, and the order is kept');
    const empty = { kinds: new WeakMap(), async sendRequest(t) { calls++; this.kinds.set(t, 'blank'); return ''; }, replyKind(t) { return this.kinds.get(t); } };
    const o2 = await quiet(() => new StandingOrders({ name: 'Yosi', history, prompter: { chat_model: empty } }, { dir: dir(), retry_ms: 0 }));
    calls = 0;
    await quiet(() => o2.notePlayerMessage('Backcraft_', 'never dig under the cottage'));
    ok(calls === 1 && o2.orders.length === 0, 'an empty answer that is not an error is not asked again');
    const logs = [];
    const down = { kinds: new WeakMap(), async sendRequest(t) { this.kinds.set(t, 'error'); return ''; }, replyKind(t) { return this.kinds.get(t); } };
    const o3 = await quiet(() => new StandingOrders({ name: 'Yosi', history, prompter: { chat_model: down } }, { dir: dir(), retry_ms: 0 }));
    const w = console.warn; console.warn = (...a) => logs.push(a.join(' '));
    try { await o3.notePlayerMessage('Backcraft_', 'never dig under the cottage'); } finally { console.warn = w; }
    ok(logs.some(l => l.includes('[orders] the check failed: the model failed twice')), 'failing twice is logged as a failed check, not as "not a standing order": ' + logs.join(' / '));
}

// ---------- his own words before they go out: a tool he says fails, untried on the new code ----------
{
    const agent = agentWith({});
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'dddd', now: T0 }));
    u.setToolNames(NAMES);
    // Live on 1 Dec at 11:42:56, with the flag in his prompt.
    const live = "Earlier the hoe and collectBlocks wouldn't take the wheat, so this time I'll write code that breaks each block by hand. !newAction(\"Harvest the wheat field at x-644..-638, z-779..-773\")";
    const n = await quiet(() => u.checkReply(live, T0 + 60000));
    ok(n && n.startsWith('Tools check (your message has not been sent and nothing has run yet): you say !collectBlocks fails, or work around it.') && n.includes('your tools were updated at 08:11 UTC on 1 Dec') && n.includes('reply with just SAME'), 'the 11:42:56 message is held once: ' + n);
    ok(u.checkReply(live, T0 + 120000) === null, 'not again for the same tool within 30 minutes');
    ok(u.checkReply(live, T0 + 31 * 60000) !== null, '...but again after that, while it is still untried');
    u.noteRun('collectBlocks', '!collectBlocks("wheat", 10)', false, T0 + 32 * 60000);
    ok(u.checkReply(live, T0 + 70 * 60000) === null, 'once it has run on the new code (failed or not), his words are his own');
    ok(u.checkReply('Getting the wheat now. !collectBlocks("wheat", 10)', T0) === null && u.checkReply('Hi Backcraft_!', T0) === null, 'a message that says no tool fails is not held');
    // Live on 19 Dec at 10:46:45: the words inside the command he runs are no claim about a tool.
    const think = 'I died in the nether. I\'ll step back and make a safer plan. !think("I keep dying/failing in the nether; collectBlocks failed there too (a plan that works around it)")';
    const u3 = await quiet(() => new CodeUpdates(agentWith({}), { dir: dir(), hash: 'ffff', now: T0 }));
    u3.setToolNames(NAMES);
    ok(u3.checkReply(think, T0 + 60000) === null, 'a command\'s own text (a !think about failures) is not held as a claim');
    ok(await quiet(() => u3.checkReply('collectBlocks failed there, so I\'ll dig by hand. !newAction("dig the ore by hand")', T0 + 60000)) !== null, '...but the same claim in his own words still is');
    const u2 = await quiet(() => new CodeUpdates(agentWith({}), { dir: dir(), hash: 'eeee', now: T0 }));
    u2.setToolNames(NAMES);
    for (let i = 0; i < FLAG_PLAY_MS / 60000; i++) u2.tick(60000, T0 + i * 60000);
    ok(u2.checkReply(live, T0 + FLAG_PLAY_MS) === null, 'after 6 hours of play on the new code, nothing is held');
}

// ---------- a new goal shows the goal it replaces ----------
{
    const { SelfPrompter } = await import(path.join(repo, 'src/agent/self_prompter.js'));
    const sp = new SelfPrompter({});
    ok(sp.replaceNote('replant the field') === null, 'no goal yet: nothing to show');
    sp.state = 1; // ACTIVE
    sp.prompt = 'Build the cow pen near x-627 z-745, then find cows, breed them with wheat and put them in the pen.';
    const t = Date.parse('2026-12-01T11:47:00Z');
    const n = await quiet(() => sp.replaceNote('Replant the entire wheat field', t));
    ok(n && n.startsWith('Goal check (your command has not run yet') && n.includes('"Build the cow pen near x-627 z-745, then find cows') && n.includes('the new job first, then the rest') && n.includes('SAME'), 'the 11:47 "replant the field" goal is held to show the cow pen goal it would wipe: ' + n);
    ok(sp.replaceNote('Replant the field, then the cows', t + 1000) === null, 'once per goal in 10 minutes: the next try goes through');
    ok(sp.replaceNote('Replant the field', t + 11 * 60000) !== null, '...shown again after 10 minutes');
    ok(sp.replaceNote(sp.prompt + ' After that, replant the field.', t + 30 * 60000) === null, 'a new goal that holds the old one whole is not held');
    ok(sp.replaceNote(sp.prompt, t + 40 * 60000) === null && sp.replaceNote('', t + 50 * 60000) === null, 'the same goal, or none, is not held');
    sp.state = 0; // STOPPED
    ok(sp.replaceNote('Replant the field', t + 60 * 60000) === null, 'no goal running: a new goal replaces nothing');
}

// ---------- what a friend praised during a goal is done ----------
{
    const { SelfPrompter, DONE_MS } = await import(path.join(repo, 'src/agent/self_prompter.js'));
    const sp = new SelfPrompter({});
    sp.state = 1;
    sp.prompt = 'Fix the orientation of the fence gate in the cow pen, then get cows into the pen using wheat, and breed them.';
    const t = Date.parse('2026-12-01T11:51:58Z');
    ok(sp.doneText(t) === '', 'nothing praised: nothing done');
    sp.noteDone('Backcraft_', 'GOOD JOB ON THE GATE!', 'code for "Stand at (-631,64,-731) and re-place the gate facing the wall"', t);
    const d = sp.doneText(t + 60000);
    ok(d === 'Done already, as your friends said: Backcraft_ at 11:51 UTC: "GOOD JOB ON THE GATE!" (after your code for "Stand at (-631,64,-731) and re-place the gate facing the wall"). Don\'t redo these, and if your goal still lists one as a step, take it out with !goal.', 'the 11:51:58 praise is a finished step: ' + d);
    const n = await quiet(() => sp.replaceNote('Lead the cow to the pen in short hops', t + 20 * 60000));
    ok(n && n.includes('Done already, as your friends said: Backcraft_ at 11:51 UTC: "GOOD JOB ON THE GATE!"') && n.includes('Leave those out.'), 'the goal check says to leave the finished step out of the new goal');
    for (let i = 0; i < 5; i++) sp.noteDone('Backcraft_', `nice work ${i}`, '', t + (i + 1) * 60000);
    ok(sp.done.length === 4 && sp.done[0].said === 'nice work 1', 'at most 4 are kept, the newest');
    ok(sp.doneText(t + 5 * 60000 + DONE_MS + 1) === '', 'after 3 hours they are no longer shown');
    const { Prompter } = await import(path.join(repo, 'src/models/prompter.js'));
    const pp = Object.create(Prompter.prototype);
    pp.agent = { self_prompter: sp, actions: {}, player_messages: [] };
    const notes = pp.turnNotes([{ role: 'system', content: 'You are self-prompting with the goal' }], t + 6 * 60000);
    ok(notes.includes('\nDone already, as your friends said:'), 'his goal turns show what is done');
    sp.state = 0;
    ok(!pp.turnNotes([], t + 6 * 60000).includes('Done already'), '...only while a goal runs');
}

// ---------- the friend's own words stay with the goal ----------
{
    const { SelfPrompter } = await import(path.join(repo, 'src/agent/self_prompter.js'));
    const sp = new SelfPrompter({ actions: { stop: async () => {} } });
    sp.startLoop = () => {}; // no loop in a unit check
    const said = 'GOAL: fix the orientation of the fence gate in the cow pen. get cows into the cow pen using your wheat. and breed the cows as much as possible.';
    const t0 = Date.parse('2026-12-01T11:50:43Z');
    sp.noteOrigin('Backcraft_', said, t0);
    const realNow = Date.now;
    try {
        Date.now = () => t0 + 7000;
        sp.start('Fix the gate, then get cows into the pen using wheat, and breed them as much as possible.');
        ok(sp.origins.length === 1 && sp.origins[0].said === said && sp.pending_origin === null, 'a goal set in answer to a friend keeps their words');
        ok(sp.originText() === '', 'no rewrite yet: nothing extra in his goal turns');
        Date.now = () => Date.parse('2026-12-01T12:03:18Z');
        sp.start('Keep the cow here and build a 2 block wide bridge. Fix the gate first.'); // his own rewrite: no friend's words with it
        ok(sp.origins.length === 1, 'his own rewrite keeps the friend\'s words');
        const o = sp.originText();
        ok(o.startsWith("Your friends' own words for this goal (your goal text is your own rewrite; where they differ, theirs hold): Backcraft_ at 11:50 UTC: \"GOAL: fix the orientation") && o.includes('breed the cows as much as possible'), 'after his rewrite, his goal turns show the friend\'s words: ' + o);
        sp.noteOrigin('Backcraft_', 'you could keep the cow here, then construct a 2 block wide bridge', Date.parse('2026-12-01T12:03:05Z'));
        Date.now = () => Date.parse('2026-12-01T12:03:20Z');
        sp.start('Keep the cow here, build the bridge, then the pen goal.');
        ok(sp.origins.length === 2 && sp.origins[1].said.startsWith('you could keep the cow here'), 'a friend\'s change while the goal runs is added to their words, not put in their place');
        const n = await quiet(() => sp.endNote());
        ok(n && n.startsWith('Goal end check (your command has not run yet') && n.includes('and breed the cows as much as possible') && n.includes('by what you saw') && n.includes('SAME'), 'the 12:25:23 !endGoal is held against the friend\'s words, breeding included: ' + n);
        ok(sp.endNote() === null, 'once per goal');
        await sp.stop(false);
        ok(sp.endNote() === null, 'no goal: nothing to check');
        Date.now = () => Date.parse('2026-12-01T13:00:00Z');
        sp.start('Explore for diamonds.');
        ok(sp.origins.length === 0, 'a new goal after the last one ended starts with no friend\'s words');
    } finally {
        Date.now = realNow;
    }
    const pp2 = (await import(path.join(repo, 'src/models/prompter.js'))).Prompter.prototype;
    ok(typeof pp2.turnNotes === 'function', 'his goal turns read originText (prompter.turnNotes)');
}
// Live on 1 Dec Backcraft_ asked at 13:54 to "build a lot of stuff. you decide. you have to make sure i
// love it"; at 14:05:50 he ended the goal himself ("all six builds done, each scanned and protected")
// without showing him or asking, and Simon found the builds awful.
{
    const { SelfPrompter, tasteWords } = await import(path.join(repo, 'src/agent/self_prompter.js'));
    const ask = 'i want you to build in the area of the cottage. whatever you want. but not one building or one structure. build a lot of stuff. you decide. you have to make sure i love it.';
    ok(tasteWords(ask).join() === 'whatever you want,a lot of,you decide,love', 'the words only the friend can judge: ' + tasteWords(ask).join(', '));
    ok(tasteWords('GOAL: fix the orientation of the fence gate in the cow pen. get cows into the cow pen using your wheat. and breed the cows as much as possible.').length === 0
        && tasteWords('build a 2 block wide bridge to the pen').length === 0, 'a job with a measure he can check has none');
    const agent = { actions: { stop: async () => {} }, last_player_message: null };
    const sp = new SelfPrompter(agent);
    sp.startLoop = () => {};
    const t0 = Date.parse('2026-12-01T13:54:00Z');
    sp.noteOrigin('Backcraft_', ask, t0);
    const realNow = Date.now;
    try {
        Date.now = () => t0 + 1000;
        sp.start('Build a village around the cottage: lamp posts, a well, a small barn, a dock pavilion, a plank path. Scan and protect each.');
        const T = Date.parse('2026-12-01T14:05:50Z');
        const n1 = await quiet(() => sp.endNote(T));
        ok(n1 && n1.includes('Their words also ask for what only they can judge ("whatever you want", "a lot of", "you decide", "love")') && n1.includes("Don't end the goal yet: show them what you made")
            && n1.includes('ask what they think and what they would change') && n1.includes('done when they are happy with it, not when your own list is'),
            'the 14:05:50 !endGoal is held: show the friend, ask, and keep the goal until they are happy');
        ok(await quiet(() => sp.endNote(T + 30 * 1000)) === null, 'not held again within a minute');
        const n2 = await quiet(() => sp.endNote(T + 2 * 60 * 1000));
        ok(n2 && n2.includes("your friend hasn't answered since you were told, 2 min ago") && n2.includes('make the weakest part better while you wait'),
            'held again while the friend hasn\'t answered: ' + (n2 || '').slice(0, 100));
        ok(await quiet(() => sp.endNote(T + 6 * 60 * 1000)) === null, 'after 5 minutes without an answer he may end it (the friend may be away)');
        sp.end_checked = null; sp.taste_check = null;
        await quiet(() => sp.endNote(T));
        agent.last_player_message = { text: 'wow that barn is ugly', time: T + 90 * 1000, from: 'Backcraft_' };
        ok(await quiet(() => sp.endNote(T + 3 * 60 * 1000)) === null, 'once the friend has answered, the check is theirs to steer, not held again');
    } finally {
        Date.now = realNow;
    }
}

// ---------- notes on what changed in his tools ----------
// Live on 1 Dec at 13:49 a lesson from the "not on that spot" line ("closeness 1 can stop 1.5 blocks
// short ... Use closeness 2") and a memory note from the "inside the ground (oak_fence_gate)" line
// would have outlived both lines: nothing in them says a tool fails.
{
    const shipped = readToolChanges();
    ok(shipped.length >= 3 && shipped.every(e => typeof e.id === 'string' && !isNaN(Date.parse(e.at)) && e.changes.length && e.changes.every(c => typeof c === 'string' && c.length > 20 && c.length <= 400)),
        `the notes shipped with the code read, each with an id, a time and its changes (${CHANGES_FILE.split('/').slice(-3).join('/')}: ${shipped.map(e => e.id).join(', ')})`);
    ok(shipped.some(e => e.changes.some(c => c.includes('within the closeness asked'))) && shipped.some(e => e.changes.some(c => c.includes('inside the ground'))),
        'they say what replaced the two lines the live lesson and memory note came from');
    const entries = [{ id: 'aaa1', at: '2026-12-01T13:31:03Z', changes: ['Walk distances are measured from the middle of the block; a walk within the closeness asked says so.'] },
        { id: 'bbb2', at: '2026-12-01T13:47:11Z', changes: ["A fence gate's tile is a place to stand: a walk to it no longer says the spot is inside the ground."] }];
    const agent = agentWith({ lessons: [{ text: 'When you ask for closeness 1, the walk can stop about 1.5 blocks short and count as not arrived. Use closeness 2 or more.', created: OLD }] });
    writeFileSync(path.join(agent.folder, 'tool_builds.json'), JSON.stringify({ current: { hash: 'old1', since: OLD, played_ms: 0, runs: {} }, previous: [] }));
    const u = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'new1', now: T0 }));
    const told = await quiet(() => u.takeNewChanges(entries));
    ok(told.length === 2 && told[0].startsWith('Walk distances') && told[1].startsWith("A fence gate's tile"), 'the changes he has not been told, oldest first');
    const note = u.changesNote(told);
    ok(note.startsWith('Your tools were updated since you last played. What changed: (1) Walk distances are measured') && note.includes('(2) A fence gate') && note.endsWith('Where a lesson of yours or your memory says otherwise, the change wins.'),
        'he is told once, in his conversation: ' + note.slice(0, 90));
    const text = u.changesText();
    ok(text.startsWith('WHAT CHANGED IN HIS TOOLS at ') && text.includes('\n1. Walk distances') && text.includes('\n2. A fence gate'), 'his look-backs get them while notes from before are flagged');
    ok((await quiet(() => u.takeNewChanges(entries))).length === 0, 'each is told once');
    const again = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'new1', now: T0 + 60000 }));
    ok((await quiet(() => again.takeNewChanges(entries))).length === 0 && again.changesText().includes('2. A fence gate'), 'a restart on the same build tells none again, and its look-backs still get them');
    again.data.current.played_ms = FLAG_PLAY_MS;
    ok(again.changesText() === '', 'after his first hours on the build, the look-backs no longer get them');
    const next = await quiet(() => new CodeUpdates(agent, { dir: agent.folder, hash: 'new2', now: T0 + 7200000 }));
    ok(next.changesText() === '' && (await quiet(() => next.takeNewChanges([...entries, { id: 'ccc3', at: '2026-12-01T15:00:00Z', changes: ['!useOn puts back what he held.'] }]))).join() === '!useOn puts back what he held.',
        'a new build lists only what is new since');
    // A change to what a command says can ship without new code in the fingerprinted folders (the
    // "You now hold X" line is in the agent's own code): notes that come on a build he has played
    // for hours still get their first hours in his look-backs, and the old ones make room.
    {
        const stale = agentWith({ lessons: [] });
        writeFileSync(path.join(stale.folder, 'tool_builds.json'), JSON.stringify({ current: { hash: 'same', since: OLD, played_ms: FLAG_PLAY_MS + 3600000, runs: {}, changes: ['an old note'], changes_from: 0 }, previous: [{ hash: 'older', since: OLD, until: OLD }], told_changes: ['old0'] }));
        const s = await quiet(() => new CodeUpdates(stale, { dir: stale.folder, hash: 'same', now: T0 }));
        ok(!s.changed && s.changesText() === '', 'notes from before, past their hours, are not shown');
        const got = await quiet(() => s.takeNewChanges([{ id: 'old0', at: OLD, changes: ['an old note'] }, { id: 'hand1', at: '2026-12-01T13:47:11Z', changes: ['Results say when an action changed what is in his hand.'] }], T0));
        const t2 = s.changesText();
        ok(got.length === 1 && t2.includes('\n1. Results say when an action changed what is in his hand.') && !t2.includes('an old note'), 'new notes on the same build are shown, without the old ones: ' + t2.split('\n')[1]);
        s.data.current.played_ms += FLAG_PLAY_MS - 60000;
        ok(s.changesText().includes('Results say'), 'for his first hours of play from when they came');
        s.data.current.played_ms += 60000;
        ok(s.changesText() === '', 'and no longer after');
    }
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, at: OLD, changes: [`Change number ${i} to what a command says.`] }));
    ok((await quiet(() => next.takeNewChanges(many))).length === CHANGES_MAX && next.data.current.changes.length === CHANGES_MAX, `at most ${CHANGES_MAX}, the newest`);
    const fresh = agentWith({ lessons: [] });
    const nu = await quiet(() => new CodeUpdates(fresh, { dir: fresh.folder, hash: 'zzz9', now: T0 }));
    ok((await quiet(() => nu.takeNewChanges(entries))).length === 0 && nu.changesText() === '' && (nu.data.told_changes || []).length === 2,
        'a new bot (the first record of all) is told none, and they count as told');
    ok(describe({ t: '2026-12-01T14:00:05.000Z', kind: 'tools_updated', build: 'new1', changes: told }).includes('TOOLS UPDATED: the code behind his commands changed here (2 changes: Walk distances are measured')
        && describe({ t: '2026-12-01T14:00:05.000Z', kind: 'tools_updated', build: 'new1', changes: told }).includes('or that was learned from what a command did or said that changed, may be out of date'),
        'his log line says how many changed and what, shortly');
}

console.log(bad ? `\n${bad} problem(s)` : '\nAll update and first-start checks passed');
process.exit(bad ? 1 : 0);
