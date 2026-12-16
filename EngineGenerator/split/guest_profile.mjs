import { readFileSync } from 'node:fs';

export function readGuestProfile(path) {
    const hits = new Map();
    const edges = new Map();
    const opcodes = new Map();
    for (const row of readFileSync(path, 'utf8').trim().split(/\r?\n/)) {
        const fields = row.split(/\s+/);
        const kind = fields[0] === 'edge' || fields[0] === 'opcode' ? fields.shift() : undefined;
        const values = fields.map(Number);
        if (values.length !== (kind ? 3 : 2) ||
            values.some(value => !Number.isSafeInteger(value) || value < 0) || values.at(-1) === 0) {
            throw Error(`Invalid DSP profile row: ${row}`);
        }
        if (kind === 'edge') edges.set(`${values[0]}:${values[1]}`, values[2]);
        else if (kind === 'opcode') {
            const [pc, word, count] = values;
            if (!opcodes.has(pc)) opcodes.set(pc, new Map());
            opcodes.get(pc).set(word, count);
        }
        else hits.set(values[0], values[1]);
    }
    return { hits, edges, opcodes };
}
