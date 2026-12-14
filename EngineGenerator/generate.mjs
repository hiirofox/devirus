import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFirmware } from './firmware.mjs';
import { analyze, decode, hex } from './translator.mjs';
import { emitC } from './c_backend.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const firmware = resolve(root, '../firmware');
const output = resolve(root, '../engine');
const runtime = join(root, 'runtime');
const loaded = loadFirmware(firmware);
const { memory, manifest } = loaded;
const baseReadProgram = loaded.readProgram;
// The firmware uploads code modules from X memory into P RAM at runtime.
// `overlays.json` maps those P word addresses to the uploaded values so the
// static analyser can compile the uploaded code as part of the same module.
const overlayWords = new Map();
{
    const overlayPath = join(firmware, 'overlays.json');
    if (existsSync(overlayPath)) {
        for (const [address, value] of Object.entries(JSON.parse(readFileSync(overlayPath, 'utf8'))))
            overlayWords.set(Number.parseInt(address, 16), Number.parseInt(value, 16) & 0xffffff);
    }
}
const readProgram = pc => overlayWords.has(pc) ? overlayWords.get(pc) : baseReadProgram(pc);
const interruptVectors = [];
if (readProgram(0x18) === 0x0d0dc2 && readProgram(0xdc2) !== undefined) {
    interruptVectors.push({ offset: 0x18, handler: 0xdc2 });
}
for (const [base, end] of [[0x1a, 0x20], [0x30, 0x40], [0x60, 0x64], [0x70, 0x80]]) {
    for (let offset = base; offset < end; offset += 2) {
        const vector = decode(readProgram, offset);
        if (vector.mnemonic === 'JSR' && vector.target !== undefined &&
            (vector.length === 2 || (vector.length === 1 && readProgram(offset + 1) === 0)) &&
            readProgram(vector.target) !== undefined) {
            interruptVectors.push({ offset, handler: vector.target });
        }
    }
}
for (const [offset, sources] of [
    [0x56, [0x56, 0x4f1bd, 0x4f1be, 0x4f1bf, 0x4f1c0]],
    [0x58, [0x58]], [0x5a, [0x5a, 0x4f1b9, 0x4f1ba]],
    [0x5c, [0x5c]], [0x5e, [0x5e, 0x4f1bb, 0x4f1bc]],
]) {
    const seen = new Set();
    for (const source of sources) {
        const vector = decode(readProgram, source);
        if (vector.mnemonic !== 'JSR' || vector.length !== 1 || seen.has(vector.opcode)) continue;
        seen.add(vector.opcode);
        interruptVectors.push({ offset, handler: vector.target, word: vector.opcode });
    }
}
// The startup probe observed this call target, also present in the firmware's
// X parameter dispatch table. Other values of R0 remain unresolved.
const observedTargets = [];
const seenTargets = new Set();
for (const [callSite, start, end, step] of [
    [0x52f71, 0x47b50, 0x48180, 2],
    [0x51db8, 0x481c0, 0x481ea, 2],
    [0x51db8, 0x48180, 0x481a0, 1],
    [0x55357, 0x51ec1, 0x51f20, 5],
    [0x50582, 0x51ec1, 0x51f20, 5],
]) {
    for (let tableWord = start; tableWord <= end; tableWord += step) {
        const target = memory.X[tableWord];
        const key = `${callSite}:${target}`;
        if (target >= 0x40000 && target < 0x60000 && readProgram(target) !== undefined && !seenTargets.has(key)) {
            seenTargets.add(key);
            observedTargets.push({ callSite, tableWord, target });
        }
    }
}
for (const [callee, jumpSite] of [[0x5203c, 0x52046], [0x52047, 0x5204f]]) {
    for (let pc = 0; pc < 0x100000 - 1; pc++) {
        if (readProgram(pc) === 0x0bf080 && readProgram(pc + 1) === callee) {
            observedTargets.push({ callSite: jumpSite, target: pc + 2 });
        }
    }
}
{
    const entryPath = join(firmware, 'overlay_entries.json');
    if (existsSync(entryPath)) {
        for (const address of JSON.parse(readFileSync(entryPath, 'utf8')))
            observedTargets.push({ callSite: 0xe29, target: address & 0xffffff });
    }
}
observedTargets.push(
    { callSite: 0x53ecf, target: 0x53ed0 },
    { callSite: 0x53ecf, target: 0x53eea },
    { callSite: 0x0da2, target: 0x5225f },
    { callSite: 0x0da2, target: 0x522a8 },
    { callSite: 0x522cc, target: 0x522ed },
    { callSite: 0x522cc, target: 0x522ef },
    { callSite: 0x522cc, target: 0x522f8 },
    { callSite: 0x522cc, target: 0x522fa },
    { callSite: 0x522cc, target: 0x522fd },
    { callSite: 0x0262, target: 0x4f1c4 },
    { callSite: 0x54a3b, target: 0x54a86 },
    { callSite: 0x54a3b, target: 0x56218 },
    { callSite: 0x54a3b, target: 0x56224 },
    { callSite: 0x54a49, target: 0x54a86 },
    { callSite: 0x54a49, target: 0x56218 },
    { callSite: 0x54a49, target: 0x56224 },
    { callSite: 0x550a6, target: 0x550b4 },
    { callSite: 0x550a6, target: 0x550c9 },
    { callSite: 0x550a6, target: 0x550d3 },
    { callSite: 0x550a6, target: 0x550dd },
    { callSite: 0x550a6, target: 0x550e7 },
    { callSite: 0x550a6, target: 0x550f1 },
);
observedTargets.push({ callSite: 0x54be8, target: 0x57d74 });
for (let desc = 0x40001; desc < 0x5fffd; desc++) {
    const f0 = memory.X[desc];
    const f1 = memory.X[desc + 1];
    const f2 = memory.X[desc + 2];
    if (f0 >= 0x40000 && f0 < 0x60000 && f0 === f2 && f1 >= 0x40000 && f1 < desc && desc - f1 <= 32 && readProgram(desc - 1) === 0x00000c) {
        const k1 = `54be2:${f1}`;
        if (!seenTargets.has(k1)) { seenTargets.add(k1); observedTargets.push({ callSite: 0x54be2, target: f1 }); }
    }
}
for (let a = 0x564d3; a <= 0x56640; a++) {
    const desc = memory.X[a];
    if ((desc & 0x400000) !== 0) {
        const fn = desc & 0x3fffff;
        if (fn >= 0x40000 && fn < 0x60000 && readProgram(fn) !== undefined) {
            const key = `54be8:${fn}`;
            if (!seenTargets.has(key)) {
                seenTargets.add(key);
                observedTargets.push({ callSite: 0x54be8, target: fn });
            }
        }
    } else if (desc >= 0x40000 && desc < 0x60000) {
        const fn1 = memory.X[desc + 1];
        if (fn1 >= 0x40000 && fn1 < 0x60000 && fn1 !== desc && fn1 !== a && readProgram(fn1) !== undefined) {
            const key = `54be2:${fn1}`;
            if (!seenTargets.has(key)) {
                seenTargets.add(key);
                observedTargets.push({ callSite: 0x54be2, target: fn1 });
            }
        }
        const fn2 = memory.X[desc + 2];
        if (fn2 >= 0x40000 && fn2 < 0x60000 && fn2 !== desc && fn2 !== a && readProgram(fn2) !== undefined) {
            for (const cs of [0x54c12, 0x54c75]) {
                const key = `${cs.toString(16)}:${fn2}`;
                if (!seenTargets.has(key)) {
                    seenTargets.add(key);
                    observedTargets.push({ callSite: cs, target: fn2 });
                }
            }
        }
    }
}
const mutableJumps = new Map([[0x293, [0x4f1c1, 0x4f1c2].map(pc => decode(readProgram, pc))
    .filter(i => i.mnemonic === 'JMP' && i.operation === 'jump' && i.length === 1)
    .map(({ opcode, target }) => ({ opcode, target }))]]);
const patchWords = new Map([
    [0x478, [0]], [0x481, [0]], [0x488, [readProgram(0x661), readProgram(0x663)]],
    [0x498, [0]], [0x4a3, [readProgram(0x4f923)]], [0x4a9, [readProgram(0x4f926)]],
    [0x4aa, [readProgram(0x4f927)]], [0x4f7, [0]],
]);
const patches = new Map();
for (const [pc, words] of patchWords) {
    const variants = words.map(word => {
        const i = decode(addr => addr === pc ? word : readProgram(addr), pc);
        if (!i.operation || i.length !== 1) throw Error(`Invalid patch at ${hex(pc)}`);
        const successors = i.flow === 'jump' ? [i.target] : i.flow === 'call' ? [i.target, pc + 1] : [pc + 1];
        for (const target of successors) observedTargets.push({ callSite: pc, target });
        return { ...i, successors, patch: true };
    });
    patches.set(pc, variants);
}
const main = analyze(readProgram, manifest.entry, interruptVectors, observedTargets, mutableJumps);
for (const i of main.instructions) if (patches.has(i.pc)) {
    i.patches = patches.get(i.pc);
    if (main.loopBoundaries[i.pc]) for (const variant of i.patches) variant.successors = i.successors;
}
const code = emitC(main, 'SnowAotRun');
mkdirSync(output, { recursive: true });
for (const file of readdirSync(runtime)) {
    if (/\.(c|cpp|h)$/.test(file)) copyFileSync(join(runtime, file), join(output, file));
}
writeFileSync(join(output, 'snow.c'), code);
console.log(output);
