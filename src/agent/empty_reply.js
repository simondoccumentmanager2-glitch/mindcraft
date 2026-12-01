// What to do when the chat model's reply is empty. An empty reply (the prompt asks for a tab) is how
// he says "nothing to add", and right after he has answered and run his command it ends his turn, as
// it should: on 30 Nov from 20:30 to 20:38, four of the seven "no response" lines came right after a
// reply and a !stop, and three after a newer message took over the reply. What left him idle came
// before them: at 20:30:05 he said "I'll deal with the leather for the books next", ran !stop, and
// then nothing ran and no goal was left to carry it on, so nothing happened for two minutes.
//
// So silence gets one more try, with a note saying why, only where it leaves something undone:
// - a friend's message he hasn't said a word back to yet ("unanswered"),
// - a goal turn, whose reply must run a command ("goal": the goal loop itself asks again, so the
//   note just goes in its history), and
// - he said he would do something, but nothing is running and no goal will carry it on ("promise").
// If a friend's message gets no text at all, twice (the model returned nothing, not even a tab: a
// refusal, or every try failed), he says he's stuck instead of leaving them with silence.

const PROMISE_RE = /\b(i'?ll|i will|i'?m going to|i am going to|i'?m gonna|going to|gonna|let me|next|then i)\b/i;
const WAITING_RE = /\b(wait|waiting|hold|holding|pause|paused|pausing|stay put|staying put|stand by|standing by|holler|let me know|tell me|when you'?re ready|if you want|your call|up to you)\b/i;
export const PROMISE_MS = 3 * 60 * 1000; // a promise older than this was overtaken by what came after it

export function clipText(text, n) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// "ok", "lol", "nice one", "thanks!": a few small-talk words and no question need no answer.
// "THEY'RE RIPE" or "stop" are short but say something, so they do.
const SMALL_TALK = new Set(('ok okay k kk lol lmao lmfao rofl haha hah heh hehe hmm hm nice cool thanks thank you thx ty np '
    + 'good great awesome sweet yes yeah yep yup ya yea no nah nope sure alright aight fine gg wow oh ah oops bet sounds '
    + 'got it noted understood right true one job well done very much too ok').split(' '));
export function isSmallTalk(text) {
    const t = String(text || '').trim();
    if (t.includes('?')) return false;
    const words = t.toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z0-9]/g, '')).filter(Boolean);
    return words.length <= 4 && words.every(w => SMALL_TALK.has(w));
}

// Whether a line he said promises more ("I'll get the leather next") rather than waiting ("I'll wait
// here, holler when you want me") or asking ("Want me to get leather next?").
export function promisesMore(text) {
    const t = String(text || '').trim();
    if (!t || /\?\s*$/.test(t)) return false;
    return PROMISE_RE.test(t) && !WAITING_RE.test(t);
}

// The sentence that makes the promise (the last one that does), to quote it back to him.
export function promiseSentence(text) {
    const parts = String(text || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!])\s+/);
    return parts.filter(p => PROMISE_RE.test(p)).at(-1) || parts.at(-1) || '';
}

// ctx: {
//   reason: 'blank' (only whitespace: the model chose to say nothing), 'none' (no text at all),
//           'failed' (every try failed), 'superseded' (a newer message takes over the reply),
//           'budget' (the spend limit stopped it; he has said so already),
//   self_prompt, from_other_bot, goal_active, goal, source, message,
//   answered: he said something to chat since this message came in,
//   last_said: { text, time } (the last thing he said), busy: an action is running,
//   nudged: the last line a "promise" note was shown for (it is shown once per line), now }
// Returns { kind, note, again } (again: ask once more within this reply; false for a goal turn,
// whose loop asks again by itself), or null to stay quiet.
export function emptyReplyRetry(ctx) {
    const { reason, self_prompt, from_other_bot } = ctx;
    if (from_other_bot || reason === 'superseded' || reason === 'budget' || reason === 'failed') return null;
    if (self_prompt && ctx.goal_active) {
        return { kind: 'goal', again: false,
            note: `Your reply was empty, but your goal is still on: "${clipText(ctx.goal, 240)}". On a goal turn your reply must run a command: the next step for it. If the goal is done, or you can't go on, say so in a line and end it with !endGoal.` };
    }
    if (!self_prompt && !ctx.answered && !isSmallTalk(ctx.message)) {
        return { kind: 'unanswered', again: true,
            note: `${ctx.source} said "${clipText(ctx.message, 200)}" and you haven't answered them yet. If it was meant for you, answer now (a line is enough), or run the command it asks for. Reply with just a tab only if it needs nothing from you.` };
    }
    const said = ctx.last_said;
    const now = ctx.now ?? Date.now();
    if (!ctx.goal_active && !ctx.busy && said?.text && now - (said.time || 0) <= PROMISE_MS
        && said.text !== ctx.nudged && promisesMore(said.text)) {
        return { kind: 'promise', again: true,
            note: `You said "${clipText(promiseSentence(said.text), 200)}", but nothing is running and you have no goal, so it won't happen by itself. If you still mean to do it, run its first command now (for a longer job, set it with !goal). If you're waiting for your friend, reply with just a tab.` };
    }
    return null;
}

// After the one more try came back empty too, or when every try failed: what to say so a friend
// isn't left with silence, or '' to stay quiet. Only when the model gave no text at all (a tab,
// twice, is its answer that nothing is needed), and only for a friend's message he hasn't answered.
export function stuckLine(ctx) {
    if (ctx.self_prompt || ctx.from_other_bot || ctx.answered || isSmallTalk(ctx.message)) return '';
    if (ctx.reason !== 'none' && ctx.reason !== 'failed') return '';
    return `Sorry ${ctx.source}, I got stuck and couldn't come up with an answer to that. Can you say it another way?`;
}

// !stfu mutes him and ends his goal. It is for a friend who asks for quiet: on 30 Nov at 20:28:21,
// on his own goal turn, he said "I'll stop wandering and tell you where things stand" and ran
// !stfu, so he told nobody anything and his goal was gone. Returns the note if it must not run now.
const QUIET_RE = /\b(shut up|stfu|be quiet|quiet|stop talking|stop chatting|talk less|less talking|silence|hush|zip it|enough talking|stop spamming|spam)\b/i;
export const QUIET_ASK_MS = 5 * 60 * 1000;
export function stfuNote({ self_prompt, last_player_message, now = Date.now() }) {
    if (!self_prompt) return null; // answering a friend: their message is the reason
    const m = last_player_message;
    if (m && now - (m.time || 0) <= QUIET_ASK_MS && QUIET_RE.test(String(m.text || ''))) return null;
    return 'Not run: !stfu mutes you and ends your goal, and it is only for when a friend asks you to be quiet, which nobody has. To stop what you are doing use !stop; to tell your friend where things stand, just say it.';
}
