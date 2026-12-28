// Unknown or mutable operations cannot establish a static fact. Each
// separately entered batch starts without incoming register assumptions.
export function ccrEffects(i) {
    if (!i || i.opc !== undefined || i.extended || i.patches || i.patch) return undefined;
    if (['alu', 'mac', 'mul-imm'].includes(i.operation)) return { mayReplaceNzue: true };
    if (i.operation === 'nop' || (i.operation === 'move' && !i.alu && !i.mac && i.clearAccumulator === undefined)) {
        return { preservesNzue: true };
    }
}

export function planConstantRam(span, lowered) {
    const values = new Map();
    const cells = new Map();
    for (const [index, { decoded: i }] of span.entries()) {
        const op = lowered[index];
        if (i?.operation === 'memory-ea' && (i.ea >>> 3) === 4 && !i.patches && !i.patch && !i.extended &&
            op.accesses.length === 1 && op.accesses[0].ea === i.ea) {
            const addr = values.get(`registers[${16 + (i.ea & 7)}]`);
            if (addr !== undefined && addr < 0x100000) cells.set(op.accesses[0], addr);
        }
        for (const field of [...op.dirty, ...op.eaWrites]) values.delete(field);
        if (i?.operation === 'move' && i.registerCode >= 16 && i.registerCode < 32 &&
            i.opc === undefined && !i.patches && !i.patch && !i.extended && Number.isInteger(i.immediate)) {
            values.set(`registers[${i.registerCode}]`, i.immediate & 0xffffff);
        }
    }
    return {
        count: cells.size,
        preflight(op, bail, fallback) {
            // Only a single mode-4 EA proved by the decoded operation can
            // reach this branch. The normal preflight runs for every other op.
            const access = op.accesses[0];
            const address = cells.get(access);
            if (address === undefined) return fallback(op, bail);
            const { id, spaces: [space] } = access;
            const shared = address >= 0x20000;
            return `    if (snow_regs.sr & (COMPATIBILITY | 0x20000u)) { ${bail} }\n` +
                `    const uint32_t ${id}_next = ${address}u;\n` +
                `    uint32_t *${id}_cell0 = &state->memory[${shared ? 2 : space}].words[${shared ? address - 0x20000 : address}u];\n`;
        },
    };
}
