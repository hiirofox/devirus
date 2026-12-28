import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lowerRegion, planLoopRam, linearRegion, regionHelpers } from './regions.mjs';
import { deferNzue, keepsDeferredNzue, nzue, pendingNzue, publishNzue } from './ccr.mjs';
import { readGuestProfile } from './guest_profile.mjs';
import { emitGraph, graphHelpers, planGraphs } from './graphs.mjs';
import { graphRamHelpers } from './graph_ram.mjs';
import { nativeValueHelpers } from './native_values.mjs';
import { lowerMacWidths } from './widths.mjs';
import { dispatchProfile, pagePaths } from './dispatch_hits.mjs';
import { jumpLayout } from './jump_layout.mjs';
import { controlLayout } from './control_layout.mjs';
import { ccrEffects, planConstantRam } from './dsp_effects.mjs';

const [, , input, output, count, ...options] = process.argv;
const useBlocks = options.includes('--blocks');
const fastPaths = useBlocks && process.env.SNOW_FAST_PATHS !== '0';
const track = options.includes('--track');
const localState = options.includes('--locals');
const profileOption = options.find(option => option.startsWith('--pc-profile='));
const hotPages = options.filter(option => !['--blocks', '--track', '--locals', profileOption].includes(option)).map(Number);
const hotPageSet = new Set(hotPages);
if (track && useBlocks) throw Error('Track instruction counts in the reference layout');
if (localState && !useBlocks) throw Error('Local execution state requires the fixed-ABI layout');
if (!Number.isSafeInteger(Number(count)) || Number(count) < 1 ||
    hotPages.some(page => !Number.isSafeInteger(page) || page < 0)) {
    throw Error('Usage: node split.mjs input/snow.c output units [hot pages...] [--track|--blocks [--locals] [--pc-profile=file]]');
}
const profile = profileOption ? readGuestProfile(profileOption.slice('--pc-profile='.length)) : undefined;
const pcHits = profile?.hits;
const dispatchHits = useBlocks && process.env.SNOW_DISPATCH_PROFILE
    ? dispatchProfile(process.env.SNOW_DISPATCH_PROFILE) : null;
const pruned = { cases: 0, labels: 0, jumps: 0 };
const totalHits = pcHits ? [...pcHits.values()].reduce((sum, count) => sum + count, 0) : 0;
const hotEnough = (pc, fraction) => totalHits ? (pcHits.get(pc) ?? 0) >= totalHits * fraction : hotPageSet.has(pc >>> shift);
const cfgFile = join(dirname(input), 'cfg.json');
const cfg = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : undefined;
const leaders = new Set(cfg?.blocks.map(block => block.entry));
const instructions = new Map(cfg?.instructions.map(i => [i.pc, i]));
const predecessors = new Map();
const returnPcs = new Set();
for (const i of instructions.values()) {
    for (const variant of [i, ...(i.patches ?? [])]) {
        for (const pc of variant.successors) {
            if (!predecessors.has(pc)) predecessors.set(pc, []);
            predecessors.get(pc).push(i.pc);
        }
        if (variant.operation === 'call' || variant.operation === 'conditional-call') returnPcs.add(variant.successors[1]);
        if (variant.flow === 'indirect-call') returnPcs.add(variant.successors[0]);
    }
}
const source = readFileSync(input, 'utf8').replaceAll('\r\n', '\n');
const guard = source.indexOf('static const uint32_t SnowAotRunWriteMask');
const run = source.indexOf('int SnowAotRun(');
const start = source.search(/^pc\d+: \{/m);
const end = source.indexOf('suspend: return 0;', start);
const tail = source.indexOf('uint32_t SnowAotRunInterruptTarget', end);
if (!(guard > 0 && guard < run && run < start && start < end && end < tail)) throw Error('Unexpected SnowAotRun layout');
const common = (useBlocks ? '#define SNOW_FIXED_ABI_MEMORY 1\n' : '') +
    source.slice(0, guard) + 'int SnowRefillCpu(SnowAotState *state);\n' +
    'enum { SNOW_CONTINUE = -100, SNOW_CONTINUE_DIRECT = -101 };\n' +
    (track ? 'extern int snow_new_fetch; extern void SnowTrainFetch(SnowAotState *, uint32_t, uint32_t);\n' +
        'void SnowTrainTransfer(uint32_t, uint32_t, unsigned);\nextern uint64_t snow_hits[1u << 20];\n' +
        'extern uint64_t snow_edge_hits[], snow_opcode_hits[];\n' : '');
const body = source.slice(start, end);
const blocks = [...body.matchAll(/^pc(\d+): \{/gm)];
const labels = new Set(blocks.map(m => Number(m[1])));
const cases = [...source.slice(run, start).matchAll(/case (\d+): goto pc(\d+);/g)];
if (!blocks.length || cases.length !== labels.size || labels.size !== blocks.length ||
    cases.some(m => m[1] !== m[2] || !labels.has(Number(m[1])))) throw Error('Snow PC table mismatch');
const shift = 9;
const useRegions = useBlocks && !localState && !!cfg;
const layout = useRegions ? controlLayout(labels, instructions, profile, process.env.SNOW_JUMP_GRAPH, shift, Number(count)) :
    jumpLayout(useBlocks && !localState && process.env.SNOW_JUMP_GRAPH, labels, hotPageSet, shift);
const pageOf = pc => layout.owner.get(useRegions ? Number(pc) : pc >>> shift);
const direct = new Map();
const physicalHot = useRegions ? [] : [...new Set(hotPages.map(p => layout.owner.get(p) ?? p))];
const hotOwners = new Set(physicalHot);
const slots = new Map();
const localSlots = new Map();
if (useRegions) {
    for (const pc of labels) {
        const slot = pc >>> shift;
        if (!slots.has(slot)) slots.set(slot, []);
        slots.get(slot).push(pc);
    }
    for (const [slot, pcs] of slots) {
        const page = pageOf(pcs[0]);
        if (pcs.some(pc => pageOf(pc) !== page)) continue;
        if (!localSlots.has(page)) localSlots.set(page, []);
        localSlots.get(page).push(slot);
    }
}
const functionParams = useRegions ? 'SnowAotState *, unsigned' : 'SnowAotState *';
const handoffArg = useRegions ? ', handoff' : '';
const dispatchCases = useRegions && dispatchHits ? new Set(dispatchHits) : dispatchHits;
if (useRegions && dispatchCases) for (const [pc, i] of instructions) {
    for (const variant of [i, ...(i.patches ?? [])]) for (const target of variant.successors) {
        if (labels.has(target) && pageOf(pc) !== pageOf(target)) dispatchCases.add(target);
    }
}
const pages = new Map();
const linearHelpers = new Set([
    'SnowControlRead', 'SnowControlWrite', 'SnowDisplacedAddress', 'SnowEaAddress',
    'SnowLoadDisplaced', 'SnowLuaAddress', 'SnowMemoryAbs', 'SnowMemoryEa', 'SnowMemoryEaLinear',
    'SnowMemoryLong', 'SnowModifierMemory', 'SnowMoveRegToReg', 'SnowReadMoveSource',
    'SnowRotateAccumulator', 'SnowStoreAccumulator', 'SnowStoreAccumulatorPostincrement',
    'SnowStoreDisplacedWord', 'SnowWriteMoveDest', 'SnowAotRunWriteBlocked',
]);
const blockLengths = {};
const loopLengths = {};
const tailTargets = new Set();
const exactEntries = new Set();
const edgeSites = [];
const opcodeSites = [];
const graphLayouts = [];
let residentBlocks = 0;
let residentLoops = 0;
let ramLoops = 0;
let linearBlocks = 0;
let constantRamSites = 0;
let deferredCcrBlocks = 0;
let elidedCcrUpdates = 0;
let deferredCcrLoops = 0;
const instructionBody = /^pc\d+: \{\n    state->pc = \d+;\n    if \(state->instructions_left == 0\) goto suspend;\n    state->instructions_left--;\n([\s\S]*)\}\s*$/;
const modeCheck = '    if ((state->sr & 0x126000u) != 0) goto unsupported;\n';

function optimizeCcr(span) {
    // These unconditional arithmetic emitters fully replace NZUE, don't read
    // those bits, and can only fault on the common SR mode check. The caller
    // guards that mode before the span and retains the ordinary entry.
    const effects = span.map(({ decoded }) => ccrEffects(decoded));
    const overwrites = span.map(({ body }, index) =>
        effects[index]?.mayReplaceNzue && body.includes(modeCheck) &&
        (body.match(nzue)?.length === 1) &&
        /^    state->sr = newsr_\w+(?: \| \w+)?;$/m.test(body) &&
        !/\bSnow\w+\(|\breturn\b|\bgoto\b/.test(body.replace(modeCheck, '')));
    let removed = 0;
    let overwritten = false;
    const bodies = [...span].reverse().map(({ body }, i) => {
        const index = span.length - i - 1;
        const eliminate = overwritten && overwrites[index];
        overwritten = !!(overwrites[index] || (overwritten && effects[index]?.preservesNzue &&
            !/\b(?:goto|return|Snow\w+\s*\()/.test(body)));
        if (eliminate) {
            removed++;
            return body.replace(nzue, '');
        }
        return body;
    }).reverse();
    elidedCcrUpdates += removed;
    return { bodies };
}

function emitBatch(span, bodies, restorePrefix, region, retryPrefix, ram) {
    return span.map(({ pc }, index) => {
        const restore = restorePrefix(index) + `state->pc = ${pc}u; `;
        let preflight = '';
        if (ram) {
            preflight = ram.preflight(region.instructions[index]);
        } else if (region?.instructions[index].accesses.length) {
            exactEntries.add(pc);
            preflight = region.emitPreflight(region.instructions[index],
                `${retryPrefix(index)}goto snow_exact_${pc};`);
        } else if (!region) {
            // A generic batch has no RAM proof. Bail before the instruction
            // (including AGU updates) so an MMIO callback sees its own clock,
            // not the prepaid end of a block or the start of a DO loop.
            const checks = [];
            for (const m of bodies[index].matchAll(/\bSnow(MemoryEa(?:Linear)?|StoreAccumulatorPostincrement|MemoryAbs)\(state, (\d+)u?, (\d+)u?,/g)) {
                if (m[1] === 'MemoryAbs') {
                    if (+m[3] < 2 && (+m[2] & 0xffffff) >= 0xffff80) checks.push('1');
                } else {
                    const ea = m[1] === 'StoreAccumulatorPostincrement' ? 24 + Number(m[2]) : Number(m[2]);
                    const mode = ea >> 3;
                    const addr = mode === 5 || mode === 7 ? `SnowEaAddress(state, ${ea}u, NULL)` :
                        `state->registers[${16 + (ea & 7)}]`;
                    checks.push(`(${addr} & WORD_MASK) >= 0xffff80u`);
                }
            }
            if (checks.length) {
                exactEntries.add(pc);
                preflight = `    if (${checks.join(' || ')}) { ${retryPrefix(index)}goto snow_exact_${pc}; }\n`;
            }
        }
        return '{\n' + preflight + (region?.instructions[index].body ?? bodies[index])
            .replace(/\bgoto (unsupported|unmapped);/g, (_, target) => `do { ${restore}goto ${target}; } while (0);`)
            .replace(/\breturn (\w+);/g, (_, status) => `do { ${restore}return ${status}; } while (0);`) + '}\n';
    }).join('');
}

const maxBatchSource = 16384;
const sourcePrice = (entryCount, bytes) => totalHits / Math.max(1, entryCount * bytes);

function batchWorth(span, bodies, opportunities) {
    if (!totalHits) return hotEnough(span[0].pc, 0);
    const hits = pcHits.get(span[0].pc) ?? 0;
    const bytes = bodies.reduce((sum, body) => sum + body.length, 0);
    return hits * Math.max(0, opportunities - 1) > bytes * sourcePrice(blocks.length, 256);
}

function addBlockPaths(entries, isHot) {
    const span = [];
    // Bound duplicate lowered C, including operations expanded by helpers.
    let bytes = 0;
    function flush() {
        if (span.length >= 2) {
            const length = span.length;
            // A preceding unclassified instruction could change the mode bits.
            const original = span.map(entry => entry.body);
            const resident = isHot && batchWorth(span, original, length +
                original.filter(body => body.includes('SnowMemory')).length) ? lowerRegion(span, original) : undefined;
            const defer = resident && original.filter(body => body.includes('snow-nzue-result')).length >= 2 &&
                original.every(keepsDeferredNzue);
            const { bodies } = defer ? { bodies: original.map(deferNzue) } : optimizeCcr(span);
            const region = bodies === original ? resident : resident && lowerRegion(span, bodies);
            const linear = linearRegion(region);
            if (linear) {
                ++linearBlocks;
                region.emitPreflight = linear.preflight;
            }
            if (region) {
                const constantRam = planConstantRam(span, region.instructions);
                if (constantRam.count) {
                    constantRamSites += constantRam.count;
                    const fallback = region.emitPreflight;
                    region.emitPreflight = (op, bail) => constantRam.preflight(op, bail, fallback);
                }
            }
            const commit = (defer ? publishNzue(region) : '') + (region?.commit ?? '');
            if (region) residentBlocks++;
            if (defer) deferredCcrBlocks++;
            const code = emitBatch(span, bodies,
                index => `${commit}state->instructions_left += ${length - index - 1}u; `,
                region, index => `${commit}state->instructions_left += ${length - index}u; `);
            const mode = linear ? ' && ' + linear.guard : '';
            const first = span[0].entry;
            first.code = first.code.replace(/^(pc\d+: \{\n)/, '$1' +
                `    if (state->instructions_left >= ${length}u${mode}) {\n` +
                `        state->instructions_left -= ${length}u;\n` +
                (region?.init ?? '') + (defer ? pendingNzue : '') + code +
                `        ${commit}goto pc${span.at(-1).next};\n    }\n`);
            blockLengths[length] = (blockLengths[length] ?? 0) + 1;
        }
        span.length = 0;
        bytes = 0;
    }
    for (const entry of entries) {
        const { pc, code } = entry;
        // A matched exit is an ordinary same-page direct edge. Variant labels,
        // REP, DO boundaries, calls and explicit event exits are excluded.
        const m = code.match(/^pc\d+: \{\n    state->pc = \d+;\n    if \(state->instructions_left == 0\) goto suspend;\n    state->instructions_left--;\n([\s\S]*?)    goto pc(\d+);\n\}\s*$/);
        const body = m?.[1].replaceAll('goto unsupported;', '')
            .replace(/if \((\w+) != 0\) return \1;/g, '');
        if (!m || /\b(?:goto|return)\b|state->(?:pc|instructions_left|event_next_pc)\b/.test(body) ||
            [...body.matchAll(/\b(Snow\w+)\(/g)].some(match => !linearHelpers.has(match[1]))) {
            flush();
            continue;
        }
        if (span.length && (bytes + m[1].length > maxBatchSource || span.at(-1).next !== pc || (isHot && leaders.has(pc)))) flush();
        span.push({ entry, pc, decoded: instructions.get(pc), body: m[1], next: Number(m[2]) });
        bytes += m[1].length;
    }
    flush();
}

function collectLoopPaths(entries) {
    const linear = new Map();
    const boundaries = [];
    for (const entry of entries) {
        const match = entry.code.match(instructionBody);
        if (!match?.[1].startsWith('    /* snow-loop-batch */\n')) continue;
        const code = match[1];
        const boundary = code.match(/^    uint32_t bnd_\d+ = SnowDoBoundary\(state, (\d+)\);\n    switch \(bnd_\d+\) \{\n([\s\S]*)    default: goto unsupported;\n    }\n(?![\s\S])/m);
        const next = code.match(/^    goto pc(\d+);\n(?![\s\S])/m);
        if (!boundary && !next) continue;
        const body = code.slice(0, (boundary ?? next).index);
        const checked = body.replace(/\bgoto (?:unsupported|unmapped);/g, '')
            .replace(/if \((\w+) != 0\) return \1;/g, '');
        if (/\b(?:goto|return)\b|state->(?:pc|instructions_left|event_\w+|lc|la|sp|sc|stack)\b/.test(checked) ||
            [...body.matchAll(/\b(Snow\w+)\(/g)].some(match => !linearHelpers.has(match[1]) ||
                /^Snow(?:Control|ModifierMemory)/.test(match[1]))) continue;
        if (boundary) {
            const last = Number(boundary[1]);
            const targets = [...boundary[2].matchAll(/case (\d+)u: goto pc(\d+);/g)]
                .filter(m => m[1] === m[2]).map(m => Number(m[1]));
            boundaries.push({ entry, body, last, targets });
        } else {
            linear.set(entry.pc, { entry, body, next: Number(next[1]) });
        }
    }
    const paths = [];
    for (const end of boundaries) {
        for (const first of end.targets) {
            if (first > end.entry.pc) continue;
            const span = [];
            let pc = first;
            let bytes = end.body.length;
            while (pc < end.entry.pc && linear.has(pc)) {
                const op = linear.get(pc);
                bytes += op.body.length;
                if (op.next <= pc || bytes > maxBatchSource) break;
                span.push({ pc, decoded: instructions.get(pc), ...op });
                pc = op.next;
            }
            if (pc !== end.entry.pc) continue;
            span.push({ pc, decoded: instructions.get(pc), ...end });
            paths.push({ first, last: end.last, span });
        }
    }
    return paths;
}

function addLoopPaths(paths, isHot) {
    for (const { first, last, span } of paths) {
        const { entry } = span[0];
        const length = span.length;
        // Batch only the backedges. The ordinary final iteration still pops the
        // hardware loop frame and restores the enclosing loop and SR loop flag.
        const hasCode = body => body.replace(/\/\*[^]*?\*\//g, '').trim();
        const original = span.map(({ body }) => body);
        const empty = original.every(body => !hasCode(body));
        const memoryOps = original.filter(body => body.includes('SnowMemory')).length;
        const resident = isHot && !empty && batchWorth(span, original, length + memoryOps + 1) && lowerRegion(span, original);
        const macCount = span.filter(({ body }) => body.includes('/* snow-mac-loop */')).length;
        // These data moves can set sticky L, but cannot consume or publish
        // NZUE. Keep the last MAC result live and materialize NZUE on every exit.
        const deferMac = macCount > 0 && span.every(({ body }) => !hasCode(body) ||
            (body.includes('/* snow-mac-loop */') && body.match(nzue)?.length === 1 &&
                /\/\* snow-nzue-result accout_\w+ \*\//.test(body)));
        const defer = deferMac || (resident && original.some(body => body.includes('snow-nzue-result')) &&
            original.every(keepsDeferredNzue));
        if (defer) deferredCcrLoops++;
        const bodies = (defer ? original.map(deferNzue) : optimizeCcr(span).bodies)
            .map(body => body.replaceAll(modeCheck, ''));
        const mode = span.some(({ body }) => body.includes(modeCheck)) ? ' && !(state->sr & 0x126000u)' : '';
        const region = resident ? lowerRegion(span, bodies) : undefined;
        const ram = region && batchWorth(span, bodies, length + memoryOps * 2) ? planLoopRam(region) : undefined;
        if (region) residentLoops++;
        if (ram) ramLoops++;
        const commit = (defer ? publishNzue(region) : '') + (region?.commit ?? '');
        const settle = completed => `${commit}state->lc -= snow_iteration; ` +
            `state->instructions_left -= snow_iteration * ${length}u + ${completed}u; `;
        const loop = fast => '            for (uint32_t snow_iteration = 0; snow_iteration < snow_iterations; ++snow_iteration) {\n' +
            emitBatch(span, bodies, index => settle(index + 1), region, settle, fast) + '            }\n';
        const code = empty ? '' : ram ? ram.setup + '    if (snow_ram) {\n' + ram.banks +
            loop(ram) + '    } else {\n' + loop() + '    }\n' : loop();
        entry.code = entry.code.replace(/^(pc\d+: \{\n)/, '$1' +
            `    if ((int32_t)state->instructions_left > 0 && (state->sr & 0x8000u) && state->la == ${last}u && state->lc > 1u${mode}) {\n` +
            '        const uint32_t snow_top = state->sp & 15u;\n' +
            `        if (snow_top >= 2u && state->sc >= 2u && (state->stack[snow_top] >> 24) == ${first}u) {\n` +
            `            uint32_t snow_iterations = state->instructions_left / ${length}u;\n` +
            '            if (snow_iterations >= state->lc) snow_iterations = state->lc - 1u;\n' +
            (defer ? pendingNzue : '') +
            (region?.init ?? '') +
            code +
            (commit ? '            ' + commit + '\n' : '') +
            '            state->lc -= snow_iterations;\n' +
            `            state->instructions_left -= snow_iterations * ${length}u;\n` +
            '        }\n    }\n');
        loopLengths[length] = (loopLengths[length] ?? 0) + 1;
    }
}

for (const [i, m] of blocks.entries()) {
    const pc = Number(m[1]);
    const page = pageOf(pc);
    if (!pages.has(page)) pages.set(page, []);
    const rawCode = body.slice(m.index, blocks[i+1]?.index);
    let code = rawCode;
    if (track) {
        const instruction = instructions.get(pc);
        // A dynamic site can raise CODE_CHANGED before reaching its first
        // compiled arm. Observe the actual fetch, never the MOVEM payload.
        if (instruction?.patches) {
            code = code.replace('default: return SNOW_AOT_CODE_CHANGED;', 'default: snow_new_fetch = 1; return SNOW_AOT_CODE_CHANGED;');
            code = code.replace('    switch (SnowFetch', '    if (state->instructions_left) SnowTrainFetch(state, ' + pc + 'u, ' + instruction.length + 'u);\n    switch (SnowFetch');
            code = code.replace(/^(pc\d+_(\d+): \{\n    state->pc = \d+;\n    if \(state->instructions_left == 0\) goto suspend;\n    state->instructions_left--;)/gm,
                (_, entry, word) => {
                    const id = opcodeSites.push([pc, Number(word)]) - 1;
                    return `${entry}\n    ++snow_opcode_hits[${id}u];`;
                });
        }
        code = code.replace(/(if \(!SnowVerifyInstruction\(state, (\d+)u, \d+u, (\w+)\)\)) return SNOW_AOT_CODE_CHANGED;/g,
            (_, check, address, ext) => check + ' { SnowTrainFetch(state, ' + address + 'u, ' +
                (ext === 'UINT32_MAX' ? 1 : 2) + 'u); snow_new_fetch = 1; return SNOW_AOT_CODE_CHANGED; }');
        code = code.replaceAll('    state->instructions_left--;', `    state->instructions_left--;\n    ++snow_hits[${pc}u];`);
        const ids = new Map();
        const countEdge = dest => {
            if (!ids.has(dest)) {
                ids.set(dest, edgeSites.length);
                edgeSites.push([pc, Number(dest)]);
            }
            return `++snow_edge_hits[${ids.get(dest)}u];`;
        };
        code = code.replace(/(    if \(!state->instructions_left\) goto suspend;\n    )?goto pc(\d+);/g,
            (_, repSuspend, dest) => repSuspend ? `    ${countEdge(dest)}\n${repSuspend}goto pc${dest};` :
                `do { ${countEdge(dest)} goto pc${dest}; } while (0);`);
        code = code.replaceAll('goto dispatch;', `SnowTrainTransfer(${pc}u, state->pc, 0u); goto dispatch;`)
            .replace(/(    state->event_next_pc = (irqpc_\w+);\n)/g, `$1    SnowTrainTransfer(${pc}u, $2, 2u);\n`);
    }
    // Keep the known successors in the C graph. A scheduled event may run
    // nested ISRs, so select the branch using the restored PC, never the
    // shared event fields which a nested instruction may have overwritten.
    if (!localState) {
        const jump = dest => labels.has(Number(dest)) ? 'goto pc' + dest + ';' : 'return SNOW_CONTINUE;';
        code = code.replace(/(    state->event_next_pc = irqpc_\w+;\n)    return 7;/g,
            '$1    return state->refill ? SNOW_RTI : SNOW_AOT_INTERRUPT_CHECK;');
        code = code.replace(/(    state->event_target_pc = (\d+);\n)?    state->event_next_pc = (\d+);\n    return (3|4|5|6|7|10|SNOW_AOT_MMIO_EA);/g,
            (_, targetLine, target, next, event) => {
                if ((event === '6') !== !!targetLine) throw Error('Unknown MMIO branch at ' + pc);
                return (targetLine ?? '') + `    state->event_next_pc = ${next};\n` +
                    `    if (!state->refill) return ${event};\n` +
                    `    int rc = state->refill(state, ${event});\n` +
                    '    if (rc != SNOW_REFILLED) return rc;\n' +
                    (track ? `    SnowTrainTransfer(${pc}u, state->pc, 1u);\n` : '') +
                    (targetLine ? `    if (state->pc == ${target}u) ${jump(target)}\n` : '') +
                    '    ' + jump(next);
            });
    }
    code = code.replace(/goto pc(\d+);/g, (edge, dest) => {
        if (!labels.has(Number(dest))) throw Error('Missing PC ' + dest);
        const target = pageOf(dest);
        if ((dest >>> shift) === (pc >>> shift)) {
            if (target === page) return edge;
            dispatchCases?.add(Number(dest));
            if (useRegions && hotEnough(pc, 0.000002)) {
                tailTargets.add(target);
                return `do { state->pc = ${dest}u; __attribute__((musttail)) return snow_page_${target}(state, 0u); } while (0);`;
            }
            return `do { state->pc = ${dest}u; return SNOW_CONTINUE_DIRECT; } while (0);`;
        }
        if (target === page) {
            // Preserve the former page boundary's budget and host handoff.
            return `do { state->pc = ${dest}u; if (!state->instructions_left) return SNOW_AOT_BUDGET; if (__builtin_expect(state->host_exit_pending && !state->irq_depth, 0)) return SNOW_HOST_YIELD; ${edge} } while (0);`;
        }
        if (useRegions) dispatchCases?.add(Number(dest));
        if (useBlocks && !localState && (useRegions ? hotEnough(pc, 0.000002) : hotOwners.has(page))) {
            tailTargets.add(target);
            return `do { state->pc = ${dest}u; if (!state->instructions_left) return SNOW_AOT_BUDGET; ` +
                `__attribute__((musttail)) return snow_page_${target}(state${useRegions ? ', 1u' : ''}); } while (0);`;
        }
        return 'do { state->pc = ' + dest + 'u; return state->instructions_left ? SNOW_CONTINUE : SNOW_AOT_BUDGET; } while (0);';
    }).replaceAll('goto dispatch;', () => {
        const local = ((useRegions ? localSlots.get(page) : layout.groups.get(page)) ?? [])
            .map(p => '(state->pc >> ' + shift + ') == ' + p + 'u').join(' || ');
        const targets = layout.targets.get(pc);
        let fast = '';
        if (targets) {
            direct.set(pc, targets);
            fast = targets.map(t => `if (state->pc == ${t}u) { ` +
                'if (__builtin_expect(state->host_exit_pending && !state->irq_depth, 0)) return SNOW_HOST_YIELD; ' +
                `goto pc${t}; } `).join('');
        }
        return 'do { ' + fast + `/* dispatch-from ${pc} */ ` +
            (local ? 'if (' + local + ') goto dispatch; ' : '') + 'return SNOW_CONTINUE; } while (0);';
    });
    pages.get(page).push({ pc, code, rawCode });
}
const fnStart = source.indexOf('static inline int SnowAotRunWriteBlocked', guard);
if (fnStart <= guard || fnStart >= run) throw Error('Unexpected write guard');
// Deployment omits the optional write breakpoint.
const blocked = useBlocks
    ? 'static inline int SnowAotRunWriteBlocked(SnowAotState *state, uint32_t address) {\n' +
        '    (void)state;\n    return address == UINT32_MAX;\n}\n'
    : 'extern const uint32_t SnowAotRunWriteMask[];\n' + source.slice(fnStart, run);
const runtime = readFileSync(join(dirname(input), 'dsp_runtime.c'), 'utf8');
const helpers = /^(int|void|uint32_t|uint64_t) (\*?)(Snow\w+)\(/gm;
const aliases = [...new Set([...runtime.matchAll(helpers)].map(m => m[3]))].map(name => '#define ' + name + ' hot_' + name + '\n').join('');
// Work in left-aligned 56-bit form. The signed prefix includes the two
// normalization bits. E is clear exactly when that prefix is in [-2,1].
const widthHelpers = `
static inline __attribute__((always_inline)) uint32_t snow_result_flags(uint32_t sr, uint64_t acc) {
    const uint64_t aligned = acc << 8;
    const unsigned shift = 54u + ((sr >> 10) & 1u) - ((sr >> 11) & 1u);
    const int32_t prefix = (int32_t)((int64_t)aligned >> shift);
    return (aligned == 0 ? 4u : 0u) | (uint32_t)((aligned >> 60) & 8u) |
        ((((unsigned)prefix + 1u) & 2u) ? 0u : 16u) |
        ((unsigned)(prefix + 2) > 3u ? 32u : 0u);
}
`;
let foldedFlags = 0;
let alignedMacs = 0;
function foldFlags(text) {
    return text.replace(nzue, block => {
        const id = block.match(/snow-nzue-result accout_(\w+) /)?.[1];
        if (!id || !block.includes(`newsr_${id} |= 16u;`) ||
            !block.includes(`newsr_${id} |= 32u;`)) return block;
        ++foldedFlags;
        return `    newsr_${id} |= snow_result_flags(newsr_${id}, accout_${id});\n`;
    });
}
const loopCcr = `
static inline uint32_t snow_nzue_value(uint32_t sr, uint64_t acc) {
    return (sr & ~0x3cu) | snow_result_flags(sr, acc);
}

static inline void snow_write_nzue(SnowAotState *state, uint64_t acc) {
    state->sr = snow_nzue_value(state->sr, acc);
}
`;
const linearMemory = `
#define SNOW_LINEAR_EA_FAST_PATH 1
#undef SnowMemoryEaLinear
#undef SnowTryRepMemoryEa

// Share the full AGU and peripheral path across specialized instruction sites.
static __attribute__((noinline)) int snow_memory_ea_slow(
    SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write, uint32_t reg) {
    return SnowMemoryEa(state, ea, space, write, reg);
}

static inline __attribute__((always_inline)) int SnowMemoryEaLinear(
    SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write, uint32_t reg) {
    const uint32_t rn = ea & 7u;
    const uint32_t mode = (ea >> 3) & 7u;
    const uint32_t base = state->registers[16u + rn] & WORD_MASK;
    uint32_t delta = 0;
    if (mode <= 1 || mode == 5) {
        delta = state->registers[24u + rn];
        if (mode == 0) delta = 0u - delta;
    } else if (mode != 4) {
        delta = mode == 3 ? 1u : UINT32_MAX;
    }
    const uint32_t updated = (base + delta) & WORD_MASK;
    const uint32_t address = mode == 5 || mode == 7 ? updated : base;
    if (address >= 0x100000u || (state->sr & (COMPATIBILITY | 0x20000u)) ||
        (mode != 4 && (state->modifiers[rn] & WORD_MASK) != WORD_MASK)) {
        return snow_memory_ea_slow(state, ea, space, write, reg);
    }

    uint32_t *cell = data_cell(state, space, address);
    if (write) *cell = read_reg5(state, reg);
    else write_reg5(state, reg, *cell);
    if (write || reg != 16u + rn) {
        state->registers[16u + rn] = mode == 5 ? base : updated;
    }
    return SNOW_AOT_BUDGET;
}

static inline __attribute__((always_inline)) int SnowTryRepMemoryEa(
    SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write,
    uint32_t reg, uint32_t count) {
    if (count == 0) return 1;
    const uint32_t rn = ea & 7u;
    const uint32_t mode = (ea >> 3) & 7u;
    const int32_t step = mode == 4 ? 0 : mode == 3 ? 1 : -1;
    const uint32_t base = state->registers[16u + rn] & WORD_MASK;
    const uint32_t last = base + step * (int32_t)(count - 1);
    // One RAM bank, no wrap before the last access, and no peripheral callbacks.
    if (base >= 0x100000u || last >= 0x100000u ||
        (base < 0x020000u) != (last < 0x020000u) ||
        (state->sr & (COMPATIBILITY | 0x20000u)) ||
        (mode != 4 && (state->modifiers[rn] & WORD_MASK) != WORD_MASK)) {
        return 0;
    }

    if (write) {
        uint32_t *cell = data_cell(state, space, base);
        const uint32_t value = read_reg5(state, reg);
        if (step == 0) *cell = value;
        else for (uint32_t i = 0; i < count; ++i) cell[step * (int32_t)i] = value;
    } else {
        // Each read replaces the same register slice without touching the other bits.
        write_reg5(state, reg, *data_cell(state, space, last));
    }
    state->registers[16u + rn] = (last + step) & WORD_MASK;
    return 1;
}
`;
const inline = aliases + runtime.replace(helpers, 'static inline __attribute__((always_inline)) $&') +
    (useBlocks ? widthHelpers : '') + '\n';
const units = new Map();
if (!useRegions) for (let i = 0; i < Number(count); ++i) units.set(`part_${i}.c`, common + inline + blocked);
const tailDeclarations = [...tailTargets].map(page => `int snow_page_${page}(${functionParams});\n`).join('');
const optimizedUnit = common + tailDeclarations + inline + blocked +
    (useBlocks ? linearMemory + loopCcr + regionHelpers + graphHelpers + graphRamHelpers + nativeValueHelpers : '');
let dispatch = common + (useBlocks ? '' : source.slice(guard, fnStart).replace(/^static /, ''));
if (track) {
    dispatch += 'uint64_t snow_hits[1u << 20];\n';
    for (const [kind, records] of [['edge', edgeSites], ['opcode', opcodeSites]]) {
        const sites = records.length ? records.map(([pc, value]) => `{${pc}u, ${value}u}`).join(', ') : '{0u, 0u}';
        dispatch += `uint64_t snow_${kind}_hits[${Math.max(1, records.length)}];\n` +
            `const uint32_t snow_${kind}_pcs[][2] = {${sites}};\nconst uint32_t snow_${kind}_count = ${records.length}u;\n`;
    }
}
let table = `static int (*const pages[])(${functionParams}) = {\n`;
const functionIndex = new Map([...pages.keys()].map((page, index) => [page, index + 1]));
let deferredCheckpoints = 0;
for (const [page, entries] of pages) {
    let graphCode = '';
    let graphSelector = '';
    if (fastPaths) {
        const loops = collectLoopPaths(entries);
        const isHot = useRegions || hotOwners.has(page);
        addBlockPaths(entries, isHot);
        addLoopPaths(loops.filter(({ span }) => {
            const bodies = span.map(({ body }) => body);
            return bodies.every(body => !body.replace(/\/\*[^]*?\*\//g, '').trim()) ||
                (isHot && batchWorth(span, bodies, span.length + 1));
        }), isHot);
        if (isHot && !localState) {
            const entryMap = new Map(entries.map(entry => [entry.pc, entry]));
            for (const graph of planGraphs(entries, instructions, predecessors, returnPcs, profile, hotEnough)) {
                    const directExit = (from, to) => useRegions && labels.has(to) && (from >>> shift) === (to >>> shift);
                    const { code, enter, budgets, ramSlots, fixedMode, opcodes, nativeValues } = emitGraph(graph, exactEntries, profile, directExit);
                    for (const pc of graph.entrances) {
                        const entry = entryMap.get(pc);
                        entry.code = entry.code.replace(/^(pc\d+: \{\n)/, '$1' + enter(pc));
                    }
                    if (graph.entrances.length > 1) graphSelector = '    uint32_t snow_graph_entry;\n';
                    graphCode += code;
                    graphLayouts.push({ entry: graph.first, loopEnd: graph.loop?.last,
                        instructions: graph.nodes.size, blocks: graph.groups.length, entries: graph.entrances,
                        entryBudget: budgets?.get(graph.first), ramSlots, ...(fixedMode ? { fixedMode } : {}),
                        ...(opcodes.size ? { opcodes: Object.fromEntries(opcodes) } : {}), ...(nativeValues ? { nativeValues } : {}) });
            }
        }
        for (const entry of entries) {
            if (!exactEntries.has(entry.pc)) continue;
            const exact = `    state->pc = ${entry.pc};\n`;
            const offset = entry.code.indexOf(exact);
            if (offset < 0) throw Error(`Missing exact instruction entry for ${entry.pc}`);
            entry.code = entry.code.slice(0, offset) + `snow_exact_${entry.pc}:;\n` + entry.code.slice(offset);
        }
    }
    const fn = 'snow_page_' + page;
    dispatch += `int ${fn}(${functionParams});\n`;
    if (useRegions) table += `    [${functionIndex.get(page)}] = ${fn},\n`;
    else for (const slot of layout.groups.get(page)) table += '    [' + slot + '] = ' + fn + ',\n';
    // The ABI allocates the state and each backing memory separately.
    // The external P/X/Y aliases remain aliases of one another.
    const stateParam = useBlocks ? 'SnowAotState *restrict state' : 'SnowAotState *state';
    // Only defer along a strictly increasing, same-page fallthrough. This
    // bounds the debt to one page even for arbitrary dispatch entry PCs.
    // Keep control transfers, loop tails, REP, mutable fetch and potentially
    // peripheral effective addresses synchronous. Decide from unoptimized
    // code so the reference and batched engines use identical boundaries.
    if (!localState) for (const e of entries) {
        const i = instructions.get(e.pc);
        if (i?.flow !== 'next' || i.patches || i.successors.length !== 1 ||
            i.successors[0] !== e.pc + i.length || (i.successors[0] >>> shift) !== (e.pc >>> shift) ||
            !instructionBody.test(e.rawCode) ||
            /\b(?:SnowChargeRep|SnowMemoryEa(?:Linear)?|SnowStoreAccumulatorPostincrement|SnowFetch|SnowEndDo)\b|state->(?:event_|mmio_|rep_cycles_left)|goto dispatch/.test(e.rawCode) ||
            (e.rawCode.match(/\bgoto pc/g) ?? []).length !== 1 ||
            !e.rawCode.trimEnd().endsWith('    goto pc' + i.successors[0] + ';\n}')) continue;
        e.code = e.code.replace('    if (state->instructions_left == 0) goto suspend;\n', '');
        ++deferredCheckpoints;
    }
    const paths = pagePaths(entries, graphCode, dispatchCases, pruned);
    let body = graphSelector + (useRegions ? '    if (!handoff) goto entry;\n' : '') + 'dispatch:\n'
        + '    if (__builtin_expect(state->host_exit_pending && !state->irq_depth, 0)) return SNOW_HOST_YIELD;\n'
        + (useRegions ? 'entry:\n' : '')
        + '    switch (state->pc) {\n'
        + paths.cases
        + '    default: return SNOW_AOT_UNMAPPED;\n    }\n'
        + paths.code + source.slice(end, tail);
    // Only the scalar tail needs a refill. Batched instructions, DO loops
    // and graph segments already preflight their full cost. Refill before
    // fetching a mutable word: a DMA completion may change its opcode.
    if (!localState) {
        const refill = '    if (__builtin_expect((int32_t)state->instructions_left <= 0, 0)) {\n' +
            '        int rc = SnowRefillCpu(state);\n' +
            '        if (rc != SNOW_REFILLED) return rc;\n    }';
        body = body.replace(/state->instructions_left >= (\d+)u/g, '(int32_t)state->instructions_left >= $1')
            .replaceAll('    if (state->instructions_left == 0) goto suspend;', refill)
            .replaceAll('    if (!state->instructions_left) goto suspend;', refill)
            .replace(/^    switch \(SnowFetch\(/gm, refill + '\n    switch (SnowFetch(');
    }
    if (localState) {
        // Fixed-ABI memory/MMIO helpers leave PC and budget alone. REP also
        // uses the remaining budget to update rep_cycles_left.
        body = body.replaceAll('state->pc', 'snow_pc').replaceAll('state->instructions_left', 'snow_budget')
            .replace(/SnowChargeRep\(state, (\w+)\);/g, (_, count) =>
                `state->instructions_left = snow_budget; SnowChargeRep(state, ${count}); snow_budget = state->instructions_left;`)
            .replace(/\breturn ([^;]+);/g, (_, result) =>
                `do { state->pc = snow_pc; state->instructions_left = snow_budget; return ${result}; } while (0);`);
        body = '    uint32_t snow_pc = state->pc;\n    uint32_t snow_budget = state->instructions_left;\n' + body;
    }
    if (useBlocks) {
        body = foldFlags(body);
        body = lowerMacWidths(body, () => ++alignedMacs);
    }
    const code = 'int ' + fn + '(' + stateParam + (useRegions ? ', unsigned handoff' : '') + ') {\n' + body;
    if (useRegions) units.set(`region_${page}.c`, optimizedUnit + code);
    else if (hotOwners.has(page)) units.set(`hot_${page}.c`, optimizedUnit + code);
    else {
        const file = `part_${page % Number(count)}.c`;
        units.set(file, units.get(file) + code);
    }
}
// Pay already retired instructions through the existing REP timing path.
// Never pass a wrapped counter to settle_cpu or accept an IRQ mid-charge.
dispatch += 'int SnowRefillCpu(SnowAotState *state) {\n' +
    '    state->rep_cycles_left += 0u - state->instructions_left;\n' +
    '    state->instructions_left = 0;\n' +
    '    return state->refill ? state->refill(state, 0) : SNOW_AOT_BUDGET;\n}\n';
let routing = '';
if (useRegions) {
    const mixed = [], slotTable = [];
    for (const [slot, pcs] of slots) {
        const page = pageOf(pcs[0]);
        if (localSlots.get(page)?.includes(slot)) slotTable.push(`    [${slot}] = ${functionIndex.get(page)},`);
        else {
            slotTable.push(`    [${slot}] = -${mixed.length + 1},`);
            const minor = new Map(pcs.map(pc => [pc & ((1 << shift) - 1), functionIndex.get(pageOf(pc))]));
            mixed.push(`    {${Array.from({ length: 1 << shift }, (_, offset) => minor.get(offset) ?? functionIndex.get(page)).join(', ')}},`);
        }
    }
    const slotType = Math.max(mixed.length, pages.size) <= 32767 ? 'int16_t' : 'int32_t';
    const mixedType = pages.size <= 65535 ? 'uint16_t' : 'uint32_t';
    dispatch += `static const ${slotType} slot_owner[] = {\n${slotTable.join('\n')}\n};\n`;
    if (mixed.length) dispatch += `static const ${mixedType} mixed_owner[][${1 << shift}] = {\n${mixed.join('\n')}\n};\n`;
    routing = '        if (page >= sizeof(slot_owner)/sizeof(slot_owner[0])) return SNOW_AOT_UNMAPPED;\n' +
        '        int32_t region = slot_owner[page];\n' +
        (mixed.length ? `        if (region < 0) region = mixed_owner[-region - 1][state->pc & ${(1 << shift) - 1}u];\n` : '') +
        '        if (!region) return SNOW_AOT_UNMAPPED;\n        page = region;\n';
}
dispatch += table + '};\nint SnowAotRun(SnowAotState *state, uint32_t budget) {\n'
    + '    if (!SnowBeginRun(state, budget)) return SNOW_AOT_BUDGET;\n'
    + (track ? '    SnowTrainTransfer(UINT32_MAX, state->pc, state->irq_depth ? 3u : 4u);\n' : '')
    + (useRegions ? '    unsigned handoff = 1;\n' : '')
    + '    for (;;) {\n        uint32_t page = state->pc >> ' + shift + ';\n'
    + (useRegions ? routing : '        if (page >= sizeof(pages)/sizeof(pages[0]) || !pages[page]) return SNOW_AOT_UNMAPPED;\n')
    + `        int status = pages[page](state${handoffArg});\n`
    + (useRegions ? '        handoff = status != SNOW_CONTINUE_DIRECT;\n        if (handoff && status != SNOW_CONTINUE) return status;\n' :
        '        if (status != SNOW_CONTINUE) return status;\n') + '    }\n}\n'
    + source.slice(tail);
mkdirSync(output, {recursive:true});
for (const [file, code] of units) writeFileSync(join(output, file), code);
writeFileSync(join(output, 'dispatch.c'), dispatch);
console.log(blocks.length, 'instructions,', pages.size, useRegions ? 'regions,' : 'pages,', units.size, 'units');

const files = ['dispatch.c', 'snow_firmware.c', ...units.keys()];
if (dispatchHits) console.log('Dispatch pruning:', dispatchHits.size, 'hits', pruned);
writeFileSync(join(output, 'sources.cmake'), 'set(snow_sources\n    ' + files.join('\n    ') + '\n)\n' +
    (dispatchHits ? 'set(SNOW_HAS_DISPATCH_PROFILE ON)\n' : ''));
writeFileSync(join(output, 'layout.json'),
    JSON.stringify({ hotPages, fastPaths, ...(dispatchHits ? { pruned } : {}), blockLengths, localState, loopLengths, elidedCcrUpdates, deferredCcrLoops,
        residentBlocks, residentLoops, ramLoops, linearBlocks, constantRamSites, deferredCcrBlocks, foldedFlags, alignedMacs,
        deferredCheckpoints, ...(useRegions ? { controlLayout: {...layout.stats, mixedSlots: slots.size -
            [...localSlots.values()].reduce((sum, list) => sum + list.length, 0), direct: Object.fromEntries(direct)} } :
            { jumpLayout: {...layout.stats, direct: Object.fromEntries(direct)} }), graphs: graphLayouts }, null, 2) + '\n');
