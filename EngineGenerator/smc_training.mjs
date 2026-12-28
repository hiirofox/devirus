import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { semantic } from './smc.mjs';

// Re-run the deterministic workload after discovering a previously static
// fetch or new OPC. Never merge counts from partial runs into the final pass.
export function collectSmc(work, executable, hits, timeout, build, seed) {
    const raw = join(work, 'smc-fetches.txt');
    const candidate = join(work, 'smc-candidate.json');
    const output = join(work, 'smc-profile.json');
    const examples = new Map();
    function observe(pc, word, extension, opc) {
        const branch = semantic(word).field === 4095 || word === 0xaf080 || word === 0xbf080;
        const key = `${pc}:${opc}` + (branch ? `:${word}:${extension}` : '');
        if (!examples.has(key)) examples.set(key, {pc, word, extension, opc});
    }
    if (seed) for (const { pc, word, extension, opc } of JSON.parse(readFileSync(seed, 'utf8')).observations) {
        observe(pc, word, extension, opc);
    }
    for (let pass = 0; pass < 32; ++pass) {
        build(pass ? candidate : seed);
        rmSync(raw, {force:true});
        const r = spawnSync(executable, [], {stdio:'inherit', timeout,
            env:{...process.env, SNOW_HITS:hits, SNOW_SMC_OUT:raw}});
        if (r.error || r.signal) throw r.error ?? Error(r.signal);
        const previous = examples.size;
        const counts = new Map();
        for (const line of readFileSync(raw,'utf8').trim().split(/\r?\n/).filter(Boolean)) {
            const [pc, word, extension, opc, count] = line.split(' ').map(Number);
            if (semantic(word).opc !== opc || !Number.isSafeInteger(count) || count < 1)
                throw Error('Bad SMC observation: ' + line);
            const k = pc + ':' + opc;
            counts.set(k, (counts.get(k) ?? 0) + count);
            observe(pc, word, extension, opc);
        }
        const sites = {};
        for (const [key, count] of counts) {
            const [pc, opc] = key.split(':').map(Number);
            (sites[pc.toString(16).padStart(6, '0')] ??= {})[opc.toString(16).padStart(6, '0')] = count;
        }
        const data = JSON.stringify({sites, observations:[...examples.values()]}, null, 2) + '\n';
        if (r.status === 0) {
            writeFileSync(output, data);
            console.log('SMC: ' + Object.keys(sites).length + ' active PCs, ' + counts.size + ' PC/OPC pairs');
            return output;
        }
        writeFileSync(candidate, data);
        if (r.status !== 2 || examples.size === previous)
            throw Error('Training stopped without a recoverable new fetch. See ' + candidate);
    }
    throw Error('SMC training did not converge in 32 passes');
}
