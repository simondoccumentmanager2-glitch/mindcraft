import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { NPCData } from './npc/data.js';
import settings from './settings.js';

const MEMORY_CHARS = 1200; // keep in step with "limited to N characters" in the profile's saving_memory prompt


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';

        // Maximum number of messages to keep in context before saving chunk to memory
        // (MAX_MESSAGES from the environment arrives as text)
        this.max_messages = Number(settings.max_messages) || 15;

        // Number of messages to remove from current history and save into memory. Ten always stay.
        // Each save changes the start of the conversation and the memory, so the next request can't
        // read the conversation from the cache (claude.js); a bigger chunk means fewer such misses.
        // Live on 30 Nov it was 5 of 15, which saved memory every 10-20 seconds in busy play.
        this.summary_chunk_size = Math.max(5, this.max_messages - 10);
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    getHistory() { // expects an Examples object
        return JSON.parse(JSON.stringify(this.turns));
    }

    async summarizeMemories(turns) {
        console.log("Storing memories...");
        const summary = await this.agent.prompter.promptMemSaving(turns);
        if (!summary || !summary.trim()) {
            // The AI could not answer (an API error, or a spend limit was reached): keep the
            // memory the bot has instead of replacing it with nothing.
            console.warn('Memory summary came back empty; keeping the previous memory.');
            return;
        }
        this.memory = summary;

        // 500 overflowed several times a minute once the base had a few places in it, and cutting
        // the end drops the newest facts. 1200 costs about 175 more tokens a request.
        if (this.memory.length > MEMORY_CHARS) {
            this.memory = this.memory.slice(0, MEMORY_CHARS);
            this.memory += `...(Memory truncated to ${MEMORY_CHARS} chars. Compress it more next time)`;
        }

        console.log("Memory updated to: ", this.memory);
    }

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
    }

    async add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        this.turns.push({role, content});

        if (this.turns.length >= this.max_messages) {
            let chunk = this.turns.splice(0, this.summary_chunk_size);
            while (this.turns.length > 0 && this.turns[0].role === 'assistant')
                chunk.push(this.turns.shift()); // remove until turns starts with system/user message

            await this.summarizeMemories(chunk);
            await this.appendFullHistory(chunk);
        }
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                turns: this.turns,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                taskStart: this.agent.task.taskStartTime,
                last_sender: this.agent.last_sender,
                // places saved with !rememberHere, so they survive a restart too
                memory_bank: this.agent.memory_bank ? this.agent.memory_bank.getJson() : {}
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this.memory = data.memory || '';
            this.turns = data.turns || [];
            if (data.memory_bank && this.agent.memory_bank)
                this.agent.memory_bank.loadJson(data.memory_bank);
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this.memory = '';
    }
}