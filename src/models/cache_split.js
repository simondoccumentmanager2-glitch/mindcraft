// Marks where the unchanging start of a system prompt ends ($CACHE_SPLIT in a profile prompt).
// claude.js caches everything before it; other model adapters get the prompt without it.
export const CACHE_SPLIT = '\n<<CACHE_SPLIT>>\n';
