// Lower only the unrounded integer MPY/MAC template. Moving the sign bit of
// the 56-bit accumulator to bit 63 makes host signed overflow exactly DSP V.
// One factor stays left-aligned, so the product is already scaled by 256.
// Matching the complete input keeps rounded modes and future forms exact.
const pattern = /^    int64_t macsrc0_(\d+) = \(int64_t\)\(\(int32_t\)\((state->|snow_regs\.)registers\[(\d+)\] << 8\) >> 8\);\n    int64_t macsrc1_\1 = \(int64_t\)\(\(int32_t\)\(\2registers\[(\d+)\] << 8\) >> 8\);\n    uint64_t macold56_\1 = \2accumulators\[([01])\] & UINT64_C\(0x00ffffffffffffff\);\n    int64_t macsigned_\1 = \(\(int64_t\)\(\(uint64_t\)\(macold56_\1\) << 8\) >> 8\);\n    int64_t frac_\1 = \(macsrc0_\1 \* macsrc1_\1\) \* 2;\n    int64_t sum_\1 = (0|macsigned_\1) ([+-]) frac_\1;\n    uint64_t accout_\1 = \(uint64_t\)sum_\1 & UINT64_C\(0x00ffffffffffffff\);\n    int64_t sumwrap_\1 = \(\(int64_t\)\(\(uint64_t\)\(accout_\1\) << 8\) >> 8\);\n    uint32_t newsr_\1 = \2sr & 0xffffc1u;\n    if \(sum_\1 != sumwrap_\1\) newsr_\1 \|= 66u;\n(?!    \/\* snow-ccr-nzue-begin)/gm;

export function lowerMacWidths(text, count) {
    return text.replace(pattern, (_, id, state, x, y, acc, old, sign) => {
        count();
        const lhs = old === '0' ? '0' : '(int64_t)(' + state + 'accumulators[' + acc + '] << 8)';
        const op = sign === '+' ? '__builtin_add_overflow' : '__builtin_sub_overflow';
        return [
            '    const int64_t sx_' + id + ' = (int32_t)(' + state + 'registers[' + x + '] << 8);',
            '    const int64_t sy_' + id + ' = (int32_t)(' + state + 'registers[' + y + '] << 8) >> 8;',
            '    int64_t aligned_' + id + ';',
            '    uint32_t newsr_' + id + ' = ' + state + 'sr & 0xffffc1u;',
            '    if (' + op + '(' + lhs + ', sx_' + id + ' * sy_' + id + ' * 2, &aligned_' + id + ')) newsr_' + id + ' |= 66u;',
            '    const uint64_t accout_' + id + ' = (uint64_t)aligned_' + id + ' >> 8;',
            ''
        ].join('\n');
    });
}
