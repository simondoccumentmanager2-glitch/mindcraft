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
