import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { logoutAgent, lastLoginTime } from '../mindcraft/mindserver.js';

const init_agent_path = fileURLToPath(new URL('./init_agent.js', import.meta.url));

// How long to wait before restarting an agent that stopped by itself. quick_failures is how many
// runs in a row ended within a minute, this one included (0 when this run lasted longer, which
// restarts it straight away). A run that never got into the game, for example while the Minecraft
// server restarts, waits 15 s, then 30 s, 1 min, 2 min, 4 min and then every 5 min. A run that got
// in (Mindcraft restarts the agent itself when it is stuck, for example) comes back after 3 s the
// first two times in a row and only then waits longer, so an agent that keeps failing doesn't
// spend the AI budget on restarts all night.
export function restartDelay(quick_failures, got_in) {
    if (quick_failures === 0) return 0;
    const step = got_in ? quick_failures - 2 : quick_failures;
    if (step <= 0) return 3000;
    return Math.min(15000 * 2 ** (step - 1), 300000);
}

export class AgentProcess {
    constructor(name, port) {
        this.name = name;
        this.port = port;
    }

    start(load_memory=false, init_message=null, count_id=0) {
        if (this.restart_timer) {
            clearTimeout(this.restart_timer);
            this.restart_timer = null;
        }
        if (!this.auto_restarting) this.quick_failures = 0; // a start you ask for gets no delay
        this.auto_restarting = false;
        this.count_id = count_id;
        this.running = true;

        // The default heap (about 1 GB here) ran out at 14:19 during a long path search; the
        // container has 2 GB. AGENT_MAX_HEAP_MB overrides it.
        const heapMb = Number(process.env.AGENT_MAX_HEAP_MB) || 1536;
        let args = [`--max-old-space-size=${heapMb}`, init_agent_path, this.name];
        args.push('-n', this.name);
        args.push('-c', count_id);
        if (load_memory)
            args.push('-l', load_memory);
        if (init_message)
            args.push('-m', init_message);
        args.push('-p', this.port);

        const agentProcess = spawn(process.execPath, args, {
            stdio: 'inherit',
            stderr: 'inherit',
        });
        
        let last_restart = Date.now();
        agentProcess.on('exit', (code, signal) => {
            console.log(`Agent process exited with code ${code} and signal ${signal}`);
            this.running = false;
            logoutAgent(this.name);
            
            if (code > 1) {
                console.log(`Ending task`);
                process.exit(code);
            }

            if (code !== 0 && signal !== 'SIGINT') {
                // Keep trying (for example while the Minecraft server restarts), waiting longer
                // after each run in a row that ended within a minute (see restartDelay).
                const ran_ms = Date.now() - last_restart;
                const got_in = lastLoginTime(this.name) >= last_restart;
                this.quick_failures = ran_ms < 60000 ? (this.quick_failures || 0) + 1 : 0;
                const delay = restartDelay(this.quick_failures, got_in);
                console.log(`Restarting agent${delay ? ` in ${delay / 1000} s` : ''}...`);
                this.restart_timer = setTimeout(() => {
                    this.restart_timer = null;
                    this.auto_restarting = true;
                    this.start(true, 'Agent process restarted.', count_id, this.port);
                }, delay);
            }
        });
    
        agentProcess.on('error', (err) => {
            console.error('Agent process error:', err);
        });

        this.process = agentProcess;
    }

    stop() {
        if (this.restart_timer) {
            // a stop request cancels a pending automatic restart
            clearTimeout(this.restart_timer);
            this.restart_timer = null;
        }
        this.quick_failures = 0;
        if (!this.running) return;
        this.process.kill('SIGINT');
    }

    forceRestart() {
        if (this.running && this.process && !this.process.killed) {
            console.log(`Agent process for ${this.name} is still running. Attempting to force restart.`);
            
            const restartTimeout = setTimeout(() => {
                console.warn(`Agent ${this.name} did not stop in time. It might be stuck.`);
            }, 5000); // 5 seconds to exit

            this.process.once('exit', () => {
                 clearTimeout(restartTimeout);
                 console.log(`Stopped hanging agent ${this.name}. Now restarting.`);
                 this.start(true, 'Agent process restarted.', this.count_id);
            });
            this.stop(); // sends SIGINT
        } else {
             this.start(true, 'Agent process restarted.', this.count_id);
        }
    }
}