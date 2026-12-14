import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [, , input, output, count] = process.argv;
const source = readFileSync(input, 'utf8').replaceAll('\r\n', '\n');
const guard = source.indexOf('static const uint32_t SnowAotRunWriteMask');
const run = source.indexOf('int SnowAotRun(');
const start = source.search(/^pc\d+: \{/m);
const end = source.indexOf('suspend: return 0;', start);
const tail = source.indexOf('uint32_t SnowAotRunInterruptTarget', end);
if (!(guard > 0 && guard < run && run < start && start < end && end < tail)) throw Error('Unexpected SnowAotRun layout');
const common = source.slice(0, guard) + 'enum { SNOW_CONTINUE = -100 };\n';
const body = source.slice(start, end);
const blocks = [...body.matchAll(/^pc(\d+): \{/gm)];
const labels = new Set(blocks.map(m => Number(m[1])));
const cases = [...source.slice(run, start).matchAll(/case (\d+): goto pc(\d+);/g)];
if (!blocks.length || cases.length !== labels.size || labels.size !== blocks.length ||
    cases.some(m => m[1] !== m[2] || !labels.has(Number(m[1])))) throw Error('Snow PC table mismatch');
const shift = 9;
const pages = new Map();
for (const [i, m] of blocks.entries()) {
    const pc = Number(m[1]);
    const page = pc >>> shift;
    if (!pages.has(page)) pages.set(page, []);
    const code = body.slice(m.index, blocks[i+1]?.index).replace(/goto pc(\d+);/g, (edge, dest) => {
        if (!labels.has(Number(dest))) throw Error('Missing PC ' + dest);
        if ((dest >>> shift) === page) return edge;
        return 'do { state->pc = ' + dest + 'u; return state->instructions_left ? SNOW_CONTINUE : SNOW_AOT_BUDGET; } while (0);';
    }).replaceAll('goto dispatch;', 'do { if ((state->pc >> ' + shift + ') == ' + page + 'u) goto dispatch; return SNOW_CONTINUE; } while (0);');
    pages.get(page).push({pc, code});
}
const fnStart = source.indexOf('static inline int SnowAotRunWriteBlocked', guard);
if (fnStart <= guard || fnStart >= run) throw Error('Unexpected write guard');
const blocked = 'extern const uint32_t SnowAotRunWriteMask[];\n' + source.slice(fnStart, run);
const runtime = readFileSync(join(dirname(input), 'dsp_runtime.c'), 'utf8');
const helpers = /^(int|void|uint32_t|uint64_t) (\*?)(Snow\w+)\(/gm;
const aliases = [...new Set([...runtime.matchAll(helpers)].map(m => m[3]))].map(name => '#define ' + name + ' hot_' + name + '\n').join('');
const inline = aliases + runtime.replace(helpers, 'static inline __attribute__((always_inline)) $&') + '\n';
const units = Array.from({length:Number(count)}, () => common + blocked);
const hotUnits = new Map(process.argv.slice(5).map(page => [Number(page), common + inline + blocked]));
let dispatch = common + source.slice(guard, fnStart).replace(/^static /, '');
let table = 'static int (*const pages[])(SnowAotState *) = {\n';
for (const [page, entries] of pages) {
    const fn = 'snow_page_' + page;
    dispatch += 'int ' + fn + '(SnowAotState *);\n';
    table += '    [' + page + '] = ' + fn + ',\n';
    const index = page % units.length;
    const code = 'int ' + fn + '(SnowAotState *state) {\ndispatch:\n    switch (state->pc) {\n'
        + entries.map(({pc}) => '    case ' + pc + ': goto pc' + pc + ';\n').join('')
        + '    default: return SNOW_AOT_UNMAPPED;\n    }\n'
        + entries.map(e => e.code).join('') + source.slice(end, tail);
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
