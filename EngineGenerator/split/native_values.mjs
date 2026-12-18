// Scalar IR for the guarded native graph. These operations carry DSP values,
// never pointers to a register file. The generic graph remains the fallback
// for emitter forms this lowering cannot describe.
const r = n => `snow_regs.registers[${n}]`;
const m = n => `snow_regs.modifiers[${n}]`;
const a = n => `snow_regs.accumulators[${n}]`;
const sr = 'snow_regs.sr';
const word = expr => `((${expr}) & WORD_MASK)`;
const wide = expr => `(uint64_t)(${expr})`;
const sign24 = expr => `((int32_t)((uint32_t)(${expr}) << 8) >> 8)`;
const fromWord = expr => `((${wide(sign24(expr))} << 24) & UINT64_C(0x00ffffffffffffff))`;
const assign = (target, value) => ({ target, value });
const statement = ({ target, value }) => `    ${target} = ${value};\n`;
const valid = code => Number.isInteger(code) && code >= 4 && code < 32;

function readRegister(code, temporary) {
    const acc = a(code & 1);
    if (code < 8 || code >= 16) return { value: word(r(code)), effects: '' };
    if (code < 10) return { value: word(`(uint32_t)${acc}`), effects: '' };
    if (code < 12) return { value: word(`(uint32_t)(int32_t)(int8_t)(${acc} >> 48)`), effects: '' };
    if (code < 14) return { value: word(`(uint32_t)(${acc} >> 24)`), effects: '' };
    return {
        value: word(temporary),
        effects: `    const uint32_t ${temporary} = snow_native_acc_word(${acc});\n` +
            `    ${sr} |= (${temporary} >> 18) & 64u;\n`,
    };
}

function writeRegister(code, source) {
    const value = word(`(uint32_t)(${source})`);
    const acc = a(code & 1);
    if (code < 8 || code >= 16) return assign(r(code), value);
    if (code < 10) return assign(acc, `(${acc} & UINT64_C(0x00ffffffff000000)) | ${value}`);
    if (code < 12) return assign(acc, `(${acc} & UINT64_C(0x0000ffffffffffff)) | (${wide(`${value} & 0xffu`)} << 48)`);
    if (code < 14) return assign(acc, `(${acc} & UINT64_C(0x00ff000000ffffff)) | (${wide(value)} << 24)`);
    return assign(acc, fromWord(value));
}

function longTransfer(status, x, y, next, rn, update, write, pair) {
    if (pair < 0 || pair > 7 || rn < 16 || rn > 23) return;
    let code = update ? statement(assign(r(rn), next)) : '';
    const acc = a(pair & 1);
    const xword = `snow_x_${status}`;
    const yword = `snow_y_${status}`;
    if (write) {
        let srcX, srcY;
        if (pair === 2 || pair === 3) {
            srcX = readRegister(pair === 2 ? 5 : 7);
            srcY = readRegister(pair === 2 ? 4 : 6);
        } else if (pair >= 6) {
            srcX = readRegister(14 + (pair & 1), xword);
            srcY = readRegister(15 - (pair & 1), yword);
        } else {
            srcX = { value: word(`(uint32_t)(${acc} >> 24)`), effects: '' };
            srcY = { value: word(`(uint32_t)${acc}`), effects: '' };
        }
        code += srcX.effects + srcY.effects + statement(assign(`*${x}`, srcX.value)) + statement(assign(`*${y}`, srcY.value));
    } else {
        code += `    const uint32_t ${xword} = ${word(`*${x}`)};\n    const uint32_t ${yword} = ${word(`*${y}`)};\n`;
        let effects;
        if (pair === 2 || pair === 3) {
            effects = [assign(r(pair === 2 ? 5 : 7), xword), assign(r(pair === 2 ? 4 : 6), yword)];
        } else if (pair >= 6) {
            effects = [assign(acc, fromWord(xword)), assign(a(1 - (pair & 1)), fromWord(yword))];
        } else {
            const upper = pair < 2 ? `(${acc} & UINT64_C(0x00ff000000000000)) | (${wide(xword)} << 24)` : fromWord(xword);
            effects = [assign(acc, `${upper} | ${yword}`)];
        }
        code += effects.map(statement).join('');
    }
    return code + `    const int ${status} = SNOW_AOT_BUDGET;`;
}

function emitTransfer(status, helper, args) {
    const values = args.split(', ');
    const number = i => /^\d+u$/.test(values[i]) ? Number(values[i].slice(0, -1)) : NaN;
    const done = `    const int ${status} = SNOW_AOT_BUDGET;`;
    if (helper === 'snow_region_long' && values.length === 7 && [3, 4, 5, 6].every(i => Number.isInteger(number(i)))) {
        return longTransfer(status, values[0], values[1], values[2], number(3), number(4), number(5), number(6));
    }
    if (helper === 'snow_region_move' && values.length === 5 && valid(number(4)) && number(2) >= 16 && number(2) <= 23) {
        const [cell, next] = values;
        const rn = number(2);
        const write = number(3);
        const reg = number(4);
        if (write !== 0 && write !== 1) return;
        let code;
        if (write) {
            const source = readRegister(reg, `snow_sat_${status}`);
            code = source.effects + statement(assign(`*${cell}`, source.value));
        } else code = statement(writeRegister(reg, `*${cell}`));
        if (write || rn !== reg) code += statement(assign(r(rn), next));
        return code + done;
    }
    const src = number(0);
    const dst = number(1);
    if (!valid(src) || !valid(dst)) return;
    switch (helper) {
    case 'SnowReadMoveSource': {
        if (values.length !== 3 || !/^&\w+$/.test(values[2])) return;
        const source = readRegister(src, `snow_sat_${status}`);
        return source.effects + statement(assign(values[2].slice(1), source.value)) + done;
    }
    case 'SnowWriteMoveDest':
        return values.length === 3 ? statement(writeRegister(dst, values[2])) + done : undefined;
    case 'SnowMoveRegToReg': {
        if (values.length !== 2) return;
        const source = readRegister(src, `snow_sat_${status}`);
        return source.effects + statement(writeRegister(dst, source.value)) + done;
    }
    }
}

// A product in bits 63..8 has exactly the DSP's signed 56-bit overflow
// boundary. The host add can deliver V while emitting the wrapped value.
// Rounded forms keep the existing implementation, including tie handling.
function liftMacs(code) {
    const mac = /    int64_t macsrc0_(\w+) = ([^;]+);\n    int64_t macsrc1_\1 = ([^;]+);\n    uint64_t macold56_\1 = (snow_regs\.accumulators\[[01]\]) & UINT64_C\(0x00ffffffffffffff\);\n    int64_t macsigned_\1 = [^;]+;\n    int64_t frac_\1 = [^;]+;\n    int64_t sum_\1 = (macsigned_\1|0) ([+-]) frac_\1;\n    uint64_t accout_\1 = [^;]+;\n    int64_t sumwrap_\1 = [^;]+;\n    uint32_t newsr_\1 = snow_regs\.sr & 0xffffc1u;\n    if \(sum_\1 != sumwrap_\1\) newsr_\1 \|= 66u;\n    snow_ccr_acc = accout_\1; snow_ccr_pending = 1;\n    \4 = accout_\1;\n    snow_regs\.sr = newsr_\1;/g;
    return code.replace(mac, (_, id, x, y, acc, old, sign) =>
        `    const int64_t snow_product_${id} = (${x}) * (${y}) * INT64_C(${sign === '-' ? -512 : 512});\n` +
        `    int64_t snow_sum_${id};\n` +
        `    const int snow_overflow_${id} = __builtin_add_overflow(${old === '0' ? '(int64_t)0' : `(int64_t)(${acc} << 8)`}, ` +
            `snow_product_${id}, &snow_sum_${id});\n` +
        `    ${acc} = ((uint64_t)snow_sum_${id}) >> 8;\n` +
        `    snow_ccr_acc = ${acc}; snow_ccr_pending = 1;\n` +
        `    ${sr} = (${sr} & 0xffffc1u) | (snow_overflow_${id} ? 66u : 0u);`);
}

function liftAddSub(code) {
    const alu = /    int64_t ((?:d|ad)s_\w+) = \(\(int64_t\)\(\(uint64_t\)\((\w+)\) << 8\) >> 8\);\n    int64_t ((?:s|as)s_\w+) = \(\(int64_t\)\(\(uint64_t\)\((\w+)\) << 8\) >> 8\);\n    int64_t (?:res|asum)_(\w+) = \1 ([+-]) \3;\n    uint64_t accout_\5 = \(uint64_t\)\((?:res|asum)_\5\) & UINT64_C\(0x00ffffffffffffff\);\n    int64_t sumwrap_\5 = [^;]+;\n    uint32_t newsr_\5 = \(snow_regs\.sr\) & (0x[\da-f]+u);\n    if \(\((?:res|asum)_\5\) != sumwrap_\5\) newsr_\5 \|= 66u;/g;
    return code.replace(alu, (match, lhs, left, rhs, right, id, sign, mask, start) => {
        const rest = code.slice(start + match.length);
        if ([lhs, rhs, `res_${id}`, `asum_${id}`].some(name => new RegExp(`\\b${name}\\b`).test(rest))) return match;
        const builtin = sign === '+' ? 'add' : 'sub';
        return `    int64_t snow_alu_sum_${id};\n` +
            `    const int snow_alu_overflow_${id} = __builtin_${builtin}_overflow((int64_t)(${left} << 8), ` +
            `(int64_t)(${right} << 8), &snow_alu_sum_${id});\n` +
            `    uint64_t accout_${id} = (uint64_t)snow_alu_sum_${id} >> 8;\n` +
            `    int64_t sumwrap_${id} = snow_alu_sum_${id} >> 8;\n` +
            `    uint32_t newsr_${id} = (${sr} & ${mask}) | (snow_alu_overflow_${id} ? 66u : 0u);`;
    });
}

function lowerValues(code) {
    let unknown = false;
    code = code.replace(/^[ \t]*int (\w+) = (\w+)\(&snow_regs, ([^\n]*?)\);$/gm, (line, status, helper, args) => {
        const lowered = emitTransfer(status, helper, args);
        if (!lowered) unknown = true;
        return lowered ?? line;
    });
    code = code.replace(/\b(SnowEaAddress|SnowLuaAddress|snow_graph_banked_ea|snow_graph_ea)\(&snow_regs, (?:(?:&(snow_ram_\d+), ))?(\d+)u?(?:, (NULL|&\w+))?\)/g,
        (_, helper, plan, operand, next) => {
            const ea = Number(operand);
            const rn = ea & 7;
            const args = `${ea}u, ${r(16 + rn)}, ${r(24 + rn)}, ${m(rn)}`;
            if (helper === 'SnowLuaAddress') return `snow_native_lua(${args})`;
            const generic = `ea_from_values(${args}, ${next})`;
            if (!plan) return generic;
            const banked = `snow_banked_ea_from_base(${r(16 + rn)}, &${plan}, ${ea}u, ${next})`;
            return helper === 'snow_graph_ea' ? `(snow_ram_ready_${rn} ? ${banked} : ${generic})` : banked;
        });
    code = code.replace(/\bSnowDisplacedAddress\(&snow_regs, (\d+)u?, (-?\d+)\)/g, (_, rn, delta) =>
        `displaced_address(${word(r(16 + Number(rn)))}, ${word(m(rn))}, ${delta})`);
    if (unknown || code.includes('&snow_regs')) return;
    return liftAddSub(liftMacs(code));
}

const valuePattern = /\bsnow_regs\.(sr|(?:registers|accumulators|modifiers)\[\d+\])/g;
function scalar(field) {
    return `snow_native_${field.replace(/\[(\d+)\]/, '_$1')}`;
}

export function planNativeValues(ops, ram, preflight) {
    const writes = new Set(ops.flatMap(op => [...op.dirty, ...op.eaWrites]));
    const fields = new Set([...writes, 'sr']);
    const bodies = new Map();
    for (const op of ops) {
        const text = lowerValues(ram.update(op, true));
        const prep = lowerValues(preflight(op, 'SNOW_NATIVE_EXACT;'));
        if (text === undefined || prep === undefined) return;
        for (const [, field] of (text + prep).matchAll(valuePattern)) fields.add(field);
        bodies.set(op, { text, prep });
    }
    const rewrite = code => code.replace(valuePattern, (_, field) => scalar(field));
    return {
        count: fields.size,
        init: [...fields].map(field => `    ${field.startsWith('accumulators') ? 'uint64_t' : 'uint32_t'} ${scalar(field)} = state->${field};\n`).join(''),
        commit: [...writes].map(field => `state->${field} = ${scalar(field)}; `).join(''),
        values: op => bodies.get(op),
        rewrite,
    };
}

export const nativeValueHelpers = `
static inline __attribute__((always_inline)) uint32_t snow_native_acc_word(uint64_t acc) {
    const int32_t value = (int32_t)((int64_t)(acc << 8) >> 32);
    const int32_t upper = value > 0x7fffff ? 0x7fffff : value;
    const int32_t clipped = upper < -0x800000 ? -0x800000 : upper;
    return ((uint32_t)clipped & WORD_MASK) | (clipped != value ? 0x1000000u : 0u);
}

static inline __attribute__((always_inline)) uint32_t snow_native_lua(
    unsigned ea, uint32_t base, uint32_t index, uint32_t modifier) {
    uint32_t next;
    return ea_from_values(ea, base, index, modifier, &next) == UINT32_MAX ? UINT32_MAX : next;
}
`;
