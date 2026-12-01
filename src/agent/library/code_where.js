// Where code that threw was, as short lines the model can act on: the frames of code run in a
// compartment (a saved skill, or the code of !newAction) with the line of code itself, after the
// bot's own function it threw in, if any. Live on 1 Dec at 12:23:47 the model got "Stack trace:
// undefined" for a saved skill that threw (the error was made a string before its stack was read),
// and the full stack it should have had is mostly node and ses internals.
//
// skills: the saved skills by name ({code}); a skill's code starts on line 2 of what is evaluated
// (learning.js _compile). main: {code, first_line} for the code of !newAction, whose first line is
// line first_line of what is evaluated (coder.js _stageCode).
export function whereThrown(stack, { skills = {}, main = null } = {}) {
    const frames = String(stack || '').split('\n').filter(l => /^\s*at\s/.test(l));
    const codeLine = (code, n) => String(code || '').split('\n')[n - 1]?.trim().slice(0, 160) || '';
    // Lines are counted as the model wrote them, from its first line that isn't blank: the code of
    // !newAction comes after the "javascript" of its code fence, so it starts with an empty line.
    const lead = code => (String(code || '').match(/^(?:[ \t]*\n)*/)[0].match(/\n/g) || []).length;
    const inCode = l => {
        const m = l.match(/^\s*at (?:async )?([\w$.<>]+)?\s*\(?.*<anonymous>:(\d+):(\d+)\)?\s*$/);
        if (!m) return null;
        const name = String(m[1] || '').replace(/^Object\./, '');
        const row = Number(m[2]);
        const skill = skills && Object.prototype.hasOwnProperty.call(skills, name) ? skills[name] : null;
        if (skill?.code) {
            const c = codeLine(skill.code, row - 1);
            return `in your skill ${name}, line ${Math.max(1, row - 1 - lead(skill.code))}${c ? `: ${c}` : ''}`;
        }
        if (main?.code && row >= (main.first_line || 1)) {
            const n = row - (main.first_line || 1) + 1;
            const c = codeLine(main.code, n);
            return `in your code, line ${Math.max(1, n - lead(main.code))}${c ? `: ${c}` : ''}`;
        }
        return `in code at line ${row}`;
    };
    const inFile = l => {
        if (/node:internal|node_modules|\(node:/.test(l)) return null;
        const m = l.match(/^\s*at (?:async )?(?:([\w$.<>]+) )?\(?(?:file:\/\/)?(?:.*?\/)?((?:src|bots)\/[^:)]+):(\d+):\d+\)?\s*$/);
        return m ? `in ${m[1] ? m[1] + ' ' : ''}(${m[2]}:${m[3]})` : null;
    };
    const code = frames.map(inCode).filter(Boolean).slice(0, 3);
    const files = frames.map(l => inCode(l) ? null : inFile(l)).filter(Boolean);
    // Thrown inside one of the bot's functions (skills.placeBlock...) called from the code: say which.
    const top = frames[0] && !inCode(frames[0]) ? inFile(frames[0]) : null;
    if (code.length) return [...(top ? [top] : []), ...code].join('\n');
    return files.slice(0, 3).join('\n');
}
