// Areas the bot must not mine with general commands like !collectBlocks, such as its own house.
// Set by the Learning module from bots/<name>/learned/protected.json. Breaking blocks at exact
// coordinates (skills.breakBlockAt, the breakArea skill) is still allowed there.

let areas = [];

export function setProtectedAreas(list) {
    areas = Array.isArray(list) ? list : [];
}

export function getProtectedAreas() {
    return areas;
}

export function protectedAreaAt(pos) {
    if (!pos) return null;
    return areas.find(a =>
        pos.x >= a.x1 && pos.x <= a.x2 && pos.y >= a.y1 && pos.y <= a.y2 && pos.z >= a.z1 && pos.z <= a.z2) || null;
}
