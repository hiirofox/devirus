// Lower fixed-ABI straight-line paths against private DSP register state.
// Helpers outside this allowlist may observe the machine or perform I/O.
const pureHelpers = new Set([
    'SnowEaAddress', 'SnowDisplacedAddress', 'SnowLuaAddress', 'SnowMoveRegToReg',
    'SnowReadMoveSource', 'SnowWriteMoveDest', 'SnowRotateAccumulator',
]);

const register = index => `registers[${index}]`;
const accumulator = index => `accumulators[${index}]`;
const moveRegister = code => code >= 8 && code <= 15 ? accumulator(code & 1) : register(code);
const longDestinations = [
    [accumulator(0)], [accumulator(1)], [register(4), register(5)], [register(6), register(7)],
    [accumulator(0)], [accumulator(1)], [accumulator(0), accumulator(1)], [accumulator(0), accumulator(1)],
];

export function lowerInstruction({ pc, operation, addressRegister, mode }, body) {
    const dirty = new Set();
    const eaWrites = new Set();
    const accesses = [];
    // The address proof models the emitted memory operations as unconditional.
    // Repeated instructions, patched opcodes and conditional transfers stay on
    // their regular paths.
    for (const line of body.split('\n')) {
        if (/SnowMemory(?:EaLinear|Long)\(/.test(line) &&
            !/^    int \w+ = SnowMemory(?:EaLinear|Long)\(state, (?:\d+u, ){3}\d+u\);$/.test(line)) return;
    }
    // These generated C forms have constant operand encodings. Leave any new
    // or unrecognized form to the exact instruction emitter.
    body = body.replace(/\b(Snow\w+)\(state, ([^\n]*?)\)/g, (call, name, args) => {
        const constants = args.match(/^(\d+)u, (\d+)u, (\d+)u, (\d+)u$/)?.slice(1).map(Number);
        if (constants && name === 'SnowMemoryEaLinear') {
            const [ea, space, write, code] = constants;
            const rn = 16 + (ea & 7);
            const update = write || rn !== code;
            if (update) eaWrites.add(register(rn));
            if (!write) dirty.add(moveRegister(code));
            if (write && code >= 14 && code <= 15) dirty.add('sr');
            const id = `snow_ea_${pc}_${accesses.length}`;
            accesses.push({ id, ea, spaces: [space], update, loadDest: write ? undefined : code });
            return `snow_region_move(&snow_regs, ${id}_cell0, ${id}_next, ${rn}u, ${write}u, ${code}u)`;
        }
        if (constants && name === 'SnowMemoryLong') {
            const [operand, isEa, write, lll] = constants;
            const id = `snow_ea_${pc}_${accesses.length}`;
            const rn = 16 + (operand & 7);
            const update = isEa && (operand >> 3) !== 5;
            if (update) eaWrites.add(register(rn));
            if (!write) for (const field of longDestinations[lll]) dirty.add(field);
            if (write && lll >= 6) dirty.add('sr');
            accesses.push({ id, ea: isEa ? operand : undefined, absolute: operand, spaces: [0, 1], update });
            return `snow_region_long(&snow_regs, ${id}_cell0, ${id}_cell1, ${update ? id + '_next' : '0'}, ` +
                `${rn}u, ${update ? 1 : 0}u, ${write}u, ${lll}u)`;
        }
        if (!pureHelpers.has(name)) return call;
        const [src, dst] = args.split(', ').map(Number.parseFloat);
        if (name === 'SnowReadMoveSource' || name === 'SnowMoveRegToReg') {
            if (src === 14 || src === 15) dirty.add('sr');
        }
        if (name === 'SnowWriteMoveDest' || name === 'SnowMoveRegToReg') dirty.add(moveRegister(dst));
        if (name === 'SnowRotateAccumulator') {
            dirty.add(accumulator(src));
            dirty.add('sr');
        }
        return `${name}(&snow_regs, ${args})`;
    });

    // The RAM preflight already establishes the fixed-ABI code-write check.
    body = body.replace(/^    uint32_t (\w+) = SnowEaAddress\(&snow_regs, (\d+)u, NULL\);\n    if \(\1 == UINT32_MAX \|\| SnowAotRunWriteBlocked\(state, \1\)\) goto unsupported;\n/gm,
        (check, _, ea) => accesses.some(access => access.ea === Number(ea)) ? '' : check);
    if (/\bSnow\w+\(state\b/.test(body)) return;

    // No EA may depend on a register written earlier in the same instruction.
    // This includes the register side of a parallel move and the first EA of a
    // dual move. The preflight runs before any instruction side effects.
    const addressWrites = new Set();
    for (const match of body.matchAll(/Snow(?:MoveRegToReg|WriteMoveDest)\(&snow_regs, \d+u, (\d+)u/g)) {
        if (Number(match[1]) >= 16) addressWrites.add(Number(match[1]));
    }
    for (const [, field] of body.matchAll(/state->((?:registers|accumulators)\[\d+\]|sr)\s*(?:[+|&^\-]?=(?!=)|\+\+|--)/g)) {
        dirty.add(field);
        if (field.startsWith('registers[') && Number(field.slice(10, -1)) >= 16) addressWrites.add(Number(field.slice(10, -1)));
    }
    for (const access of accesses) {
        if (access.ea === undefined) continue;
        const rn = 16 + (access.ea & 7);
        const mode = access.ea >> 3;
        if (addressWrites.has(rn) || ([0, 1, 5].includes(mode) && addressWrites.has(rn + 8))) return;
        if (access.update && mode !== 4 && mode !== 5) addressWrites.add(rn);
        if (access.loadDest >= 16) addressWrites.add(access.loadDest);
    }
    if (/state->(?!registers\[\d+\]|accumulators\[\d+\]|sr\b|memory\[\d+\]\.(?:words|count)\b)/.test(body)) return;
    body = body.replace(/state->(?=registers|accumulators|sr\b)/g, 'snow_regs.');

    // In an AGU-only update the destination is the hardware next Rn. This
    // write is bounded by the same address proof as the memory operands.
    const field = register(16 + addressRegister);
    const ea = (mode << 3) | addressRegister;
    const addressUpdate = operation === 'agu-update' && dirty.has(field) &&
        body.includes(`SnowEaAddress(&snow_regs, ${ea}, &upd_${pc})`) ? ea : undefined;
    if (addressUpdate !== undefined) {
        dirty.delete(field);
        eaWrites.add(field);
    }
    return { body, accesses, dirty, eaWrites, addressUpdate };
}

export function emitPreflight(accesses, bail, plannedAccess) {
    return accesses.map(access => {
        const planned = plannedAccess?.(access, bail);
        if (planned) return planned;
        const { id, ea, absolute, spaces } = access;
        const address = ea === undefined
            ? `    if (snow_regs.sr & (COMPATIBILITY | 0x20000u)) { ${bail} }\n` +
              `    const uint32_t ${id}_addr = ${absolute & 0xffffff}u;\n`
            : `    uint32_t ${id}_next = 0;\n` +
              `    const uint32_t ${id}_addr = SnowEaAddress(&snow_regs, ${ea}u, &${id}_next);\n`;
        const cells = spaces.map((space, index) =>
            `    uint32_t *${id}_cell${index} = find_data_cell(state, ${space}u, ${id}_addr);\n`).join('');
        const missing = spaces.map((_, index) => `!${id}_cell${index}`).join(' || ');
        // The X/Y map excludes MMIO, so both unmapped and callback accesses
        // can retry at the original instruction without touching DSP state.
        return `${address}${cells}    if (${missing}) { ${bail} }\n`;
    }).join('');
}

// A straight region cannot write M registers (control moves are excluded
// by lowerInstruction). Prove linear mode once, not at each access. Keep
// the per-instruction bank/MMIO check and preflight-before-side-effects rule.
export function linearRegion(region) {
    if (!region) return;
    const operands = region.instructions.flatMap(op => op.accesses)
        .filter(a => a.ea !== undefined && (a.ea >> 3) !== 4);
    const regs = new Set(operands.map(a => a.ea & 7));
    if (operands.length <= regs.size || operands.some(a => !steps[a.ea >> 3])) return;
    const guard = [...regs].map(n => `state->modifiers[${n}] == WORD_MASK`).join(' && ');
    const preflight = (op, bail) => emitPreflight(op.accesses, bail, ({id, ea, spaces}) => {
        if (ea === undefined || !steps[ea >> 3]) return;
        const mode = ea >> 3;
        const rn = ea & 7;
        const [step, scale] = steps[mode];
        const delta = scale ? `${scale < 0 ? '-' : '+'} snow_regs.registers[${24 + rn}]` : `+ (${step})`;
        const base = `snow_regs.registers[${16 + rn}]`;
        const next = `((${base} ${delta}) & WORD_MASK)`;
        const current = `(${base} & WORD_MASK)`;
        return `    const uint32_t ${id}_next = ${mode === 5 ? current : next};\n` +
            `    const uint32_t ${id}_addr = ${mode === 5 || mode === 7 ? next : current};\n` +
            spaces.map((space, i) => `    uint32_t *${id}_cell${i} = find_data_cell(state, ${space}u, ${id}_addr);\n`).join('') +
            `    if (snow_regs.sr & (COMPATIBILITY | 0x20000u) || ${spaces.map((_, i) => `!${id}_cell${i}`).join(' || ')}) { ${bail} }\n`;
    });
    return { guard, preflight };
}

export function regionState(instructions) {
    const fields = [...new Set(instructions.flatMap(op => [...op.dirty, ...op.eaWrites]))];
    const init = '    SnowAotState snow_regs = { .sr = state->sr,\n' +
        ['registers', 'accumulators', 'modifiers'].map((field, index) =>
            `        .${field} = {${Array.from({ length: [32, 2, 8][index] }, (_, reg) =>
                `state->${field}[${reg}]`).join(', ')}},\n`).join('') + '    };\n';
    const commit = fields.map(field => `state->${field} = snow_regs.${field}; `).join('');
    return { init, commit };
}

export function lowerRegion(span, bodies) {
    const instructions = span.map((op, index) => lowerInstruction(op, bodies[index]));
    if (instructions.some(op => !op)) return;
    const state = regionState(instructions);
    if (!state.commit) return;
    return { ...state, instructions, emitPreflight: (op, bail) => emitPreflight(op.accesses, bail) };
}

const steps = [[0, -1], [0, 1], [-1, 0], [1, 0], [0, 0], [0, 1], undefined, [-1, 0]];
const offset = ([constant, index], rn) => `(${constant} + (int64_t)${index} * snow_index_${rn})`;

export function planLoopRam(region) {
    const slots = new Map();
    const lowered = new Map();
    // This older straight-loop proof only accounts for AGUs attached to a
    // memory operand. The CFG proof also models explicit AGU updates.
    if (region.instructions.some(op => op.addressUpdate !== undefined)) return;
    const dirty = new Set(region.instructions.flatMap(op => [...op.dirty]));
    const eaWrites = new Set(region.instructions.flatMap(op => [...op.eaWrites]));
    for (const { accesses } of region.instructions) {
        for (const access of accesses) {
            const { ea, absolute, id, spaces, update } = access;
            if (ea === undefined) {
                if (absolute >= 0x100000) return;
                lowered.set(id, spaces.map((space, i) =>
                    `    uint32_t *${id}_cell${i} = find_data_cell(state, ${space}u, ${absolute}u);\n`).join(''));
                continue;
            }
            const mode = ea >> 3;
            if (!steps[mode]) return;
            const rn = ea & 7;
            const [immediate, index] = steps[mode];
            if (dirty.has(register(16 + rn)) || (index &&
                (dirty.has(register(24 + rn)) || eaWrites.has(register(24 + rn))))) return;
            if (!slots.has(rn)) slots.set(rn, {
                writes: [0, 0], offsets: new Map(), deltas: new Map(), spaces: new Set(), modifier: false,
            });
            const slot = slots.get(rn);
            const pre = mode === 5 || mode === 7;
            const location = pre ? [slot.writes[0] + immediate, slot.writes[1] + index] : [...slot.writes];
            slot.offsets.set(location.join(','), location);
            slot.deltas.set(steps[mode].join(','), steps[mode]);
            slot.modifier ||= mode !== 4;
            if (update && mode !== 5) {
                slot.writes[0] += immediate;
                slot.writes[1] += index;
            }
            for (const space of spaces) slot.spaces.add(space);
            const base = `${id}_base`;
            const next = `snow_origin_${rn} | ((${base} + (uint32_t)${offset(steps[mode], rn)}) & snow_mask_${rn})`;
            lowered.set(id, `    const uint32_t ${base} = snow_regs.registers[${16 + rn}] & WORD_MASK;\n` +
                `    const uint32_t ${id}_next = ${mode === 5 ? base : next};\n` +
                `    const uint32_t ${id}_addr = ${pre ? `(${next})` : base};\n` +
                spaces.map((space, i) => `    uint32_t *${id}_cell${i} = snow_bank_${rn}_${space} + ` +
                    `(${id}_addr - snow_bias_${rn});\n`).join(''));
        }
    }
    if (!slots.size || lowered.size < 2) return;

    // Linear accesses are affine in the iteration number. For power-of-two
    // modulo, a step strictly smaller than the ring size takes at most one
    // correction in the guest AGU, so the entire ring is a valid access bound.
    const setup = ['    int snow_ram = snow_iterations >= 4u && !(snow_regs.sr & (COMPATIBILITY | 0x20000u));'];
    const banks = [];
    for (const [rn, slot] of slots) {
        setup.push(`    const int64_t snow_index_${rn} = (int32_t)(snow_regs.registers[${24 + rn}] << 8) >> 8;`,
            `    const uint32_t snow_mask_${rn} = ${slot.modifier ? `snow_regs.modifiers[${rn}] & WORD_MASK` : 'WORD_MASK'};`,
            `    const int64_t snow_base_${rn} = snow_regs.registers[${16 + rn}] & WORD_MASK;`,
            `    const uint32_t snow_origin_${rn} = (uint32_t)snow_base_${rn} & ~snow_mask_${rn};`,
            `    int64_t snow_min_${rn}, snow_max_${rn};`,
            `    if (snow_mask_${rn} == WORD_MASK) {`,
            `        const int64_t snow_span_${rn} = ${offset(slot.writes, rn)} * ((int64_t)snow_iterations - 1);`,
            `        snow_min_${rn} = INT64_MAX; snow_max_${rn} = INT64_MIN;`);
        for (const location of slot.offsets.values()) {
            setup.push('        {', `            const int64_t address = snow_base_${rn} + ${offset(location, rn)};`,
                `            if (address < snow_min_${rn}) snow_min_${rn} = address;`,
                `            if (address > snow_max_${rn}) snow_max_${rn} = address;`, '        }');
        }
        setup.push(`        if (snow_span_${rn} < 0) snow_min_${rn} += snow_span_${rn};`,
            `        else snow_max_${rn} += snow_span_${rn};`, '    } else {',
            `        snow_ram = snow_ram && snow_mask_${rn} > 0 && snow_mask_${rn} <= 0x7fff &&`,
            `            (snow_mask_${rn} & (snow_mask_${rn} + 1u)) == 0;`);
        for (const delta of slot.deltas.values()) {
            if (delta[1]) setup.push(`        snow_ram = snow_ram && ${offset(delta, rn)} >= -(int64_t)snow_mask_${rn} &&`,
                `            ${offset(delta, rn)} <= (int64_t)snow_mask_${rn};`);
            // The generic AGU corrects an unsigned intermediate. A negative
            // step out of the zero ring can wrap that intermediate at 2^32.
            if (delta[0] < 0 || delta[1]) setup.push(`        snow_ram = snow_ram &&`,
                `            (snow_origin_${rn} != 0 || ${offset(delta, rn)} >= 0);`);
        }
        setup.push(`        snow_min_${rn} = snow_origin_${rn};`,
            `        snow_max_${rn} = snow_origin_${rn} | snow_mask_${rn};`, '    }',
            `    snow_ram = snow_ram && snow_min_${rn} >= 0 && snow_max_${rn} < 0x100000 &&`,
            `        (snow_min_${rn} < 0x20000) == (snow_max_${rn} < 0x20000);`);
        banks.push(`    const uint32_t snow_bias_${rn} = snow_min_${rn} < 0x20000 ? 0 : 0x20000;`,
            ...[...slot.spaces].map(space => `    uint32_t *const snow_bank_${rn}_${space} = ` +
                `state->memory[snow_bias_${rn} ? 2 : ${space}].words;`));
    }
    return { setup: setup.join('\n') + '\n', banks: banks.join('\n') + '\n',
        preflight: ({ accesses }) => accesses.map(({ id }) => lowered.get(id)).join('') };
}

export const regionHelpers = `
static inline __attribute__((always_inline)) int snow_region_move(
    SnowAotState *regs, uint32_t *cell, uint32_t next, unsigned rn, unsigned write, unsigned reg) {
    if (write) *cell = read_reg5(regs, reg);
    else write_reg5(regs, reg, *cell);
    if (write || rn != reg) regs->registers[rn] = next;
    return SNOW_AOT_BUDGET;
}

static inline __attribute__((always_inline)) int snow_region_long(
    SnowAotState *regs, uint32_t *x, uint32_t *y, uint32_t next, unsigned rn,
    unsigned update, unsigned write, unsigned lll) {
    if (update) regs->registers[rn] = next;
    return transfer_long(regs, x, y, write, lll);
}
`;
