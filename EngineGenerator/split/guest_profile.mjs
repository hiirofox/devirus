import { readFileSync } from 'node:fs';

export function readGuestProfile(path) {
    const hits = new Map();
    const edges = new Map();
    for (const row of readFileSync(path, 'utf8').trim().split(/\r?\n/)) {
        const branch = row.startsWith('edge ');
        const values = (branch ? row.slice(5) : row).split(/\s+/).map(Number);
        if (values.length !== (branch ? 3 : 2) ||
            values.some(value => !Number.isSafeInteger(value) || value < 0) || values.at(-1) === 0) {
            throw Error(`Invalid DSP profile row: ${row}`);
        }
        if (branch) edges.set(`${values[0]}:${values[1]}`, values[2]);
        else hits.set(values[0], values[1]);
    }
    return { hits, edges };
}
