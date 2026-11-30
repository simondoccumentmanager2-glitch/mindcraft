import pf from 'mineflayer-pathfinder';
import { protectedAreaAt } from './protected_areas.js';

// Rules every path follows, wherever it is planned: don't dig or build inside protected areas
// (his cottage), don't dig up farmland or crops, and keep off farmland, because standing or
// jumping on it turns it back to dirt (Yosi trampled his own planted rows on 2026-11-30).
const FARM = new Set(['farmland', 'wheat', 'carrots', 'potatoes', 'beetroots', 'melon_stem', 'pumpkin_stem',
    'attached_melon_stem', 'attached_pumpkin_stem', 'sweet_berry_bush']);
const FORBIDDEN = 100;    // the pathfinder never breaks or places where the cost is 100 or more
const KEEP_OFF_FARM = 10; // walking on farmland still possible when there is no other way

export function safeMovements(bot) {
    const m = new pf.Movements(bot);
    m.canOpenDoors = true; // walk in through doors instead of digging through walls
    m.exclusionAreasBreak.push((b) => (b && (FARM.has(b.name) || protectedAreaAt(b.position))) ? FORBIDDEN : 0);
    m.exclusionAreasPlace.push((b) => {
        if (!b || !b.position) return 0;
        if (protectedAreaAt(b.position) || FARM.has(b.name)) return FORBIDDEN;
        // No scaffold bridges over a field: they cover crops and dodge the keep-off rule below.
        // mineflayer-pathfinder's forward move passes the block ABOVE the spot it fills, so look
        // a few blocks down, through air.
        for (const dy of [-1, -2, -3, -4]) {
            const below = bot.blockAt(b.position.offset(0, dy, 0));
            if (below && FARM.has(below.name)) return FORBIDDEN;
            if (below && below.name !== 'air' && below.name !== 'cave_air') break;
        }
        return 0;
    });
    m.exclusionAreasStep.push((b) => {
        if (!b || !b.position) return 0;
        if (FARM.has(b.name)) return KEEP_OFF_FARM;
        const below = bot.blockAt(b.position.offset(0, -1, 0));
        return below && below.name === 'farmland' ? KEEP_OFF_FARM : 0;
    });
    return m;
}
