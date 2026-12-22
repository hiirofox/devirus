import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFirmware } from './firmware.mjs';
import { analyze, decode, formBlocks, hex } from './translator.mjs';
import { emitC } from './c_backend.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const firmware = resolve(root, '../firmware');
const args = process.argv.slice(2);
const mode = args[0] ?? 'reference';
if (!['reference', 'release', 'unchecked'].includes(mode) || args.length > 2) {
    throw Error('Usage: node EngineGenerator/generate.mjs [reference|release|unchecked] [output]');
}
const output = args[1] ? resolve(args[1]) : resolve(root, 'work', mode);
const runtime = join(root, 'runtime');
const loaded = loadFirmware(firmware);
const { memory, manifest, stream } = loaded;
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
const observedTargets = Array.from(memory.X.slice(0x4833b, 0x4833e), target => ({ callSite: 0x4833b, target }));
for (const target of memory.X.slice(0x46993, 0x4699b)) observedTargets.push({callSite: 0x46993, target});
for (const target of [0x6a0, 0x6aa, 0x6bc, 0x6bf, 0xa6b, 0xa7f, 0xa91, 0xac5, 0xb2b, 0xb62, 0xca6, 0x1253, 0x1269, 0x1289, 0x12cf, 0x13a7, 0x13b7, 0x13cc, 0x13e5, 0x13f0, 0x13fb, 0x141d, 0x1468, 0x149d, 0x1655, 0x1707, 0x17a6, 0x17c6, 0x17e1, 0x1865, 0x18a7, 0x194d, 0x1969, 0x197a, 0x1a34, 0x1a77, 0x1aee, 0x4f576, 0x4f595, 0x4faa8, 0x4faad, 0x501fe, 0x5021a, 0x50235, 0x50294, 0x502ca, 0x502e3, 0x50302, 0x50325, 0x50336, 0x5036a, 0x50373, 0x5037c, 0x50385, 0x5094f, 0x50955, 0x50965, 0x509bb, 0x515c8, 0x515e3, 0x515fe, 0x51605, 0x5161f, 0x51b44, 0x51b52, 0x51e3d, 0x54c86, 0x54cc0, 0x54cd9, 0x54d09, 0x56748, 0x5679a, 0x567c4, 0x5680f, 0x56852, 0x5689d, 0x56923, 0x56b7f, 0x56c02, 0x56c14, 0x56c66, 0x56cf5, 0x56d29, 0x56d43, 0x56d5d, 0x56d77, 0x56d9e, 0x56dd0, 0x57456, 0x5756f, 0x576d8, 0x57c3d, 0x58eac, 0x58fa0, 0x58fd9, 0x59008, 0x59044, 0x593b5, 0x593d5, 0x59478, 0x59482, 0x595a1, 0x595d7, 0x596d5, 0x5aa5d, 0x5ac2a, 0x5ad2d, 0x5ad47, 0x5ad61, 0x5aeb0, 0x5aedd, 0x5aeeb, 0x5af46, 0x5b70e, 0x5b73b, 0x5b7e6, 0x5b8be, 0x5b925, 0x5b98c, 0x5b9dd, 0x5ba20, 0x5bac9, 0x5bb7c, 0x5bdbc, 0x5c183, 0x5c43d, 0x5c463, 0x5c492, 0x5c4fe, 0x5c608, 0x5cb18, 0x5cb1d, 0x5ce55, 0x5dda4, 0x5de4c, 0x5df2f]) observedTargets.push({callSite: 0, target});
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
// JSR (R5) at $54be8 uses X:(R2+N2). Each selector table starts with
// its maximum index. Bit 22 tags alternatives in the second table.
for (const base of [0x56aea, 0x56b05]) {
    if (memory.X[base - 1] !== 25) continue;
    for (let index = 0; index <= 25; ++index) {
        const tableWord = base + index;
        const target = memory.X[tableWord] & ~0x400000;
        const key = `54be8:${target}`;
        if (target >= 0x40000 && target < 0x60000 && !seenTargets.has(key)) {
            seenTargets.add(key);
            observedTargets.push({callSite: 0x54be8, tableWord, target});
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
// Polyphonic key pressure handler.
observedTargets.push({callSite: 0x522cc, tableWord: 0x482cc, target: memory.X[0x482cc]});

// Uploaded voice modules end in JMP (R5). The following $000200
// separates modules and is not the first instruction of the next one.
for (const [pc, word] of overlayWords) {
    if (pc >= 0x1900 && pc < 0x1c00 && word === 0x0ae580 &&
        overlayWords.get(pc + 1) === 0x000200 && overlayWords.has(pc + 2))
        observedTargets.push({callSite: pc, target: pc + 2});
}

// Two JMP (R4) dispatchers select adjacent routines, each ending in
// JMP (R5). Their targets are computed, not stored as absolute pointers.
for (const [callSite, end] of [[0x59477, 0x594ab], [0x595a0, 0x59614]]) {
    if (readProgram(callSite) !== 0x0ae480 || readProgram(end) !== 0x0ae580) continue;
    for (let pc = callSite; pc < end; ++pc) {
        if (pc === callSite || readProgram(pc) === 0x0ae580)
            observedTargets.push({callSite, target: pc + 1});
    }
}

const observedIndirectJump = decode(readProgram, 0x1690);
if (observedIndirectJump.mnemonic === 'JMP' &&
    observedIndirectJump.flow === 'indirect-jump' &&
    observedIndirectJump.operation === 'indirect' &&
    readProgram(0x1692) !== undefined) {
    observedTargets.push({ callSite: 0x1690, target: 0x1692 });
}

// The ATM program list mixes descriptors with arguments and tagged words.
// Only follow descriptors with the callback layout checked below.
const atmDescriptors = new Set(memory.X.slice(0x5f027, 0x5f04f));
for (let desc = 0x40001; desc < 0x5fffd; desc++) {
    const f0 = memory.X[desc];
    const f1 = memory.X[desc + 1];
    const f2 = memory.X[desc + 2];
    // Voice modules can store a small argument instead of a second
    // callback in f2 (e.g. preset 5545). Match the inline code header.
    if (f0 === desc + 6 && f1 >= desc - 32 && f1 < desc &&
        memory.X[desc + 4] === 0 && readProgram(desc + 5) === 0x000200 &&
        (readProgram(f0) === 0x60db00 || readProgram(f0) === 0x64db00) &&
        !atmDescriptors.has(desc))
        observedTargets.push({callSite: 0x0e89, tableWord: desc, target: f0});
    if (f0 >= 0x40000 && f0 < 0x60000 && f0 === f2 && f1 >= 0x40000 && f1 < desc && desc - f1 <= 32 && readProgram(desc - 1) === 0x00000c) {
        if (f0 === desc + 6 && desc >= 0x58e00 && desc < 0x59700) observedTargets.push({callSite: 0x54c12, target: f0});
        if (f0 === desc + 6 && atmDescriptors.has(desc))
            observedTargets.push({callSite: 0x0e89, tableWord: desc, target: f0});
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
// MOVEM pairs at $687..$6e5 copy opcodes from the table at $6fe..$706.
// Both voice paths receive the same selection, including JSR $6ef.
const voiceWords = [0x6fe, 0x6ff, 0x700, 0x701, 0x702].map(readProgram);
const patchWords = new Map([
    // Voice setup rewrites these single-word instructions on preset changes.
    [0x471, [0x0e5532]], [0x472, [0x0c04bc]], [0x48c, [0x0ed4e4]],
    [0x492, voiceWords], [0x4e4, voiceWords],
    [0x4cc, [readProgram(0x703), readProgram(0x704)]],
    [0x4d9, [readProgram(0x705), readProgram(0x706)]],
    // MOVEM installs NOPs and selects the parallel operation at $4d8.
    [0x4c3, [0]], [0x4cf, [0]], [0x4da, [0]], [0x4ec, [0]], [0x508, [0]],
    [0x4d8, [readProgram(0x664), readProgram(0x665), readProgram(0x666)]],
    [0x174b, [0x051415]], // uploaded Bcc variant, same target, condition GE
    [0x4a0, [0x0c052b]],
    [0x4a1, [0x0c053f]], [0x507, [0]],
    [0x4f829, [0]], [0x4f839, [0x4dd058]], [0x4f861, [0]], [0x4f875, [0x14e178]], 
    [0x500ad, [0x565a00,0x5e5a00]], [0x500b1, [0,0x5e5a00]], [0x500b5, [0x565a00,0x5e5a00]], [0x500ba, [0x565a00,0x5e5a00]], [0x4fa28, [0]], [0x4fa4d, [0]], [0x478, [0]], [0x481, [0]], [0x488, [readProgram(0x661), readProgram(0x663)]],
    [0x498, [0]], [0x4a3, [readProgram(0x4f923)]], [0x4a9, [readProgram(0x4f926)]],
    [0x4aa, [readProgram(0x4f927)]], [0x4f7, [0]],
]);
const patches = new Map();
for (const [pc, words] of patchWords) {
    const variants = [...new Set(words)].filter(word => word !== readProgram(pc)).map(word => {
        const i = decode(addr => addr === pc ? word : readProgram(addr), pc);
        if (!i.operation || i.length !== 1) throw Error(`Invalid patch at ${hex(pc)}`);
        const successors = i.flow === 'jump' ? [i.target] : i.flow === 'next' ? [pc + 1] : [i.target, pc + 1];
        for (const target of successors) observedTargets.push({ callSite: pc, target });
        return { ...i, successors, patch: true };
    });
    if (variants.length) patches.set(pc, variants);
}
const main = analyze(readProgram, manifest.entry, interruptVectors, observedTargets, mutableJumps);
for (const i of main.instructions) if (patches.has(i.pc)) {
    i.patches = patches.get(i.pc);
    if (main.loopBoundaries[i.pc]) for (const variant of i.patches) variant.successors = i.successors;
}
if (main.conflicts.length) throw Error(main.conflicts.map(hex).join(','));
for (const [pc, start] of [[0x50aab,0x46d7a],[0x50ae0,0x46d7b]]) {
    const jump = main.instructions.find(i => i.pc === pc);
    jump.jumpTable = Array.from({length:6}, (_,n) => memory.X[start + 4*n]);
}
main.blocks = formBlocks(main.entry, main.instructions, main.interruptVectors, main.observedTargets,
    new Map(Object.entries(main.loopBoundaries).map(([pc, targets]) => [Number(pc), targets])));
const code = emitC(main, 'SnowAotRun', { verify: mode === 'reference' });
mkdirSync(output, { recursive: true });
for (const file of readdirSync(runtime)) {
    if (/\.(c|cpp|h)$/.test(file)) copyFileSync(join(runtime, file), join(output, file));
}
writeFileSync(join(output, 'snow.c'), code);
console.log(output);

for (const file of ['CMakeLists.txt', 'devirusConfig.cmake']) {
    copyFileSync(join(root, 'cmake', file), join(output, file));
}
const firmwareSource = ['#include <stddef.h>', '#include <stdint.h>', '',
    'const uint32_t snow_firmware_words[] = {'];
for (let offset = 0; offset < stream.length; offset += 8) {
    const row = Array.from(stream.subarray(offset, offset + 8), word => `0x${word.toString(16).padStart(6, '0')}u`);
    firmwareSource.push(`    ${row.join(', ')},`);
}
firmwareSource.push('};',
    'const size_t snow_firmware_word_count = sizeof(snow_firmware_words) / sizeof(snow_firmware_words[0]);', '');
writeFileSync(join(output, 'snow_firmware.c'), firmwareSource.join('\n'));
writeFileSync(join(output, 'cfg.json'), JSON.stringify(main, null, 2));
writeFileSync(join(output, 'sources.cmake'), 'set(snow_sources snow.c snow_firmware.c)\n');
