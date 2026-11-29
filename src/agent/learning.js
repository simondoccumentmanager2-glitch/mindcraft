import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'fs';
import { ESLint } from 'eslint';
import { Vec3 } from 'vec3';
import * as skills from './library/skills.js';
import * as world from './library/world.js';
import { makeCompartment, lockdown } from './library/lockdown.js';
import { wordOverlapScore } from '../utils/text.js';
import { starterSkills } from './library/starter_skills.js';
import { setProtectedAreas } from './library/protected_areas.js';

// Yosi's long-term learning: skills he saved from code that worked, and lessons he proved by
// retrying. Both live in ./bots/<name>/learned/, which is on the Railway volume, so they
// survive redeploys. Nothing here retrains the model; it changes what goes into its prompts.

const MAX_SKILLS = 60;
const MAX_LESSONS = 30;
const MAX_LESSON_CHARS = 200;
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9]{1,39}$/;
const PARAM_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,29}$/;

// Rough check of an action's output for signs it did not work. Used only to decide whether a
// lesson is backed by a failure and a later success, so a few false alarms do little harm.
export function looksFailed(output) {
    return /\b(fail(ed|s|ure)?|error|exception|timed? ?out|refused|cannot|can't|couldn't|could not|did not|unable|not enough|missing|no path)\b/i.test(String(output || ''))
        && !/\bfail(ed|ures?)?:? (none|0)\b/i.test(String(output || ''));
}

export class Learning {
    constructor(agent) {
        this.agent = agent;
        this.dir = `./bots/${agent.name}/learned`;
        this.skills_fp = `${this.dir}/skills.json`;
        this.lessons_fp = `${this.dir}/lessons.json`;
        mkdirSync(this.dir, { recursive: true });
        this.skills = this._load(this.skills_fp, {});
        this.lessons = this._load(this.lessons_fp, []);
        this.protected_fp = `${this.dir}/protected.json`;
        this.protected = this._load(this.protected_fp, []);
        setProtectedAreas(this.protected);
        this._compiled = {};

        // Starter skills are added once. If Yosi later changes or deletes one, his version wins.
        // Starter skills Yosi hasn't replaced get the latest code from the repo, keeping their counts.
        let added = 0;
        for (const s of starterSkills) {
            const have = this.skills[s.name];
            if (!have && !this._deletedStarter(s.name)) {
                this.skills[s.name] = { ...s, uses: 0, fails: 0, starter: true, created: new Date().toISOString() };
                added++;
            } else if (have && have.starter && (have.code !== s.code || have.description !== s.description
                       || JSON.stringify(have.params) !== JSON.stringify(s.params))) {
                Object.assign(have, { code: s.code, description: s.description, params: s.params });
                added++;
            }
        }
        if (added) this._saveSkills();
        console.log(`[learning] ${Object.keys(this.skills).length} skills, ${this.lessons.length} lessons loaded from ${this.dir}`);
    }

    // ---------- storage ----------

    _load(fp, fallback) {
        if (!existsSync(fp)) return fallback;
        try {
            return JSON.parse(readFileSync(fp, 'utf8'));
        } catch (e) {
            // Keep the broken file for a human to look at instead of silently overwriting it.
            console.error(`[learning] Could not read ${fp}: ${e.message}. Starting empty; the old file was kept as .broken.`);
            try { renameSync(fp, fp + '.broken'); } catch (_) { /* nothing to keep */ }
            return fallback;
        }
    }

    _write(fp, data) {
        // Write to a temp file, then rename, so a crash mid-write can't leave half a file.
        const tmp = fp + '.tmp';
        writeFileSync(tmp, JSON.stringify(data, null, 2));
        renameSync(tmp, fp);
    }

    _saveSkills() { this._write(this.skills_fp, this.skills); }
    _saveLessons() { this._write(this.lessons_fp, this.lessons); }

    _deletedStarter(name) {
        return (this.skills._deleted_starters || []).includes(name);
    }

    skillNames() {
        return Object.keys(this.skills).filter(n => !n.startsWith('_'));
    }

    // ---------- skills ----------

    // A skill is hidden from prompts once it has clearly failed more than it worked.
    isReliable(s) {
        return !(s.fails >= 3 && s.fails > 2 * (s.uses + 2 * (s.praised || 0)));
    }

    skillSignature(s) {
        const params = (s.params || []).map(p => `${p.name}:${p.type}`).join(' ');
        return `${s.name}(${params})`;
    }

    skillDoc(s) {
        const params = (s.params || []).map(p => `  ${p.name} (${p.type}): ${p.description}`).join('\n');
        const record = (s.uses || s.fails ? ` [worked ${s.uses}x, failed ${s.fails}x` : ' [not used yet')
            + (s.praised ? `, praised ${s.praised}x]` : ']');
        return `learned.${s.name}(bot, {${(s.params || []).map(p => p.name).join(', ')}})\n${s.description}${record}\n${params}`;
    }

    relevantSkills(text, n) {
        const list = this.skillNames().map(k => this.skills[k]).filter(s => this.isReliable(s));
        if (!text) return list.slice(0, n);
        return list
            .map(s => ({ s, score: wordOverlapScore(text, `${s.name.replace(/([A-Z])/g, ' $1')} ${s.description}`)
                + (s.uses > 0 ? 0.01 : 0) + 0.03 * Math.min(s.praised || 0, 5) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, n)
            .map(x => x.s);
    }

    _compile(s) {
        lockdown();
        const src = `(async function ${s.name}(bot, args) {\n${s.code}\n})`;
        const compartment = makeCompartment({ skills, world, Vec3, log: skills.log, learned: this.callable() });
        return compartment.evaluate(src);
    }

    getFn(name) {
        const s = this.skills[name];
        if (!s) return null;
        if (!this._compiled[name] || this._compiled[name].code !== s.code)
            this._compiled[name] = { code: s.code, fn: this._compile(s) };
        return this._compiled[name].fn;
    }

    // The `learned` object that generated code and other skills can call:
    // await learned.placeRow(bot, {block: 'oak_planks', ...})
    callable() {
        if (this._callable) return this._callable;
        const self = this;
        this._callable = new Proxy({}, {
            get(_, name) {
                if (typeof name !== 'string' || !self.skills[name]) return undefined;
                return async (bot, args = {}) => {
                    const fn = self.getFn(name);
                    try {
                        const r = await fn(bot, self.fillDefaults(self.skills[name], args));
                        self.record(name, !self.resultFailed(r));
                        return r;
                    } catch (e) {
                        self.record(name, false);
                        throw e;
                    }
                };
            },
            has(_, name) { return !!self.skills[name]; },
        });
        return this._callable;
    }

    // Skills report trouble in what they return: {error}, {ok: false} or a non-empty failed list.
    resultFailed(r) {
        if (!r || typeof r !== 'object') return false;
        return !!r.error || r.ok === false || (Array.isArray(r.failed) && r.failed.length > 0);
    }

    fillDefaults(s, args) {
        const out = { ...args };
        for (const p of s.params || [])
            if (out[p.name] === undefined && p.default !== undefined) out[p.name] = p.default;
        return out;
    }

    record(name, ok) {
        const s = this.skills[name];
        if (!s) return;
        if (ok) s.uses = (s.uses || 0) + 1; else s.fails = (s.fails || 0) + 1;
        s.last_used = new Date().toISOString();
        this._saveSkills();
    }

    // "block=oak_planks x1=-575 x2=-570 y=66 z=-748" -> {block:'oak_planks', x1:-575, ...}
    // Commands can't carry quotes, so arguments use this plain key=value form.
    parseArgs(s, text) {
        const args = {};
        const errors = [];
        for (const part of (text || '').trim().split(/\s+/).filter(Boolean)) {
            const eq = part.indexOf('=');
            if (eq < 1) { errors.push(`"${part}" is not key=value`); continue; }
            args[part.slice(0, eq)] = part.slice(eq + 1);
        }
        for (const p of s.params || []) {
            if (args[p.name] === undefined) {
                if (p.default === undefined) errors.push(`missing ${p.name}`);
                continue;
            }
            if (p.type === 'number') {
                const n = Number(args[p.name]);
                if (Number.isNaN(n)) errors.push(`${p.name} must be a number`);
                else args[p.name] = n;
            } else if (p.type === 'boolean') {
                args[p.name] = args[p.name] === 'true';
            }
        }
        const known = new Set((s.params || []).map(p => p.name));
        for (const k of Object.keys(args)) if (!known.has(k)) errors.push(`unknown setting ${k}`);
        return { args, errors };
    }

    // Checks a skill before it is saved: valid name, lints clean, compiles.
    async validateSkill(s) {
        if (!NAME_RE.test(s.name || '')) return `Skill name "${s.name}" must be camelCase letters and digits.`;
        if (!s.description || typeof s.code !== 'string' || !s.code.trim()) return 'Skill needs a description and code.';
        if (!Array.isArray(s.params)) return 'Skill params must be a list.';
        for (const p of s.params) {
            if (!PARAM_RE.test(p.name || '')) return `Param name "${p.name}" is not valid.`;
            if (!['number', 'string', 'boolean'].includes(p.type)) return `Param ${p.name} has type ${p.type}; use number, string or boolean.`;
        }
        const missing = [...s.code.matchAll(/(?:skills|world)\.(\w+)\(/g)]
            .map(m => m[0].slice(0, -1))
            .filter(f => {
                const [mod, fn] = f.split('.');
                return typeof (mod === 'skills' ? skills : world)[fn] !== 'function';
            });
        if (missing.length) return `These functions do not exist: ${[...new Set(missing)].join(', ')}`;
        const lint_src =
            `import * as skills from '../../../src/agent/library/skills.js';\n` +
            `import * as world from '../../../src/agent/library/world.js';\n` +
            `import Vec3 from 'vec3';\nconst log = skills.log;\nconst learned = {};\n` +
            `export async function skill(bot, args) {\n${s.code}\n}\n`;
        const results = await new ESLint().lintText(lint_src);
        const errs = results.flatMap(r => r.messages).map(m => (m.line > 6 ? `line ${m.line - 6}: ` : '') + m.message);
        if (errs.length) return 'Lint errors: ' + errs.join('; ');
        try { this._compile(s); } catch (e) { return 'Does not compile: ' + e.message; }
        return null;
    }

    async addSkill(s, task, praised = 0) {
        const err = await this.validateSkill(s);
        if (err) return err;
        const existing = this.skills[s.name];
        if (!existing && this.skillNames().length >= MAX_SKILLS) {
            // Make room by dropping the least useful unreliable or unused skill.
            const victim = this.skillNames().map(k => this.skills[k])
                .sort((a, b) => (a.uses - a.fails) - (b.uses - b.fails))[0];
            delete this.skills[victim.name];
        }
        this.skills[s.name] = {
            name: s.name,
            description: String(s.description).slice(0, 300),
            params: s.params.map(p => ({ name: p.name, type: p.type, description: String(p.description || '').slice(0, 120), ...(p.default !== undefined ? { default: p.default } : {}) })),
            code: s.code,
            task: (task || '').slice(0, 500),
            uses: 0,
            fails: 0,
            praised,
            created: new Date().toISOString(),
            replaced: existing ? existing.created : undefined,
        };
        delete this._compiled[s.name];
        this._saveSkills();
        return null;
    }

    deleteSkill(name) {
        const s = this.skills[name];
        if (!s) return false;
        if (s.starter) {
            this.skills._deleted_starters = [...(this.skills._deleted_starters || []), name];
        }
        delete this.skills[name];
        delete this._compiled[name];
        this._saveSkills();
        return true;
    }

    // ---------- praise ----------

    // Positive reinforcement. When a player praises what Yosi just did, the skill he ran gets a
    // praise point (ranked higher and kept longer), or, for fresh code, he is told to save it.
    // No API call: this is a word match on the player's message.
    isPraise(message) {
        const m = String(message || '').toLowerCase();
        if (/\b(not|isn't|wasn't|don't|didn't|no)\b/.test(m)) return false;
        return /\b(good job|nice job|nice work|great job|great work|good work|well done|perfect|nailed it|good boy|love it|awesome|amazing|looks (great|good|nice|amazing))\b/.test(m);
    }

    onPraise(from, coder) {
        const last = coder?.last_action;
        if (!last || Date.now() - last.time > 10 * 60 * 1000) return null;
        if (last.type === 'skill' && this.skills[last.name]) {
            const s = this.skills[last.name];
            s.praised = (s.praised || 0) + 1;
            this._saveSkills();
            coder.last_action = null;
            return `${from} praised that. Your skill ${s.name} has now been praised ${s.praised}x, so it is ranked higher. Keep using it for jobs like this.`;
        }
        if (last.type === 'code' && coder.last_success && !coder.last_success.saved) {
            coder.last_success.praised = true;
            coder.last_action = null;
            return `${from} praised the code you just ran. Save it now with !saveSkill so you can reuse it.`;
        }
        return null;
    }

    // ---------- protected areas ----------

    protectArea(name, x1, y1, z1, x2, y2, z2) {
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(name || '')) return 'Area name must be letters, digits, - or _.';
        const a = { name, x1: Math.min(x1, x2), x2: Math.max(x1, x2), y1: Math.min(y1, y2), y2: Math.max(y1, y2), z1: Math.min(z1, z2), z2: Math.max(z1, z2) };
        this.protected = this.protected.filter(p => p.name !== name).concat([a]);
        this._write(this.protected_fp, this.protected);
        setProtectedAreas(this.protected);
        return null;
    }

    unprotectArea(name) {
        const before = this.protected.length;
        this.protected = this.protected.filter(p => p.name !== name);
        this._write(this.protected_fp, this.protected);
        setProtectedAreas(this.protected);
        return this.protected.length < before;
    }

    protectedText() {
        return this.protected.map(a => `${a.name} x${a.x1}..${a.x2} y${a.y1}..${a.y2} z${a.z1}..${a.z2}`).join('; ');
    }

    // ---------- lessons ----------

    addLesson(text) {
        text = String(text || '').trim().replace(/\s+/g, ' ');
        if (text.length < 8) return 'Lesson is too short to be useful.';
        if (text.length > MAX_LESSON_CHARS) text = text.slice(0, MAX_LESSON_CHARS);
        const dup = this.lessons.find(l => wordOverlapScore(l.text, text) > 0.7);
        if (dup) {
            dup.confirmed = (dup.confirmed || 1) + 1;
            dup.updated = new Date().toISOString();
            this._saveLessons();
            return null;
        }
        if (this.lessons.length >= MAX_LESSONS) {
            // Drop the oldest lesson that was confirmed the fewest times.
            this.lessons.sort((a, b) => (a.confirmed || 1) - (b.confirmed || 1) || a.created.localeCompare(b.created));
            this.lessons.shift();
        }
        this.lessons.push({ text, confirmed: 1, created: new Date().toISOString() });
        this._saveLessons();
        return null;
    }

    forgetLesson(num) {
        if (num < 1 || num > this.lessons.length) return false;
        this.lessons.splice(num - 1, 1);
        this._saveLessons();
        return true;
    }

    relevantLessons(text, n) {
        const indexed = this.lessons.map((l, i) => ({ l, i }));
        if (!text) return indexed.slice(-n);
        return indexed
            .map(x => ({ ...x, score: wordOverlapScore(text, x.l.text) + 0.02 * Math.min(x.l.confirmed || 1, 5) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, n);
    }

    // ---------- prompt text ----------

    codingPromptText(task) {
        let out = '';
        const sk = this.relevantSkills(task, 6);
        if (sk.length) {
            out += '\n#### YOUR LEARNED SKILLS ###\nYou saved these from code that worked. Call them with await, they are already tested:\n';
            out += sk.map(s => this.skillDoc(s)).join('\n### ') + '\n';
        }
        const ls = this.relevantLessons(task, 6);
        if (ls.length) {
            out += '\n#### LESSONS YOU LEARNED ###\n' + ls.map(x => `- ${x.l.text}`).join('\n') + '\n';
        }
        return out;
    }

    conversingPromptText(recent) {
        const names = this.skillNames().map(k => this.skills[k]).filter(s => this.isReliable(s));
        let out = '';
        if (names.length)
            out += 'Your saved skills (run with !runSkill, no code needed; check these before saying you can\'t do something):\n'
                + names.map(s => `- !runSkill("${s.name}", "${(s.params || []).map(p => p.name + '=' + (p.default !== undefined && p.default !== -999 ? p.default : '<' + p.type + '>')).join(' ')}"): ${s.description.split('. ')[0].slice(0, 150)}`).join('\n') + '\n';
        if (this.protected.length)
            out += `Protected areas (your builds; !collectBlocks won't mine there): ${this.protectedText()}.\n`;
        const ls = this.relevantLessons(recent, 4);
        if (ls.length)
            out += 'Lessons you learned:\n' + ls.map(x => `${x.i + 1}. ${x.l.text}`).join('\n') + '\n';
        return out;
    }
}
