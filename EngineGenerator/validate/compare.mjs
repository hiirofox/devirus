import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [firmware, reference, candidate, jit, repeats = '3'] = process.argv.slice(2);
if (!firmware || !reference || !candidate || !jit || !/^[1-9]\d*$/.test(repeats)) {
    throw Error('Usage: node compare.mjs firmware reference_trainer candidate_trainer snow_jit_bench [repeats]');
}
const cases = [
    { name: 'reference', executable: reference, args: [firmware, '-', '--default-preset'] },
    { name: 'candidate', executable: candidate, args: [firmware, '-', '--default-preset'] },
    { name: 'jit', executable: jit, args: [firmware] },
];
for (const item of cases) item.seconds = [];
for (let i = 0; i < Number(repeats); ++i) {
    for (let j = 0; j < cases.length; ++j) {
        const item = cases[(i + j) % cases.length];
        const run = spawnSync(resolve(item.executable), item.args, { encoding: 'utf8', timeout: 120000 });
        if (run.status !== 0) throw Error(`${item.name}: ${run.error ?? run.stderr ?? run.status}`);
        const time = run.stdout.match(/\brender=([\d.]+)s\s*$/);
        if (!time) throw Error(`${item.name} did not report render time`);
        item.seconds.push(Number(time[1]));
        console.log(`run=${i + 1} engine=${item.name}\n${run.stdout.trimEnd()}`);
    }
}
for (const { name, seconds } of cases) {
    const sorted = seconds.toSorted((a, b) => a - b);
    const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
    console.log(`${name} median=${median.toFixed(6)}s range=${sorted[0]}–${sorted.at(-1)}s`);
}
