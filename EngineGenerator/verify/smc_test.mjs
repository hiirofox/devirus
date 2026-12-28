// node EngineGenerator/verify/smc_test.mjs (clang with SDK environment)
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { collectSmc } from '../smc_training.mjs';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { specialize, semantic } from '../smc.mjs';
import { emitC } from '../c_backend.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = join(root, 'work', 'smc-test');
mkdirSync(cwd, {recursive:true});
const image = [0x240100, 0x44f400, 1, 0x014180, 0x0140c0, 1, 0x0c0000];
const observations = [0,1,3,4,6].map(pc => ({pc, word:image[pc], extension:0}));
for (let n = 0; n < 256; ++n)
    observations.push({pc:0, word:0x240000 | n << 8, extension:0});
observations.push({pc:0, word:0, extension:0});
const cfg = specialize(pc => image[pc], 0, [], [], new Map(), observations);
assert.equal(cfg.instructions.find(i => !i.pc).patches.length, 1);
assert.notEqual(semantic(0x240100).opc, semantic(0x250100).opc);
const harness = `
#include <stdio.h>
int SnowDmaCopy(SnowAotState *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
#define CHECK(test) do { if (!(test)) { fprintf(stderr,"line %d failed: %s\\n", __LINE__, #test); return 1; } } while (0)
int main(void) {
    uint32_t p[] = {${image.join(',')}};
    SnowInstruction slots[7] = {0};
    SnowAotState s = {0};
    s.program = slots;
    s.p_memory = (SnowAotMemory){p, 7};
    for (unsigned n = 0; n < 256; ++n) {
        s.registers[5] = 0x240000 | n << 8;
        CHECK(!SnowMemoryAbs(&s, 0, 2, 1, 5));
        CHECK(slots[0].opc == 0x240000 && slots[0].ope == (n << 8));
        s.pc = 0;
        CHECK(!SnowAotRun(&s,1) && s.registers[4] == (n << 16));
    }
    p[2] = 0x876543;
    CHECK(!SnowAotRun(&s,1) && s.registers[4] == p[2]);
    p[3] = 0x014580;
    p[5] = 0xfffffe;
    CHECK(!SnowAotRun(&s,2) && s.accumulators[0] == (3u << 24));
    p[6] = 0x0c0001;
    CHECK(!SnowAotRun(&s,1) && s.pc == 1);
    p[2] = 0;
    CHECK(SnowDmaCopy(&s, 2, 2, 2, 0, 1, 1) && slots[0].opc == 0);
    s.pc = 0;
    CHECK(!SnowAotRun(&s,1) && s.registers[4] == 0x876543);
    p[0] = 0x250000;
    s.pc = 0;
    CHECK(SnowAotRun(&s,1) == SNOW_AOT_CODE_CHANGED);
    return 0;
}
`;
for (const verify of [true,false]) {
    writeFileSync(join(cwd,'test.c'), emitC(cfg,'SnowAotRun',{verify}) + harness);
    const exe = join(cwd, process.platform === 'win32' ? 'test.exe' : 'test');
    for (const [cmd,args] of [[process.env.CC || 'clang', ['-O2','-I',join(root,'runtime'),
        'test.c',join(root,'runtime','dsp_runtime.c'),'-o',exe]], [exe,[]]]) {
        const r = spawnSync(cmd,args,{cwd,stdio:'inherit'});
        if (r.error || r.status !== 0) throw r.error ?? Error(cmd + ' failed');
    }
}
console.log('SMC reference and release OK');

// No seeds. First fetch discovers a new PC, second pass sees a new
// semantic class at the same PC, third pass accepts every immediate.
const exe = join(cwd, process.platform === 'win32' ? 'train.exe' : 'train');
copyFileSync(join(root,'runtime','dsp_runtime.c'),join(cwd,'dsp_runtime.c'));
writeFileSync(join(cwd,'train.c'), `
#include <stdio.h>
#include <stdlib.h>
#include <inttypes.h>
#include "smc.h"
int snow_new_fetch;
void SnowTrainTransfer(uint32_t from, uint32_t to, unsigned kind) {
    (void)from;
    (void)to;
    (void)kind;
}
int main(void) {
    uint32_t p[2] = {0,0x0c0000};
    SnowAotState s = {0};
    s.p_memory = (SnowAotMemory){p,2};
    atexit(dump_smc);
    for (unsigned reg = 4; reg <= 5; ++reg)
        for (unsigned v = 0; v < 256; ++v) {
            s.pc = 0;
            p[0] = 0x200000 | (reg << 16) | (v << 8);
            if (SnowAotRun(&s,1)) return snow_new_fetch ? 2 : 1;
            if (s.registers[reg] != (v << 16)) return 1;
        }
    return 0;
}
`);
let passes = 0;
const report = collectSmc(cwd,exe,join(cwd,'hits'),10000, path => {
    ++passes;
    const raw = path ? JSON.parse(readFileSync(path)).observations : [];
    const model = specialize(pc => [0,0xc0000][pc],0,[],[],new Map(),raw);
    writeFileSync(join(cwd,'cfg.json'),JSON.stringify(model));
    writeFileSync(join(cwd,'snow.c'),emitC(model,'SnowAotRun'));
    const commands = [
        [process.execPath,[join(root,'split','split.mjs'),join(cwd,'snow.c'),cwd,'1','--track']],
        [process.env.CC || 'clang',['-O1','-I',join(root,'runtime'),'-I',join(root,'train'),
            'train.c','part_0.c','dispatch.c','dsp_runtime.c','-o',exe]]
    ];
    for (const [cmd,args] of commands) {
        const r = spawnSync(cmd,args,{cwd,stdio:'inherit'});
        if (r.error || r.status !== 0) throw r.error ?? Error(cmd + ' failed');
    }
});
assert.equal(passes,3);
assert.deepEqual(JSON.parse(readFileSync(report)).sites,{'000000':{'240000':256,'250000':256}});
console.log('SMC discovery and retraining OK');
