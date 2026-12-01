import { recallText } from '../saved_log.js';

// !recall: his memory is a short summary that drops facts once it is full; his saved log keeps
// everything anyone said and every fact the memory dropped (saved_log.js).
export const recallList = [
    {
        name: '!recall',
        description: "Search your saved log: everything anyone said and when, and the facts your memory dropped. Your memory is short, the log has it all. Check it before you say what someone did or didn't say, and when you can't remember a place, a promise or an instruction.",
        params: {
            'words': { type: 'string', description: 'A few words to look for, like "feed cow", "Backcraft_ pen" or "-631".' },
        },
        perform: function (agent, words) {
            const dir = agent.experience?.dir || `./bots/${agent.name}`;
            return '\n' + recallText(dir, words, { botName: agent.name }) + '\n';
        }
    },
];
