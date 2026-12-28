import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const rate = 44100, seed = 0x71af2305, cycleSeconds = 20;
const file = path => new URL(path, import.meta.url);
const nativePackage = process.env.SNOW_BENCH_NATIVE_PACKAGE ?? fileURLToPath(file('../engine/'));
const nativeRunner = process.env.SNOW_BENCH_NATIVE_RUNNER ?? fileURLToPath(file('build/bench_native.exe'));
const asmjitRunner = fileURLToPath(file('build/bench_asmjit.exe'));
const args = process.argv.slice(2);
const fixedAudio = args[0] === '--audio-seconds';
const named = args[0] === '--seconds' || fixedAudio;
if (named) args.shift();
const seconds = Number(args[0] ?? 10);
if (args.length > 1 || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483647 ||
    (named && !args.length)) {
    console.error('Usage: node bench/bench.mjs [N | --seconds N | --audio-seconds N]  (default 10 wall seconds)');
    process.exit(2);
}

function checkInputs() {
    const firmware = readFileSync(file('../firmware/snow_command_stream_be.bin'));
    for (const [source, runner, library] of [
        [join(nativePackage, 'snow_firmware.c'), nativeRunner, join(nativePackage, 'native/lib/virus_abi.lib')],
        [file('../sd88me_route/build/generated/firmware.inl'), asmjitRunner, file('build/route/virus_sd88me.lib')]
    ]) {
        const exe = statSync(runner);
        if ([library, source, file('runner.cpp'), file('../mintest/virus_presets.h')].some(path => statSync(path).mtimeMs > exe.mtimeMs))
            throw Error('Stale runner at ' + runner);
        let offset = 0;
        for (const [word] of readFileSync(source, 'utf8').matchAll(/0x[0-9a-f]{6}/gi)) {
            if (offset + 3 > firmware.length || Number(word) !== firmware.readUIntBE(offset, 3))
                throw Error('Firmware mismatch in ' + source + ' at byte ' + offset);
            offset += 3;
        }
        if (offset !== firmware.length) throw Error('Firmware length mismatch in ' + source);
    }
}

// Generate each slice once and send the exact same commands to both engines.
function workload(count) {
    let state = seed, now = 0, nextEvent = 0, nextPreset = 0, preset = -1;
    function random(lo, hi) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return lo + Math.floor((state >>> 0) * (hi - lo + 1) / 4294967296);
    }
    const held = new Map();
    const stats = { presets: 0, messages: 0, peak: 0 };
    function slice() {
        const end = now + rate / 10;
        const commands = [];
        function midi(s, a, b) {
            commands.push('M', s, a, b);
            ++stats.messages;
        }
        while (now < end) {
            for (const [key, note] of held) {
                if (note.off === now) {
                    midi(128, key, random(0, 127));
                    held.delete(key);
                }
            }
            if (now === nextPreset) {
                // Stress same-frame Note Off, full Single load and retrigger.
                for (const key of held.keys()) midi(128, key, 0);
                let index;
                do index = random(0, count - 1); while (index === preset);
                preset = index;
                commands.push('P', preset);
                ++stats.presets;
                for (const [key, note] of held) midi(144, key, note.vel);
                nextPreset += 2 * rate;
            }
            if (now === nextEvent) {
                const op = random(0, 99);
                if (!held.size || (held.size < 32 && op < 62)) {
                    let key;
                    do key = random(24, 108); while (held.has(key));
                    const vel = random(1, 127);
                    held.set(key, { vel, off: now + random(rate * 2 / 5, rate * 12) });
                    midi(144, key, vel);
                    stats.peak = Math.max(stats.peak, held.size);
                } else if (op < 78) {
                    midi(224, random(0, 127), random(0, 127));
                } else if (op < 90) {
                    const cc = [1, 2, 4, 7, 10, 11, 71, 72, 73, 74, 91, 93];
                    midi(176, cc[random(0, cc.length - 1)], random(0, 127));
                } else {
                    midi(160, [...held.keys()][random(0, held.size - 1)], random(0, 127));
                }
                nextEvent += random(44, 8820);
            }
            let stop = Math.min(end, now + 441, nextPreset, nextEvent);
            for (const note of held.values()) stop = Math.min(stop, note.off);
            commands.push('B', stop - now);
            now = stop;
        }
        return commands.join(' ');
    }
    return { slice, stats, held };
}

// Repeat a bounded score so that longer runs exercise the same presets.
function score(count) {
    const { slice, stats, held } = workload(count);
    const chunks = [];
    let messages = 0;
    for (let i = 0; i < cycleSeconds * 10; ++i) {
        const commands = slice();
        chunks.push({ commands, messages: stats.messages - messages, peak: stats.peak });
        messages = stats.messages;
    }
    const release = [...held.keys()].map(key => 'M 128 ' + key + ' 0').join(' ');
    return { chunks, release, releaseCount: held.size };
}

const workers = [];
function launch(name, path) {
    const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    workers.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let error;
    child.on('error', e => { error = e; });
    child.stdin.on('error', e => { error = e; });
    return async command => {
        if (command) child.stdin.write(command + '\n');
        const row = await lines.next();
        if (row.done || error) throw Error(name + ': ' + (error?.message ?? 'runner stopped'));
        return row.value;
    };
}

async function run() {
    if (!!process.env.SNOW_BENCH_NATIVE_PACKAGE !== !!process.env.SNOW_BENCH_NATIVE_RUNNER)
        throw Error('Set both SNOW_BENCH_NATIVE_PACKAGE and SNOW_BENCH_NATIVE_RUNNER to select an archived baseline.');
    checkInputs();
    const engines = [launch('native', nativeRunner), launch('asmjit', asmjitRunner)];
    const counts = await Promise.all(engines.map(async e => Number(await e())));
    if (counts[0] !== counts[1] || !(counts[0] > 1)) throw Error('Preset table mismatch');
    const { chunks, release, releaseCount } = score(counts[0]);
    // Warm a separate preset and release its key before the timed sequence.
    const blocks = n => ' B 441'.repeat(n);
    for (const engine of engines) {
        await engine('P 0 M 144 60 100' + blocks(30) + ' M 128 60 0' + blocks(20));
    }
    for (const engine of engines)
        if (await engine('start') !== 'ready') throw Error('Warmup failed');
    console.log(`seed=0x${seed.toString(16)} ${fixedAudio ? 'audio' : 'wall'}=${seconds}s, alternating Native / AsmJit`);
    const begin = performance.now();
    let rounds = 0, elapsed = 0, messages = 0, peak = 0;
    const data = [];
    do {
        const index = rounds % chunks.length;
        const chunk = chunks[index];
        const restart = rounds > 0 && index === 0;
        const commands = restart ? release + ' ' + chunk.commands : chunk.commands;
        messages += chunk.messages + (restart ? releaseCount : 0);
        peak = Math.max(peak, chunk.peak);
        for (const i of [rounds % 2, 1 - rounds % 2]) {
            const row = (await engines[i](commands)).split(' ').map(Number);
            if (row.length !== 5 || !row.every(Number.isFinite) || row[0] !== (rounds + 1) * rate / 10)
                throw Error('Unexpected runner response: ' + row);
            data[i] = row;
        }
        ++rounds;
        elapsed = (performance.now() - begin) / 1000;
        if (process.stdout.isTTY)
            process.stdout.write('\r' + elapsed.toFixed(1) + 's   presets=' + Math.ceil(rounds / 20) + '   MIDI=' + messages);
    } while (fixedAudio ? rounds < seconds * 10 : elapsed < seconds);
    if (process.stdout.isTTY) console.log();
    const audio = data[0][0] / rate;
    console.log(`elapsed=${elapsed.toFixed(3)}s audio_each=${audio.toFixed(1)}s preset_changes=${Math.ceil(rounds / 20) - 1} MIDI=${messages} peak_keys=${peak}`);
    for (const [i, [frames, active, rms, wall, cpu]] of data.entries()) {
        const name = i ? 'AsmJit' : 'Native';
        console.log(`${name} CPU=${(cpu * 100 / audio).toFixed(3)}% cpu_s=${cpu.toFixed(3)} wall_s=${wall.toFixed(3)} active=${(100 * active / frames).toFixed(2)}% RMS=${rms.toFixed(6)}`);
        if (!active || !cpu) throw Error(name + ': silent output or insufficient timer resolution');
    }
    if (Math.abs(data[0][1] - data[1][1]) > data[0][0] * 0.01)
        console.warn('Warning: nonzero frame ratios differ by over 1 percentage point.');
    console.log('Native CPU saving vs AsmJit: ' + ((1 - data[0][4] / data[1][4]) * 100).toFixed(2) + '%');
}

try {
    await run();
} catch (e) {
    console.error(e.message);
    process.exitCode = 1;
} finally {
    for (const child of workers) child.stdin.end();
}
