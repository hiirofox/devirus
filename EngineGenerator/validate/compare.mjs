import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [native, asmjit, repeats = '5', ...extra] = process.argv.slice(2);
if (!native || !asmjit || extra.length || !/^[1-9]\d*$/.test(repeats) || !Number.isSafeInteger(Number(repeats))) {
    throw Error('Usage: node compare.mjs native_snow_verify asmjit_snow_verify [repeats]');
}
const routes = [
    { name: 'devirus-native', exe: resolve(native), cpu: [], wall: [] },
    { name: 'asmjit', exe: resolve(asmjit), cpu: [], wall: [] },
];
let workload;
for (let round = 0; round < Number(repeats); ++round) {
    for (let i = 0; i < routes.length; ++i) {
        const route = routes[(round + i) % routes.length];
        const run = spawnSync(route.exe, ['-'], { encoding: 'utf8', timeout: 120000 });
        if (run.status !== 0) throw Error(`${route.name}: ${run.error ?? (run.stderr.trim() || run.signal || run.status)}`);
        const output = run.stdout.trim();
        const field = name => output.match(new RegExp(`\\b${name}=(\\d+(?:\\.\\d+)?)(?:\\s|$)`))?.[1];
        const frames = Number(field('frames')), audio = Number(field('audio_s'));
        const cpu = Number(field('cpu_percent')), wall = Number(field('wall_s'));
        if (!(frames > 0 && audio > 0 && cpu >= 0 && wall > 0) ||
            ![frames, audio, cpu, wall].every(Number.isFinite)) {
            throw Error(`${route.name}: invalid snow_verify output: ${output}`);
        }
        workload ??= { frames, audio };
        if (frames !== workload.frames || audio !== workload.audio) {
            throw Error(`${route.name}: workload mismatch: ${frames} frames / ${audio}s`);
        }
        route.cpu.push(cpu);
        route.wall.push(wall);
        console.log(`round=${round + 1} engine=${route.name} ${output}`);
    }
}
function stats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return { median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
        min: sorted[0], max: sorted.at(-1) };
}
const format = ({ median, min, max }, unit) => `${median.toFixed(3)}${unit} (${min.toFixed(3)}–${max.toFixed(3)}${unit})`;
for (const route of routes) {
    console.log(`${route.name} median CPU=${format(stats(route.cpu), '%')}; wall=${format(stats(route.wall), 's')}`);
}
console.log(`devirus-native minus asmjit: ${(stats(routes[0].cpu).median - stats(routes[1].cpu).median).toFixed(3)} percentage points`);
