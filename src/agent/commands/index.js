import { getBlockId, getItemId } from "../../utils/mcdata.js";
import { actionsList } from './actions.js';
import { queryList } from './queries.js';
import { recallList } from './recall.js';

let suppressNoDomainWarning = true;

const commandList = queryList.concat(recallList, actionsList);
const commandMap = {};
for (let command of commandList) {
    commandMap[command.name] = command;
}

export function getCommand(name) {
    return commandMap[name];
}

export function blacklistCommands(commands) {
    const unblockable = ['!stop', '!stats', '!inventory', '!goal'];
    for (let command_name of commands) {
        if (unblockable.includes(command_name)){
            console.warn(`Command ${command_name} is unblockable`);
            continue;
        }
        delete commandMap[command_name];
        delete commandList.find(command => command.name === command_name);
    }
}

const commandRegex = /!(\w+)(?:\(((?:-?\d+(?:\.\d+)?|true|false|"[^"]*")(?:\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|"[^"]*"))*)\))?/
const commandRegexAll = new RegExp(commandRegex.source, 'g');
const argRegex = /-?\d+(?:\.\d+)?|true|false|"[^"]*"/g;

// The command a reply means to run: the first one written the way it is called, with its arguments
// (or with none, for a command that takes none). Otherwise the first one, as before. A command named
// in passing comes first in many replies: live on 30 Nov at 20:19:03 "I'll check with !think for a
// better plan" came before the real !think("..."), and the reply failed with "Command !think was
// given 0 args".
// A command the reply says it won't use is named, not called: "Quick correction: !digDown(0) isn't
// what I want here" ran !digDown(0) (live on 19 Dec at 11:30:51), and "instead of !x(...)" names one.
const NEGATED_AFTER = /^["'`)\]]*\s*(?:isn't|is not|wasn't|was not|won't|will not|doesn't|does not|didn't|did not|can't|cannot|was wrong|is wrong|was a mistake)\b/i;
const NEGATED_BEFORE = /\b(?:instead of|rather than|not|no|without|avoid|don't use|didn't use|won't use|never use|stop using)\s*["'`(]*$/i;
export function namedNotCalled(text, m) {
    return NEGATED_AFTER.test(text.slice(m.index + m[0].length, m.index + m[0].length + 24))
        || NEGATED_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index));
}

function findCommand(message) {
    let first = null;
    const text = String(message ?? '');
    for (const m of text.matchAll(commandRegexAll)) {
        if (namedNotCalled(text, m)) continue;
        first ??= m;
        const command = commandMap['!' + m[1]];
        if (command && (commandParams(command).length > 0) === (m[2] !== undefined)) return m;
    }
    return first;
}

// Look-up commands (queries and !recall): they only read, change nothing and cost nothing but the
// reply that asks for them. Several in one reply all run (lookupBatch). Live on 1 Dec every look-up
// was a reply of its own, about $0.009 each: 16:46:46-16:47:14 ten !scan replies in a row, and
// replies came every 3 s all afternoon.
const LOOKUPS = new Set(queryList.concat(recallList).map(c => c.name));
export const MAX_LOOKUPS_PER_REPLY = 5;

// The look-ups a reply runs together, in order, each {text, end} (end: where it ends in the reply):
// when the command it means (findCommand) is a look-up, that one and the look-ups written after it,
// each called the way it is called (a name in passing is skipped), at most `max`, up to the first
// other command. [] when the reply's command is not a look-up.
export function lookupBatch(message, max = MAX_LOOKUPS_PER_REPLY) {
    const text = String(message ?? '');
    const first = findCommand(text);
    if (!first || !LOOKUPS.has('!' + first[1]) || !commandMap['!' + first[1]]) return [];
    const out = [{ text: first[0], end: first.index + first[0].length }];
    const re = new RegExp(commandRegex.source, 'g');
    re.lastIndex = out[0].end;
    for (let m; out.length < max && (m = re.exec(text));) {
        const command = commandMap['!' + m[1]];
        if (!command) continue;
        if ((commandParams(command).length > 0) !== (m[2] !== undefined)) continue;
        if (!LOOKUPS.has(command.name)) break;
        if (out.some(o => o.text === m[0])) continue;
        out.push({ text: m[0], end: m.index + m[0].length });
    }
    return out;
}

// Commands that end a chain: each needs its own reply, because what comes after depends on what it
// says (a new goal, a step back, advice) or it stops him.
const CHAIN_ENDERS = new Set(['!goal', '!endGoal', '!stop', '!stfu', '!think', '!research', '!restart',
    '!clearChat', '!startConversation', '!endConversation', '!forgetLesson']);
export const MAX_CHAIN_PER_REPLY = 8;

// The commands a reply runs one after another, in order, each {text, end}: the command it means
// (findCommand) and every command written after it the way it is called, at most `max`. A chain ends
// at a command that needs its own reply (CHAIN_ENDERS), which is not included unless it comes first.
// Live on 1 Dec he made about 2,900 replies for about 2,000 commands in 6.5 hours: one reply per step,
// so a plan of five steps cost five replies. Now a plan written as a chain runs to the end in one
// reply, and the agent stops it at the first step that fails (Agent.runChain).
// Whether the command at index is written inside a sentence (words before or after it on its line),
// not on a line of its own (a list mark before it is fine).
export function inSentence(text, index, length) {
    const lineStart = text.lastIndexOf('\n', index - 1) + 1;
    let lineEnd = text.indexOf('\n', index + length);
    if (lineEnd < 0) lineEnd = text.length;
    // Other commands on the line are not words of a sentence ("!inventory !inventory").
    const words = (t) => t.replace(commandRegexAll, ' ');
    const before = words(text.slice(lineStart, index)).replace(/^\s*(?:[-*\u2022>]|\d+[.)])?\s*/, '');
    return /[A-Za-z]/.test(before) || /[A-Za-z]{2}/.test(words(text.slice(index + length, lineEnd)));
}

export function commandChain(message, max = MAX_CHAIN_PER_REPLY) {
    const text = String(message ?? '');
    const first = findCommand(text);
    if (!first || !commandMap['!' + first[1]]) return [];
    const out = [{ text: first[0], end: first.index + first[0].length, name: '!' + first[1] }];
    if (CHAIN_ENDERS.has(out[0].name)) return out;
    const re = new RegExp(commandRegex.source, 'g');
    re.lastIndex = out[0].end;
    for (let m; out.length < max && (m = re.exec(text));) {
        const command = commandMap['!' + m[1]];
        if (!command) continue;
        if ((commandParams(command).length > 0) !== (m[2] !== undefined)) continue;
        if (namedNotCalled(text, m)) continue;
        // The same command named in a sentence and written again on its own line is one step: live on
        // 19 Dec at 12:13:25 "so I'll use !getOut, which climbs or digs steps to open ground." and then
        // "!getOut" on its own line ran it twice.
        const prev = out[out.length - 1];
        if (prev.text === m[0] && (inSentence(text, prev.end - prev.text.length, prev.text.length) || inSentence(text, m.index, m[0].length))) continue;
        if (CHAIN_ENDERS.has(command.name)) break;
        out.push({ text: m[0], end: m.index + m[0].length, name: command.name });
    }
    return out;
}

export function containsCommand(message) {
    const commandMatch = findCommand(message);
    if (commandMatch)
        return "!" + commandMatch[1];
    return null;
}

export function commandExists(commandName) {
    if (!commandName.startsWith("!"))
        commandName = "!" + commandName;
    return commandMap[commandName] !== undefined;
}

/**
 * Converts a string into a boolean.
 * @param {string} input
 * @returns {boolean | null} the boolean or `null` if it could not be parsed.
 * */
function parseBoolean(input) {
    switch(input.toLowerCase()) {
        case 'false': //These are interpreted as flase;
        case 'f':
        case '0':
        case 'off':
            return false;
        case 'true': //These are interpreted as true;
        case 't':
        case '1':
        case 'on':
            return true;
        default:
            return null;
    }
}

/**
 * @param {number} value - the value to check
 * @param {number} lowerBound
 * @param {number} upperBound
 * @param {string} endpointType - The type of the endpoints represented as a two character string. `'[)'` `'()'` 
 */
function checkInInterval(number, lowerBound, upperBound, endpointType) {
    switch (endpointType) {
        case '[)':
            return lowerBound <= number && number < upperBound;
        case '()':
            return lowerBound < number && number < upperBound;
        case '(]':
            return lowerBound < number && number <= upperBound;
        case '[]':
            return lowerBound <= number && number <= upperBound;
        default:
            throw new Error('Unknown endpoint type:', endpointType)
    }
}



// todo: handle arrays?
/**
 * Returns an object containing the command, the command name, and the comand parameters.
 * If parsing unsuccessful, returns an error message as a string.
 * @param {string} message - A message from a player or language model containing a command.
 * @returns {string | Object}
 */
export function parseCommandMessage(message) {
    const commandMatch = findCommand(message);
    if (!commandMatch) return `Command is incorrectly formatted`;

    const commandName = "!"+commandMatch[1];

    let args;
    if (commandMatch[2]) args = commandMatch[2].match(argRegex);
    else args = [];

    const command = getCommand(commandName);
    if(!command) return `${commandName} is not a command.`

    const params = commandParams(command);
    const paramNames = commandParamNames(command);
    
    if (args.length !== params.length)
        return `Command ${command.name} was given ${args.length} args, but requires ${params.length} args.`;

    
    for (let i = 0; i < args.length; i++) {
        const param = params[i];
        //Remove any extra characters
        let arg = args[i].trim();
        if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
            arg = arg.substring(1, arg.length-1);
        }
        
        //Convert to the correct type
        switch(param.type) {
            case 'int':
                arg = Number.parseInt(arg); break;
            case 'float':
                arg = Number.parseFloat(arg); break;
            case 'boolean':
                arg = parseBoolean(arg); break;
            case 'BlockName':
            case 'BlockOrItemName':
            case 'ItemName':
                if (arg.endsWith('plank') || arg.endsWith('seed'))
                    arg += 's'; // add 's' to for common mistakes like "oak_plank" or "wheat_seed"
            case 'string':
                break;
            default:
                throw new Error(`Command '${commandName}' parameter '${paramNames[i]}' has an unknown type: ${param.type}`);
        }
        if(arg === null || Number.isNaN(arg))
            return `Error: Param '${paramNames[i]}' must be of type ${param.type}.`

        if(typeof arg === 'number') { //Check the domain of numbers
            const domain = param.domain;
            if(domain) {
                /**
                 * Javascript has a built in object for sets but not intervals.
                 * Currently the interval (lowerbound,upperbound] is represented as an Array: `[lowerbound, upperbound, '(]']`
                 */
                if (!domain[2]) domain[2] = '[)'; //By default, lower bound is included. Upper is not.

                if(!checkInInterval(arg, ...domain)) {
                    return `Error: Param '${paramNames[i]}' must be an element of ${domain[2][0]}${domain[0]}, ${domain[1]}${domain[2][1]}.`;
                    //Alternatively arg could be set to the nearest value in the domain.
                }
            } else if (!suppressNoDomainWarning) {
                console.warn(`Command '${commandName}' parameter '${paramNames[i]}' has no domain set. Expect any value [-Infinity, Infinity].`)
                suppressNoDomainWarning = true; //Don't spam console. Only give the warning once.
            }
        } else if(param.type === 'BlockName') { //Check that there is a block with this name
            if(getBlockId(arg) == null) return  `Invalid block type: ${arg}.`
        } else if(param.type === 'ItemName') { //Check that there is an item with this name
            if(getItemId(arg) == null) return `Invalid item type: ${arg}.`
        } else if(param.type === 'BlockOrItemName') {
            if(getBlockId(arg) == null && getItemId(arg) == null) return  `Invalid block or item type: ${arg}.`
        }
        args[i] = arg;
    }
    
    return { commandName, args };
}

export function truncCommandMessage(message) {
    const commandMatch = findCommand(message);
    if (commandMatch) {
        return message.substring(0, commandMatch.index + commandMatch[0].length);
    }
    return message;
}

// The action commands that can be used (blocked ones left out), without "!".
export function actionNames() {
    return actionsList.filter(a => commandMap[a.name]).map(a => a.name.slice(1));
}

export function isAction(name) {
    return actionsList.find(action => action.name === name) !== undefined;
}

/**
 * @param {Object} command
 * @returns {Object[]} The command's parameters.
 */
function commandParams(command) {
    if (!command.params)
        return [];
    return Object.values(command.params);
}

/**
 * @param {Object} command
 * @returns {string[]} The names of the command's parameters.
 */
function commandParamNames(command) {
    if (!command.params)
        return [];
    return Object.keys(command.params);
}

function numParams(command) {
    return commandParams(command).length;
}

export async function executeCommand(agent, message) {
    let parsed = parseCommandMessage(message);
    if (typeof parsed === 'string')
        return parsed; //The command was incorrectly formatted or an invalid input was given.
    else {
        console.log('parsed command:', parsed);
        const command = getCommand(parsed.commandName);
        let numArgs = 0;
        if (parsed.args) {
            numArgs = parsed.args.length;
        }
        if (numArgs !== numParams(command))
            return `Command ${command.name} was given ${numArgs} args, but requires ${numParams(command)} args.`;
        else {
            const result = await command.perform(agent, ...parsed.args);
            return result;
        }
    }
}

export function getCommandDocs(agent) {
    const typeTranslations = {
        //This was added to keep the prompt the same as before type checks were implemented.
        //If the language model is giving invalid inputs changing this might help.
        'float':             'number',
        'int':               'number',
        'BlockName':         'string',
        'ItemName':          'string',
        'BlockOrItemName':   'string',
        'boolean':           'bool'
    }
    let docs = `\n*COMMAND DOCS\n You can use the following commands to perform actions and get information about the world. 
    Use the commands with the syntax: !commandName or !commandName("arg1", 1.2, ...) if the command takes arguments.\n
    Do not use codeblocks. Use double quotes for strings. Only use one command in each response, trailing commands and comments will be ignored.\n`;
    for (let command of commandList) {
        if (agent.blocked_actions.includes(command.name)) {
            continue;
        }
        docs += command.name + ': ' + command.description + '\n';
        if (command.params) {
            docs += 'Params:\n';
            for (let param in command.params) {
                docs += `${param}: (${typeTranslations[command.params[param].type]??command.params[param].type}) ${command.params[param].description}\n`;
            }
        }
    }
    return docs + '*\n';
}
