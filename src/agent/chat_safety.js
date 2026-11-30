// Keeps the AI's chat from doing anything except chatting.
//
// A Minecraft server kicks a player whose chat contains control characters or the section
// sign (§). Mineflayer sends a message longer than 256 characters as separate 256-character
// lines, and any line that starts with "/" is sent to the server as a command.

const CHAT_LINE_LIMIT = 256;

// Replaces the characters a server refuses in chat (control characters, DEL and §) with spaces.
export function cleanChat(text) {
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    return String(text).replace(/[\u0000-\u001f\u007f\u00a7]/g, ' ');
}

// Splits text into chat lines of at most 256 characters. Leading slashes and spaces are removed
// from every line, so no line can be sent as a server command.
export function safeChatLines(text, limit = CHAT_LINE_LIMIT) {
    const lines = [];
    let rest = cleanChat(text);
    while (rest.length > 0) {
        rest = rest.replace(/^[\s/]+/, '');
        if (rest.length === 0) break;
        let cut = Math.min(limit, rest.length);
        const last = rest.charCodeAt(cut - 1);
        if (cut < rest.length && cut > 1 && last >= 0xd800 && last <= 0xdbff)
            cut--; // don't split an emoji (a UTF-16 surrogate pair) across two lines
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    return lines;
}

// A reply that says nothing: empty, or a few stray characters with no letter of the alphabet, no
// digit and no command. Asked to answer with just a tab when he has nothing to say, the chat model
// sometimes writes junk instead: "ΙΎ" at 16:54:13 and "ā€ƒ" at 16:54:55 on 30 Nov, and the second
// went to chat.
export function isNoReply(text) {
    const t = String(text ?? '').trim();
    return t.length === 0 || (t.length <= 4 && !/[A-Za-z0-9!]/.test(t));
}
