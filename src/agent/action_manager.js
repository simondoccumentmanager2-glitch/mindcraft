import * as ledger from './library/ledger.js';
import { whereThrown } from './library/code_where.js';
export class ActionManager {
    constructor(agent) {
        this.agent = agent;
        this.executing = false;
        this.currentActionLabel = '';
        this.currentActionFn = null;
        this.timedout = false;
        this.resume_func = null;
        this.resume_name = '';
        this.last_action_time = 0;
        this.recent_action_counter = 0;
        this.stopTimeoutMs = 10000; // an action still running this long after a stop: restart the process
    }

    async resumeAction(actionFn, timeout) {
        return this._executeResume(actionFn, timeout);
    }

    async runAction(actionLabel, actionFn, { timeout, resume = false } = {}) {
        if (resume) {
            return this._executeResume(actionLabel, actionFn, timeout);
        } else {
            return this._executeAction(actionLabel, actionFn, timeout);
        }
    }

    async stop(by = null) {
        if (!this.executing) return;
        // Who asked for the stop ("mode:unstuck", or the next command), so the stopped action's
        // report can say what stopped it.
        if (by) this.stopper = by;
        const label = this.currentActionLabel;
        const timeout = setTimeout(() => {
            this.agent.cleanKill(this._refusedStopNote(label, by));
        }, this.stopTimeoutMs);
        // A walk normally stops at its next step. When it is still going after 1.5 s it is made to
        // stop at once, and again every 1.5 s, so that the process isn't restarted over a walk
        // (live on 30 Nov, 15:30-15:32: three restarts in a row while swimming in a flooded cave).
        const started = Date.now();
        let forced = 0;
        while (this.executing) {
            this.agent.requestInterrupt();
            if (Date.now() - started >= 1500 * (forced + 1) && this.agent.forceStopMoving) {
                forced++;
                console.log(`forcing the pathfinder to stop (${label} is still running)`);
                this.agent.forceStopMoving();
            }
            console.log('waiting for code to finish executing...');
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        clearTimeout(timeout);
    }

    // What the AI reads after a restart because an action didn't stop: which command it was, who
    // stopped it and where it hung, so it doesn't just send the same command again.
    _refusedStopNote(label, by) {
        const name = (l) => !l ? null : l.startsWith('mode:') ? `the ${l.slice(5)} mode`
            : l.startsWith('action:') ? `!${l.slice(7)}` : l;
        const cmd = this.currentCommand && this.currentCommand.label === label ? this.currentCommand.text : name(label) || 'The running action';
        let where = '';
        try {
            const bot = this.agent.bot;
            const p = bot.entity.position;
            where = ` You were at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`
                + (bot.entity.isInWater ? ', in water' : bot.entity.isInLava ? ', in lava' : '')
                + (typeof bot.oxygenLevel === 'number' && bot.oxygenLevel < 20 ? `, air ${bot.oxygenLevel} of 20` : '') + '.';
        } catch (err) { /* no position */ }
        return `${cmd} did not stop within ${Math.round(this.stopTimeoutMs / 1000)} seconds when ${by ? name(by) : 'a stop'} tried to stop it, `
            + `so your process was restarted (code refused to stop). ${cmd} hung there and did not finish.${where}`;
    }

    cancelResume() {
        this.resume_func = null;
        this.resume_name = null;
    }

    async _executeResume(actionLabel = null, actionFn = null, timeout = 10) {
        const new_resume = actionFn != null;
        if (new_resume) { // start new resume
            this.resume_func = actionFn;
            assert(actionLabel != null, 'actionLabel is required for new resume');
            this.resume_name = actionLabel;
        }
        if (this.resume_func != null && (this.agent.isIdle() || new_resume) && (!this.agent.self_prompter.isActive() || new_resume)) {
            this.currentActionLabel = this.resume_name;
            let res = await this._executeAction(this.resume_name, this.resume_func, timeout);
            this.currentActionLabel = '';
            return res;
        } else {
            return { success: false, message: null, interrupted: false, timedout: false };
        }
    }

    async _executeAction(actionLabel, actionFn, timeout = 10) {
        let TIMEOUT;
        try {
            if (this.last_action_time > 0) {
                let time_diff = Date.now() - this.last_action_time;
                if (time_diff < 20) {
                    this.recent_action_counter++;
                }
                else {
                    this.recent_action_counter = 0;
                }
                if (this.recent_action_counter > 3) {
                    console.warn('Fast action loop detected, cancelling resume.');
                    this.cancelResume(); // likely cause of repetition
                }
                if (this.recent_action_counter > 5) {
                    console.error('Infinite action loop detected, shutting down.');
                    this.agent.cleanKill('Infinite action loop detected, shutting down.');
                    return { success: false, message: 'Infinite action loop detected, shutting down.', interrupted: false, timedout: false };
                }
            }
            this.last_action_time = Date.now();
            console.log('executing code...\n');

            // await current action to finish (executing=false), with 10 seconds timeout
            // also tell agent.bot to stop various actions
            if (this.executing) {
                console.log(`action "${actionLabel}" trying to interrupt current action "${this.currentActionLabel}"`);
            }
            await this.stop(actionLabel);
            this.stopper = null; // the stopped action has read it by now

            // clear bot logs and reset interrupt code
            this.agent.clearBotLogs();

            this.executing = true;
            this.currentActionLabel = actionLabel;
            this.currentActionFn = actionFn;
            this._trackProgress();

            // timeout in minutes
            if (timeout > 0) {
                TIMEOUT = this._startTimeout(timeout);
            }

            // start the action
            await actionFn();
            const stopped_by = this.stopper;
            this._closeLeftoverWindow(actionLabel);

            // mark action as finished + cleanup
            this.executing = false;
            this.currentActionLabel = '';
            this.currentActionFn = null;
            clearTimeout(TIMEOUT);

            // get bot activity summary
            let output = this.getBotOutputSummary();
            let interrupted = this.agent.bot.interrupt_code;
            let timedout = this.timedout;
            this.agent.clearBotLogs();

            // if not interrupted and not generating, emit idle event
            if (!interrupted) {
                this.agent.bot.emit('idle');
            }

            // return action status report
            return { success: true, message: output, interrupted, timedout, stopped_by };
        } catch (err) {
            const stopped_by = this.stopper;
            this._closeLeftoverWindow(actionLabel);
            this.executing = false;
            this.currentActionLabel = '';
            this.currentActionFn = null;
            clearTimeout(TIMEOUT);
            this.cancelResume();
            console.error("Code execution triggered catch:", err);
            // Log the full stack trace
            console.error(err?.stack);
            await this.stop();
            // The stack is read before the error becomes a string: "Stack trace: " + err.stack after
            // err = err.toString() gave the model "Stack trace: undefined" (live on 1 Dec at 12:23:47).
            const where = whereThrown(err?.stack, { skills: this.agent.learning?.skills });
            err = String(err);

            let message = this.getBotOutputSummary() +
                '!!Code threw exception!!\n' +
                'Error: ' + err + '\n' +
                (where ? 'Where it threw:\n' + where + '\n' : '');

            let interrupted = this.agent.bot.interrupt_code;
            this.agent.clearBotLogs();
            if (!interrupted) {
                this.agent.bot.emit('idle');
            }
            return { success: false, message, interrupted, timedout: false, stopped_by };
        }
    }

    _closeLeftoverWindow(actionLabel) {
        // A window an action leaves open (a chest, a furnace, a crafting table, or one opened by
        // placing a block against one) makes mineflayer send every later inventory click into it,
        // so crafting, equipping and eating click into the wrong slots.
        const bot = this.agent.bot;
        try {
            if (bot && bot.currentWindow) {
                console.log(`closing a leftover ${bot.currentWindow.type} window after ${actionLabel}`);
                bot.closeWindow(bot.currentWindow);
            }
        } catch (err) {
            console.log(`couldn't close a leftover window after ${actionLabel}: ${err.message}`);
        }
    }

    getBotOutputSummary() {
        const { bot } = this.agent;
        if (bot.interrupt_code && !this.timedout) {
            // Interrupted: skip the log lines, but keep the checked results of what was done.
            const done = ledger.summary(bot);
            ledger.reset(bot);
            bot.output = '';
            return done ? 'Progress before the stop:' + done : '';
        }
        let output = bot.output;
        // 500 cut off Yosi's wall scans mid-way, so he re-ran them. 1500 fits a full scan.
        const MAX_OUT = 1500;
        if (output.length > MAX_OUT) {
            output = `Action output is very long (${output.length} chars) and has been shortened.\n
          First outputs:\n${output.substring(0, MAX_OUT / 2)}\n...skipping many lines.\nFinal outputs:\n ${output.substring(output.length - MAX_OUT / 2)}`;
        }
        else {
            output = 'Action output:\n' + output.toString();
        }
        // The ledger goes after any shortening so the check results are never cut off.
        const c = ledger.counts(bot);
        if (c.ok + c.already + c.failed + c.pass + c.fail > 0)
            bot.last_outcome = { ok: c.ok, already: c.already, failed: c.failed, pass: c.pass, fail: c.fail, time: Date.now(),
                words: ledger.outcomeWords(bot) }; // read by the "done" self-check
        output += ledger.summary(bot);
        ledger.reset(bot);
        bot.output = '';
        return output;
    }

    _trackProgress() {
        // When the running action started, and when it last did something you could see: moved a
        // block, broke a block, or changed the inventory. "Current Action" in the stats shows both,
        // so a job that hangs (a walk retrying the same failing dig) doesn't read as "still running".
        const bot = this.agent.bot;
        this.actionStartedAt = Date.now();
        this.lastProgressAt = this.actionStartedAt;
        this._progressAnchor = bot?.entity?.position?.clone?.() ?? null;
        if (this._progressHooked || !bot) return;
        this._progressHooked = true;
        const mark = () => { this.lastProgressAt = Date.now(); };
        bot.on('move', () => {
            const p = bot.entity?.position;
            if (!p) return;
            if (!this._progressAnchor || p.distanceTo(this._progressAnchor) >= 1) {
                this._progressAnchor = p.clone();
                mark();
            }
        });
        bot.on('diggingCompleted', mark);
        // mineflayer drops every diggingCompleted listener when the bot dies; hook it again
        bot.on('spawn', () => { if (!bot.listeners('diggingCompleted').includes(mark)) bot.on('diggingCompleted', mark); });
        bot.inventory?.on?.('updateSlot', mark);
        // A line in the log each minute while an action runs, for whoever reads the log (not his
        // prompt): a 4-minute !goToSurface on 19 Dec at 10:30 left no line at all, so nobody could
        // tell a slow walk from a hang.
        this._progressLog = setInterval(() => {
            if (!this.executing || !this.actionStartedAt) return;
            const ran = Date.now() - this.actionStartedAt;
            if (ran < 55000) return;
            const p = bot.entity?.position;
            const still = Math.round((Date.now() - (this.lastProgressAt || this.actionStartedAt)) / 1000);
            console.log(`[action] ${String(this.currentActionLabel || '').replace(/^action:/, '!')} running ${Math.round(ran / 1000)} s${p ? `, at (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})` : ''}${still >= 30 ? `, nothing moved, dug or picked up for ${still} s` : ''}`);
        }, 60000);
        this._progressLog.unref?.();
    }

    describeProgress() {
        // " (running 4m 47s; ... nothing for 4m 30s)" for the stats line, '' when nothing is running.
        if (!this.executing || !this.actionStartedAt) return '';
        const now = Date.now();
        const span = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };
        let text = ` (running ${span(now - this.actionStartedAt)}`;
        const still = now - (this.lastProgressAt || this.actionStartedAt);
        if (still >= 30000) text += `; in the last ${span(still)} you have not moved a block, broken a block or gained or lost an item`;
        return text + ')';
    }

    _startTimeout(TIMEOUT_MINS = 10) {
        return setTimeout(async () => {
            console.warn(`Code execution timed out after ${TIMEOUT_MINS} minutes. Attempting force stop.`);
            this.timedout = true;
            this.agent.history.add('system', `Code execution timed out after ${TIMEOUT_MINS} minutes. Attempting force stop.`);
            await this.stop(); // last attempt to stop
        }, TIMEOUT_MINS * 60 * 1000);
    }

}