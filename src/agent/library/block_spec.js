// Blocks with a shape that matters: a plan or a placement can ask for a block's state the way the
// game writes it, "oak_stairs[facing=east,half=top]" or "spruce_log[axis=x]" or
// "stone_brick_slab[type=top]". These helpers read such a name and compare it with a real block.
// They know no block's rules: whatever properties the game gives a block can be asked for.

// "oak_stairs[facing=east, half=top]" -> { name: 'oak_stairs', props: { facing: 'east', half: 'top' } }
export function parseSpec(spec) {
    const s = String(spec || '').trim();
    const m = s.match(/^([^[\]]+?)\s*(?:\[([^\]]*)\])?$/);
    if (!m) return { name: s, props: {} };
    const props = {};
    for (const part of (m[2] || '').split(',')) {
        const [k, v] = part.split('=').map(t => t?.trim());
        if (k && v !== undefined && v !== '') props[k] = v;
    }
    return { name: m[1].trim(), props };
}

export function specText(name, props) {
    const keys = Object.keys(props || {});
    return keys.length ? `${name}[${keys.map(k => `${k}=${props[k]}`).join(',')}]` : name;
}

// The block's properties as strings, or {} when it has none or can't be read.
export function blockProps(block) {
    try {
        const p = block?.getProperties?.() || {};
        return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)]));
    } catch {
        return {};
    }
}

// The asked-for properties the block doesn't have: [{ key, want, now }]. A property the block has
// no such thing as counts as wrong too (now: 'none'), so a typo can't pass.
export function propMismatches(block, props) {
    const have = blockProps(block);
    const out = [];
    for (const [k, want] of Object.entries(props || {})) {
        const now = k in have ? have[k] : 'none';
        if (now !== String(want)) out.push({ key: k, want: String(want), now });
    }
    return out;
}

// Which properties this block type can take, and their values, from the game data. {} if unknown.
export function possibleProps(registry, name) {
    const b = registry?.blocksByName?.[name];
    const out = {};
    for (const st of b?.states || []) {
        if (st.type === 'bool') out[st.name] = ['true', 'false'];
        else if (Array.isArray(st.values)) out[st.name] = st.values.map(String);
        else if (Number.isFinite(st.num_values)) out[st.name] = Array.from({ length: st.num_values }, (_, i) => String(i));
    }
    return out;
}

// Asked-for properties this block type doesn't have, or values it can't take: a list of plain
// sentences, empty when all is fine.
export function badProps(registry, name, props) {
    const can = possibleProps(registry, name);
    if (!Object.keys(can).length) return Object.keys(props || {}).length ? [`${name} has no properties to set`] : [];
    const out = [];
    for (const [k, v] of Object.entries(props || {})) {
        if (!(k in can)) out.push(`${name} has no "${k}" (it has: ${Object.keys(can).join(', ')})`);
        else if (!can[k].includes(String(v))) out.push(`${name} ${k} can't be "${v}" (it can be: ${can[k].join(', ')})`);
    }
    return out;
}
