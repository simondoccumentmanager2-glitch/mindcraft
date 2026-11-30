import { cosineSimilarity } from '../../utils/math.js';
import { getSkillDocs } from './index.js';
import { wordOverlapScore } from '../../utils/text.js';

export class SkillLibrary {
    constructor(agent,embedding_model) {
        this.agent = agent;
        this.embedding_model = embedding_model;
        this.skill_docs_embeddings = {};
        this.skill_docs = null;
        // buildPlan and checkBlocks are the general way to build and to prove a job is done, so the
        // code model always sees them.
        this.always_show_skills = ['skills.placeBlock', 'skills.wait', 'skills.breakBlockAt', 'skills.buildPlan', 'skills.checkBlocks']
    }
    async initSkillLibrary() {
        const skillDocs = getSkillDocs();
        this.skill_docs = skillDocs;
        if (this.embedding_model) {
            try {
                const embeddingPromises = skillDocs.map((doc) => {
                    return (async () => {
                        let func_name_desc = doc.split('\n').slice(0, 2).join('');
                        this.skill_docs_embeddings[doc] = await this.embedding_model.embed(func_name_desc);
                    })();
                });
                await Promise.all(embeddingPromises);
            } catch (error) {
                console.warn('Error with embedding model, using word-overlap instead.');
                this.embedding_model = null;
            }
        }
        this.always_show_skills_docs = {};
        for (const skillName of this.always_show_skills) {
            this.always_show_skills_docs[skillName] = this.skill_docs.find(doc => doc.startsWith(skillName + '\n'));
        }
    }

    async getAllSkillDocs() {
        return this.skill_docs;
    }

    // Every skill and world function's doc, the same text on every request, so a prompt can keep it
    // in its cached start. (Picking a few relevant docs per request saved tokens when every request
    // paid for all of its prompt; with the docs cached, reading all of them costs less than sending
    // a few uncached, and the code model no longer has to guess the names of the rest.)
    getAllSkillDocsText() {
        if (!this.skill_docs?.length) return '';
        if (!this._all_docs_text) {
            this._all_docs_text = '#### CODE DOCS ###\nThese are all the skills and world functions you can use:\n### '
                + this.skill_docs.join('\n### ');
            console.log(`[code docs] the code prompt shows all ${this.skill_docs.length} skill docs (${this._all_docs_text.length} characters), cached.`);
        }
        return this._all_docs_text;
    }

    async getRelevantSkillDocs(message, select_num) {
        if(!message) // use filler message if none is provided
            message = '(no message)';
        let skill_doc_similarities = [];

        // Without an embedding model (Claude has none), the docs have no embeddings: score their
        // own text. (Scoring the embeddings dict, as before, found no docs at all, so only the
        // always-shown ones were ever selected.)
        const doc_keys = this.embedding_model ? Object.keys(this.skill_docs_embeddings) : (this.skill_docs || []);
        if (select_num === -1) {
            skill_doc_similarities = doc_keys
            .map(doc_key => ({
                doc_key,
                similarity_score: 0
            }));
        }
        else if (!this.embedding_model) {
            skill_doc_similarities = doc_keys
                .map(doc_key => ({
                    doc_key,
                    similarity_score: wordOverlapScore(message, doc_key)
                }))
                .sort((a, b) => b.similarity_score - a.similarity_score);
        }
        else {
            let latest_message_embedding = await this.embedding_model.embed(message);
            skill_doc_similarities = Object.keys(this.skill_docs_embeddings)
            .map(doc_key => ({
                doc_key,
                similarity_score: cosineSimilarity(latest_message_embedding, this.skill_docs_embeddings[doc_key])
            }))
            .sort((a, b) => b.similarity_score - a.similarity_score);
        }

        let length = skill_doc_similarities.length;
        if (select_num === -1 || select_num > length) {
            select_num = length;
        }
        // Get initial docs from similarity scores
        let selected_docs = new Set(skill_doc_similarities.slice(0, select_num).map(doc => doc.doc_key));
        
        // Add always show docs
        Object.values(this.always_show_skills_docs).forEach(doc => {
            if (doc) {
                selected_docs.add(doc);
            }
        });
        
        let relevant_skill_docs = '#### RELEVANT CODE DOCS ###\nThe following functions are available to use:\n';
        relevant_skill_docs += Array.from(selected_docs).join('\n### ');

        console.log('Selected skill docs:', Array.from(selected_docs).map(doc => {
            const first_line_break = doc.indexOf('\n');
            return first_line_break > 0 ? doc.substring(0, first_line_break) : doc;
        }));
        return relevant_skill_docs;
    }
}
