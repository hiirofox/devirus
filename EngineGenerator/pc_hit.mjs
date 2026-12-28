import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {basename, dirname} from 'node:path';

// Tool-only ABI. The caller owns the source slot so musttail calls can forward it.
const [input, output] = process.argv.slice(2);
let source = readFileSync(input, 'utf8').replace(
    /(\bsnow_page_\d+\(SnowAotState \*(?:restrict )?(?:state)?(?:, unsigned(?: handoff)?)?)\)/g, '$1, unsigned *from_pc)');
if (basename(input) === 'dispatch.c') {
    source = source.replace(/(\(\*const pages\[\]\)\(SnowAotState \*(?:, unsigned)?)\)/, '$1, unsigned *)')
        .replace(/    for \(;;\) \{\s+uint32_t page = state->pc/, '    unsigned origin = ~0u;\n    for (;;) {\n        uint32_t page = state->pc')
        .replace(/pages\[page\]\(state(?:, handoff)?\)/, call => call.slice(0, -1) + ', &origin)');
    if (!source.includes('unsigned origin') || !source.includes('&origin')) throw Error('Unknown dispatcher');
} else {
    let current;
    // Only transfers which actually re-enter dispatch count. Never update the
    // origin on a direct goto pcNNN, or use the already overwritten state->pc.
    source = source.replace(/^(?:pc(\d+)(?:_\d+)?:(?: \{|(?=\r?\n#endif))|snow_exact_(\d+):;|snow_graph_\w+:;)|do \{ (?=(?:if \(\((?:state->pc|snow_pc) >> \d+\) == \d+u\) goto dispatch;|(?:state->pc|snow_pc) = \d+u; [^\n}]*?(?:SNOW_CONTINUE|musttail)))|\/\* dispatch-from (\d+) \*\//gm,
        (match, pc, retry, graph) => {
            if (graph) return '*from_pc = ' + graph + 'u;';
            if (!match.startsWith('do ')) {
                current = pc ?? retry;
                return match;
            }
            if (!current) throw Error('Missing source PC in ' + input);
            return match + '*from_pc = ' + current + 'u; ';
        })
        .replace(/return snow_page_\d+\(state(?:, [01]u)?\)/g, call => call.slice(0, -1) + ', from_pc)')
        // A refill that takes an IRQ has no DSP branch source. Do not
        // attribute the vector to a previous dispatch in the same run.
        .replaceAll('if (rc != SNOW_REFILLED) return rc;',
            'if (rc != SNOW_REFILLED) { *from_pc = ~0u; return rc; }')
        .replace(/^dispatch:\r?\n(?=(?:    if \([^\n]*return SNOW_HOST_YIELD;\r?\n)?    switch \((state->pc|snow_pc)\))/gm,
            (label, pc) => label + '#if SNOW_PC_HIT_TEST\n    snow_pc_hit_test(' + pc + ', *from_pc);\n#endif\n')
        .replace(/^entry:\r?\n(?=    switch \(state->pc\))/gm,
            label => label + '#if SNOW_PC_HIT_TEST\n    snow_pc_hit_test(state->pc, *from_pc);\n#endif\n');
    if (/^dispatch:\r?\n    switch/m.test(source)) throw Error('Unknown dispatch layout: ' + input);
    source = 'extern void snow_pc_hit_test(unsigned, unsigned);\n' + source;
}
mkdirSync(dirname(output), {recursive:true});
writeFileSync(output, source);
