import { SNOW_EXTERNAL_BASE } from './firmware.mjs';

function signExtend(valExpr, bits) {
    const shift = 64 - bits;
    return `((int64_t)((uint64_t)(${valExpr}) << ${shift}) >> ${shift})`;
}

function emitMulImmC(lines, i) {
    const id = i.pc;
    const n = i.mulShift;
    const d = i.mulDstAcc;
    lines.push(
        `    if ((state->sr & 0x126000u) != 0) goto unsupported;`,
        `    int64_t misrc_${id} = (int64_t)((int32_t)(state->registers[${i.mulSrcReg}] << 8) >> 8);`,
        i.mulImm24
            ? `    int64_t miprod_${id} = (misrc_${id} * INT64_C(${(i.extension & 0x800000) ? (i.extension - 0x1000000) : i.extension})) << 1;`
            /* MPY/MAC S,#n,D scales by 2^-n: the hardware uses the
             * constant (0x800000 >> n) and one fractional post-shift. */
            : (n <= 24
                ? `    int64_t miprod_${id} = misrc_${id} << ${24 - n};`
                : `    int64_t miprod_${id} = misrc_${id} >> ${n - 24};`)
    );
    if (i.mulNegate) {
        lines.push(`    miprod_${id} = -miprod_${id};`);
    }
    if (i.mulAccumulate) {
        lines.push(
            `    uint64_t miold56_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
            `    int64_t misum_${id} = ${signExtend(`miold56_${id}`, 56)} + miprod_${id};`
        );
    } else {
        lines.push(`    int64_t misum_${id} = miprod_${id};`);
    }
    if (i.mulRound) {
        lines.push(
            `    misum_${id} += INT64_C(0x800000);`,
            `    if ((misum_${id} & INT64_C(0xffffff)) == 0) misum_${id} &= ~INT64_C(0x1000000);`,
            `    misum_${id} &= ~INT64_C(0xffffff);`
        );
    }
    emitAccFlagsC(lines, `mi${id}`, 'state->sr', `misum_${id}`, false);
    lines.push(
        `    state->accumulators[${d}] = accout_mi${id};`,
        `    state->sr = newsr_mi${id};`
    );
}

function emitMacC(lines, i, checkMode = true) {
    const id = i.pc;
    const readRegisters = [[4, 4], [6, 6], [5, 4], [7, 6], [4, 7], [6, 4], [5, 6], [7, 5]];
    if (checkMode) lines.push('    if ((state->sr & 0x126000u) != 0) goto unsupported;');
    const regs = readRegisters[(i.alu >>> 4) & 7];
    lines.push(
        `    int64_t macsrc0_${id} = (int64_t)((int32_t)(state->registers[${regs[0]}] << 8) >> 8);`,
        `    int64_t macsrc1_${id} = (int64_t)((int32_t)(state->registers[${regs[1]}] << 8) >> 8);`,
        `    uint64_t macold56_${id} = state->accumulators[${(i.alu >>> 3) & 1}] & UINT64_C(0x00ffffffffffffff);`,
        `    int64_t macsigned_${id} = ${signExtend(`macold56_${id}`, 56)};`,
        `    int64_t frac_${id} = (macsrc0_${id} * macsrc1_${id}) * 2;`,
        `    int64_t sum_${id} = ${i.alu & 2 ? `macsigned_${id}` : '0'} ${i.alu & 4 ? '-' : '+'} frac_${id};`,
        `    uint64_t accout_${id} = (uint64_t)sum_${id} & UINT64_C(0x00ffffffffffffff);`
    );
    if (i.alu & 1) {
        /* MACR/MPYR: convergent rounding at the 24-bit boundary with the
         * rounder scaled by the S1/S0 transfer scaling mode. */
        lines.push(
            `    {`,
            `        uint64_t rnd_${id} = 0x800000u;`,
            `        if (state->sr & 0x800u) rnd_${id} >>= 1;`,
            `        else if (state->sr & 0x400u) rnd_${id} <<= 1;`,
            `        uint64_t rndmask_${id} = (rnd_${id} << 1) - 1u;`,
            `        uint64_t rounded_${id} = (uint64_t)sum_${id} + rnd_${id};`,
            `        if (!(state->sr & 0x200000u) && (rounded_${id} & rndmask_${id}) == 0)`,
            `            rounded_${id} &= ~(rnd_${id} << 1);`,
            `        sum_${id} = (int64_t)(rounded_${id} & ~rndmask_${id});`,
            `        accout_${id} = (uint64_t)sum_${id} & UINT64_C(0x00ffffffffffffff);`,
            `    }`
        );
    }
    lines.push(
        `    int64_t sumwrap_${id} = ${signExtend(`accout_${id}`, 56)};`,
        `    uint32_t newsr_${id} = state->sr & 0xffffc1u;`,
        `    if (sum_${id} != sumwrap_${id}) newsr_${id} |= 66u;`,
        '    /* snow-ccr-nzue-begin */',
        `    /* snow-nzue-result accout_${id} */`,
        `    if (accout_${id} == 0) newsr_${id} |= 4u;`,
        `    if (sumwrap_${id} < 0) newsr_${id} |= 8u;`,
        `    unsigned fraction_${id} = 47u + ((state->sr >> 10) & 1u) - ((state->sr >> 11) & 1u);`,
        `    uint64_t extbound_${id} = (uint64_t)((sumwrap_${id} >> fraction_${id}) + 1);`,
        `    if (extbound_${id} > 1) newsr_${id} |= 32u;`,
        `    uint64_t pair_${id} = (accout_${id} >> (fraction_${id} - 1u)) & 3u;`,
        `    if (((pair_${id} + 1u) & 3u) < 2u) newsr_${id} |= 16u;`,
        '    /* snow-ccr-nzue-end */',
        `    state->accumulators[${(i.alu >>> 3) & 1}] = accout_${id};`,
        `    state->sr = newsr_${id};`
    );
}

function emitAccFlagsC(lines, id, srExpr, sumExpr, clearCarry = false) {
    lines.push(
        `    uint64_t accout_${id} = (uint64_t)(${sumExpr}) & UINT64_C(0x00ffffffffffffff);`,
        `    int64_t sumwrap_${id} = ${signExtend(`accout_${id}`, 56)};`,
        `    uint32_t newsr_${id} = (${srExpr}) & ${clearCarry ? '0xffffc0u' : '0xffffc1u'};`,
        `    if ((${sumExpr}) != sumwrap_${id}) newsr_${id} |= 66u;`,
        '    /* snow-ccr-nzue-begin */',
        `    /* snow-nzue-result accout_${id} */`,
        `    if (accout_${id} == 0) newsr_${id} |= 4u;`,
        `    if (sumwrap_${id} < 0) newsr_${id} |= 8u;`,
        `    unsigned fraction_${id} = 47u + (((${srExpr}) >> 10) & 1u) - (((${srExpr}) >> 11) & 1u);`,
        `    if ((uint64_t)((sumwrap_${id} >> fraction_${id}) + 1) > 1) newsr_${id} |= 32u;`,
        `    uint64_t pair_${id} = (accout_${id} >> (fraction_${id} - 1u)) & 3u;`,
        `    if (((pair_${id} + 1u) & 3u) < 2u) newsr_${id} |= 16u;`,
        '    /* snow-ccr-nzue-end */'
    );
}

function emitAluC(lines, id, alu) {
    if (!alu) return;
    lines.push(`    if ((state->sr & 0x126000u) != 0) goto unsupported;`);
    if ((alu & 0xe7) === 0x27) {
        lines.push(`    SnowRotateAccumulator(state, ${(alu >>> 3) & 1}u, ${(alu >>> 4) & 1}u);`);
        return;
    }
    if ((alu & 0xf7) === 0x23) {
        const d = (alu >>> 3) & 1;
        lines.push(
            `    uint64_t lsrraw_${id} = state->accumulators[${d}];`,
            `    uint64_t lsrmid_${id} = lsrraw_${id} & UINT64_C(0x00ffffff000000);`,
            `    uint32_t lsrc_${id} = (uint32_t)((lsrmid_${id} >> 24) & 1u);`,
            `    uint64_t lsrout_${id} = (lsrmid_${id} >> 1) & UINT64_C(0x00ffffff000000);`,
            `    state->accumulators[${d}] = (lsrraw_${id} & UINT64_C(0x00ff000000ffffff)) | lsrout_${id};`,
            `    uint32_t lsrsr_${id} = (state->sr & 0xfffff0u) | lsrc_${id};`,
            `    if (lsrout_${id} == 0) lsrsr_${id} |= 4u;`,
            `    state->sr = lsrsr_${id};`
        );
        return;
    }
    if ((alu & 0xf7) === 0x22 || (alu & 0xf7) === 0x33) {
        const d = (alu >>> 3) & 1;
        const logicalLeft = (alu & 0xf7) === 0x33;
        lines.push(
            `    uint64_t shraw_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
            `    uint32_t shc_${id} = (uint32_t)((shraw_${id} >> ${logicalLeft ? 47 : 0}) & 1u);`
        );
        if (logicalLeft) {
            lines.push(
                `    uint64_t shmid_${id} = (shraw_${id} << 1) & UINT64_C(0x00fffffe000000);`,
                `    state->accumulators[${d}] = (shraw_${id} & UINT64_C(0x00ff000000ffffff)) | shmid_${id};`,
                `    uint32_t shsr_${id} = (state->sr & 0xfffff0u) | shc_${id};`,
                `    if (shmid_${id} == 0) shsr_${id} |= 4u;`,
                `    if (shmid_${id} & UINT64_C(0x00800000000000)) shsr_${id} |= 8u;`,
                `    state->sr = shsr_${id};`
            );
        } else {
            lines.push(`    int64_t shdiff_${id} = ${signExtend(`shraw_${id}`, 56)} >> 1;`);
            emitAccFlagsC(lines, id, 'state->sr', `shdiff_${id}`, true);
            lines.push(
                `    state->accumulators[${d}] = accout_${id};`,
                `    state->sr = newsr_${id} | shc_${id};`
            );
        }
        return;
    }
    if ((alu & 0xf7) === 0x32) {
        const d = (alu >>> 3) & 1;
        lines.push(
            `    uint64_t aslraw_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
            `    uint32_t aslc_${id} = (uint32_t)((aslraw_${id} >> 55) & 1u);`,
            `    int64_t asldiff_${id} = ${signExtend(`aslraw_${id}`, 56)} << 1;`
        );
        emitAccFlagsC(lines, id, 'state->sr', `asldiff_${id}`, true);
        lines.push(
            `    state->accumulators[${d}] = accout_${id};`,
            `    state->sr = newsr_${id} | aslc_${id};`
        );
        return;
    }
    if ((alu & 0xf7) === 0x11) {
        const d = (alu >>> 3) & 1;
        lines.push(
            `    int64_t rnds_${id} = ${signExtend(`state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff)`, 56)};`,
            `    int64_t rndsum_${id} = rnds_${id} + INT64_C(0x800000);`,
            `    if ((rndsum_${id} & INT64_C(0xffffff)) == 0) rndsum_${id} &= ~INT64_C(0x1000000);`,
            `    int64_t rnddiff_${id} = rndsum_${id} & ~INT64_C(0xffffff);`
        );
        emitAccFlagsC(lines, id, 'state->sr', `rnddiff_${id}`, false);
        lines.push(
            `    state->accumulators[${d}] = accout_${id};`,
            `    state->sr = newsr_${id};`
        );
        return;
    }
    if ((alu & 0xf7) === 0x36 || (alu & 0xf7) === 0x26) {
        const d = (alu >>> 3) & 1;
        const isAbs = (alu & 0xf7) === 0x26;
        lines.push(`    int64_t negs_${id} = ${signExtend(`state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff)`, 56)};`);
        lines.push(`    int64_t negdiff_${id} = ${isAbs ? `negs_${id} < 0 ? -negs_${id} : negs_${id}` : `-negs_${id}`};`);
        emitAccFlagsC(lines, id, 'state->sr', `negdiff_${id}`, false);
        lines.push(
            `    state->accumulators[${d}] = accout_${id};`,
            `    state->sr = newsr_${id};`
        );
        return;
    }
    if ((alu & 0xf7) === 0x17) {
        const d = (alu >>> 3) & 1;
        lines.push(
            `    uint64_t notraw_${id} = state->accumulators[${d}];`,
            `    uint64_t notflip_${id} = (notraw_${id} & UINT64_C(0x00ffffff000000)) ^ UINT64_C(0x00ffffff000000);`,
            `    state->accumulators[${d}] = (notraw_${id} & UINT64_C(0x00ff000000ffffff)) | notflip_${id};`,
            `    uint32_t notsr_${id} = state->sr & 0xfffff1u;`,
            `    if (notflip_${id} == 0) notsr_${id} |= 4u;`,
            `    if (notflip_${id} & UINT64_C(0x00800000000000)) notsr_${id} |= 8u;`,
            `    state->sr = notsr_${id};`
        );
        return;
    }
    if (alu === 0x13 || alu === 0x1b) {
        const d = (alu >>> 3) & 1;
        lines.push(
            `    state->accumulators[${d}] = 0;`,
            `    state->sr = (state->sr & 0xffffd5u) | 20u;`
        );
        return;
    }
    if (alu === 0x03 || alu === 0x0b) {
        const d = (alu >>> 3) & 1;
        lines.push(`    int64_t tst_${id} = ${signExtend(`state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff)`, 56)};`);
        emitAccFlagsC(lines, id, 'state->sr', `tst_${id}`, false);
        lines.push(`    state->sr = newsr_${id};`);
        return;
    }
    if (alu === 0x01 || alu === 0x09) {
        const d = (alu >>> 3) & 1;
        lines.push(`    state->accumulators[${d}] = state->accumulators[${1 - d}];`);
        return;
    }
    if (alu === 0x02 || alu === 0x0a) {
        const d = (alu >>> 3) & 1;
        const sreg = 1 - d;
        lines.push(
            `    uint64_t ad56r_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
            `    int64_t ads_${id} = (${signExtend(`ad56r_${id}`, 56)}) >> 1;`,
            `    uint64_t ad56_${id} = (uint64_t)ads_${id} & UINT64_C(0x00ffffffffffffff);`,
            `    uint64_t as56_${id} = state->accumulators[${sreg}] & UINT64_C(0x00ffffffffffffff);`,
            `    int64_t ass_${id} = ${signExtend(`as56_${id}`, 56)};`,
            `    int64_t asum_${id} = ads_${id} + ass_${id};`
        );
        emitAccFlagsC(lines, id, 'state->sr', `asum_${id}`, true);
        lines.push(
            `    if (accout_${id} < ad56_${id}) newsr_${id} |= 1u;`,
            `    state->accumulators[${d}] = accout_${id};`,
            `    state->sr = newsr_${id};`
        );
        return;
    }
    if (alu === 0x10 || alu === 0x18 || alu === 0x14 || alu === 0x1c || alu === 0x05 || alu === 0x0d || (alu & 0xf7) === 0x16) {
        const subl = (alu & 0xf7) === 0x16;
        const isCmp = alu === 0x05 || alu === 0x0d;
        const d = (alu >>> 3) & 1;
        const s = 1 - d;
        const isSub = (alu & 4) !== 0 || isCmp;
        lines.push(
            `    uint64_t ad56_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
            `    uint64_t as56_${id} = state->accumulators[${s}] & UINT64_C(0x00ffffffffffffff);`,
            `    int64_t ads_${id} = ${signExtend(`ad56_${id}`, 56)};`,
            `    int64_t ass_${id} = ${signExtend(`as56_${id}`, 56)};`,
            `    int64_t asum_${id} = ${subl ? '2 * ' : ''}ads_${id} ${isSub ? '-' : '+'} ass_${id};`
        );
        emitAccFlagsC(lines, id, 'state->sr', `asum_${id}`, true);
        if (subl) {
            lines.push(`    newsr_${id} = (newsr_${id} & ~67u) | (state->sr & 64u) | (uint32_t)(((ad56_${id} ^ accout_${id}) >> 54) & 2u) | (accout_${id} > ad56_${id});`);
        } else if (isSub) {
            lines.push(`    if (ad56_${id} < as56_${id}) newsr_${id} |= 1u;`);
        } else {
            lines.push(`    if (accout_${id} < ad56_${id}) newsr_${id} |= 1u;`);
        }
        lines.push(
            `    ${isCmp ? '' : `state->accumulators[${d}] = accout_${id};`}`,
            `    state->sr = newsr_${id};`
        );
        return;
    }
    const jj = (alu >>> 4) & 3;
    const d = (alu >>> 3) & 1;
    const ooo = alu & 7;
    if (ooo === 1 || ooo === 2 || ooo === 3 || ooo === 6) {
        const regMap = [4, 6, 5, 7];
        const sreg = regMap[jj];
        if (ooo === 1) {
            lines.push(
                `    int64_t tsext_${id} = (int64_t)((int32_t)(state->registers[${sreg}] << 8) >> 8);`,
                `    state->accumulators[${d}] = ((uint64_t)tsext_${id} << 24) & UINT64_C(0x00ffffffffffffff);`
            );
        } else {
            const cOp = ooo === 6 ? '&' : ooo === 3 ? '^' : '|';
            lines.push(
                `    uint64_t lsh_${id} = ((uint64_t)(state->registers[${sreg}] & 0xffffffu)) << 24;`,
                `    uint64_t lres_${id} = (state->accumulators[${d}] & UINT64_C(0x00ffffff000000)) ${cOp} lsh_${id};`,
                `    state->accumulators[${d}] = (state->accumulators[${d}] & UINT64_C(0x00ff000000ffffff)) | lres_${id};`,
                `    uint32_t lsr_${id} = state->sr & 0xfffff1u;`,
                `    if (lres_${id} == 0) lsr_${id} |= 4u;`,
                `    if (lres_${id} & UINT64_C(0x00800000000000)) lsr_${id} |= 8u;`,
                `    state->sr = lsr_${id};`
            );
        }
        return;
    }
    if ((alu & 0xf7) === 0x07) {
        lines.push(`    uint64_t sfull_${id} = state->accumulators[${1 - d}];`);
    } else {
        const reg = [4, 6, 5, 7][jj];
        lines.push(
            `    int64_t rsext_${id} = (int64_t)((int32_t)(state->registers[${reg}] << 8) >> 8);`,
            `    uint64_t sfull_${id} = (uint64_t)rsext_${id} << 24;`
        );
    }
    const isCmpm = ooo === 7;
    const isSub = ooo === 4 || ooo === 5 || isCmpm;
    const isCmp = ooo === 5 || isCmpm;
    lines.push(
        `    uint64_t d56_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
        `    uint64_t s56_${id} = sfull_${id} & UINT64_C(0x00ffffffffffffff);`,
        `    int64_t ds_${id} = ${signExtend(`d56_${id}`, 56)};`,
        `    int64_t ss_${id} = ${signExtend(`s56_${id}`, 56)};`
    );
    if (isCmpm) {
        lines.push(
            `    int64_t dabs_${id} = ds_${id} < 0 ? -ds_${id} : ds_${id};`,
            `    int64_t sabs_${id} = ss_${id} < 0 ? -ss_${id} : ss_${id};`,
            `    int64_t res_${id} = dabs_${id} - sabs_${id};`
        );
    } else {
        lines.push(`    int64_t res_${id} = ds_${id} ${isSub ? '-' : '+'} ss_${id};`);
    }
    emitAccFlagsC(lines, id, 'state->sr', `res_${id}`, true);
    if (isCmpm) {
        lines.push(`    if ((uint64_t)dabs_${id} < (uint64_t)sabs_${id}) newsr_${id} |= 1u;`);
    } else if (isSub) {
        lines.push(`    if (d56_${id} < s56_${id}) newsr_${id} |= 1u;`);
    } else {
        lines.push(`    if (accout_${id} < d56_${id}) newsr_${id} |= 1u;`);
    }
    if (!isCmp) lines.push(`    state->accumulators[${d}] = accout_${id};`);
    lines.push(`    state->sr = newsr_${id};`);
}

export function emitC(cfg, symbol, { verify = true } = {}) {
    const operand = i => i.extended ? "SnowProgramWord(state, " + (i.pc + 1) + "u)" : "SnowFetch(state, " + i.pc + "u).ope";
    const labels = new Set(cfg.instructions.map(i => i.pc));
    const variants = cfg.instructions.flatMap(i => [i, ...(i.patches ?? [])]);
    const returns = [...new Set(variants.filter(i => i.operation === 'call' ||
        i.operation === 'conditional-call' || i.flow === 'indirect-call')
        .map(i => i.flow === 'indirect-call' ? i.successors[0] : i.successors[1]))];
    const label = pc => labels.has(pc) ? `pc${pc}` : 'unmapped';
    const linearEa = (ea, reg) => !verify && Number.isInteger(ea) && ((ea >> 3) & 7) !== 6 && reg >= 4 && reg < 32;
    const memoryEa = (ea, space, write, reg) =>
        `${space < 2 && linearEa(ea, reg) ? 'SnowMemoryEaLinear' : 'SnowMemoryEa'}(state, ${ea}u, ${space}u, ${write ? 1 : 0}u, ${reg}u)`;
    const guardDataCell = (view, index) => {
        const check = `    if (!state->memory[${view}].words || state->memory[${view}].count <= ${index}u) goto unmapped;`;
        const fixedRange = !verify && index >= 0 && index < (view === 2 ? 0xe0000 : 0x20000);
        return fixedRange ? ['#ifndef SNOW_FIXED_ABI_MEMORY', check, '#endif'] : [check];
    };
    const ccrLinearOps = new Set(['alu', 'mac', 'mul-imm']);
    const loopBatchOps = new Set([
        'nop', 'alu', 'mac', 'mul-imm', 'inc-dec', 'imm-alu', 'acc-shift-imm', 'acc-shift-reg',
        'parallel-mem-reg', 'parallel-immediate', 'move-xy', 'memory-long',
    ]);
    const macLoopOps = new Set(['mac', 'parallel-immediate', 'parallel-mem-reg', 'move-xy', 'memory-ea', 'memory-long']);
    const lines = [
        '#include "snow_aot.h"',
        '#include <stdint.h>',
        '#include <stddef.h>',
        '',
        'int SnowDoBegin(SnowAotState *state, uint32_t count, uint32_t first, uint32_t last);',
        'uint32_t SnowDoBoundary(SnowAotState *state, uint32_t last);',
        'int SnowEndDo(SnowAotState *state);',
        'int SnowStoreAccumulatorPostincrement(SnowAotState *state, uint32_t address_reg, uint32_t accumulator, uint32_t space);',
        'int SnowStoreAccumulator(SnowAotState *state, uint32_t address, uint32_t space, uint32_t accumulator);',
        'int SnowCallPush(SnowAotState *state, uint32_t return_pc);',
        'uint32_t SnowCallPop(SnowAotState *state);',
        'uint32_t SnowInterruptPop(SnowAotState *state);',
        'int SnowLoadDisplaced(SnowAotState *state, uint32_t address_reg, int32_t displacement, uint32_t space, uint32_t destination);',
        'uint32_t SnowDisplacedAddress(SnowAotState *state, uint32_t address_reg, int32_t displacement);',
        'int SnowStoreDisplacedWord(SnowAotState *state, uint32_t address, uint32_t space, uint32_t source);',
        'int SnowMoveRegToReg(SnowAotState *state, uint32_t src, uint32_t dst);',
        'int SnowReadMoveSource(SnowAotState *state, uint32_t src, uint32_t dst, uint64_t *out);',
        'int SnowWriteMoveDest(SnowAotState *state, uint32_t src, uint32_t dst, uint64_t value);',
        'int SnowModifierMemory(SnowAotState *state, uint32_t address, int space, int write, uint32_t reg);',
        'uint32_t SnowEaAddress(SnowAotState *state, uint32_t ea, uint32_t *next_rn_out);',
        'uint32_t SnowLuaAddress(SnowAotState *state, uint32_t ea);',
        'int SnowMemoryEa(SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write, uint32_t reg);',
        '#define SnowMemoryEaLinear SnowMemoryEa',
        '#define SnowTryRepMemoryEa(state, ea, space, write, reg, count) 0',
        'int SnowMemoryAbs(SnowAotState *state, uint32_t address, uint32_t space, uint32_t write, uint32_t reg);',
        'uint32_t SnowControlRead(SnowAotState *state, uint32_t control);',
        'void SnowControlWrite(SnowAotState *state, uint32_t control, uint32_t value);',
        'uint32_t SnowProgramWord(SnowAotState *state, uint32_t address);',
        'void SnowRotateAccumulator(SnowAotState *state, uint32_t accumulator, uint32_t left);',
        'int SnowCodeWriteProtected(SnowAotState *state, uint32_t address);',
        'int SnowVerifyInstruction(SnowAotState *state, uint32_t address, uint32_t opcode, uint32_t extension);',
        'int SnowMemoryLong(SnowAotState *state, uint32_t ea_or_addr, uint32_t is_ea, uint32_t write, uint32_t lll);',
        'void SnowChargeRep(SnowAotState *state, uint32_t count);',
        'void SnowRepeatDiv(SnowAotState *state, unsigned acc, unsigned src, uint32_t count);',
        'uint32_t SnowBeginRun(SnowAotState *state, uint32_t budget);',
        '',
        ...(() => {
            const dataWords = new Set(cfg.instructions
                .filter(i => i.mnemonic === 'UNKNOWN' || i.mnemonic === 'dc' || (!i.operation && i.length === 0))
                .map(i => i.pc));
            const addresses = [...labels, ...cfg.extensionWords].filter(pc => pc >= SNOW_EXTERNAL_BASE && !dataWords.has(pc));
            const base = addresses.reduce((a, b) => Math.min(a, b), 0xffffffff);
            const span = addresses.reduce((a, b) => Math.max(a, b), base) - base;
            const mask = new Uint32Array((span >>> 5) + 1);
            for (const pc of addresses) mask[(pc - base) >>> 5] |= 1 << ((pc - base) & 31);
            return [
                `static const uint32_t ${symbol}WriteMask[] = {${Array.from(mask, n => n + "u").join(",")}};`,
                `static inline int ${symbol}WriteBlocked(SnowAotState *state, uint32_t address) {`,
                `    uint32_t i = address - ${base}u;`,
                `    return address == UINT32_MAX || (i <= ${span}u && (${symbol}WriteMask[i >> 5] & (1u << (i & 31))) && SnowCodeWriteProtected(state, address));`
            ];
        })(),
        `}`,
        ``,
        `int ${symbol}(SnowAotState *state, uint32_t budget) {`,
        '    if (!SnowBeginRun(state, budget)) return SNOW_AOT_BUDGET;',
        'dispatch:',
        '    switch (state->pc) {',
        ...cfg.instructions.map(({ pc }) => `    case ${pc}: goto pc${pc};`),
        '    default: goto unmapped;',
        '    }',
    ];

    function emitLinearOpC(i, id) {
        if (i.operation === 'test-bit-register' || i.operation === 'bit-register' || i.operation === 'bit-reg-branch' || i.operation === 'bit-reg-call') {
            const isSlice = i.registerCode >= 8 && i.registerCode <= 13;
            let valExpr;
            if (isSlice) {
                const acc = i.registerCode & 1;
                const shift = i.registerCode < 10 ? 0 : i.registerCode < 12 ? 48 : 24;
                const mask = (i.registerCode >= 10 && i.registerCode < 12) ? 0xff : 0xffffff;
                lines.push(`    uint32_t bval_${id} = (uint32_t)((state->accumulators[${acc}] >> ${shift}) & 0x${mask.toString(16)}u);`);
                valExpr = `bval_${id}`;
            } else {
                const regExpr = i.registerCode === 0x39 ? 'state->sr'
                    : i.registerCode === 0x3a ? 'state->omr'
                    : i.registerCode < 32
                    ? `state->registers[${i.registerCode & 31}]`
                    : `state->modifiers[${i.registerCode & 31}]`;
                valExpr = regExpr;
            }
            lines.push(`    uint32_t btest_${id} = (${valExpr} >> ${i.bit}) & 1u;`);
            if (i.operation === 'bit-reg-branch' || i.operation === 'bit-reg-call') {
                const [taken, untaken] = i.successors;
                if (i.operation === 'bit-reg-call') {
                    lines.push(
                        `    if (btest_${id} == ${i.testSet ? 1 : 0}u) {`,
                        `        if (SnowCallPush(state, ${untaken}) != 0) goto unsupported;`,
                        `        goto ${label(taken)};`,
                        `    } else goto ${label(untaken)};`,
                        `}`
                    );
                } else {
                    lines.push(`    if (btest_${id} == ${i.testSet ? 1 : 0}u) goto ${label(taken)}; else goto ${label(untaken)};`, `}`);
                }
                return 1;
            }
            if (i.operation === 'bit-register') {
                const bitMask = 1 << i.bit;
                let newExpr;
                if (i.bitOp === 'clear') newExpr = `${valExpr} & ~0x${bitMask.toString(16)}u`;
                else if (i.bitOp === 'set') newExpr = `${valExpr} | 0x${bitMask.toString(16)}u`;
                else newExpr = `${valExpr} ^ 0x${bitMask.toString(16)}u`;
                if (isSlice) {
                    const acc = i.registerCode & 1;
                    const shift = i.registerCode < 10 ? 0 : i.registerCode < 12 ? 48 : 24;
                    const mask = (i.registerCode >= 10 && i.registerCode < 12) ? 0xffn : 0xffffffn;
                    const keep = 0x00ffffffffffffffn ^ (mask << BigInt(shift));
                    lines.push(`    state->accumulators[${acc}] = (state->accumulators[${acc}] & UINT64_C(0x${keep.toString(16)})) | (((uint64_t)(${newExpr})) << ${shift});`);
                } else {
                    lines.push(`    ${valExpr} = (${newExpr}) & 0xffffffu;`);
                }
            }
            lines.push(`    state->sr = (state->sr & 0xfffffeu) | btest_${id};`);
        }
        if (i.operation === 'mul-imm') emitMulImmC(lines, i);
        if (i.operation === 'mac') emitMacC(lines, i);
        if (i.operation === 'alu') emitAluC(lines, id, i.alu);
        if (i.operation === 'mul-mixed') {
            lines.push(
                `    if ((state->sr & 0x126000u) != 0) goto unsupported;`,
                `    int64_t mm_v0_${id} = ${i.signed1 ? `(int64_t)((int32_t)(state->registers[${i.s1}] << 8) >> 8)` : `(int64_t)(uint64_t)(state->registers[${i.s1}] & 0xffffffu)`};`,
                `    int64_t mm_v1_${id} = ${i.signed2 ? `(int64_t)((int32_t)(state->registers[${i.s2}] << 8) >> 8)` : `(int64_t)(uint64_t)(state->registers[${i.s2}] & 0xffffffu)`};`,
                `    int64_t mm_frac_${id} = (mm_v0_${id} * mm_v1_${id}) * 2;`
            );
            let baseExpr = '0';
            if (!i.isMpy) {
                lines.push(`    int64_t mm_old_${id} = ${signExtend(`(state->accumulators[${i.d}] & UINT64_C(0x00ffffffffffffff))`, 56)};`);
                baseExpr = i.isDmac ? `(mm_old_${id} >> 24)` : `mm_old_${id}`;
            }
            const op = i.k ? '-' : '+';
            lines.push(
                `    int64_t mm_sum_${id} = ${baseExpr} ${op} mm_frac_${id};`,
                `    uint64_t mm_accout_${id} = (uint64_t)mm_sum_${id} & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t mm_wrap_${id} = ${signExtend(`mm_accout_${id}`, 56)};`,
                `    uint32_t mm_newsr_${id} = state->sr & 0xffffc1u;`,
                `    if (mm_sum_${id} != mm_wrap_${id}) mm_newsr_${id} |= 66u;`,
                `    if (mm_accout_${id} == 0) mm_newsr_${id} |= 4u;`,
                `    if (mm_wrap_${id} < 0) mm_newsr_${id} |= 8u;`,
                `    uint64_t mm_extb_${id} = (uint64_t)((mm_wrap_${id} >> 47) + 1);`,
                `    if (mm_extb_${id} > 1) mm_newsr_${id} |= 32u;`,
                `    uint64_t mm_pair_${id} = (mm_accout_${id} >> 46) & 3u;`,
                `    if (((mm_pair_${id} + 1u) & 3u) < 2u) mm_newsr_${id} |= 16u;`,
                `    state->accumulators[${i.d}] = mm_accout_${id};`,
                `    state->sr = mm_newsr_${id};`
            );
        }
        if (i.operation === 'acc-shift-reg') {
            lines.push(
                `    uint32_t asr_cnt_${id} = state->registers[${i.shiftReg}] & 63u;`,
                `    uint64_t asr_raw_${id} = state->accumulators[${i.srcAcc}] & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t asr_sext_${id} = ${signExtend(`asr_raw_${id}`, 56)};`,
                `    uint32_t asr_carry_${id} = 0;`,
                `    uint64_t asr_out_${id} = asr_raw_${id};`
            );
            if (i.isAsr) {
                lines.push(
                    `    if (asr_cnt_${id} >= 56u) {`,
                    `        asr_carry_${id} = (uint32_t)((asr_sext_${id} < 0) ? 1u : 0u);`,
                    `        asr_out_${id} = (asr_sext_${id} < 0) ? UINT64_C(0x00ffffffffffffff) : 0;`,
                    `    } else if (asr_cnt_${id} > 0u) {`,
                    `        asr_carry_${id} = (uint32_t)(((uint64_t)asr_sext_${id} >> (asr_cnt_${id} - 1u)) & 1u);`,
                    `        asr_out_${id} = ((uint64_t)(asr_sext_${id} >> asr_cnt_${id})) & UINT64_C(0x00ffffffffffffff);`,
                    `    }`
                );
            } else {
                lines.push(
                    `    if (asr_cnt_${id} > 56u) {`,
                    `        asr_carry_${id} = 0;`,
                    `        asr_out_${id} = 0;`,
                    `    } else if (asr_cnt_${id} == 56u) {`,
                    `        asr_carry_${id} = (uint32_t)(asr_raw_${id} & 1u);`,
                    `        asr_out_${id} = 0;`,
                    `    } else if (asr_cnt_${id} > 0u) {`,
                    `        asr_carry_${id} = (uint32_t)((asr_raw_${id} >> (56u - asr_cnt_${id})) & 1u);`,
                    `        asr_out_${id} = (asr_raw_${id} << asr_cnt_${id}) & UINT64_C(0x00ffffffffffffff);`,
                    `    }`
                );
            }
            lines.push(
                `    int64_t asr_wrap_${id} = ${signExtend(`asr_out_${id}`, 56)};`,
                `    uint32_t asr_z_${id} = (asr_out_${id} == 0) ? 4u : 0u;`,
                `    uint32_t asr_n_${id} = (asr_wrap_${id} < 0) ? 8u : 0u;`,
                `    uint64_t asr_int_${id} = (uint64_t)(asr_wrap_${id} >> 47);`,
                `    uint32_t asr_e_${id} = ((asr_int_${id} + 1u) > 1u) ? 32u : 0u;`,
                `    uint64_t asr_pair_${id} = (asr_out_${id} >> 46) & 3u;`,
                `    uint32_t asr_u_${id} = (((asr_pair_${id} + 1u) & 3u) < 2u) ? 16u : 0u;`,
                `    state->accumulators[${i.dstAcc}] = asr_out_${id};`,
                `    state->sr = (state->sr & 0xffffc0u) | asr_carry_${id} | asr_z_${id} | asr_n_${id} | asr_u_${id} | asr_e_${id};`
            );
        }
        if (i.operation === 'acc-shift-imm') {
            const ii = i.shiftAmount;
            lines.push(
                `    uint64_t asi_raw_${id} = state->accumulators[${i.srcAcc}] & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t asi_sext_${id} = ${signExtend(`asi_raw_${id}`, 56)};`,
                `    uint32_t asi_carry_${id} = 0;`,
                `    int asi_ovf_${id} = 0;`,
                `    uint64_t asi_out_${id} = asi_raw_${id};`
            );
            if (i.isAsr) {
                if (ii >= 56) {
                    lines.push(
                        `    asi_carry_${id} = asi_sext_${id} < 0 ? 1u : 0u;`,
                        `    asi_out_${id} = asi_sext_${id} < 0 ? UINT64_C(0x00ffffffffffffff) : 0;`
                    );
                } else if (ii > 0) {
                    lines.push(
                        `    asi_carry_${id} = (uint32_t)((asi_sext_${id} >> ${ii - 1}) & 1);`,
                        `    asi_out_${id} = (uint64_t)(asi_sext_${id} >> ${ii}) & UINT64_C(0x00ffffffffffffff);`
                    );
                }
            } else {
                if (ii >= 56) {
                    lines.push(
                        `    asi_carry_${id} = ${ii === 56 ? `(uint32_t)(asi_raw_${id} & 1u)` : '0u'};`,
                        `    asi_out_${id} = 0;`,
                        `    asi_ovf_${id} = (asi_raw_${id} != 0);`
                    );
                } else if (ii > 0) {
                    lines.push(
                        `    asi_carry_${id} = (uint32_t)((asi_raw_${id} >> ${56 - ii}) & 1u);`,
                        `    asi_out_${id} = (asi_raw_${id} << ${ii}) & UINT64_C(0x00ffffffffffffff);`,
                        `    int64_t asi_chk_${id} = ${signExtend(`asi_out_${id}`, 56)};`,
                        `    asi_ovf_${id} = ((asi_chk_${id} >> ${ii}) != asi_sext_${id});`
                    );
                }
            }
            lines.push(
                `    int64_t asi_wrap_${id} = ${signExtend(`asi_out_${id}`, 56)};`,
                `    uint32_t asi_sr_${id} = (state->sr & 0xffffc0u) | asi_carry_${id};`,
                `    if (asi_ovf_${id}) asi_sr_${id} |= 66u;`,
                `    if (asi_out_${id} == 0) asi_sr_${id} |= 4u;`,
                `    if (asi_wrap_${id} < 0) asi_sr_${id} |= 8u;`,
                `    if ((uint64_t)((asi_wrap_${id} >> 47) + 1) > 1) asi_sr_${id} |= 32u;`,
                `    uint64_t asi_pair_${id} = (asi_out_${id} >> 46) & 3u;`,
                `    if (((asi_pair_${id} + 1u) & 3u) < 2u) asi_sr_${id} |= 16u;`,
                `    state->accumulators[${i.dstAcc}] = asi_out_${id};`,
                `    state->sr = asi_sr_${id};`
            );
        }
        if (i.operation === 'ifcc') {
            lines.push(`    uint32_t sr_${id} = state->sr;`, `    uint32_t nv_${id} = sr_${id} ^ (sr_${id} >> 2);`);
            const base = i.condition & 7;
            const invert = i.condition >= 8;
            let condExpr;
            if (base === 0) condExpr = `(sr_${id} & 1u) == 0`;
            else if (base === 1) condExpr = `(nv_${id} & 2u) == 0`;
            else if (base === 2) condExpr = `(sr_${id} & 4u) == 0`;
            else if (base === 3) condExpr = `(sr_${id} & 8u) == 0`;
            else if (base === 4) condExpr = `(sr_${id} & 52u) != 0`;
            else if (base === 5) condExpr = `(sr_${id} & 32u) == 0`;
            else if (base === 6) condExpr = `(sr_${id} & 64u) == 0`;
            else condExpr = `((nv_${id} & 2u) | (sr_${id} & 4u)) == 0`;
            if (invert) condExpr = `!(${condExpr})`;
            lines.push(`    if (${condExpr}) {`);
            if (i.mac) emitMacC(lines, i);
            else emitAluC(lines, id, i.alu);
            if (!i.updateCcr) {
                lines.push(`        state->sr = sr_${id};`);
            }
            lines.push(`    }`);
        }
        if (i.operation === 'imm-alu') {
            const acc = i.registerCode & 1;
            const op = i.immAluOp;
            const immVal = i.imm24 ? ((i.extension << 8) >> 8) : (i.immediate & 63);
            const immShifted = BigInt(immVal) << 24n;
            const dynamicImm = i.opc === undefined ? null : i.extended ? operand(i) : '(' + operand(i) + ' >> 8)';
            const logical = dynamicImm ? '((uint64_t)' + dynamicImm + ' << 24)' : 'UINT64_C(0x' + (BigInt(immVal & 0xffffff) << 24n).toString(16) + ')';
            const arithmetic = dynamicImm ? '((uint64_t)((int32_t)(' + dynamicImm + ' << 8) >> 8) << 24)' : '(uint64_t)INT64_C(' + immShifted + ')';
            lines.push(`    if ((state->sr & 0x126000u) != 0) goto unsupported;`);
            if (op === 2 || op === 3 || op === 6) {
                const cOp = op === 2 ? '|' : op === 3 ? '^' : '&';
                lines.push(
                    `    uint64_t logicold_${id} = state->accumulators[${acc}] & UINT64_C(0x00ffffff000000);`,
                    `    uint64_t logicres_${id} = logicold_${id} ${cOp} ${logical};`,
                    `    state->accumulators[${acc}] = (state->accumulators[${acc}] & UINT64_C(0x00ff000000ffffff)) | logicres_${id};`,
                    `    uint32_t lsr_${id} = state->sr & 0xfffff1u;`,
                    `    if (logicres_${id} == 0) lsr_${id} |= 4u;`,
                    `    if (logicres_${id} & UINT64_C(0x00800000000000)) lsr_${id} |= 8u;`,
                    `    state->sr = lsr_${id};`
                );
            } else {
                const isSub = op === 4 || op === 5;
                const isCmp = op === 5;
                lines.push(
                    `    uint64_t ialu56_${id} = state->accumulators[${acc}] & UINT64_C(0x00ffffffffffffff);`,
                    `    int64_t ialusigned_${id} = ${signExtend(`ialu56_${id}`, 56)};`,
                    `    uint64_t ialuimm56_${id} = ${arithmetic} & UINT64_C(0x00ffffffffffffff);`,
                    `    int64_t ialuimms_${id} = ${signExtend(`ialuimm56_${id}`, 56)};`,
                    `    int64_t ialudiff_${id} = ialusigned_${id} ${isSub ? '-' : '+'} ialuimms_${id};`
                );
                emitAccFlagsC(lines, id, 'state->sr', `ialudiff_${id}`, true);
                if (isSub) {
                    lines.push(`    if (ialu56_${id} < ialuimm56_${id}) newsr_${id} |= 1u;`);
                } else {
                    lines.push(`    if (accout_${id} < ialu56_${id}) newsr_${id} |= 1u;`);
                }
                if (!isCmp) lines.push(`    state->accumulators[${acc}] = accout_${id};`);
                lines.push(`    state->sr = newsr_${id};`);
            }
        }
        if (i.operation === 'extractu') {
            const width = (i.extension >>> 12) & 0x3f;
            const offset = i.extension & 0x3f;
            const mask = width >= 56 ? 0x00ffffffffffffffn : (1n << BigInt(width)) - 1n;
            lines.push(
                `    uint64_t extsrc_${id} = state->accumulators[${i.extractSrc}] & UINT64_C(0x00ffffffffffffff);`,
                `    uint64_t extres_${id} = (extsrc_${id} >> ${offset}) & UINT64_C(0x${mask.toString(16)});`,
                `    state->accumulators[${i.extractDst}] = extres_${id};`,
                `    state->sr = (state->sr & ~(1u | 2u | 4u | 8u)) | (extres_${id} == 0 ? 4u : 0u) |`,
                `        ((extres_${id} & UINT64_C(0x00800000000000)) ? 8u : 0u);`
            );
        }
        if (i.operation === 'reg-to-reg') {
            if (i.mac || i.alu) {
                lines.push(
                    `    uint64_t mvval_${id} = 0;`,
                    `    int mvrd_${id} = SnowReadMoveSource(state, ${i.sourceCode}u, ${i.registerCode}u, &mvval_${id});`,
                    `    if (mvrd_${id} != 0) return mvrd_${id};`
                );
                if (i.mac) emitMacC(lines, i);
                else emitAluC(lines, id, i.alu);
                lines.push(
                    `    int r2r_${id} = SnowWriteMoveDest(state, ${i.sourceCode}u, ${i.registerCode}u, mvval_${id});`,
                    `    if (r2r_${id} != 0) return r2r_${id};`
                );
            } else {
                lines.push(
                    `    int r2r_${id} = SnowMoveRegToReg(state, ${i.sourceCode}u, ${i.registerCode}u);`,
                    `    if (r2r_${id} != 0) return r2r_${id};`
                );
            }
        }
        if (i.operation === 'tcc') {
            lines.push(`    uint32_t tccsr_${id} = state->sr;`, `    uint32_t tccnv_${id} = tccsr_${id} ^ (tccsr_${id} >> 2);`);
            const base = i.condition & 7;
            const invert = i.condition >= 8;
            let condExpr;
            if (base === 0) condExpr = `(tccsr_${id} & 1u) == 0`;
            else if (base === 1) condExpr = `(tccnv_${id} & 2u) == 0`;
            else if (base === 2) condExpr = `(tccsr_${id} & 4u) == 0`;
            else if (base === 3) condExpr = `(tccsr_${id} & 8u) == 0`;
            else if (base === 4) condExpr = `(tccsr_${id} & 52u) != 0`;
            else if (base === 5) condExpr = `(tccsr_${id} & 32u) == 0`;
            else if (base === 6) condExpr = `(tccsr_${id} & 64u) == 0`;
            else condExpr = `((tccnv_${id} & 2u) | (tccsr_${id} & 4u)) == 0`;
            if (invert) condExpr = `!(${condExpr})`;
            lines.push(`    if (${condExpr}) {`);
            if ((i.s1 === 14 || i.s1 === 15) && (i.d1 === 14 || i.d1 === 15)) {
                lines.push(`        state->accumulators[${i.d1 - 14}] = state->accumulators[${i.s1 - 14}];`);
            } else {
                lines.push(
                    `        int tcc1_${id} = SnowMoveRegToReg(state, ${i.s1}u, ${i.d1}u);`,
                    `        if (tcc1_${id} != 0) return tcc1_${id};`
                );
            }
            if (i.s2 !== undefined) {
                lines.push(
                    `        int tcc2_${id} = SnowMoveRegToReg(state, ${i.s2}u, ${i.d2}u);`,
                    `        if (tcc2_${id} != 0) return tcc2_${id};`
                );
            }
            lines.push(`    }`);
        }
        if (i.operation === 'move') {
            if (i.mac) emitMacC(lines, i);
            else if (i.alu) emitAluC(lines, id, i.alu);
            if (i.opc !== undefined) {
                const reg = i.registerCode;
                const high = reg < 8 || (reg >= 12 && reg <= 15);
                const value = i.extended ? operand(i) : '(' + operand(i) + (high ? ' << 8)' : ' >> 8)');
                lines.push('    SnowWriteMoveDest(state, 4u, ' + reg + 'u, ' + value + ');');
            } else if (i.registerCode === 14 || i.registerCode === 15) {
                const signedImm = BigInt((i.immediate << 8) >> 8) << 24n;
                const val56 = (signedImm & 0x00ffffffffffffffn).toString(16);
                lines.push(`    state->accumulators[${i.registerCode & 1}] = UINT64_C(0x${val56});`);
            } else if (i.registerCode >= 8 && i.registerCode <= 13) {
                const acc = i.registerCode & 1;
                const shift = i.registerCode < 10 ? 0 : i.registerCode < 12 ? 48 : 24;
                const mask = i.registerCode < 12 && i.registerCode >= 10 ? 0xffn : 0xffffffn;
                const keep = (0x00ffffffffffffffn ^ (mask << BigInt(shift))).toString(16);
                const ins = (BigInt(i.immediate & Number(mask)) << BigInt(shift)).toString(16);
                lines.push(`    state->accumulators[${acc}] = (state->accumulators[${acc}] & UINT64_C(0x${keep})) | UINT64_C(0x${ins});`);
            } else {
                lines.push(`    state->registers[${i.registerCode}] = ${i.immediate}u;`);
            }
            if (i.clearAccumulator !== undefined) {
                lines.push(
                    `    state->accumulators[${i.clearAccumulator}] = 0;`,
                    `    state->sr = (state->sr & 0xffffd5u) | 20u;`
                );
            }
        }
        if (i.operation === 'memory') {
            const { space, address, access } = i.memory;
            if (i.accumulatorStore) {
                lines.push(
                    `    int st_${id} = SnowStoreAccumulator(state, ${address}u, ${space === 'Y' ? 1 : 0}, ${i.registerCode & 1});`,
                    `    if (st_${id} != 0) return st_${id};`
                );
                if (i.mac) emitMacC(lines, i);
                else if (i.alu) emitAluC(lines, id, i.alu);
            } else {
                const shared = address >= SNOW_EXTERNAL_BASE;
                const view = shared ? 2 : space === 'X' ? 0 : 1;
                const index = shared ? address - SNOW_EXTERNAL_BASE : address;
                lines.push(
                    ...guardDataCell(view, index),
                    `    uint32_t *cell_${id} = &state->memory[${view}].words[${index}u];`
                );
                if (access === 'read') {
                    if (i.mac) emitMacC(lines, i);
                    else if (i.alu) emitAluC(lines, id, i.alu);
                }
                if (i.registerCode >= 8 && i.registerCode <= 13) {
                    const shift = i.registerCode < 10 ? 0 : i.registerCode < 12 ? 48 : 24;
                    const width = shift === 48 ? 8 : 24;
                    const widthMask = (1n << BigInt(width)) - 1n;
                    if (access === 'read') {
                        const preserve = ((1n << 56n) - 1n) ^ (widthMask << BigInt(shift));
                        lines.push(
                            `    state->accumulators[${i.registerCode & 1}] = (state->accumulators[${i.registerCode & 1}] & UINT64_C(0x${preserve.toString(16)})) | (((uint64_t)(*cell_${id} & ${widthMask}u)) << ${shift});`
                        );
                    } else {
                        if (width === 8) {
                            lines.push(
                                `    int8_t narrow_${id} = (int8_t)((state->accumulators[${i.registerCode & 1}] >> 48) & 0xffu);`,
                                `    *cell_${id} = (uint32_t)(int32_t)narrow_${id} & 0xffffffu;`
                            );
                        } else {
                            lines.push(
                                `    *cell_${id} = (uint32_t)((state->accumulators[${i.registerCode & 1}] >> ${shift}) & 0xffffffu);`
                            );
                        }
                    }
                } else if (i.registerCode === 14 || i.registerCode === 15) {
                    lines.push(
                        `    int64_t wsext_${id} = (int64_t)((int32_t)((*cell_${id} & 0xffffffu) << 8) >> 8);`,
                        `    state->accumulators[${i.registerCode & 1}] = ((uint64_t)wsext_${id} << 24) & UINT64_C(0x00ffffffffffffff);`
                    );
                } else {
                    if (access === 'read') {
                        lines.push(`    state->registers[${i.registerCode}] = *cell_${id} & 0xffffffu;`);
                    } else {
                        lines.push(`    *cell_${id} = state->registers[${i.registerCode}] & 0xffffffu;`);
                    }
                }
                if (access === 'write') {
                    if (i.mac) emitMacC(lines, i);
                    else if (i.alu) emitAluC(lines, id, i.alu);
                }
            }
        }
        if (i.operation === 'parallel-immediate' || i.operation === 'parallel-mem-reg') {
            const emitRegisterMove = () => {
                if (i.mac || i.alu) {
                    lines.push(
                        `    uint64_t pival_${id} = 0;`,
                        `    int pird_${id} = SnowReadMoveSource(state, ${i.sourceCode}u, ${i.parallelDestination}u, &pival_${id});`,
                        `    if (pird_${id} != 0) return pird_${id};`
                    );
                    if (i.mac) emitMacC(lines, i);
                    else emitAluC(lines, id, i.alu);
                    lines.push(
                        `    int pimove_${id} = SnowWriteMoveDest(state, ${i.sourceCode}u, ${i.parallelDestination}u, pival_${id});`,
                        `    if (pimove_${id} != 0) return pimove_${id};`
                    );
                } else {
                    lines.push(
                        `    int pimove_${id} = SnowMoveRegToReg(state, ${i.sourceCode}u, ${i.parallelDestination}u);`,
                        `    if (pimove_${id} != 0) return pimove_${id};`
                    );
                }
            };
            if (!i.write) emitRegisterMove();
            if (i.operation === 'parallel-immediate') {
                if (i.registerCode >= 14) {
                    const value = (BigInt((i.extension << 8) >> 8) << 24n) & ((1n << 56n) - 1n);
                    lines.push(`    state->accumulators[${i.registerCode & 1}] = UINT64_C(0x${value.toString(16)});`);
                } else {
                    lines.push(`    state->registers[${i.registerCode}] = ${i.extension}u;`);
                }
            } else if (i.isEa) {
                if (i.write) {
                    if (linearEa(i.ea, i.registerCode)) lines.push('#ifndef SNOW_LINEAR_EA_FAST_PATH');
                    lines.push(
                        `    uint32_t pmraddr_${id} = SnowEaAddress(state, ${i.ea}u, NULL);`,
                        `    if (pmraddr_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, pmraddr_${id})) goto unsupported;`
                    );
                    if (linearEa(i.ea, i.registerCode)) lines.push('#endif');
                }
                lines.push(
                    `    int pmrst_${id} = ${memoryEa(i.ea, i.space === 'Y' ? 1 : 0, i.write, i.registerCode)};`,
                    `    if (pmrst_${id} != 0) return pmrst_${id};`
                );
            } else {
                const address = i.address;
                const shared = address >= SNOW_EXTERNAL_BASE;
                const view = shared ? 2 : i.space === 'X' ? 0 : 1;
                const index = shared ? address - SNOW_EXTERNAL_BASE : address;
                if (i.write) {
                    lines.push(`    if (${symbol}WriteBlocked(state, ${address}u)) goto unsupported;`);
                    if (i.registerCode >= 14) {
                        lines.push(
                            `    int pmrst_${id} = SnowStoreAccumulator(state, ${address}u, ${i.space === 'Y' ? 1 : 0}, ${i.registerCode & 1});`,
                            `    if (pmrst_${id} != 0) return pmrst_${id};`
                        );
                    } else {
                        lines.push(
                            ...guardDataCell(view, index),
                            `    state->memory[${view}].words[${index}u] = state->registers[${i.registerCode}] & 0xffffffu;`
                        );
                    }
                } else {
                    lines.push(
                        ...guardDataCell(view, index),
                        `    uint32_t pmrval_${id} = state->memory[${view}].words[${index}u] & 0xffffffu;`
                    );
                    if (i.registerCode >= 14) {
                        lines.push(
                            `    int64_t pmrsext_${id} = (int64_t)((int32_t)(pmrval_${id} << 8) >> 8);`,
                            `    state->accumulators[${i.registerCode & 1}] = ((uint64_t)pmrsext_${id} << 24) & UINT64_C(0x00ffffffffffffff);`
                        );
                    } else {
                        lines.push(`    state->registers[${i.registerCode}] = pmrval_${id};`);
                    }
                }
            }
            if (i.write) emitRegisterMove();
        }
        if (i.operation === 'modifier-memory') {
            if (i.write && i.address >= 0x020000) lines.push(`    if (${symbol}WriteBlocked(state, ${i.address}u)) goto unsupported;`);
            lines.push(
                `    int modmem_${id} = SnowModifierMemory(state, ${i.address}u, ${i.space === 'Y' ? 1 : 0}, ${i.write ? 1 : 0}, ${i.registerCode}u);`,
                `    if (modmem_${id} != 0) return modmem_${id};`
            );
        }
        if (i.operation === 'lua-disp') {
            lines.push(
                `    uint32_t luadaddr_${id} = SnowDisplacedAddress(state, ${i.addressRegister}, ${i.displacement});`,
                `    if (luadaddr_${id} == UINT32_MAX) goto unsupported;`,
                `    state->registers[${i.registerCode}] = luadaddr_${id};`
            );
        }
        if (i.operation === 'lua') {
            lines.push(
                `    uint32_t luaaddr_${id} = SnowLuaAddress(state, ${i.ea});`,
                `    if (luaaddr_${id} == UINT32_MAX) goto unsupported;`,
                `    state->registers[${i.registerCode}] = luaaddr_${id};`
            );
        }
        if (i.operation === 'memory-long') {
            const eaOrAddr = i.isEa ? i.ea : (i.address ?? i.ea);
            if (!i.write) {
                if (i.mac) emitMacC(lines, i);
                else if (i.alu) emitAluC(lines, id, i.alu);
            }
            lines.push(
                `    int lstatus_${id} = SnowMemoryLong(state, ${eaOrAddr}u, ${i.isEa ? 1 : 0}u, ${i.write ? 1 : 0}u, ${i.lll}u);`,
                `    if (lstatus_${id} != 0) return lstatus_${id};`
            );
            if (i.write) { if (i.mac) emitMacC(lines, i); else if (i.alu) emitAluC(lines, id, i.alu); }
        }
        if (i.operation === 'inc-dec') {
            const d = i.acc;
            lines.push(
                `    uint64_t id56_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t ids_${id} = ${signExtend(`id56_${id}`, 56)};`,
                `    int64_t idres_${id} = ids_${id} ${i.isDec ? '- 1' : '+ 1'};`
            );
            emitAccFlagsC(lines, id, 'state->sr', `idres_${id}`, true);
            lines.push(
                `    if (id56_${id} == ${i.isDec ? '0u' : 'UINT64_C(0x00ffffffffffffff)'}) newsr_${id} |= 1u;`,
                `    state->accumulators[${d}] = accout_${id};`,
                `    state->sr = newsr_${id};`
            );
        }
        if (i.operation === 'enddo') {
            lines.push(`    if (SnowEndDo(state) != 0) goto unsupported;`);
        }
        if (i.operation === 'movem') {
            if (i.write) {
                if (i.isEa) {
                    lines.push(
                        `    uint32_t movemaddr_${id} = SnowEaAddress(state, ${i.ea}u, NULL);`,
                        `    if (movemaddr_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, movemaddr_${id})) goto unsupported;`
                    );
                } else {
                    lines.push(`    if (${symbol}WriteBlocked(state, ${i.address}u)) goto unsupported;`);
                }
            }
            if (i.isEa) {
                lines.push(
                    `    int movemst_${id} = SnowMemoryEa(state, ${i.ea}u, 2u, ${i.write ? 1 : 0}u, ${i.registerCode}u);`,
                    `    if (movemst_${id} != 0) return movemst_${id};`
                );
            } else {
                lines.push(
                    `    int movemst_${id} = SnowMemoryAbs(state, ${i.address}u, 2u, ${i.write ? 1 : 0}u, ${i.registerCode}u);`,
                    `    if (movemst_${id} != 0) return movemst_${id};`
                );
            }
        }
        if (i.operation === 'move-xy') {
            const anyWrite = i.xWrite || i.yWrite;
            if (anyWrite && i.mac) lines.push('    if ((state->sr & 0x126000u) != 0) goto unsupported;');
            if (i.xWrite) {
                if (!i.yWrite && linearEa(i.xEa, i.xReg)) lines.push('#ifndef SNOW_LINEAR_EA_FAST_PATH');
                lines.push(
                    `    uint32_t xyxaddr_${id} = SnowEaAddress(state, ${i.xEa}u, NULL);`,
                    `    if (xyxaddr_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, xyxaddr_${id})) goto unsupported;`
                );
                if (!i.yWrite && linearEa(i.xEa, i.xReg)) lines.push('#endif');
            }
            if (i.yWrite) {
                if (!i.xWrite && linearEa(i.yEa, i.yReg)) lines.push('#ifndef SNOW_LINEAR_EA_FAST_PATH');
                lines.push(
                    `    uint32_t xyyaddr_${id} = SnowEaAddress(state, ${i.yEa}u, NULL);`,
                    `    if (xyyaddr_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, xyyaddr_${id})) goto unsupported;`
                );
                if (!i.xWrite && linearEa(i.yEa, i.yReg)) lines.push('#endif');
            }
            if (i.xWrite) {
                lines.push(
                    `    int xyxwst_${id} = ${memoryEa(i.xEa, 0, true, i.xReg)};`,
                    `    if (xyxwst_${id} != 0) return xyxwst_${id};`
                );
            }
            if (i.yWrite) {
                lines.push(
                    `    int xyywst_${id} = ${memoryEa(i.yEa, 1, true, i.yReg)};`,
                    `    if (xyywst_${id} != 0) return xyywst_${id};`
                );
            }
            if (i.mac) emitMacC(lines, i, !anyWrite);
            else if (i.alu) emitAluC(lines, id, i.alu);
            if (!i.xWrite) {
                lines.push(
                    `    int xyxrst_${id} = ${memoryEa(i.xEa, 0, false, i.xReg)};`,
                    `    if (xyxrst_${id} != 0) return xyxrst_${id};`
                );
            }
            if (!i.yWrite) {
                lines.push(
                    `    int xyyrst_${id} = ${memoryEa(i.yEa, 1, false, i.yReg)};`,
                    `    if (xyyrst_${id} != 0) return xyyrst_${id};`
                );
            }
        }
        if (i.operation === 'memory-ea') {
            if (i.write) {
                if (i.mac) lines.push('    if ((state->sr & 0x126000u) != 0) goto unsupported;');
                if (linearEa(i.ea, i.registerCode)) lines.push('#ifndef SNOW_LINEAR_EA_FAST_PATH');
                lines.push(
                    `    uint32_t eaaddr_${id} = SnowEaAddress(state, ${i.ea}u, NULL);`,
                    `    if (eaaddr_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, eaaddr_${id})) goto unsupported;`
                );
                if (linearEa(i.ea, i.registerCode)) lines.push('#endif');
            } else {
                if (i.mac) emitMacC(lines, i);
                else if (i.alu) emitAluC(lines, id, i.alu);
            }
            lines.push(
                `    int eastatus_${id} = ${memoryEa(i.ea, i.space === 'Y' ? 1 : 0, i.write, i.registerCode)};`,
                `    if (eastatus_${id} != 0) return eastatus_${id};`
            );
            if (i.write) { if (i.mac) emitMacC(lines, i, false); else if (i.alu) emitAluC(lines, id, i.alu); }
        }
        if (i.operation === 'agu-accumulator-store') {
            lines.push(
                `    uint32_t waddr_${id} = state->registers[${16 + i.addressRegister}] & 0xffffffu;`,
                `    if (${symbol}WriteBlocked(state, waddr_${id})) goto unsupported;`
            );
            lines.push(
                `    int agu_${id} = SnowStoreAccumulatorPostincrement(state, ${i.addressRegister}, ${i.accumulator}, ${i.space === 'Y' ? 1 : 0});`,
                `    if (agu_${id} != 0) return agu_${id};`
            );
        }
        if (i.operation === 'agu-load') {
            lines.push(
                `    int ld_${id} = SnowLoadDisplaced(state, ${i.addressRegister}, ${i.displacement}, ${i.space === 'Y' ? 1 : 0}, ${i.registerCode});`,
                `    if (ld_${id} != 0) return ld_${id};`
            );
        }
        if (i.operation === 'agu-update') {
            if (i.mac) emitMacC(lines, i);
            else if (i.alu) emitAluC(lines, id, i.alu);
            lines.push(
                `    uint32_t upd_${id};`,
                `    if (SnowEaAddress(state, ${i.mode * 8 + i.addressRegister}u, &upd_${id}) == UINT32_MAX) goto unsupported;`,
                `    state->registers[${16 + i.addressRegister}] = upd_${id};`
            );
        }
        if (i.operation === 'agu-store') {
            lines.push(
                `    uint32_t disp_${id} = SnowDisplacedAddress(state, ${i.addressRegister}, ${i.displacement});`,
                `    if (disp_${id} == UINT32_MAX || ${symbol}WriteBlocked(state, disp_${id})) goto unsupported;`
            );
            lines.push(
                `    int dstore_${id} = SnowStoreDisplacedWord(state, disp_${id}, ${i.space === 'Y' ? 1 : 0}, ${i.registerCode});`,
                `    if (dstore_${id} != 0) return dstore_${id};`
            );
        }
        if (i.operation === 'control' || i.operation === 'control-copy') {
            if (i.operation === 'control') {
                lines.push(`    SnowControlWrite(state, ${i.control}u, ${i.extended ? operand(i) : i.immediate + "u"});`);
            } else if (i.registerCode === 14 || i.registerCode === 15) {
                const acc = i.registerCode & 1;
                if (i.toControl) {
                    lines.push(`    SnowControlWrite(state, ${i.control}u, (uint32_t)((state->accumulators[${acc}] >> 24) & 0xffffffu));`);
                } else {
                    lines.push(
                        `    int64_t cw_${id} = ${signExtend(`SnowControlRead(state, ${i.control}u)`, 24)};`,
                        `    state->accumulators[${acc}] = ((uint64_t)cw_${id} << 24) & UINT64_C(0x00ffffffffffffff);`
                    );
                }
            } else {
                const regExpr = i.registerCode < 32
                    ? `state->registers[${i.registerCode & 31}]`
                    : `state->modifiers[${i.registerCode & 31}]`;
                if (i.toControl) {
                    lines.push(`    SnowControlWrite(state, ${i.control}u, ${regExpr} & 0xffffffu);`);
                } else {
                    lines.push(`    ${regExpr} = SnowControlRead(state, ${i.control}u);`);
                }
            }
        }
        if (i.operation === 'div') {
            const sreg = i.divSrcReg;
            const d = i.divDstAcc;
            lines.push(
                `    uint64_t divd_${id} = state->accumulators[${d}] & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t divs_${id} = (int64_t)((int32_t)(state->registers[${sreg}] << 8) >> 8);`,
                `    uint64_t divdbit_${id} = (divd_${id} >> 55) & 1u;`,
                `    uint64_t divsbit_${id} = (uint64_t)(divs_${id} < 0 ? 1 : 0);`,
                `    uint64_t divsh_${id} = ((divd_${id} << 1) | (state->sr & 1u)) & UINT64_C(0x00ffffffffffffff);`,
                `    int64_t divssh_${id} = divs_${id} * INT64_C(0x1000000);`,
                `    uint64_t divout_${id} = ((divdbit_${id} ^ divsbit_${id}) ? (divsh_${id} + (uint64_t)divssh_${id}) : (divsh_${id} - (uint64_t)divssh_${id})) & UINT64_C(0x00ffffffffffffff);`,
                `    state->accumulators[${d}] = divout_${id};`,
                `    uint32_t divc_${id} = (uint32_t)(((divout_${id} >> 55) & 1u) ^ 1u);`,
                `    uint32_t divv_${id} = (uint32_t)(divdbit_${id} ^ ((divsh_${id} >> 55) & 1u));`,
                `    state->sr = (state->sr & 0xfffffcu) | divc_${id} | (divv_${id} << 1) | (divv_${id} << 6);`
            );
        }
        return 0;
    }
    for (const i of variants) {
        const id = i.pc;
        if (i.patches) {
            lines.push(`pc${id}: {`, `    state->pc = ${id};`, `    switch (SnowFetch(state, ${id}u).opc) {`,
                ...[i, ...i.patches].map(v => `    case ${v.opc}u: goto pc${id}_${v.opc};`),
                `    case UINT32_MAX: return SNOW_AOT_UNMAPPED;`, '    default: return SNOW_AOT_CODE_CHANGED;', '    }', '}');
        }
        lines.push(i.patches || i.patch ? `pc${id}_${i.opc}: {` : `pc${id}: {`, `    state->pc = ${id};`);
        if (cfg.conflicts.length || !i.operation) {
            lines.push(`    return ${i.opcode === undefined ? 2 : 1};`, `}`);
            continue;
        }
        lines.push(
            `    if (state->instructions_left == 0) goto suspend;`,
            `    state->instructions_left--;`
        );
        if (!verify && i.flow === 'next' && !i.patches && !i.patch) {
            const dataMove = i.operation === 'memory-ea' || i.operation === 'parallel-mem-reg';
            if ((!dataMove || i.registerCode < 32) && (loopBatchOps.has(i.operation) || dataMove)) {
                lines.push('    /* snow-loop-batch */');
                if ((i.mac || i.operation === 'mac') && macLoopOps.has(i.operation)) {
                    lines.push('    /* snow-mac-loop */');
                }
            }
            if (ccrLinearOps.has(i.operation)) lines.push('    /* snow-ccr-linear */');
        }
        if (verify && i.opc === undefined) {
            lines.push(`    if (!SnowVerifyInstruction(state, ${id}u, ${i.opcode}u, ${i.extension === undefined ? 'UINT32_MAX' : `${i.extension}u`})) return SNOW_AOT_CODE_CHANGED;`);
        }

        if (i.operation === 'indirect') {
            if (i.flow === 'indirect-call') {
                lines.push(`    if (SnowCallPush(state, ${i.successors[0]}) != 0) goto unsupported;`);
            }
            lines.push(`    state->pc = state->registers[${16 + i.addressRegister}] & 0xffffffu;`,
                '    goto dispatch;', '}');
            continue;
        }
        if (i.operation === 'indirect-conditional') {
            const nextPc = i.flow === 'indirect-call' ? i.successors[0] : ((i.pc + i.length) & 0xffffff);
            lines.push(`    uint32_t sr_${id} = state->sr;`, `    uint32_t nv_${id} = sr_${id} ^ (sr_${id} >> 2);`);
            const base = i.condition & 7;
            const invert = i.condition >= 8;
            let condExpr;
            if (base === 0) condExpr = `(sr_${id} & 1u) == 0`;
            else if (base === 1) condExpr = `(nv_${id} & 2u) == 0`;
            else if (base === 2) condExpr = `(sr_${id} & 4u) == 0`;
            else if (base === 3) condExpr = `(sr_${id} & 8u) == 0`;
            else if (base === 4) condExpr = `(sr_${id} & 52u) != 0`;
            else if (base === 5) condExpr = `(sr_${id} & 32u) == 0`;
            else if (base === 6) condExpr = `(sr_${id} & 64u) == 0`;
            else condExpr = `((nv_${id} & 2u) == 0) && ((sr_${id} & 4u) == 0)`;
            if (invert) condExpr = `!(${condExpr})`;
            lines.push(`    if (${condExpr}) {`);
            if (i.flow === 'indirect-call') {
                lines.push(`        if (SnowCallPush(state, ${nextPc}) != 0) goto unsupported;`);
            }
            lines.push(`        state->pc = state->registers[${16 + i.addressRegister}] & 0xffffffu;`,
                `        goto dispatch;`, `    }`, `    goto ${label(nextPc)};`, `}`);
            continue;
        }
        if (i.branch && (i.flow === 'jump' || i.flow === 'call')) {
            if (i.flow === 'call')
                lines.push('    if (SnowCallPush(state, ' + (id + i.length) + 'u)) goto unsupported;');
            lines.push('    state->pc = ' + operand(i) + ';', '    goto dispatch;', '}');
            continue;
        }
        if (i.operation === 'call') {
            const [callee, returnPc] = i.successors;
            lines.push(
                `    if (SnowCallPush(state, ${returnPc}) != 0) goto unsupported;`,
                `    goto ${label(callee)};`,
                `}`
            );
            continue;
        }
        if (i.operation === 'return') {
            lines.push(
                `    uint32_t returnpc_${id} = SnowCallPop(state);`,
                `    if (returnpc_${id} == UINT32_MAX) { state->pc = ${id}; return 1; }`,
                `    state->pc = returnpc_${id};`,
                `    goto dispatch;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'interrupt-return') {
            lines.push(
                `    uint32_t irqpc_${id} = SnowInterruptPop(state);`,
                `    if (irqpc_${id} == UINT32_MAX) goto unsupported;`,
                `    state->event_next_pc = irqpc_${id};`,
                `    return 7;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'reset') {
            lines.push(
                `    state->event_next_pc = ${i.successors[0]};`,
                `    return 4;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'do') {
            const [first, after] = i.successors;
            let countExpr = `${i.immediate}`;
            if (i.immediate === undefined) {
                if (i.registerCode >= 8 && i.registerCode <= 15) {
                    const acc = i.registerCode & 1;
                    const shift = i.registerCode >= 14 ? 24 : i.registerCode < 10 ? 0 : i.registerCode < 12 ? 48 : 24;
                    const mask = (i.registerCode >= 10 && i.registerCode < 12) ? 0xff : 0xffffff;
                    countExpr = `(uint32_t)((state->accumulators[${acc}] >> ${shift}) & 0x${mask.toString(16)}u)`;
                } else {
                    countExpr = i.registerCode < 32
                        ? `(state->registers[${i.registerCode & 31}] & 0xffffffu)`
                        : `(state->modifiers[${i.registerCode & 31}] & 0xffffffu)`;
                }
            }
            lines.push(
                `    int loop_${id} = SnowDoBegin(state, ${countExpr}, ${first}, ${i.loopEnd});`,
                `    if (loop_${id} == 0) goto ${label(after)};`,
                `    if (loop_${id} == 1) goto ${label(first)};`,
                `    goto unsupported;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'mmio') {
            let valueExpr = `${i.extension ?? 0}u`;
            let effectsExpr = '0u';
            if (i.mmioAccumulator) {
                lines.push(
                    `    if ((state->sr & 0x22c00u) != 0) goto unsupported;`,
                    `    int64_t xferwide_${id} = ${signExtend(`state->accumulators[${i.registerCode & 1}] & UINT64_C(0x00ffffffffffffff)`, 56)};`,
                    `    int64_t xferword_${id} = xferwide_${id} >> 24;`,
                    `    uint32_t xferflags_${id} = 0;`,
                    `    if (xferword_${id} > 8388607) { xferword_${id} = 8388607; xferflags_${id} = 64u; }`,
                    `    else if (xferword_${id} < -8388608) { xferword_${id} = -8388608; xferflags_${id} = 64u; }`
                );
                valueExpr = `((uint32_t)xferword_${id} & 0xffffffu)`;
                effectsExpr = `xferflags_${id}`;
            } else if (i.mmioRegister) {
                valueExpr = i.registerCode < 32
                    ? `(state->registers[${i.registerCode & 31}] & 0xffffffu)`
                    : `(state->modifiers[${i.registerCode & 31}] & 0xffffffu)`;
            }
            lines.push(
                `    state->mmio_address = ${i.mmio.address | (i.mmio.space === 'Y' ? 0x1000000 : 0)}u;`,
                `    state->mmio_value = ${valueExpr};`,
                `    state->event_sr_set = ${effectsExpr};`,
                `    state->event_next_pc = ${i.successors[0]};`,
                `    return 3;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'mmio-bit' || i.operation === 'mmio-test') {
            lines.push(
                `    state->mmio_address = ${i.mmio.address | (i.mmio.space === 'Y' ? 0x1000000 : 0)}u;`,
                `    state->mmio_value = ${i.bit | (i.setBit ? 32 : 0) | (i.operation === 'mmio-test' ? 64 : 0)}u;`,
                `    state->event_next_pc = ${i.successors[0]};`,
                `    return 5;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'mmio-branch') {
            lines.push(
                `    state->mmio_address = ${i.mmio.address | (i.mmio.space === 'Y' ? 0x1000000 : 0)}u;`,
                `    state->mmio_value = ${i.bit | (i.setBit ? 32 : 0)}u;`,
                `    state->event_target_pc = ${i.target};`,
                `    state->event_next_pc = ${i.successors[1]};`,
                `    return 6;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'mmio-ea') {
            if (!i.write) {
                lines.push(`    if (${symbol}WriteBlocked(state, SnowEaAddress(state, ${i.ea}u, NULL))) goto unsupported;`);
            }
            lines.push(`    state->mmio_address = ${i.mmio.address | (i.mmio.space === 'Y' ? 0x1000000 : 0)}u;`,
                `    state->mmio_value = ${i.ea | (i.space === 'Y' ? 64 : 0) | (i.write ? 128 : 0)}u;`,
                `    state->event_next_pc = ${i.successors[0]};`,
                '    return SNOW_AOT_MMIO_EA;', '}');
            continue;
        }
        if (i.operation === 'mmio-read') {
            lines.push(
                `    state->mmio_address = ${i.mmio.address | (i.mmio.space === 'Y' ? 0x1000000 : 0)}u;`,
                `    state->mmio_value = ${i.registerCode};`,
                `    state->event_next_pc = ${i.successors[0]};`,
                `    return 10;`,
                `}`
            );
            continue;
        }
        if (i.operation === 'control-byte') {
            const shift = (i.byte === 0 || i.byte === 3) ? 8 : 0;
            const target = i.byte >= 2 ? 'state->omr' : 'state->sr';
            const operand = i.immediate << shift;
            const mask = i.isOr ? operand : operand | (0xffffff ^ (255 << shift));
            lines.push(`    ${target} ${i.isOr ? '|=' : '&='} ${mask}u;`);
            if (i.byte === 0) {
                lines.push(`    state->event_next_pc = ${i.successors[0]};`, `    return 7;`, `}`);
                continue;
            }
        }
        if (i.operation === 'rep') {
            const [, after] = i.successors;
            const repCountExpr = i.repRegister !== undefined
                ? `(state->registers[${i.repRegister}] & 0xffffu)`
                : `${i.repCount}u`;
            lines.push(`    uint32_t rep_limit_${id} = ${repCountExpr};`);
            const op = i.repBody;
            if (!verify && op.operation === 'div') {
                lines.push(`    SnowRepeatDiv(state, ${op.divDstAcc}u, ${op.divSrcReg}u, rep_limit_${id});`,
                    `    SnowChargeRep(state, rep_limit_${id});`, `    state->pc = ${after};`,
                    `    if (!state->instructions_left) goto suspend;`, `    goto ${label(after)};`, `}`);
                continue;
            }
            const repMode = (op.ea >> 3) & 7;
            // The repeated register must not supply the address for the next iteration.
            const fastMemory = op.operation === 'memory-ea' && !op.mac && !op.alu &&
                linearEa(op.ea, op.registerCode) && repMode >= 2 && repMode <= 4 &&
                op.registerCode !== 16 + (op.ea & 7);
            if (fastMemory) {
                lines.push(`    if (!SnowTryRepMemoryEa(state, ${op.ea}u, ${op.space === 'Y' ? 1 : 0}u, ${op.write ? 1 : 0}u, ${op.registerCode}u, rep_limit_${id})) {`);
            }
            lines.push(`    for (uint32_t rep_${id} = 0; rep_${id} < rep_limit_${id}; ++rep_${id}) {`);
            if (verify) {
                lines.push(`        if (!SnowVerifyInstruction(state, ${i.repBody.pc}u, ${i.repBody.opcode}u, ${i.repBody.extension === undefined ? 'UINT32_MAX' : `${i.repBody.extension}u`})) return SNOW_AOT_CODE_CHANGED;`);
            }
            emitLinearOpC(i.repBody, `${id}_rep`);
            lines.push('    }');
            if (fastMemory) lines.push('    }');
            lines.push(`    SnowChargeRep(state, rep_limit_${id});`, `    state->pc = ${after};`,
                `    if (!state->instructions_left) goto suspend;`, `    goto ${label(after)};`, `}`);
            continue;
        }
        if (emitLinearOpC(i, id)) continue;
        if (i.operation === 'debug') {
            lines.push('    state->pc = ' + id + 'u; return SNOW_AOT_DEBUG_TRAP;', '}');
            continue;
        }
        if (i.operation === 'conditional' || i.operation === 'conditional-call' || i.operation === 'debug-conditional' || i.operation === 'break-conditional') {
            lines.push(`    uint32_t sr_${id} = state->sr;`, `    uint32_t nv_${id} = sr_${id} ^ (sr_${id} >> 2);`);
            const base = i.condition & 7;
            const invert = i.condition >= 8;
            let condExpr;
            if (base === 0) condExpr = `(sr_${id} & 1u) == 0`;
            else if (base === 1) condExpr = `(nv_${id} & 2u) == 0`;
            else if (base === 2) condExpr = `(sr_${id} & 4u) == 0`;
            else if (base === 3) condExpr = `(sr_${id} & 8u) == 0`;
            else if (base === 4) condExpr = `(sr_${id} & 52u) != 0`;
            else if (base === 5) condExpr = `(sr_${id} & 32u) == 0`;
            else if (base === 6) condExpr = `(sr_${id} & 64u) == 0`;
            else condExpr = `((nv_${id} & 2u) | (sr_${id} & 4u)) == 0`;
            if (invert) condExpr = `!(${condExpr})`;
            const [taken, untaken] = i.successors;
            if (i.branch) {
                lines.push('    if (' + condExpr + ') {');
                if (i.flow === 'conditional-call')
                    lines.push('        if (SnowCallPush(state, ' + untaken + 'u)) goto unsupported;');
                lines.push('        state->pc = ' + operand(i) + ';', '        goto dispatch;',
                    '    } else goto ' + label(untaken) + ';', '}');
            } else if (i.operation === 'break-conditional') {
                lines.push(`    if (${condExpr}) {`, '        uint32_t after = (state->la + 1) & 0xffffffu;', '        if (SnowEndDo(state)) goto unsupported;', '        state->pc = after;', '        goto dispatch;', `    } else goto ${label(taken)};`, '}');
            } else if (i.operation === 'debug-conditional') {
                lines.push(`    if (${condExpr}) { state->pc = ${id}u; return SNOW_AOT_DEBUG_TRAP; }`, `    goto ${label(taken)};`, '}');
            } else if (i.operation === 'conditional-call') {
                lines.push(
                    `    if (${condExpr}) {`,
                    `        if (SnowCallPush(state, ${untaken}) != 0) goto unsupported;`,
                    `        goto ${label(taken)};`,
                    `    } else goto ${label(untaken)};`,
                    `}`
                );
            } else {
                lines.push(`    if (${condExpr}) goto ${label(taken)}; else goto ${label(untaken)};`, `}`);
            }
            continue;
        }

        const next = i.successors[0];
        if (cfg.loopBoundaries[id]) {
            const targets = [...new Set(i.successors)];
            lines.push(
                `    uint32_t bnd_${id} = SnowDoBoundary(state, ${id + i.length - 1});`,
                `    switch (bnd_${id}) {`,
                ...targets.map(pc => `    case ${pc}u: goto ${label(pc)};`),
                `    default: goto unsupported;`,
                `    }`,
                `}`
            );
            continue;
        }
        if (!labels.has(next)) lines.push(`    state->pc = ${next};`);
        lines.push(`    goto ${label(next)};`, `}`);
    }

    lines.push(
        'suspend: return 0;',
        'unmapped: return 2;',
        'unsupported: return 1;',
        '}',
        ''
    );

    if (symbol === 'SnowAotRun') {
        const vectors = cfg.conflicts.length ? [] : cfg.interruptVectors.filter(vector => vector.word === undefined);
        lines.push(
            `uint32_t ${symbol}InterruptTarget(uint32_t offset) {`,
            '    switch (offset) {',
            ...vectors.map(({ offset, handler }) => `    case ${offset}u: return ${handler}u;`),
            '    default: return UINT32_MAX;',
            '    }',
            '}',
            ''
        );
        const timerVectors = cfg.conflicts.length ? [] : cfg.interruptVectors.filter(vector => vector.word !== undefined);
        lines.push(
            `uint32_t ${symbol}TimerTarget(uint32_t offset, uint32_t word) {`,
            '    uint32_t key = (offset << 24) | (word & 0xffffffu);',
            '    switch (key) {',
            ...timerVectors.map(({ offset, word, handler }) => `    case ${(offset * 0x1000000 + word) >>> 0}u: return ${handler}u;`),
            '    default: return UINT32_MAX;',
            '    }',
            '}',
            ''
        );
    }
    return lines.join('\n');
}
