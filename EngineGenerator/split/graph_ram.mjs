// Bound an address register across all paths a resident region can execute.
// Data/control writes to Rn, Mn or a used Nn keep that slot on the exact AGU.
const steps = [[0, -1], [0, 1], [-1, 0], [1, 0], [0, 0], [0, 1], undefined, [-1, 0]];
const reg = index => `registers[${index}]`;

export function planGraphRam(ops, loop, shortestTrip) {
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

    const selected = new Set();
    const setup = [];
    for (const [rn, slot] of slots) {
        const deltas = slot.operands.map(mode => steps[mode]);
        if (!slot.accesses || payloadWrites.has(reg(16 + rn)) || deltas.some(delta => !delta)) continue;
        const indexed = deltas.some(([, index]) => index !== 0);
        if (indexed && (payloadWrites.has(reg(24 + rn)) || addressWrites.has(reg(24 + rn)))) continue;
        // Summing negative and positive contributions separately bounds every
        // path through a DAG, including pre-indexed accesses that never write
        // Rn. Mutually exclusive variants can only widen that bound.
        const range = deltas.reduce(([down, up, minus, plus], [constant, index]) =>
            [down + Math.min(0, constant), up + Math.max(0, constant),
                minus + Math.min(0, index), plus + Math.max(0, index)], [0, 0, 0, 0]);
        const [down, up, minus, plus] = range;
        // Opposing Nn steps often cancel along the real voice path, but the
        // path-independent envelope has to allow both extremes. Keep that
        // slot on the checked AGU so it does not disable all banked operands.
        if (minus && plus) continue;
        const modifier = slot.operands.every(mode => mode === 4) ? 'WORD_MASK' : `snow_regs.modifiers[${rn}] & WORD_MASK`;
        const delta = indexed ? `(int32_t)(snow_regs.registers[${24 + rn}] << 8) >> 8` : '0';
        const options = (minus ? 1 : 0) | (plus ? 2 : 0) | (down ? 4 : 0);
        setup.push(`    const SnowGraphRam snow_ram_${rn} = snow_graph_ram(state, ` +
            `snow_regs.registers[${16 + rn}] & WORD_MASK, ${modifier}, ${delta}, snow_ram_trips, ` +
            `${down}, ${up}, ${minus}, ${plus}, ${options}u);`);
        selected.add(rn);
    }
    if (!setup.length) return;

    // A reentry can consume a partial hardware iteration before the first
    // backedge. After that, each backedge costs at least shortestTrip words.
    const trips = loop ? `1u + ((uint64_t)snow_left / ${shortestTrip}u)` : '1u';
    const header = `    const uint64_t snow_ram_trips = ${trips};\n${setup.join('\n')}\n`;
    const guard = [...selected].map(rn => `snow_graph_ram_ready(&snow_regs, &snow_ram_${rn})`).join(' && ');
    const preflight = ({ id, ea, spaces }, bail) => {
        if (ea === undefined || !selected.has(ea & 7)) return;
        const ram = `snow_ram_${ea & 7}`;
        const addr = `${id}_addr`;
        const next = `${id}_next`;
        const cells = spaces.map((space, index) =>
            `    uint32_t *${id}_cell${index} = ${ram}.bank[${space}] + (${addr} - ${ram}.bias);\n`).join('');
        return `    if (snow_regs.sr & (COMPATIBILITY | 0x20000u)) { ${bail} }\n` +
            `    uint32_t ${next} = 0;\n` +
            `    const uint32_t ${addr} = snow_graph_banked_ea(&snow_regs, &${ram}, ${ea}u, &${next});\n` + cells;
    };
    const update = op => {
        const ea = op.addressUpdate;
        if (ea === undefined || !selected.has(ea & 7)) return op.body;
        return op.body.replace(`SnowEaAddress(&snow_regs, ${ea},`,
            `snow_graph_ea(&snow_regs, &snow_ram_${ea & 7}, ${ea}u,`);
    };
    return { header, guard, preflight, update, slots: selected.size };
}

export const graphRamHelpers = `
typedef struct SnowGraphRam {
    uint32_t *bank[2];
    uint32_t mask, origin, bias;
    int32_t index;
} SnowGraphRam;

static inline __attribute__((always_inline)) SnowGraphRam snow_graph_ram(
    SnowAotState *state, uint32_t base, uint32_t mask, int32_t index, uint64_t trips,
    int down, int up, int minus, int plus, unsigned options) {
    SnowGraphRam plan = { {NULL, NULL}, mask, base & ~mask, 0, index };
    int64_t low, high;
    if (mask == WORD_MASK) {
        if (trips > 65536u) return plan;
        const int64_t negative = down + (int64_t)(index < 0 ? plus : minus) * index;
        const int64_t positive = up + (int64_t)(index < 0 ? minus : plus) * index;
        low = base + negative * (int64_t)trips;
        high = base + positive * (int64_t)trips;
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

static inline __attribute__((always_inline)) uint32_t snow_graph_banked_ea(
    const SnowAotState *regs, const SnowGraphRam *plan, unsigned ea, uint32_t *next_out) {
    const unsigned mode = ea >> 3;
    const uint32_t base = regs->registers[16u + (ea & 7u)] & WORD_MASK;
    int32_t delta = 0;
    if (mode == 0u) delta = -plan->index;
    else if (mode == 1u || mode == 5u) delta = plan->index;
    else if (mode == 2u || mode == 7u) delta = -1;
    else if (mode == 3u) delta = 1;
    const uint32_t next = plan->origin | ((base + (uint32_t)delta) & plan->mask);
    *next_out = mode == 5u ? base : next;
    return mode == 5u || mode == 7u ? next : base;
}

static inline __attribute__((always_inline)) uint32_t snow_graph_ea(
    SnowAotState *regs, const SnowGraphRam *plan, unsigned ea, uint32_t *next) {
    return snow_graph_ram_ready(regs, plan) ? snow_graph_banked_ea(regs, plan, ea, next) : SnowEaAddress(regs, ea, next);
}
`;
