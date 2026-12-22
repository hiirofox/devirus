import { readFileSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFirmware } from './firmware.mjs';
import { snowProfile } from './snow_profile.mjs';
import { emitC } from './c_backend.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const firmware = resolve(root, '../firmware');
const args = process.argv.slice(2);
const mode = args[0] ?? 'reference';
if (!['reference', 'release', 'unchecked'].includes(mode) || args.length > 2) {
    throw Error('Usage: node EngineGenerator/generate.mjs [reference|release|unchecked] [output]');
}
const output = args[1] ? resolve(args[1]) : resolve(root, 'work', mode);
const runtime = join(root, 'runtime');
const loaded = loadFirmware(firmware);
const { stream } = loaded;
const observations = process.env.SNOW_SMC_PROFILE
    ? JSON.parse(readFileSync(process.env.SNOW_SMC_PROFILE, 'utf8')).observations : [];
const main = snowProfile(loaded, firmware, observations);
const code = emitC(main, 'SnowAotRun', { verify: mode === 'reference' });
mkdirSync(output, { recursive: true });
for (const file of readdirSync(runtime)) {
    if (/\.(c|cpp|h)$/.test(file)) copyFileSync(join(runtime, file), join(output, file));
}
writeFileSync(join(output, 'snow.c'), code);
console.log(output);

for (const file of ['CMakeLists.txt', 'devirusConfig.cmake']) {
    copyFileSync(join(root, 'cmake', file), join(output, file));
}
const firmwareSource = ['#include <stddef.h>', '#include <stdint.h>', '',
    'const uint32_t snow_firmware_words[] = {'];
for (let offset = 0; offset < stream.length; offset += 8) {
    const row = Array.from(stream.subarray(offset, offset + 8), word => `0x${word.toString(16).padStart(6, '0')}u`);
    firmwareSource.push(`    ${row.join(', ')},`);
}
firmwareSource.push('};',
    'const size_t snow_firmware_word_count = sizeof(snow_firmware_words) / sizeof(snow_firmware_words[0]);', '');
writeFileSync(join(output, 'snow_firmware.c'), firmwareSource.join('\n'));
writeFileSync(join(output, 'cfg.json'), JSON.stringify(main, null, 2));
writeFileSync(join(output, 'sources.cmake'), 'set(snow_sources snow.c snow_firmware.c)\n');
