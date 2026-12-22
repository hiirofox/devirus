import { readFileSync } from 'node:fs';
import { analyze, decode, hex } from './translator.mjs';

const header = readFileSync(new URL('./runtime/snow_smc.h', import.meta.url), 'utf8');
const rules = [...header.matchAll(/^    SMC_RULE\((0x\w+), (0x\w+), (0x\w+)\)/gm)]
    .map(m => m.slice(1).map(Number));
if (!rules.length) throw Error('Missing DSP semantic rules');

export function semantic(word) {
    const field = rules.find(([mask, value]) => (word & mask) === value)?.[2] ?? 0;
    return { opc: word & ~field, field };
}

// Build reachability from all target operands, but emit just one native
// body per semantic key. A different instruction length needs a new CFG.
export function specialize(read, entry, vectors, targets, seeds, profile) {
    const sites = new Map([...seeds].map(([pc, words]) => [pc, new Set(words)]));
    const extraTargets = new Map();
    for (const site of profile) {
        const {pc, word, extension} = site;
        if (!Number.isInteger(pc) || pc < 0 || pc >= 0x100000 || !Number.isInteger(word) ||
            word < 0 || word > 0xffffff || !Number.isInteger(extension) || extension < 0 || extension > 0xffffff)
            throw Error('Invalid SMC observation');
        if (!sites.has(pc)) sites.set(pc, new Set());
        sites.get(pc).add(word);
        if (word === 0xaf080 || word === 0xbf080) {
            if (!extraTargets.has(pc)) extraTargets.set(pc, new Set());
            extraTargets.get(pc).add(extension);
        }
    }
    const templates = new Map();
    for (const [pc, words] of sites) {
        const base = decode(read, pc);
        const group = new Map();
        for (const word of new Set([base.opcode, ...words])) {
            const i = decode(a => a === pc ? word : read(a), pc);
            const { opc, field } = semantic(word);
            const extended = i.length === 2;
            const abs = word === 0xaf080 || word === 0xbf080;
            const branch = abs || field === 0xfff;
            if (!i.operation || i.length !== base.length ||
                (extended && !abs && !['move','control','imm-alu'].includes(i.operation)) ||
                (extended && i.mnemonic === 'LRA') ||
                (field === 0xff00 && i.operation !== 'move') ||
                (field === 0x3f00 && i.operation !== 'imm-alu') ||
                (branch && !['call','jump','conditional','conditional-call'].includes(i.operation)) ||
                !['next','call','jump','branch','conditional-call'].includes(i.flow))
                throw Error('Unsupported dynamic template ' + hex(pc) + ' word ' + hex(word));
            const successors = i.target === undefined ? [] : [i.target];
            if (i.flow !== 'jump') successors.push(pc + i.length);
            for (const target of successors) targets.push({callSite: pc, target});
            if (!group.has(opc)) group.set(opc, {...i, successors, opc, field, branch, extended, patch:true});
        }
        for (const target of extraTargets.get(pc) ?? []) targets.push({callSite:pc, target});
        templates.set(pc, [...group.values()]);
    }
    const main = analyze(read, entry, vectors, targets);
    for (const i of main.instructions) {
        if (!templates.has(i.pc)) continue;
        const [primary, ...others] = templates.get(i.pc);
        if (main.loopBoundaries[i.pc]) {
            for (const variant of [primary, ...others]) {
                if (variant.flow !== 'next') throw Error('Dynamic branch at DO boundary ' + hex(i.pc));
                variant.successors = i.successors;
            }
        }
        Object.assign(i, {opc:primary.opc, field:primary.field, branch:primary.branch,
            extended:primary.extended, patches:others});
    }
    for (const i of main.instructions) {
        if (i.repBody && templates.has(i.repBody.pc))
            throw Error('Dynamic REP body at ' + hex(i.repBody.pc));
    }
    return main;
}
