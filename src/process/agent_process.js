import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { logoutAgent } from '../mindcraft/mindserver.js';

const init_agent_path = fileURLToPath(new URL('./init_agent.js', import.meta.url));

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

        let args = [init_agent_path, this.name];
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
                // Keep trying (for example while the Minecraft server restarts). A run shorter than a
                // minute counts as a failed start, and each one in a row waits longer before the
                // next try: 15 s, 30 s, 1 min, 2 min, 4 min, then every 5 min.
                const ran_ms = Date.now() - last_restart;
                this.quick_failures = ran_ms < 60000 ? (this.quick_failures || 0) + 1 : 0;
                const delay = this.quick_failures === 0 ? 0 : Math.min(15000 * 2 ** (this.quick_failures - 1), 300000);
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