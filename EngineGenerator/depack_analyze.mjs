import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { collectSmc } from './smc_training.mjs';
import { readGuestProfile } from './split/guest_profile.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const work = join(root, 'work');
const dispatchFile = join(root, '../train_collect/pc_hit.txt');
const jumpFile = join(root, '../train_collect/jump_graph.txt');
const prune = process.env.SNOW_PC_HIT_OPTIM === '1' && existsSync(dispatchFile) &&
    readFileSync(dispatchFile, 'utf8').trim().length > 0;
const [stage = 'all', jobs = process.env.CMAKE_BUILD_PARALLEL_LEVEL || '2', timeout = '1800'] = process.argv.slice(2);
if (!['prepare', 'reference', 'profile', 'release', 'pgo', 'validate', 'publish', 'all'].includes(stage) ||
    !/^\d+$/.test(jobs) || Number(jobs) < 1 || !/^\d+$/.test(timeout) || Number(timeout) < 1) {
    throw Error('Usage: depack_analyze [prepare|reference|profile|release|pgo|validate|publish|all] [jobs] [timeout_seconds]');
}
mkdirSync(work, { recursive: true });
const exe = process.platform === 'win32' ? '.exe' : '';
const hotPages = [2, 5, 4, 1, 8, 681, 6, 690, 0, 635, 7, 10, 3, 689];
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

function buildInputs(source) {
    const manifest = readFileSync(join(source, 'sources.cmake'), 'utf8');
    return readdirSync(join(root, 'runtime')).concat(
        manifest.match(/\w+\.c/g), 'CMakeLists.txt', 'sources.cmake');
}

function sourceHash(source) {
    return sha256(JSON.stringify(buildInputs(source).sort().map(file => [file, sha256(readFileSync(join(source, file)))])));
}

function run(command, args, env = process.env) {
    const r = spawnSync(command, args, { env, stdio: 'inherit', timeout: Number(timeout) * 1000 });
    if (r.error || r.status !== 0) throw Error(`${command} ${args.join(' ')}: ${r.error ?? r.status ?? r.signal}`);
}

function prepare(mode, name = mode, pages = hotPages, pcProfile, smc) {
    const source = join(work, name);
    run(process.execPath, [join(root, 'generate.mjs'), mode, source], smc ? {...process.env, SNOW_SMC_PROFILE:smc} : process.env);
    run(process.execPath, [join(root, 'split/split.mjs'), join(source, 'snow.c'), source, mode === 'release' ? '20' : '16',
        ...pages.map(String), ...(mode === 'release' ? ['--blocks'] : []),
        ...(pcProfile ? ['--pc-profile=' + pcProfile] : []),
        ...(name === 'tracked' ? ['--track'] : [])],
        {...process.env, SNOW_DISPATCH_PROFILE: mode === 'release' && prune ? dispatchFile : '',
            SNOW_JUMP_GRAPH: mode === 'release' && existsSync(jumpFile) ? jumpFile : ''});
}

function build(name, mode, target, configure = []) {
    const dir = join(work, 'build-' + name);
    run('cmake', ['-S', join(root, 'train'), '-B', dir, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
        '-DSNOW_ENGINE=' + join(work, mode), '-DSNOW_PC_HIT_OPTIM=' + (mode === 'release' && prune ? 'ON' : 'OFF'), ...configure]);
    buildTarget(name, target);
    return dir;
}

function buildTarget(name, target) {
    run('cmake', ['--build', join(work, 'build-' + name), '--parallel', jobs, '--target', target]);
}

function train(name, env) {
    run(join(work, 'build-' + name, 'snow_train' + exe), [], env);
}

function verify(name) {
    buildTarget(name, 'snow_verify');
    const output = join(work, name + '.f32');
    run(join(work, 'build-' + name, 'snow_verify' + exe), [output]);
    return output;
}

function profileLayout() {
    const hits = join(work, 'pc-hits.txt');
    const smc = collectSmc(work, join(work, 'build-tracked', 'snow_train' + exe), hits,
        Number(timeout) * 1000, profile => {
            prepare('reference', 'tracked', [], undefined, profile);
            build('tracked', 'tracked', 'snow_train', ['-DSNOW_TRACK=ON', '-DSNOW_OPT_LEVEL=1']);
        }, process.env.SNOW_SMC_SEED);
    const pages = new Map();
    for (const [pc, count] of readGuestProfile(hits).hits) {
        const page = pc >>> 9;
        pages.set(page, (pages.get(page) ?? 0) + count);
    }
    const ranked = [...pages].sort((a, b) => b[1] - a[1]);

    // Preserve the guest hot set, then add expensive pages that guest
    // instruction counts miss. Input is a snapshot, never a build-directory
    // dependency. Only pages actually reached in this train run qualify.
    const hostProfile = JSON.parse(readFileSync(join(root, 'host_pages.json'), 'utf8'));
    const selected = ranked.slice(0, hotPages.length).map(([page]) => page);
    for (const [page, percent] of hostProfile.pages) {
        if (pages.has(page) && percent >= 1.5 && !selected.includes(page)) selected.push(page);
    }

    prepare('release', 'release', selected, hits, smc);
    copyFileSync(smc, join(work, 'release', 'smc-profile.json'));
    prepare('reference', 'reference', hotPages, undefined, smc);
    build('reference', 'reference', 'snow_verify');
    writeFileSync(join(work, 'release', 'hotness.json'), JSON.stringify({ selected, pages: ranked, hostProfile }, null, 2) + '\n');
}

function validate(candidate) {
    const reference = readFileSync(verify('reference'));
    const actual = readFileSync(verify(candidate));
    if (!reference.equals(actual)) {
        const end = Math.min(reference.length, actual.length);
        let byte = 0;
        while (byte < end && reference[byte] === actual[byte]) ++byte;
        let maxError = 0;
        for (let i = 0; i + 4 <= end; i += 4) {
            maxError = Math.max(maxError, Math.abs(actual.readFloatLE(i) - reference.readFloatLE(i)));
        }
        throw Error(`PCM differs at float ${byte >>> 2} (byte ${byte}), lengths ${reference.length}/${actual.length}, max absolute error ${maxError}`);
    }
    let peak = 0;
    for (let i = 0; i < actual.length; i += 4) {
        const sample = actual.readFloatLE(i);
        if (!Number.isFinite(sample)) throw Error(`Non-finite PCM at float ${i >>> 2}`);
        peak = Math.max(peak, Math.abs(sample));
    }
    if (peak === 0) throw Error('PCM is silent');
    const hash = sha256(actual);
    console.log(`PCM bitwise identical, ${actual.length / 8} frames, SHA-256 ${hash}`);
    return { frames: actual.length / 8, sha256: hash };
}

function pgo() {
    const source = join(work, 'release');
    const before = sourceHash(source);
    const dir = build('instrumented', 'release', 'snow_train', ['-DSNOW_INSTRUMENT=ON']);
    const raw = join(work, 'snow.profraw');
    train('instrumented', { ...process.env, LLVM_PROFILE_FILE: raw });
    const compiler = readFileSync(join(dir, 'CMakeCache.txt'), 'utf8').match(/^CMAKE_C_COMPILER:[^=]+=(.+)$/m)?.[1].trim();
    if (!compiler) throw Error('Clang path is missing from CMakeCache.txt');
    const version = spawnSync(compiler, ['-dumpversion'], { encoding: 'utf8' }).stdout?.trim().split('.')[0];
    const local = join(dirname(compiler), 'llvm-profdata' + exe);
    const versioned = join(dirname(compiler), 'llvm-profdata-' + version + exe);
    const profdata = existsSync(versioned) ? versioned : existsSync(local) ? local : 'llvm-profdata' + exe;
    const profile = join(work, 'snow.profdata');
    run(profdata, ['merge', '-o', profile, raw]);
    build('pgo', 'release', 'virus_abi', ['-DSNOW_PROFILE=' + profile]);
    if (sourceHash(source) !== before) throw Error('Release sources changed during PGO');
    const toolchain = spawnSync(compiler, ['--version'], { encoding: 'utf8' });
    if (toolchain.status !== 0) throw Error('Failed to identify the compiler');
    writeFileSync(join(work, 'pgo.json'), JSON.stringify({
        sourceSha256: before, profileSha256: sha256(readFileSync(profile)), compiler: toolchain.stdout.trim(),
        flags: ['-O3', '-ffast-math', '-march=native', '-fprofile-use'], pcHitOptim: prune
    }, null, 2) + '\n');
}

function verifiedPgo() {
    const meta = JSON.parse(readFileSync(join(work, 'pgo.json'), 'utf8'));
    if (sourceHash(join(work, 'release')) !== meta.sourceSha256 ||
        sha256(readFileSync(join(work, 'snow.profdata'))) !== meta.profileSha256) {
        throw Error('Release sources or profile differ from the completed PGO build');
    }
    return meta;
}

function publish() {
    const src = join(work, 'release');
    const meta = verifiedPgo();
    const baseline = process.env.SNOW_PCM_BASELINE;
    const skipPcm = process.env.SNOW_SKIP_PCM_VERIFY === '1';
    if (skipPcm && baseline) throw Error('SNOW_SKIP_PCM_VERIFY cannot be combined with SNOW_PCM_BASELINE');
    const pcm = skipPcm ? null : validate('pgo');
    if (baseline && sha256(readFileSync(baseline)) !== pcm.sha256) {
        throw Error('Candidate PCM differs from SNOW_PCM_BASELINE');
    }
    const dst = join(work, 'publish-' + Date.now());
    const engine = resolve(root, '../engine');
    mkdirSync(dst);
    const files = buildInputs(src).concat('devirusConfig.cmake', 'cfg.json', 'layout.json');
    for (const file of ['hotness.json', 'smc-profile.json']) if (existsSync(join(src, file))) files.push(file);
    for (const file of files) copyFileSync(join(src, file), join(dst, file));
    copyFileSync(join(work, 'snow.profdata'), join(dst, 'snow.profdata'));
    writeFileSync(join(dst, 'validation.json'), JSON.stringify({
        pcm, ...meta, embeddedFirmwareSourceSha256: sha256(readFileSync(join(dst, 'snow_firmware.c')))
    }, null, 2) + '\n');
    run('cmake', ['--install', join(work, 'build-pgo'), '--prefix', join(dst, 'native')]);
    const previous = dst + '-previous';
    if (existsSync(engine)) renameSync(engine, previous);
    try {
        renameSync(dst, engine);
    } catch (error) {
        if (existsSync(previous)) renameSync(previous, engine);
        throw error;
    }
    console.log('Published ' + engine);
}

if (stage === 'prepare') {
    prepare('reference');
    prepare('release');
}
if (stage === 'reference') build('reference', 'reference', 'snow_verify');
if (stage === 'profile' || stage === 'all') profileLayout();
if (stage === 'release') build('release', 'release', 'snow_verify');
if (stage === 'pgo' || stage === 'all') pgo();
if (stage === 'validate') {
    const candidate = existsSync(join(work, 'pgo.json')) &&
        existsSync(join(work, 'build-pgo', 'CMakeCache.txt')) ? 'pgo' : 'release';
    if (candidate === 'pgo') verifiedPgo();
    validate(candidate);
}
if (stage === 'all' || stage === 'publish') publish();
