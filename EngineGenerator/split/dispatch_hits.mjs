import { readFileSync } from 'node:fs';

export function dispatchProfile(file) {
    const words = readFileSync(file, 'utf8').trim().split(/\s+/);
    if (words.some(s => !/^\d+$/.test(s) || Number(s) >= 1 << 20))
        throw Error('Expected nonempty decimal dispatch PCs in ' + file);
    return new Set(words.map(Number));
}

const guard = text => '#if (!SNOW_PC_HIT_OPTIM)\n' + text + '#endif\n';

export function pagePaths(entries, graph, hits, stats) {
    let cases = '', pending = '';
    for (const {pc} of entries) {
        const line = '    case ' + pc + ': goto pc' + pc + ';\n';
        if (hits && !hits.has(pc)) {
            pending += line;
            stats.cases++;
        } else {
            if (pending) cases += guard(pending);
            pending = '';
            cases += line;
        }
    }
    if (pending) cases += guard(pending);
    let code = entries.map(e => e.code).join('') + graph;
    if (!hits) return { cases, code };

    // Only a standalone final jump to the physically adjacent label can fall
    // through. Count every other reference, including graph and variant exits.
    const adjacent = /^    goto pc(\d+);\n(?=\}\npc\1: \{)/gm;
    const maybe = new Set();
    const refs = new Set();
    const rest = code.replace(adjacent, (line, pc) => {
        if (hits.has(+pc)) return line;
        maybe.add(+pc);
        return '';
    });
    for (const m of rest.matchAll(/\bgoto\s+pc(\d+)\b/g)) refs.add(+m[1]);
    code = code.replace(adjacent, (line, pc) => {
        if (!maybe.has(+pc)) return line;
        stats.jumps++;
        return guard(line);
    }).replace(/^pc(\d+): \{/gm, (line, pc) => {
        if (hits.has(+pc) || refs.has(+pc)) return line;
        stats.labels++;
        return guard('pc' + pc + ':\n') + '{';
    });
    return { cases, code };
}
