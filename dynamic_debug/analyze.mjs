import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const debug = fileURLToPath(new URL('.', import.meta.url));
const reports = join(debug, 'err_report');
const destination = join(debug, 'err_report_analyze');
const engine = resolve(process.env.SNOW_ENGINE || (existsSync(join(debug, 'build/gen/cfg.json')) ? join(debug, 'build/gen') : join(debug, '../engine')));
const options = new Map();
let report;
let parentPath;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    if (arg === '--next' && !parentPath && args[i + 1] && !args[i + 1].startsWith('-')) parentPath = resolve(args[++i]);
    else if (/^--(?:address|bad|clang)=.+$/.test(arg)) {
        const at = arg.indexOf('=');
        options.set(arg.slice(2, at), arg.slice(at + 1));
    } else if (!arg.startsWith('-') && !report) report = resolve(arg);
    else throw Error('Usage: node dynamic_debug/analyze.mjs [session.log|events.txt | --next report.json] [--address=53e9c] [--bad=000005] [--clang=clang-cl]');
}
const parent = parentPath ? JSON.parse(readFileSync(parentPath, 'utf8')) : null;
if (parent) {
    if (report || options.has('address') || options.has('bad')) throw Error('--next uses the recording, address and value from its parent report.');
    if (parent.schema !== 1 || parent.sameFailure !== true || !['dma-config', 'operand', 'register'].includes(parent.next?.kind) ||
        typeof parent.events !== 'string' || !parent.events.endsWith('.events.txt')) throw Error('Parent report has no supported, verified next step.');
    report = parent.events;
}
const investigation = parent?.next ?? { kind: 'memory' };
const hexArg = (name, fallback) => {
    const value = options.get(name) ?? fallback;
    if (!/^(?:0x)?[0-9a-f]{1,6}$/i.test(value)) throw Error(`Invalid --${name}: ${value}`);
    return Number.parseInt(value, 16);
};
const addr = hexArg('address', parent?.address ?? '53e9c');
if (addr < 0x20000 || addr >= 0x100000) throw Error('This analyzer watches a physical external P/X/Y word (020000–0fffff).');
if (!report) {
    report = readdirSync(reports).filter(f => f.endsWith('.session.log')).map(f => join(reports, f))
        .filter(f => /\[dsp-stop\]/.test(readFileSync(f, 'utf8')) && existsSync(f.replace(/\.session\.log$/, '.events.txt')))
        .sort((a, b) => statSync(a.replace(/\.session\.log$/, '.events.txt')).size - statSync(b.replace(/\.session\.log$/, '.events.txt')).size || a.localeCompare(b))[0];
    if (!report) throw Error('No matching DSP failure report and event recording found.');
}
const stem = report.replace(/\.(?:session\.log|events\.txt)$/, '');
const events = stem + '.events.txt';
const original = readFileSync(stem + '.session.log', 'utf8');
if (!existsSync(events)) throw Error(`Missing event recording: ${events}`);
const originalStop = original.match(/^\[dsp-stop\].*$/m)?.[0];
if (!originalStop) throw Error('The session log has no DSP failure.');
const bad = hexArg('bad', parent?.bad ?? originalStop.match(/\bpc=([0-9a-f]{6})\b/i)[1]);
const hex = value => value.toString(16).padStart(6, '0');
if (investigation.kind !== 'memory' && (!Number.isInteger(investigation.channel) || investigation.channel < 0 ||
    investigation.channel > 5 || !Number.isSafeInteger(investigation.clock) || investigation.clock < 0)) throw Error('Invalid DMA plan in parent report.');
if (['operand', 'register'].includes(investigation.kind) && (!Number.isInteger(investigation.pc) || investigation.pc < 0 ||
    investigation.pc > 0xffffff || !Number.isSafeInteger(investigation.writerClock) || investigation.writerClock < 0 ||
    investigation.writerClock > investigation.clock || !/^(?:DSR|DDR|DCO|DCR)$/.test(investigation.field ?? ''))) throw Error('Invalid operand plan in parent report.');
if (investigation.kind === 'register' && (!Number.isInteger(investigation.reg) || investigation.reg < 16 || investigation.reg > 23))
    throw Error('Register probe currently supports only R0–R7.');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const eventSha256 = sha(events), cfgSha256 = sha(join(engine, 'cfg.json')), bootSha256 = sha(join(engine, 'boot.c'));
if (parent && (parent.eventSha256 !== eventSha256 || parent.cfgSha256 !== cfgSha256 || parent.bootSha256 !== bootSha256 ||
    parent.originalStop !== originalStop.trim())) throw Error('Recording or engine changed since the parent analysis; start a new chain.');
const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
mkdirSync(destination, { recursive: true });
const output = join(destination, `${basename(stem)}.analyze-${stamp}-${process.pid}`);
const replayLog = output + '.replay.log', buildLog = output + '.build.log';
const work = mkdtempSync(join(tmpdir(), 'devirus-analyze-'));
const snapshot = join(work, 'engine');
const build = join(work, 'build');
const installedClang = 'D:/Program Files/LLVM/bin/clang-cl.exe';
const clang = options.get('clang') ?? (existsSync(installedClang) ? installedClang : 'clang-cl');

const header = `#ifndef SNOW_ANALYSIS_WATCH_H
#define SNOW_ANALYSIS_WATCH_H
#include <stdint.h>
#include <stdio.h>
#include "snow_aot.h"
extern uint32_t *snow_analysis_watch;
void SnowAnalysisValue(uint32_t old, uint32_t value, const char *source, int line);
void SnowAnalysisOperand(SnowAotState *s, uint32_t pc);
void SnowAnalysisReg(SnowAotState *s, uint32_t pc, uint32_t src, uint32_t dst);
void SnowAnalysisAccLoad(SnowAotState *s, uint32_t pc, uint32_t rn, uint32_t space, uint32_t acc);
static inline void SnowAnalysisStore(uint32_t *cell, uint32_t value, const char *source, int line) {
    if (cell == snow_analysis_watch && *cell != value) SnowAnalysisValue(*cell, value, source, line);
    *cell = value;
}
#define SNOW_ANALYSIS_STORE(cell, value) SnowAnalysisStore((cell), (value), __FILE__, __LINE__)
#endif
`;
const implementation = `#include "analysis_watch.h"
#include <stdio.h>
#include <inttypes.h>
uint32_t *snow_analysis_watch;
static uint64_t analysis_slice;
static uint32_t analysis_pc, analysis_last;
static uint64_t analysis_clock, analysis_changes;
static const char *analysis_phase;
void SnowAnalysisValue(uint32_t old, uint32_t value, const char *source, int line) {
    ++analysis_changes;
    fprintf(stderr, "[watch-change] id=%" PRIu64 " slice=%" PRIu64 " start_pc=%06x clock=%" PRIu64
        " phase=%s old=%06x new=%06x source=%s:%d\\n",
        analysis_changes, analysis_slice, analysis_pc, analysis_clock,
        analysis_phase, old & 0xffffffu, value & 0xffffffu, source, line);
    analysis_last = value;
}
static void analysis_at(SnowAotState *state, uint64_t clock, const char *phase) {
    uint32_t *cell = state->memory[2].words && state->memory[2].count > ${addr - 0x20000}u
        ? state->memory[2].words + ${addr - 0x20000}u : NULL;
    if (cell != snow_analysis_watch) {
        snow_analysis_watch = cell;
        if (cell) {
            analysis_last = *cell;
            fprintf(stderr, "[watch-initial] physical=%06x value=%06x pc=%06x\\n", ${addr}u, *cell & 0xffffffu, state->pc);
        }
    }
    if (cell && analysis_last != *cell) SnowAnalysisValue(analysis_last, *cell, "boundary-only", 0);
    analysis_pc = state->pc;
    analysis_clock = clock;
    analysis_phase = phase;
}
`;
function insertOnce(text, anchor, replacement) {
    if (!text.includes(anchor) || text.indexOf(anchor) !== text.lastIndexOf(anchor)) throw Error(`Unknown boot layout: ${anchor}`);
    return text.replace(anchor, replacement);
}
function run(command, args, log, append = false) {
    console.log(`${command} ${args.join(' ')}`);
    const fd = openSync(log, append ? 'a' : 'w');
    try {
        const proc = spawnSync(command, args, { stdio: ['ignore', fd, fd], timeout: 10 * 60 * 1000 });
        if (proc.error) throw proc.error;
        if (proc.status === null) throw Error(`${command} terminated: ${proc.signal}`);
        return proc.status;
    } finally { closeSync(fd); }
}
const result = { schema: 1, kind: investigation.kind, parent: parentPath ?? null, round: (parent?.round ?? 0) + 1,
    events, eventSha256, cfgSha256, bootSha256, address: hex(addr), bad: hex(bad), originalStop: originalStop.trim(),
    sameFailure: false, next: null, outcome: 'inconclusive' };
let reportText = `# DSP replay analysis — round ${result.round} (${result.kind})\n\n- Input: \`${events}\`\n- Physical external P/X/Y word: \`$${addr.toString(16)}\`\n- Suspect value: \`$${bad.toString(16).padStart(6, '0')}\`\n- Original: \`${originalStop.trim()}\`\n`;
try {
    mkdirSync(snapshot);
    const manifest = readFileSync(join(engine, 'sources.cmake'), 'utf8');
    const files = [...new Set([...manifest.matchAll(/\b[\w]+\.c\b/g)].map(m => m[0]).concat(
        readdirSync(engine).filter(f => /\.h$/.test(f)), ['sources.cmake', 'cfg.json', 'boot.c', 'dsp_runtime.c', 'esai.c', 'params.c', 'virus_abi.c']))];
    const cfg = JSON.parse(readFileSync(join(engine, 'cfg.json'), 'utf8'));
    const hasOperand = ['operand', 'register'].includes(investigation.kind);
    const operand = hasOperand ? cfg.instructions.find(i => i.pc === investigation.pc) : null;
    if (hasOperand && !operand) throw Error('Operand writer is not in this engine CFG.');
    const nearOperand = pc => pc < investigation.pc && pc >= investigation.pc - 0x80;
    let stores = 0, operandSites = 0, registerSites = 0;
    const edits = [];
    for (const file of files) {
        const from = join(engine, file), to = join(snapshot, file);
        if (!file.endsWith('.c') || file === 'snow_firmware.c') { copyFileSync(from, to); continue; }
        let text = readFileSync(from, 'utf8');
        // The analysis build replaces the runtime's lightweight last-writer
        // hook with full physical-address history, including inlined copies.
        text = text.replace(/\bSTORE\((?:state->pc|UINT32_MAX), \w+, \w+, (cell|dp), (.+?)\);/g, '*$1 = $2;');
        let count = 0;
        text = text.replace(/(\bint SnowMemoryAbs\([^\r\n]*\) \{[\s\S]*?)(^        \*cell = value;)/gm,
            (_, body, store) => `${body}        if (cell == snow_analysis_watch && *cell != value)\n` +
                '            fprintf(stderr, "[watch-memory] state_pc=%06x space=%u address=%06x reg=%u value=%06x\\n",\n' +
                `                state->pc, space, address, reg, value & 0xffffffu);\n${store}`);
        text = text.replace(/^        \*dp = \*sp & WORD_MASK;$/gm, store =>
            '        if (dp == snow_analysis_watch && *dp != (*sp & WORD_MASK))\n' +
            '            fprintf(stderr, "[watch-dma-word] from_space=%u from=%06x to_space=%u to=%06x index=%u value=%06x\\n",\n' +
            `                src_space, s, dst_space, d, i, *sp & WORD_MASK);\n${store}`);
        // Generated code and runtime use physical uint32_t cells for direct, EA, parallel and DMA stores.
        // Match only assignments, not declarations. Do not evaluate either operand twice.
        text = text.replace(/^(\s*(?:(?:if|else if) \([^\n]+?\) )?)\*((?:[xy]?cell\w*|dp|dst|x|y))\s*=(?!=) ([^;\r\n]+);/gm,
            (_, prefix, ptr, value) => { ++count; return `${prefix}SNOW_ANALYSIS_STORE(${ptr}, ${value});`; });
        text = text.replace(/(\belse for \(uint32_t i = 0; i < count; \+\+i\) )cell\[step \* \(int32_t\)i\] = ([^;\r\n]+);/g,
            (_, prefix, value) => { ++count; return `${prefix}SNOW_ANALYSIS_STORE(&cell[step * (int32_t)i], ${value});`; });
        if (operand) {
            const label = new RegExp(`^(pc${operand.pc}: \\{|snow_exact_${operand.pc}:;|snow_graph_\\d+_${operand.pc}(?:_ram)?:;)\\r?$`, 'gm');
            text = text.replace(label, line => {
                ++count; ++operandSites;
                return `${line}\n    SnowAnalysisOperand(state, ${operand.pc}u);`;
            });
        }
        if (investigation.kind === 'register') {
            text = text.replace(/^(    int r2r_(\d+)(?:_\d+)? = Snow(?:MoveRegToReg|WriteMoveDest)\((state|&snow_regs), (\d+)u, (\d+)u(?:, mvval_\d+(?:_\d+)?)?\);)$/gm,
                (statement, _, pc, p, src, dst) => {
                    if (+dst !== investigation.reg || !nearOperand(+pc)) return statement;
                    ++count; ++registerSites;
                    const symbol = statement.match(/\br2r_\d+(?:_\d+)?\b/)[0];
                    return `${statement}\n    if (${symbol} == 0) SnowAnalysisReg(${p}, ${pc}u, ${src}u, ${dst}u);`;
                });
            text = text.replace(/^(    int eastatus_(\d+)(?:_\d+)? = SnowMemoryEa(?:Linear)?\((state|&snow_regs), (\d+)u, [01]u, [01]u, \d+u\);)$/gm,
                (statement, _, pc, p, ea) => {
                    const mode = +ea >> 3, rn = +ea & 7;
                    if (rn + 16 !== investigation.reg || ![0, 1, 2, 3, 7].includes(mode) || !nearOperand(+pc)) return statement;
                    ++count; ++registerSites;
                    const symbol = statement.match(/\beastatus_\d+(?:_\d+)?\b/)[0];
                    return `${statement}\n    if (${symbol} == 0) SnowAnalysisReg(${p}, ${pc}u, 254u, ${investigation.reg}u);`;
                });
            text = text.replace(/^(    int eastatus_(\d+)(?:_\d+)? = SnowMemoryEa(?:Linear)?\((state|&snow_regs), (\d+)u, ([01])u, 0u, (14|15)u\);)$/gm,
                (statement, _, pc, p, ea, space, acc) => {
                    if ((+ea >> 3) !== 4 || !nearOperand(+pc)) return statement; // (Rn), unchanged across this load
                    ++count;
                    const symbol = statement.match(/\beastatus_\d+(?:_\d+)?\b/)[0];
                    return `${statement}\n    if (${symbol} == 0) SnowAnalysisAccLoad(${p}, ${pc}u, ${+ea & 7}u, ${space}u, ${+acc - 14}u);`;
                });
            text = text.replace(/^(    (state|snow_regs)->registers\[(\d+)\] = \*cell_(\d+) & 0xffffffu;)$/gm,
                (statement, _, p, dst, pc) => {
                    if (+dst !== investigation.reg || !nearOperand(+pc)) return statement;
                    ++count; ++registerSites;
                    return `${statement}\n    SnowAnalysisReg(${p}, ${pc}u, 255u, ${dst}u);`;
                });
        }
        if (file === 'boot.c') {
            text = insertOnce(text, 'int SnowBootRun(SnowAotState *state, SnowBootBus *bus, uint32_t budget) {',
                'int SnowBootRun(SnowAotState *state, SnowBootBus *bus, uint32_t budget) {\n    analysis_at(state, bus->clock, "boot");');
            text = insertOnce(text, '        int result = SnowAotRun(state, slice);',
                '        ++analysis_slice;\n        analysis_at(state, bus->clock, "aot");\n        int result = SnowAotRun(state, slice);\n        analysis_at(state, bus->clock, "after-aot");');
            text = insertOnce(text, '            if (!SnowDmaCopy(state, src_space, bus->dma_dsr[ch], dst_space, bus->dma_ddr[ch], count, mode)) {',
                `            analysis_at(state, bus->clock, "dma");\n` +
                `            if (bus->dma_ddr[ch] <= ${addr}u && (mode == 2u ? bus->dma_ddr[ch] == ${addr}u : ${addr}u - bus->dma_ddr[ch] < count)) {\n` +
                '                fprintf(stderr, "[watch-dma] channel=%u mode=%u src_space=%u src=%06x dst_space=%u dst=%06x count=%u clock=%" PRIu64 "\\n",\n' +
                '                    ch, mode, src_space, bus->dma_dsr[ch], dst_space, bus->dma_ddr[ch], count, bus->clock);\n' +
                '            }\n            if (!SnowDmaCopy(state, src_space, bus->dma_dsr[ch], dst_space, bus->dma_ddr[ch], count, mode)) {');
            if (investigation.kind !== 'memory') {
                text = insertOnce(text, 'static int configure_register(SnowBootBus *bus, uint32_t address, uint32_t value) {',
                    'static int configure_register(SnowAotState *state, SnowBootBus *bus, uint32_t address, uint32_t value) {\n' +
                    `    if (address >= 0xffffd8u && address <= 0xffffefu && (0xffffefu - address) / 4u == ${investigation.channel}u && bus->clock <= UINT64_C(${investigation.clock})) {\n` +
                    '        static const char *const fields[] = {"DSR", "DDR", "DCO", "DCR"};\n' +
                    '        unsigned index = (0xffffefu - address) & 3u;\n' +
                    '        fprintf(stderr, "[dma-config] clock=%" PRIu64 " slice=%" PRIu64 " pc=%06x field=%s address=%06x value=%06x start=%u\\n",\n' +
                    '            bus->clock, analysis_slice, state->pc, fields[index], address, value & 0xffffffu, index == 3 && (value & 0x800000u) != 0);\n' +
                    '    }');
                text = text.replaceAll('configure_register(bus,', 'configure_register(state, bus,')
                    .replaceAll('configure_register((SnowBootBus *)state->peripheral_context,', 'configure_register(state, (SnowBootBus *)state->peripheral_context,');
            }
            text = implementation + (operand ? `void SnowAnalysisOperand(SnowAotState *s, uint32_t pc) {\n` +
                `    if (analysis_clock < UINT64_C(${Math.max(0, investigation.writerClock - 8192)}) || analysis_clock > UINT64_C(${investigation.writerClock})) return;\n` +
                '    fprintf(stderr, "[operand] clock=%" PRIu64 " pc=%06x sr=%06x A=%014" PRIx64 " B=%014" PRIx64,\n' +
                '        analysis_clock, pc, s->sr, s->accumulators[0], s->accumulators[1]);\n' +
                '    for (unsigned i = 4; i < 32; ++i) fprintf(stderr, " r%u=%06x", i, s->registers[i]);\n' +
                '    fputc(\'\\n\', stderr);\n}\n' +
                'void SnowAnalysisReg(SnowAotState *s, uint32_t pc, uint32_t src, uint32_t dst) {\n' +
                `    if (analysis_clock < UINT64_C(${Math.max(0, investigation.writerClock - 8192)}) || analysis_clock > UINT64_C(${investigation.writerClock})) return;\n` +
                '    fprintf(stderr, "[reg-write] clock=%" PRIu64 " pc=%06x source=%s source_reg=%u dest_reg=%u value=%06x A=%014" PRIx64 " B=%014" PRIx64 "\\n",\n' +
                '        analysis_clock, pc, src == 254u ? "agu" : src == 255u ? "absolute-load" : "register-move", src, dst, s->registers[dst] & 0xffffffu, s->accumulators[0], s->accumulators[1]);\n}\n' +
                'void SnowAnalysisAccLoad(SnowAotState *s, uint32_t pc, uint32_t rn, uint32_t space, uint32_t acc) {\n' +
                `    if (analysis_clock < UINT64_C(${Math.max(0, investigation.writerClock - 8192)}) || analysis_clock > UINT64_C(${investigation.writerClock})) return;\n` +
                '    fprintf(stderr, "[acc-load] clock=%" PRIu64 " pc=%06x space=%u address=%06x acc=%u value=%014" PRIx64 "\\n",\n' +
                '        analysis_clock, pc, space, s->registers[16 + rn] & 0xffffffu, acc, s->accumulators[acc]);\n}\n' : '') + text;
        } else if (count) text = '#include "analysis_watch.h"\n#line 1 "' + file + '"\n' + text;
        if (count) edits.push(`${file}=${count}`);
        stores += count;
        writeFileSync(to, text);
    }
    writeFileSync(join(snapshot, 'analysis_watch.h'), header);
    reportText += `- Instrumented store statements: ${stores} (${edits.join(', ')})\n`;
    if (!stores) throw Error('No store sites instrumented; generated source layout changed.');
    if (operand && !operandSites) throw Error('No generated entry to observe the operand writer.');
    if (investigation.kind === 'register' && !registerSites) throw Error('No supported local definition to probe.');
    if (run('cmake', ['-S', debug, '-B', build, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_C_COMPILER=${clang}`, `-DSNOW_ENGINE=${snapshot}`, '-DBUILD_TESTING=OFF'], buildLog) !== 0 ||
        run('cmake', ['--build', build, '--parallel', '8'], buildLog, true) !== 0) throw Error(`Build failed: ${buildLog}`);
    const replay = run(join(build, 'dynamic_debug.exe'), ['--replay', events], replayLog);
    const data = readFileSync(replayLog, 'utf8');
    const lines = data.split(/\r?\n/);
    const changes = lines.filter(line => line.startsWith('[watch-change]'));
    const matches = changes.filter(line => line.includes(` new=${bad.toString(16).padStart(6, '0')} `));
    const writerContext = data.split(/\r?\n/).filter(line => /^\[watch-(?:dma(?:-word)?|memory)\]/.test(line));
    const replayStop = data.match(/^\[dsp-stop\].*$/m)?.[0];
    const stopKey = line => line?.match(/\bseq=\d+ frame=\d+ pc=[0-9a-f]+/i)?.[0];
    result.replayExit = replay;
    result.replayStop = replayStop?.trim() ?? null;
    result.sameFailure = replay === 3 && !!stopKey(replayStop) && stopKey(originalStop) === stopKey(replayStop);
    const fields = line => Object.fromEntries([...line.matchAll(/\b([a-z_][a-z_0-9]*)=([^\s]+)/gi)].map(m => [m[1], m[2]]));
    const last = changes.at(-1);
    let dma = null;
    if (result.sameFailure && last && matches.at(-1) === last && fields(last).phase === 'dma') {
        const at = lines.lastIndexOf(last);
        const descriptor = lines.slice(0, at).findLast(line => line.startsWith('[watch-dma]'));
        const copiedWord = lines[at - 1];
        if (descriptor && copiedWord?.startsWith('[watch-dma-word]') && fields(descriptor).clock === fields(last).clock &&
            Number.parseInt(fields(copiedWord).to, 16) === addr && Number.parseInt(fields(copiedWord).value, 16) === bad) {
            dma = { channel: Number(fields(descriptor).channel), clock: Number(fields(descriptor).clock),
                descriptor: fields(descriptor), word: fields(copiedWord) };
        }
    }
    result.dma = dma;
    let extra = '';
    if (investigation.kind === 'memory' && dma) {
        result.outcome = 'dma-write-observed';
        result.next = { kind: 'dma-config', channel: dma.channel, clock: dma.clock };
    } else if (investigation.kind !== 'memory' && dma && dma.channel === investigation.channel && dma.clock === investigation.clock) {
        const config = lines.filter(line => line.startsWith('[dma-config]')).map(fields);
        const lastByField = Object.fromEntries(['DSR', 'DDR', 'DCO', 'DCR'].map(key => [key, config.findLast(row => row.field === key) ?? null]));
        const start = config.findLast(row => row.start === '1');
        result.lastConfiguration = lastByField;
        result.lastStart = start ?? null;
        const cfgMatches = !!start && lastByField.DCR === start &&
            lastByField.DDR?.value === dma.descriptor.dst && lastByField.DSR?.value === dma.descriptor.src &&
            Number.parseInt(lastByField.DCO?.value, 16) + 1 === Number(dma.descriptor.count);
        result.configurationMatchesTransfer = cfgMatches;
        extra = `## DMA configuration before clock ${dma.clock}\n\n` +
            'The last observed MMIO writes are shown below; `pc` is the runtime state PC, not a guaranteed instruction origin for inlined accesses.\n\n' +
            '```text\n' + ['DSR', 'DDR', 'DCO', 'DCR'].map(key => lastByField[key] ?
                Object.entries(lastByField[key]).map(([k, v]) => `${k}=${v}`).join(' ') : `${key}: not observed`).join('\n') + '\n```\n\n';
        if (investigation.kind === 'dma-config' && cfgMatches) {
            result.outcome = 'dma-configuration-observed';
            // Follow the destination first: it determined that this transfer touched the jump slot.
            const writer = lastByField.DDR;
            const pc = Number.parseInt(writer.pc, 16);
            if (cfg.instructions.some(i => i.pc === pc && i.opcode !== undefined))
                result.next = { kind: 'operand', channel: dma.channel, clock: dma.clock, field: 'DDR', pc,
                    writerClock: Number(writer.clock), value: writer.value };
        }
        if (operand) {
            const writer = lastByField[investigation.field];
            const cutoff = lines.findLastIndex(line => line.startsWith('[dma-config]') && fields(line).field === investigation.field);
            const beforeWriter = lines.slice(0, Math.max(0, cutoff));
            const samples = beforeWriter.filter(line => line.startsWith('[operand]'));
            const sample = samples.at(-1);
            const reg = operand.registerCode;
            const directR = operand.operation === 'mmio' && operand.mmio?.access === 'write' && operand.mmioRegister &&
                !operand.mmioAccumulator && Number.isInteger(reg) && reg >= 16 && reg <= 23;
            const matched = cfgMatches && writer?.pc === hex(operand.pc) && writer.value === investigation.value &&
                Number(writer.clock) === investigation.writerClock && !!sample;
            const valueMatches = matched && directR && fields(sample)[`r${reg}`] === writer.value;
            result.operand = { instruction: operand, samples: samples.slice(-16), writer, valueMatches };
            result.outcome = valueMatches ? 'operand-value-matched' : matched ? 'operand-entry-observed' : 'inconclusive';
            if (investigation.kind === 'operand' && valueMatches)
                result.next = { ...investigation, kind: 'register', reg };
            extra += `## Operand candidate\n\n- ${investigation.field} write value: \`$${writer?.value ?? 'unknown'}\`\n` +
                `- Direct source register matches the configured value: ${valueMatches}\n` +
                '- Entry samples are not a proof of the last definition of a register.\n\n' +
                '```text\n' + JSON.stringify(operand) + '\n' + (samples.slice(-12).join('\n') || '(no entry sample)') + '\n```\n\n';
            if (investigation.kind === 'register') {
                const definitions = lines.slice(0, sample ? lines.lastIndexOf(sample) : 0)
                    .filter(line => /^\[(?:reg-write|acc-load)\]/.test(line));
                const observed = definitions.findLast(line => line.startsWith('[reg-write]'));
                const matchingDefinition = valueMatches && !!observed && fields(observed).value === writer.value;
                result.register = { reg, matchingDefinition, latest: observed ? fields(observed) : null, samples: definitions.slice(-16) };
                result.outcome = matchingDefinition ? 'local-register-source-observed' : 'inconclusive';
                extra += `## Register provenance: R${reg - 16}\n\n` +
                    'Last observed local definition before the MOVEP operand. The probe only covers nearby register moves, absolute cell loads and selected effective-address updates; this is not a complete register def-use trace.\n\n' +
                    '```text\n' + (definitions.slice(-12).join('\n') || '(no local definition sampled)') + '\n```\n\n';
            }
        }
    }
    reportText += `- Replay exit: ${replay}\n- Same operation/frame/PC: ${result.sameFailure}\n- Outcome: ${result.outcome}\n` +
        `- Replay: \`${replayStop?.trim() ?? 'no DSP stop'}\`\n- Observed changes: ${changes.length}; changes to suspect value: ${matches.length}\n` +
        `- Initial: \`${data.match(/^\[watch-initial\].*$/m)?.[0].trim() ?? 'not seen'}\`\n\n` +
        `## First/last suspect-value transitions\n\n\`\`\`text\n${[...new Set([matches[0], matches.at(-1)].filter(Boolean))].join('\n') || '(none observed)'}\n\`\`\`\n\n` +
        `## Last 12 observed transitions\n\n\`\`\`text\n${changes.slice(-12).join('\n') || '(none observed)'}\n\`\`\`\n\n` +
        `## Last 12 writer-context records\n\n\`\`\`text\n${writerContext.slice(-12).join('\n') || '(none observed)'}\n\`\`\`\n\n` +
        extra +
        'A source location identifies the instrumented host store. `start_pc` is the current slice entry, not necessarily the guest writer PC. `boundary-only` means the word changed since the prior observation but the store was not covered; it does not identify a writer. Changes that occur and revert entirely between uncovered observations may be missed. Boot-time image initialization before the first BootRun is not traced.\n';
    if (![0, 1, 3, 4].includes(replay)) process.exitCode = 1;
} catch (error) {
    reportText += `\nAnalysis failed: ${error.message}\n`;
    console.error(error.message);
    process.exitCode = 1;
} finally {
    reportText += `\nBuild log: \`${basename(buildLog)}\`\n\nReplay log: \`${basename(replayLog)}\`\n\n` +
        (result.next ? `Next round: \`node dynamic_debug/analyze.mjs --next "${output}.json"\`\n` : 'No verified automatic next step.\n');
    try {
        writeFileSync(output + '.md', reportText);
        writeFileSync(output + '.json', JSON.stringify(result, null, 2) + '\n');
    }
    finally { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
    console.log(`Report: ${output}.md`);
}
