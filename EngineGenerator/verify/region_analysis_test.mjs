import assert from 'node:assert/strict';
import { controlLayout } from '../split/control_layout.mjs';
import { ccrEffects, planConstantRam } from '../split/dsp_effects.mjs';

const r0 = 'registers[16]';
const move = { operation: 'move', registerCode: 16, immediate: 0x23456 };
const read = { operation: 'memory-ea', ea: 32 };
const access = { id: 'test', ea: 32, spaces: [1] };
const assignment = { dirty: [r0], eaWrites: [], accesses: [] };
const load = { dirty: [], eaWrites: [], accesses: [access] };
const fallback = () => 'exact';
const plan = (decoded, lowered) => planConstantRam(decoded.map(i => ({ decoded: i })), lowered);
const successful = plan([move, read], [assignment, load]);
assert.equal(successful.count, 1);
assert.match(successful.preflight(load, 'retry;', fallback), /memory\[2\]\.words\[13398u\]/);
assert.match(successful.preflight(load, 'retry;', fallback), /COMPATIBILITY.*retry;/);
assert.equal(plan([read], [load]).count, 0);
assert.equal(plan([{ ...move, opc: 42 }, read], [assignment, load]).count, 0);
assert.equal(plan([{ ...move, immediate: 0xffffc0 }, read], [assignment, load]).count, 0);
assert.equal(plan([move, { operation: 'unknown' }, read], [assignment, assignment, load]).count, 0);
assert.equal(plan([move, { ...read, ea: 24 }], [assignment, load]).count, 0);
assert.deepEqual(ccrEffects(move), { preservesNzue: true });
assert.equal(ccrEffects({ ...move, clearAccumulator: 0 }), undefined);
assert.equal(ccrEffects({ operation: 'mac', patches: [] }), undefined);

const instructions = new Map([
    [2, { pc: 2, flow: 'indirect-jump', successors: [] }],
    [3, { pc: 3, flow: 'next', length: 1, successors: [4] }],
    [4, { pc: 4, flow: 'stop', successors: [] }],
    [0x10002, { pc: 0x10002, flow: 'jump', successors: [3] }],
]);
const labels = new Set(instructions.keys());
const empty = controlLayout(labels, instructions, undefined, undefined, 9, 2);
assert.equal(empty.owner.size, labels.size);
assert.equal(empty.targets.size, 0);
assert.equal(empty.stats.regions.length, 2);
assert.ok(empty.stats.regions.every(region => region.pcs > 0 && region.weight <= empty.stats.weightLimit));
const partial = controlLayout(labels, instructions, {
    completeEdges: true,
    hits: new Map([[2, 30000]]),
    transfers: new Map([['2:65538:0', 30000], ['4294967295:3:3', 30000]]),
}, undefined, 9, 2);
assert.equal(partial.owner.get(2), partial.owner.get(0x10002));
assert.deepEqual(partial.targets.get(2), [0x10002]);
assert.equal(partial.stats.crossWeight, 0);
assert.equal(partial.stats.observedWeight, 30000);
assert.equal(partial.owner.size, labels.size);
assert.equal(partial.stats.regions.length, 2);

const paired = new Map();
const pairedHits = new Map();
const pairedEdges = new Map();
for (let pc = 0; pc < 80; ++pc) {
    const target = (pc + 40) % 80;
    paired.set(pc, { pc, flow: 'jump', successors: [target] });
    pairedHits.set(pc, 100_000);
    pairedEdges.set(`${pc}:${target}`, 100_000);
}
const grouped = controlLayout(new Set(paired.keys()), paired, {
    completeEdges: true, hits: pairedHits, edges: pairedEdges,
}, undefined, 9, 20);
assert.equal(grouped.stats.regions.length, 20);
assert.equal(grouped.stats.crossWeight, 0);
assert.ok(grouped.stats.regions.every(({ weight, pcs }) => weight <= grouped.stats.weightLimit && pcs > 0));

const chain = new Map();
const chainHits = new Map();
const chainEdges = new Map();
for (let pc = 0; pc < 60; ++pc) {
    const next = pc < 9 ? [pc + 1] : [];
    chain.set(pc, { pc, length: 1, flow: next.length ? 'next' : 'stop', successors: next });
    if (pc < 10) chainHits.set(pc, 1_000_000);
    if (next.length) chainEdges.set(`${pc}:${next[0]}`, 1_000_000);
}
const hotChain = controlLayout(new Set(chain.keys()), chain, {
    completeEdges: true, hits: chainHits, edges: chainEdges,
}, undefined, 9, 4);
assert.equal(hotChain.stats.regions.length, 4);
assert.equal(hotChain.owner.size, chain.size);
assert.equal(hotChain.stats.regions[0].hits, 10_000_000);
assert.equal(hotChain.stats.regions.filter(region => region.hits === 0).length, 3);
assert.equal(hotChain.stats.crossWeight, 0);
console.log('Region analysis and guarded hints OK');
