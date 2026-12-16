import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [, , input, output, count, ...options] = process.argv;
const useBlocks = options.includes('--blocks');
const track = options.includes('--track');
const localState = options.includes('--locals');
const hotPages = options.filter(option => !['--blocks', '--track', '--locals'].includes(option)).map(Number);
if (track && useBlocks) throw Error('Track instruction counts in the reference layout');
if (localState && !useBlocks) throw Error('Local execution state requires the fixed-ABI layout');
if (!Number.isSafeInteger(Number(count)) || Number(count) < 1 ||
    hotPages.some(page => !Number.isSafeInteger(page) || page < 0)) {
    throw Error('Usage: node split.mjs input/snow.c output units [hot pages...] [--track|--blocks [--locals]]');
}
const source = readFileSync(input, 'utf8').replaceAll('\r\n', '\n');
const guard = source.indexOf('static const uint32_t SnowAotRunWriteMask');
const run = source.indexOf('int SnowAotRun(');
const start = source.search(/^pc\d+: \{/m);
const end = source.indexOf('suspend: return 0;', start);
const tail = source.indexOf('uint32_t SnowAotRunInterruptTarget', end);
if (!(guard > 0 && guard < run && run < start && start < end && end < tail)) throw Error('Unexpected SnowAotRun layout');
const common = source.slice(0, guard) + 'enum { SNOW_CONTINUE = -100 };\n' +
    (track ? 'extern uint64_t snow_hits[1u << 20];\n' : '');
const body = source.slice(start, end);
const blocks = [...body.matchAll(/^pc(\d+): \{/gm)];
const labels = new Set(blocks.map(m => Number(m[1])));
const cases = [...source.slice(run, start).matchAll(/case (\d+): goto pc(\d+);/g)];
if (!blocks.length || cases.length !== labels.size || labels.size !== blocks.length ||
    cases.some(m => m[1] !== m[2] || !labels.has(Number(m[1])))) throw Error('Snow PC table mismatch');
const shift = 9;
const pages = new Map();
const linearHelpers = new Set([
    'SnowControlRead', 'SnowControlWrite', 'SnowDisplacedAddress', 'SnowEaAddress',
    'SnowLoadDisplaced', 'SnowLuaAddress', 'SnowMemoryAbs', 'SnowMemoryEa', 'SnowMemoryEaLinear',
    'SnowMemoryLong', 'SnowModifierMemory', 'SnowMoveRegToReg', 'SnowReadMoveSource',
    'SnowRotateAccumulator', 'SnowStoreAccumulator', 'SnowStoreAccumulatorPostincrement',
    'SnowStoreDisplacedWord', 'SnowWriteMoveDest', 'SnowAotRunWriteBlocked',
]);
const blockLengths = {};

function addBlockPaths(entries) {
    const span = [];
    function flush() {
        if (span.length >= 2) {
            const length = span.length;
            const code = span.map(({ pc, body }, index) => {
                // Restore the exact fault PC and charges on unsupported operands.
                const refund = length - index - 1;
                const restore = `state->pc = ${pc}u; state->instructions_left += ${refund}u;`;
                return '{\n' + body
                    .replaceAll('goto unsupported;', `do { ${restore} goto unsupported; } while (0);`)
                    .replace(/return (\w+);/g, (_, status) => `do { ${restore} return ${status}; } while (0);`) + '}\n';
            }).join('');
            const first = span[0].entry;
            first.code = first.code.replace(/^(pc\d+: \{\n)/, '$1' +
                `    if (state->instructions_left >= ${length}u) {\n` +
                `        state->instructions_left -= ${length}u;\n` +
                code + `        goto pc${span.at(-1).next};\n    }\n`);
            blockLengths[length] = (blockLengths[length] ?? 0) + 1;
        }
        span.length = 0;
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
        if (span.length === 8 || (span.length && span.at(-1).next !== pc)) flush();
        span.push({ entry, pc, body: m[1], next: Number(m[2]) });
    }
    flush();
}

for (const [i, m] of blocks.entries()) {
    const pc = Number(m[1]);
    const page = pc >>> shift;
    if (!pages.has(page)) pages.set(page, []);
    let code = body.slice(m.index, blocks[i+1]?.index);
    if (track) {
        code = code.replaceAll('    state->instructions_left--;', `    state->instructions_left--;\n    ++snow_hits[${pc}u];`);
    }
    code = code.replace(/goto pc(\d+);/g, (edge, dest) => {
        if (!labels.has(Number(dest))) throw Error('Missing PC ' + dest);
        if ((dest >>> shift) === page) return edge;
        return 'do { state->pc = ' + dest + 'u; return state->instructions_left ? SNOW_CONTINUE : SNOW_AOT_BUDGET; } while (0);';
    }).replaceAll('goto dispatch;', 'do { if ((state->pc >> ' + shift + ') == ' + page + 'u) goto dispatch; return SNOW_CONTINUE; } while (0);');
    pages.get(page).push({pc, code});
}
const fnStart = source.indexOf('static inline int SnowAotRunWriteBlocked', guard);
if (fnStart <= guard || fnStart >= run) throw Error('Unexpected write guard');
// The fixed-firmware ABI keeps verify_program_words set for DMA semantics.
// Consequently the generated write guard only rejects an invalid address.
const blocked = useBlocks
    ? 'static inline int SnowAotRunWriteBlocked(SnowAotState *state, uint32_t address) {\n' +
        '    (void)state;\n    return address == UINT32_MAX;\n}\n'
    : 'extern const uint32_t SnowAotRunWriteMask[];\n' + source.slice(fnStart, run);
const runtime = readFileSync(join(dirname(input), 'dsp_runtime.c'), 'utf8');
const helpers = /^(int|void|uint32_t|uint64_t) (\*?)(Snow\w+)\(/gm;
const aliases = [...new Set([...runtime.matchAll(helpers)].map(m => m[3]))].map(name => '#define ' + name + ' hot_' + name + '\n').join('');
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
const inline = (useBlocks ? '#define SNOW_FIXED_ABI_MEMORY 1\n' : '') +
    aliases + runtime.replace(helpers, 'static inline __attribute__((always_inline)) $&') + '\n';
const units = Array.from({ length: Number(count) }, () => common + inline + blocked);
const hotUnits = new Map(hotPages.map(page => [page, common + inline + blocked + (useBlocks ? linearMemory : '')]));
let dispatch = common + (useBlocks ? '' : source.slice(guard, fnStart).replace(/^static /, ''));
if (track) dispatch += 'uint64_t snow_hits[1u << 20];\n';
let table = 'static int (*const pages[])(SnowAotState *) = {\n';
for (const [page, entries] of pages) {
    if (useBlocks) addBlockPaths(entries);
    const fn = 'snow_page_' + page;
    dispatch += 'int ' + fn + '(SnowAotState *);\n';
    table += '    [' + page + '] = ' + fn + ',\n';
    const index = page % units.length;
    // The ABI allocates the state and each backing memory separately.
    // The external P/X/Y aliases remain aliases of one another.
    const stateParam = useBlocks ? 'SnowAotState *restrict state' : 'SnowAotState *state';
    let body = 'dispatch:\n    switch (state->pc) {\n'
        + entries.map(({pc}) => '    case ' + pc + ': goto pc' + pc + ';\n').join('')
        + '    default: return SNOW_AOT_UNMAPPED;\n    }\n'
        + entries.map(e => e.code).join('') + source.slice(end, tail);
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
    const code = 'int ' + fn + '(' + stateParam + ') {\n' + body;
    if (hotUnits.has(page)) hotUnits.set(page, hotUnits.get(page) + code);
    else units[index] += code;
}
dispatch += table + '};\nint SnowAotRun(SnowAotState *state, uint32_t budget) {\n'
    + '    if (!SnowBeginRun(state, budget)) return SNOW_AOT_BUDGET;\n'
    + '    for (;;) {\n        uint32_t page = state->pc >> ' + shift + ';\n'
    + '        if (page >= sizeof(pages)/sizeof(pages[0]) || !pages[page]) return SNOW_AOT_UNMAPPED;\n'
    + '        int status = pages[page](state);\n        if (status != SNOW_CONTINUE) return status;\n    }\n}\n'
    + source.slice(tail);
mkdirSync(output, {recursive:true});
for (const [page, code] of hotUnits) writeFileSync(join(output, 'hot_' + page + '.c'), code);
for (const [i, code] of units.entries()) writeFileSync(join(output, 'part_' + i + '.c'), code);
writeFileSync(join(output, 'dispatch.c'), dispatch);
console.log(blocks.length, 'instructions,', pages.size, 'pages,', units.length + hotUnits.size, 'units');

const files = ['dispatch.c', 'snow_firmware.c', ...[...hotUnits.keys()].map(page => 'hot_' + page + '.c'),
    ...units.map((_, index) => 'part_' + index + '.c')];
writeFileSync(join(output, 'sources.cmake'), 'set(snow_sources\n    ' + files.join('\n    ') + '\n)\n');
writeFileSync(join(output, 'layout.json'), JSON.stringify({ hotPages, blockLengths, localState }, null, 2) + '\n');
