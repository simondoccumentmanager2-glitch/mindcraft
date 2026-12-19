import { writeFile, readFile, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeCompartment, lockdown, outputConsole } from './library/lockdown.js';
import * as ledger from './library/ledger.js';
import { looksFailed, workaroundOf } from './learning.js';
import { clipKeepingChecks } from './experience.js';
import { areaCheckText } from './area_check.js';
import { whereThrown } from './library/code_where.js';
import * as skills from './library/skills.js';
import * as world from './library/world.js';
import { Vec3 } from 'vec3';
import {ESLint} from "eslint";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class Coder {
    constructor(agent) {
        this.agent = agent;
        this.file_counter = 0;
        this.fp = '/bots/'+agent.name+'/action-code/';
        this.code_template = '';
        this.code_lint_template = '';
        // What the learning commands need: the last code that ran without an error, and recent
        // run results, so a lesson can only be saved after a retry.
        this.last_success = null;
        this.recent_runs = [];
        this.last_action = null; // what a player's praise refers to
        this.status = null; // the code job's try being written or run (see generateCode)

        readFile(path.join(__dirname, '../../bots/execTemplate.js'), 'utf8', (err, data) => {
            if (err) throw err;
            this.code_template = data;
        });
        readFile(path.join(__dirname, '../../bots/lintTemplate.js'), 'utf8', (err, data) => {
            if (err) throw err;
            this.code_lint_template = data;
        });
        mkdirSync('.' + this.fp, { recursive: true });
    }

    // Records a command or code result. A failure followed, within 15 minutes, by a success at
    // the same kind of thing (same command, same skill, or code) becomes an automatic lesson.
    noteRun(ok, kind = 'code', output = '') {
        const now = Date.now();
        if (ok) {
            const failed = this.recent_runs.slice().reverse().find(r => !r.ok && r.kind === kind && now - r.time < 15 * 60 * 1000 && !r.learned);
            if (failed && output) {
                failed.learned = true;
                this.agent.learning?.autoLesson(kind, failed.output, output);
            }
        }
        this.recent_runs.push({ ok, kind, output: String(output || '').slice(0, 1500), time: now });
        if (this.recent_runs.length > 20) this.recent_runs.shift();
    }

    // A lesson is allowed when, in the last 15 minutes, something failed and a later run worked,
    // so it is backed by a retry and not a guess.
    retryProven() {
        const runs = this.recent_runs.filter(r => Date.now() - r.time < 15 * 60 * 1000);
        const lastFail = runs.map(r => r.ok).lastIndexOf(false);
        return lastFail !== -1 && runs.slice(lastFail + 1).some(r => r.ok);
    }

    // Which try of a code job is being written or run, for the chat prompt: the player may be told
    // the code "is still running" only when it is. Seen live on 30 Nov at 16:40:33: he said "The
    // pillar script is still running" while the third try was still being written.
    async generateCode(agent_history) {
        try {
            return await this._generateCode(agent_history);
        } finally {
            this.status = null;
        }
    }

    // What is in each box the task names, read from the world just now (area_check.js), so the
    // code is written for the area as it is, not as remembered.
    _areaCheck(task) {
        try {
            const text = areaCheckText(this.agent.bot, task);
            if (!text) return '';
            console.log('[area] ' + text.replace(/\n/g, ' | '));
            return '\n\n' + text;
        } catch (err) {
            console.warn('[area] could not read the area:', err?.message || err);
            return '';
        }
    }

    async _generateCode(agent_history) {
        this.agent.bot.modes.pause('unstuck');
        lockdown();
        // this message history is transient and only maintained in this function
        let messages = agent_history.getHistory(); 
        const task = messages.slice().reverse().find(m => m.role !== 'system' && m.content.includes('!newAction('))
            ?.content?.match(/!newAction\((.*?)\)/s)?.[1] || '';
        messages.push({role: 'system', content: 'Code generation started. Write code in codeblock in your response. '
            + 'Every world-changing skill is checked against the world afterwards and the results are reported to you. '
            + 'Plan with real coordinates: the SURROUNDINGS map gives the ground height of every nearby column, and world.getSurfaceY(bot, x, z) gives it anywhere loaded. '
            + 'End the code with a goal check that proves the job is done: skills.checkBlocks(...) for builds, farms and trenches, skills.checkInventory(...) for items, or skills.check(bot, label, condition). '
            + 'Never log that something is done; let the checks say it.'
            + this._areaCheck(task)});

        const MAX_ATTEMPTS = 5;
        const MAX_NO_CODE = 3;
        const MAX_FIX_ATTEMPTS = 1; // extra code-model calls spent fixing failures the result check found
        let fix_attempts = 0;

        let code = null;
        let no_code_failures = 0;
        let first_failure = null; // the first try that failed, for an automatic lesson
        for (let i=0; i<MAX_ATTEMPTS; i++) {
            if (this.agent.bot.interrupt_code)
                return null;
            this.status = { phase: 'writing', attempt: i + 1, of: MAX_ATTEMPTS, since: Date.now() };
            const messages_copy = JSON.parse(JSON.stringify(messages));
            let res = await this.agent.prompter.promptCoding(messages_copy);
            if (this.agent.bot.interrupt_code)
                return null;
            let contains_code = res.indexOf('```') !== -1;
            if (!contains_code) {
                if (res.indexOf('!newAction') !== -1) {
                    messages.push({
                        role: 'assistant', 
                        content: res.substring(0, res.indexOf('!newAction'))
                    });
                    continue; // using newaction will continue the loop
                }
                
                if (no_code_failures >= MAX_NO_CODE) {
                    console.warn("Action failed, agent would not write code.");
                    return 'Action failed, agent would not write code.';
                }
                messages.push({
                    role: 'system', 
                    content: 'Error: no code provided. Write code in codeblock in your response. ``` // example ```'}
                );
                console.warn("No code block generated. Trying again.");
                no_code_failures++;
                continue;
            }
            code = res.substring(res.indexOf('```')+3, res.lastIndexOf('```'));
            const result = await this._stageCode(code);
            const executionModule = result.func;
            const lintResult = await this._lintCode(result.src_lint_copy);
            if (lintResult) {
                const message = 'Error: Code lint error:'+'\n'+lintResult+'\nPlease try again.';
                console.warn("Linting error:"+'\n'+lintResult+'\n');
                this.agent.experience?.record('code', { task: task.slice(0, 500), attempt: i + 1, result: 'lint',
                    error: String(lintResult).slice(0, 500), code: String(code).slice(0, 4000) });
                messages.push({ role: 'system', content: message });
                continue;
            }
            if (!executionModule) {
                console.warn("Failed to stage code, something is wrong.");
                return 'Failed to stage code, something is wrong.';
            }

            try {
                console.log('Executing code...');
                this.status = { phase: 'running', attempt: i + 1, of: MAX_ATTEMPTS, since: Date.now() };
                await executionModule.main(this.agent.bot);

                const problems = ledger.hasProblems(this.agent.bot);
                const goal_passed = !problems && ledger.counts(this.agent.bot).pass > 0;
                const code_output = this.agent.actions.getBotOutputSummary();
                this.agent.experience?.record('code', { task: task.slice(0, 500), attempt: i + 1,
                    result: problems ? 'problems' : (goal_passed ? 'goal_passed' : 'ran'),
                    code: this._sanitizeCode(code).slice(0, 4000), output: clipKeepingChecks(code_output, 1500) });
                if (problems && fix_attempts < MAX_FIX_ATTEMPTS && i < MAX_ATTEMPTS - 1) {
                    // The code ran, but the world says part of it didn't work. Give the code model
                    // one go at fixing only what failed, with the exact spots and reasons.
                    fix_attempts++;
                    if (!first_failure) first_failure = '```' + this._sanitizeCode(code) + '```\n' + code_output;
                    this.noteRun(false);
                    console.warn('Code finished, but the result check found failures. Asking for a fix.');
                    messages.push({ role: 'assistant', content: res });
                    messages.push({ role: 'system', content: `Code Output:\n${code_output}\n`
                        + 'The code finished, but the RESULT CHECK above shows parts did not work. '
                        + 'Write new code that fixes only what failed (use the reasons: e.g. nothing to place on means place a support block first; out of reach means move closer or pillar up), then run the goal check again.' });
                    continue;
                }
                this.last_success = problems ? null : { code: this._sanitizeCode(code), task, time: Date.now(), goal_passed };
                // A command (or saved skill) that failed at this job, then this code that did it: the
                // workaround becomes a lesson for that command, shown before it runs again (workaroundOf).
                const refused = !problems && !looksFailed(code_output) ? workaroundOf(this.recent_runs, task) : null;
                if (refused) {
                    refused.learned = true;
                    console.log(`[learning] code did the job ${refused.kind} failed at: asking for the lesson`);
                    this.agent.learning?.autoLesson(refused.kind, refused.output, 'Code (!newAction) that did the same job:\n```' + this._sanitizeCode(code) + '```\n' + code_output);
                } else if (!problems && first_failure)
                    this.agent.learning?.autoLesson('writing code for: ' + task.slice(0, 200), first_failure, '```' + this._sanitizeCode(code) + '```\n' + code_output);
                if (!problems) this.agent.learning?.onCodeSuccess(this.last_success);
                this.last_action = { type: 'code', time: Date.now() };
                this.recent_runs.push({ ok: !problems && !looksFailed(code_output), kind: 'code', output: '', time: Date.now(), learned: true });
                let summary = "Agent wrote this code: \n```" + this._sanitizeCode(code) + "```\nCode Output:\n" + code_output;
                if (problems)
                    summary += '\nThe job is NOT done. Tell the player plainly what failed and why, then fix it or ask.';
                else
                    summary += '\nIf a goal check passed and you could need this again, save it with !saveSkill.';
                return summary;
            } catch (e) {
                if (this.agent.bot.interrupt_code)
                    return null;
                
                this.noteRun(false);
                console.warn('Generated code threw error: ' + e.toString());
                console.warn('trying again...');

                const code_output = this.agent.actions.getBotOutputSummary();
                // Where it threw, with the line of code: the code's first line is line 3 of the template
                const where = whereThrown(e?.stack, { skills: this.agent.learning?.skills,
                    main: { code: this._sanitizeCode(code), first_line: this._firstCodeLine() } });
                const thrown = e.toString() + (where ? `\nWhere it threw:\n${where}` : '');
                this.agent.experience?.record('code', { task: task.slice(0, 500), attempt: i + 1, result: 'error',
                    error: thrown.slice(0, 500), code: this._sanitizeCode(code).slice(0, 4000), output: clipKeepingChecks(code_output, 1500) });
                if (!first_failure) first_failure = '```' + this._sanitizeCode(code) + '```\n' + code_output + '\nERROR: ' + thrown;

                messages.push({
                    role: 'assistant',
                    content: res
                });
                messages.push({
                    role: 'system',
                    content: `Code Output:\n${code_output}\nCODE EXECUTION THREW ERROR: ${thrown}\n Please try again:`
                });
            }
        }
        return `Code generation failed after ${MAX_ATTEMPTS} attempts.`;
    }
    
    async  _lintCode(code) {
        let result = '#### CODE ERROR INFO ###\n';
        const codeNoComments = code.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const skillRegex = /((?:skills|world)\.(.*?))\(/g;
        const skills = [];
        let match;
        while ((match = skillRegex.exec(codeNoComments)) !== null) {
            skills.push(match[1]);
        }
        const allDocs = await this.agent.prompter.skill_libary.getAllSkillDocs();
        const knownSkills = new Set(allDocs.map(doc => doc.split('\n')[0]));
        const missingSkills = skills.filter(skill => !knownSkills.has(skill));
        // Seen in Yosi's logs: `const log = (m) => log(bot, m);` calls itself until the stack overflows.
        // Check only the generated code: the lint template around it defines log itself
        // (`const log = skills.log;`), so checking the whole copy rejected every script.
        const [tplHead = '', tplTail = ''] = (this.code_lint_template || '').split('/* CODE HERE */');
        const generated = tplHead && code.startsWith(tplHead) && code.endsWith(tplTail)
            ? code.slice(tplHead.length, code.length - tplTail.length) : code;
        const generatedNoComments = generated.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
        if (/\b(?:const|let|var)\s+log\s*=|function\s+log\s*\(/.test(generatedNoComments))
            return result + 'Do not redefine log. It is already defined: use log(bot, "message").';
        const learnedCalls = [...codeNoComments.matchAll(/learned\.(\w+)\(/g)].map(m => m[1]);
        for (const name of learnedCalls)
            if (!this.agent.learning.skills[name]) missingSkills.push('learned.' + name);
        if (missingSkills.length > 0) {
            result += 'These functions do not exist:\n';
            result += missingSkills.join('\n');
            console.log(result)
            return result;
        }

        const eslint = new ESLint();
        const results = await eslint.lintText(code);
        const codeLines = code.split('\n');
        // "has no 'await' expression" matters only when a skill is called without await (it would run
        // on after the code ends, and the result would say done): code that only reads the world runs
        // fine. Live on 19 Dec at 11:25:55 such code was thrown away and written again.
        const unawaited = /(?<!\bawait\s*)\b(?:skills|learned)\.\w+\s*\(/.test(code);
        const exceptions = results.map(r => r.messages).flat().filter(m => !(m.ruleId === 'require-await' && !unawaited));

        if (exceptions.length > 0) {
            exceptions.forEach((exc, index) => {
                if (exc.line && exc.column ) {
                    const errorLine = codeLines[exc.line - 1]?.trim() || 'Unable to retrieve error line content';
                    result += `#ERROR ${index + 1}\n`;
                    result += `Message: ${exc.message}\n`;
                    result += `Location: Line ${exc.line}, Column ${exc.column}\n`;
                    result += `Related Code Line: ${errorLine}\n`;
                }
            });
            result += 'The code contains exceptions and cannot continue execution.';
        } else {
            return null;//no error
        }

        return result ;
    }
    // write custom code to file and import it
    // write custom code to file and prepare for evaluation
    async _stageCode(code) {
        code = this._sanitizeCode(code);
        let src = '';
        code = code.replaceAll('console.log(', 'log(bot,');
        code = code.replaceAll('log("', 'log(bot,"');

        console.log(`Generated code: """${code}"""`);

        // this may cause problems in callback functions
        code = code.replaceAll(';\n', '; if(bot.interrupt_code) {log(bot, "Code interrupted.");return;}\n');
        for (let line of code.split('\n')) {
            src += `    ${line}\n`;
        }
        let src_lint_copy = this.code_lint_template.replace('/* CODE HERE */', src);
        src = this.code_template.replace('/* CODE HERE */', src);

        let filename = this.file_counter + '.js';
        // if (this.file_counter > 0) {
        //     let prev_filename = this.fp + (this.file_counter-1) + '.js';
        //     unlink(prev_filename, (err) => {
        //         console.log("deleted file " + prev_filename);
        //         if (err) console.error(err);
        //     });
        // } commented for now, useful to keep files for debugging
        this.file_counter++;
        
        let write_result = await this._writeFilePromise('.' + this.fp + filename, src);
        // This is where we determine the environment the agent's code should be exposed to.
        // It will only have access to these things, (in addition to basic javascript objects like Array, Object, etc.)
        // Note that the code may be able to modify the exposed objects.
        const compartment = makeCompartment({
            skills,
            log: skills.log,
            world,
            Vec3,
            learned: this.agent.learning.callable(),
            console: outputConsole(text => skills.log(this.agent.bot, text)), // console.warn( etc. aren't rewritten above
        });
        const mainFn = compartment.evaluate(src);
        
        if (write_result) {
            console.error('Error writing code execution file: ' + write_result);
            return null;
        }
        return { func:{main: mainFn}, src_lint_copy: src_lint_copy };
    }

    // The line of what is evaluated that holds the code's first line (3 with bots/execTemplate.js).
    _firstCodeLine() {
        const head = String(this.code_template || '').split('/* CODE HERE */')[0];
        return head ? head.split('\n').length : 1;
    }

    _sanitizeCode(code) {
        code = code.trim();
        const remove_strs = ['Javascript', 'javascript', 'js']
        for (let r of remove_strs) {
            if (code.startsWith(r)) {
                code = code.slice(r.length);
                return code;
            }
        }
        return code;
    }

    _writeFilePromise(filename, src) {
        // makes it so we can await this function
        return new Promise((resolve, reject) => {
            writeFile(filename, src, (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }
}