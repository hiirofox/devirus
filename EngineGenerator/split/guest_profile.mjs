import { readFileSync } from 'node:fs';

export function readGuestProfile(path) {
    const hits = new Map();
    const edges = new Map();
    const opcodes = new Map();
    const transfers = new Map();
    let completeEdges = false;
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        const row = line.trim();
        if (!row) continue;
        if (row === 'profile 2') {
            completeEdges = true;
            continue;
        }
        const fields = row.split(/\s+/);
        const kind = ['edge', 'opcode', 'transfer'].includes(fields[0]) ? fields.shift() : undefined;
        const values = fields.map(Number);
        if (values.length !== (kind === 'transfer' ? 4 : kind ? 3 : 2) ||
            values.some(value => !Number.isSafeInteger(value) || value < 0) || values.at(-1) === 0) {
            throw Error(`Invalid DSP profile row: ${row}`);
        }
        if (kind === 'edge') edges.set(`${values[0]}:${values[1]}`, values[2]);
        else if (kind === 'transfer') transfers.set(values.slice(0, 3).join(':'), values[3]);
        else if (kind === 'opcode') {
            const [pc, word, count] = values;
            if (!opcodes.has(pc)) opcodes.set(pc, new Map());
            opcodes.get(pc).set(word, count);
        }
        else hits.set(values[0], values[1]);
    }
    return { hits, edges, opcodes, transfers, completeEdges };
}
