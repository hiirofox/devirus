import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const [input, output, cfgPath, watch] = process.argv.slice(2);
const pcs = new Set((watch || '').split(',').filter(Boolean).map(token => {
    if (!/^(?:0x)?[0-9a-f]{1,6}$/i.test(token)) throw Error(`Invalid DSP PC: ${token}`);
    return Number.parseInt(token, 16);
}));
let text = readFileSync(input, 'utf8');
const label = /^(pc(\d+): \{|snow_exact_(\d+):;|snow_graph_\d+_(\d+)(_ram)?:;)\r?$/gm;
const movem = /^(    int movemst_(\d+(?:_\d+)?) = SnowMemory(Abs|Ea)\(state, (\d+)u, 2u, 1u, \d+u\);)\r?$/gm;
const hasLabels = [...text.matchAll(label)].some(m => pcs.has(Number(m[2] ?? m[3] ?? m[4])));
const hasWriters = pcs.size && [...text.matchAll(movem)].some(m => m[3] === 'Ea' || pcs.has(Number(m[4])));
if (hasLabels || hasWriters) {
    const { instructions } = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const selected = new Map(instructions.filter(i => pcs.has(i.pc)).map(i => [i.pc, i]));
    text = '#include "trace.h"\n' + text.replace(label, (line, _, exact, retry, graph, ram) => {
        const i = selected.get(Number(exact ?? retry ?? graph));
        if (!i || i.opcode === undefined) return line;
        const words = [...new Set([i, ...(i.patches ?? [])].map(v => v.opc ?? v.opcode))];
        const path = graph ? (ram ? 'graph-ram' : 'graph') : retry ? 'exact-retry' : 'pc-entry';
        return `${line}\n    { const uint32_t actual = SnowDebugProgramWord(state, ${i.pc}u);\n` +
            `      if (actual != UINT32_MAX && ${words.map(w => `${i.opc === undefined ? "actual" : "SnowDecodeWord(actual).opc"} != ${w}u`).join(' && ')})\n` +
            `          SnowDebugMismatch(${i.pc}u, actual, ${i.opcode}u, "${path}", state); }`;
    }).replace(movem, (line, statement, id, kind, address) => {
        if (!hasWriters || (kind === 'Abs' && !pcs.has(Number(address)))) return line;
        const target = kind === 'Abs' ? `${address}u` : `movemaddr_${id}`;
        const watched = kind === 'Abs' ? '1' : [...pcs].map(pc => `debug_dest_${id} == ${pc}u`).join(' || ');
        return `    const uint32_t debug_dest_${id} = ${target};\n` +
            `    const uint32_t debug_old_${id} = (${watched}) ? SnowDebugProgramWord(state, debug_dest_${id}) : UINT32_MAX;\n` +
            `${statement}\n` +
            `    if (movemst_${id} == 0 && debug_old_${id} != UINT32_MAX) {\n` +
            `        const uint32_t value = SnowDebugProgramWord(state, debug_dest_${id});\n` +
            `        if (value != debug_old_${id}) SnowDebugProgramWrite(${id.split('_')[0]}u, debug_dest_${id}, debug_old_${id}, value);\n` +
            '    }';
    });
}
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, text);
