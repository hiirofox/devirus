// Bound an address register across all paths a resident region can execute.
// Data/control writes to Rn, Mn or a used Nn keep that slot on the exact AGU.
const steps = [[0, -1], [0, 1], [-1, 0], [1, 0], [0, 0], [0, 1], undefined, [-1, 0]];
const reg = index => `registers[${index}]`;

const zero = [0, 0, 0, 0];
const translate = (range, constant, index) => range &&
    [range[0] + constant, range[1] + constant, range[2] + index, range[3] + index];

function union(a, b) {
    if (!a || !b) return a ?? b;
    return [Math.min(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3])];
}

// Keep the constant and Nn coefficients separate until graph entry. Compose
// the offsets along edges before taking their union, so mutually exclusive
// updates are not added and opposing steps cancel on paths that execute both.
function addressBounds({ nodes, loop, entrances }, rn) {
    const summaries = new Map();
    const active = new Set();
    let cyclic = false;
    function visit(pc) {
        if (!nodes.has(pc)) return { access: zero, backedge: undefined };
        if (summaries.has(pc)) return summaries.get(pc);
        if (active.has(pc)) {
            cyclic = true;
            return { access: zero, backedge: undefined };
        }
        active.add(pc);
        let access = zero;
        let backedge;
        for (const variant of nodes.get(pc).variants.values()) {
            if (!variant || (variant.boundary !== undefined && variant.boundary !== loop.last)) continue;
            let constant = 0;
            let index = 0;
            const op = variant.op;
            const operands = op ? [...op.accesses] : [];
            if (op?.addressUpdate !== undefined) operands.push({ ea: op.addressUpdate, update: true });
            for (const { ea, update } of operands) {
                if (ea === undefined || (ea & 7) !== rn) continue;
                const mode = ea >> 3;
                const [delta, scale] = steps[mode];
                if (mode === 5 || mode === 7) {
                    access = union(access, translate(zero, constant + delta, index + scale));
                }
                if (update && mode !== 5) {
                    constant += delta;
                    index += scale;
                    access = union(access, translate(zero, constant, index));
                }
            }
            if (variant.boundary !== undefined) {
                backedge = union(backedge, translate(zero, constant, index));
                continue;
            }
            for (const dest of [variant.next, variant.taken]) {
                const child = visit(dest);
                access = union(access, translate(child.access, constant, index));
                backedge = union(backedge, translate(child.backedge, constant, index));
            }
        }
        active.delete(pc);
        const summary = { access, backedge };
        summaries.set(pc, summary);
        return summary;
    }
    let entryAccess = zero;
    let entryBackedge;
    for (const entry of entrances) {
        const summary = visit(entry);
        entryAccess = union(entryAccess, summary.access);
        entryBackedge = union(entryBackedge, summary.backedge);
    }
    const head = visit(loop.first);
    if (!cyclic && entryBackedge && head.backedge) {
        return [entryAccess, entryBackedge, head.access, head.backedge];
    }
}

export function planGraphRam(ops, graph, shortestTrip) {
    const payloadWrites = new Set(ops.flatMap(op => [...op.dirty]));
    const addressWrites = new Set(ops.flatMap(op => [...op.eaWrites]));
    const slots = new Map();
    const record = (ea, memory) => {
        if (ea === undefined) return;
        const rn = ea & 7;
        if (!slots.has(rn)) slots.set(rn, { operands: [], accesses: 0 });
        slots.get(rn).operands.push(ea >> 3);
        slots.get(rn).accesses += memory;
    };
    for (const op of ops) {
        for (const access of op.accesses) record(access.ea, 1);
        record(op.addressUpdate, 0);
    }

    const selected = new Map();
    for (const [rn, slot] of slots) {
        const deltas = slot.operands.map(mode => steps[mode]);
        if (!slot.accesses || payloadWrites.has(reg(16 + rn)) || deltas.some(delta => !delta)) continue;
        const indexed = deltas.some(([, index]) => index !== 0);
        if (indexed && (payloadWrites.has(reg(24 + rn)) || addressWrites.has(reg(24 + rn)))) continue;
        const ranges = addressBounds(graph, rn);
        if (!ranges) continue;
        const minus = deltas.some(([, index]) => index < 0);
        const plus = deltas.some(([, index]) => index > 0);
        const modifier = slot.operands.every(mode => mode === 4) ? 'WORD_MASK' : `snow_regs.modifiers[${rn}] & WORD_MASK`;
        const delta = indexed ? `(int32_t)(snow_regs.registers[${24 + rn}] << 8) >> 8` : '0';
        const options = (minus ? 1 : 0) | (plus ? 2 : 0) | (deltas.some(([step]) => step < 0) ? 4 : 0);
        const setup = `    const SnowGraphRam snow_ram_${rn} = snow_graph_path_ram(state, ` +
            `snow_regs.registers[${16 + rn}] & WORD_MASK, ${modifier}, ${delta}, snow_ram_trips, ` +
            ranges.map(range => `(SnowGraphOffsets){${range.join(', ')}}`).join(', ') + `, ${options}u);`;
        selected.set(rn, { setup, optional: minus && plus, accesses: slot.accesses });
    }
    if (!selected.size) return;
    // An uncertain slot gets its own invariant predicate instead of keeping
    // all other address registers out of the specialized version.
    if ([...selected.values()].every(slot => slot.optional)) {
        [...selected.values()].sort((a, b) => b.accesses - a.accesses)[0].optional = false;
    }

    // A reentry can consume a partial hardware iteration before the first
    // backedge. After that, each backedge costs at least shortestTrip words.
    const header = `    const uint64_t snow_ram_budget_trips = 1u + ((uint64_t)snow_left / ${shortestTrip}u);\n` +
        '    const uint64_t snow_ram_trips = snow_lc < snow_ram_budget_trips ? snow_lc : snow_ram_budget_trips;\n' +
        [...selected].map(([rn, slot]) => `${slot.setup}\n` + (slot.optional ?
            `    const int snow_ram_ready_${rn} = snow_graph_ram_ready(&snow_regs, &snow_ram_${rn});\n` : '')).join('');
    const guard = [...selected].filter(([, slot]) => !slot.optional)
        .map(([rn]) => `snow_graph_ram_ready(&snow_regs, &snow_ram_${rn})`).join(' && ');
    const preflight = ({ id, ea, spaces }, bail, fixedMode) => {
        if (ea === undefined || !selected.has(ea & 7)) return;
        const rn = ea & 7;
        const ram = `snow_ram_${rn}`;
        const optional = selected.get(rn).optional;
        const ready = `snow_ram_ready_${rn}`;
        const addr = `${id}_addr`;
        const next = `${id}_next`;
        const cells = spaces.map((space, n) => {
            const direct = `${ram}.bank[${space}] + (${addr} - ${ram}.bias)`;
            return `    uint32_t *${id}_cell${n} = ${optional ? `${ready} ? ${direct} : find_data_cell(state, ${space}u, ${addr})` : direct};\n`;
        }).join('');
        const missing = spaces.map((_, n) => `!${id}_cell${n}`).join(' || ');
        const direct = `snow_graph_banked_ea(&snow_regs, &${ram}, ${ea}u, &${next})`;
        const address = optional ? `${ready} ? ${direct} : SnowEaAddress(&snow_regs, ${ea}u, &${next})` : direct;
        return (fixedMode ? '' : `    if (snow_regs.sr & (COMPATIBILITY | 0x20000u)) { ${bail} }\n`) +
            `    uint32_t ${next} = 0;\n    const uint32_t ${addr} = ${address};\n` + cells +
            (optional ? `    if (!${ready} && (${missing})) { ${bail} }\n` : '');
    };
    const update = (op, fixedMode) => {
        const ea = op.addressUpdate;
        if (ea === undefined || !selected.has(ea & 7)) return op.body;
        const helper = fixedMode && !selected.get(ea & 7).optional ? 'snow_graph_banked_ea' : 'snow_graph_ea';
        return op.body.replace(`SnowEaAddress(&snow_regs, ${ea},`,
            `${helper}(&snow_regs, &snow_ram_${ea & 7}, ${ea}u,`);
    };
    return { header, guard, preflight, update, slots: selected.size };
}

export const graphRamHelpers = `
typedef struct SnowGraphRam {
    uint32_t *bank[2];
    uint32_t mask, origin, bias;
    int32_t index;
} SnowGraphRam;

typedef struct SnowGraphOffsets { int down, up, minus, plus; } SnowGraphOffsets;

static inline __attribute__((always_inline)) int64_t snow_offset_min(SnowGraphOffsets span, int32_t index) {
    return span.down + (int64_t)(index < 0 ? span.plus : span.minus) * index;
}

static inline __attribute__((always_inline)) int64_t snow_offset_max(SnowGraphOffsets span, int32_t index) {
    return span.up + (int64_t)(index < 0 ? span.minus : span.plus) * index;
}

static inline __attribute__((always_inline)) SnowGraphRam snow_graph_path_ram(
    SnowAotState *state, uint32_t base, uint32_t mask, int32_t index, uint64_t trips,
    SnowGraphOffsets entry, SnowGraphOffsets first_step, SnowGraphOffsets body, SnowGraphOffsets step,
    unsigned options) {
    SnowGraphRam plan = { {NULL, NULL}, mask, base & ~mask, 0, index };
    int64_t low, high;
    if (mask == WORD_MASK) {
        if (trips > 65536u) return plan;
        low = base + snow_offset_min(entry, index);
        high = base + snow_offset_max(entry, index);
        if (trips > 1u) {
            const int64_t repeats = (int64_t)(trips - 2u);
            const int64_t down = snow_offset_min(step, index);
            const int64_t up = snow_offset_max(step, index);
            const int64_t next_low = base + snow_offset_min(first_step, index) + snow_offset_min(body, index) +
                (down < 0 ? down * repeats : 0);
            const int64_t next_high = base + snow_offset_max(first_step, index) + snow_offset_max(body, index) +
                (up > 0 ? up * repeats : 0);
            if (next_low < low) low = next_low;
            if (next_high > high) high = next_high;
        }
    } else {
        if (!mask || mask > 0x7fffu || (mask & (mask + 1u))) return plan;
        if ((options & 3u) && (index < -(int32_t)mask || index > (int32_t)mask)) return plan;
        // The generic AGU uses an unsigned intermediate. In a zero-based ring
        // an underflow can require that exact path, even with a power-of-two M.
        if (!plan.origin && ((options & 4u) || ((options & 1u) && index > 0) ||
            ((options & 2u) && index < 0))) return plan;
        low = plan.origin;
        high = plan.origin | mask;
    }
    if (low < 0 || high >= 0x100000 || (low < 0x20000) != (high < 0x20000)) return plan;
    const int external = low >= 0x20000;
    plan.bias = external ? 0x20000u : 0u;
    plan.bank[0] = state->memory[external ? 2 : 0].words;
    plan.bank[1] = state->memory[external ? 2 : 1].words;
    return plan;
}

static inline __attribute__((always_inline)) int snow_graph_ram_ready(
    const SnowAotState *regs, const SnowGraphRam *plan) {
    return plan->bank[0] && plan->bank[1] && !(regs->sr & (COMPATIBILITY | 0x20000u));
}

static inline __attribute__((always_inline)) uint32_t snow_banked_ea_from_base(
    uint32_t base, const SnowGraphRam *plan, unsigned ea, uint32_t *next_out) {
    const unsigned mode = ea >> 3;
    base &= WORD_MASK;
    int32_t delta = 0;
    if (mode == 0u) delta = -plan->index;
    else if (mode == 1u || mode == 5u) delta = plan->index;
    else if (mode == 2u || mode == 7u) delta = -1;
    else if (mode == 3u) delta = 1;
    const uint32_t next = plan->origin | ((base + (uint32_t)delta) & plan->mask);
    *next_out = mode == 5u ? base : next;
    return mode == 5u || mode == 7u ? next : base;
}

static inline __attribute__((always_inline)) uint32_t snow_graph_banked_ea(
    const SnowAotState *regs, const SnowGraphRam *plan, unsigned ea, uint32_t *next_out) {
    return snow_banked_ea_from_base(regs->registers[16u + (ea & 7u)], plan, ea, next_out);
}

static inline __attribute__((always_inline)) uint32_t snow_graph_ea(
    SnowAotState *regs, const SnowGraphRam *plan, unsigned ea, uint32_t *next) {
    return snow_graph_ram_ready(regs, plan) ? snow_graph_banked_ea(regs, plan, ea, next) : SnowEaAddress(regs, ea, next);
}
`;
