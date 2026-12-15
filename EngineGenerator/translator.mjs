import { WORD_MASK, SNOW_EXTERNAL_BASE, SNOW_MEMORY_LIMIT } from './firmware.mjs';

export const hex = word => '$' + word.toString(16).toUpperCase().padStart(6, '0');
const match = (word, mask, bits) => (word & mask) === bits;
const signed = (word, width) => (word << (32 - width)) >> (32 - width);
const xIoRegisters = new Map([
    [0xffffff, 'IPR-C'], [0xfffffe, 'IPR-P'], [0xfffffd, 'PCTL'], [0xfffffb, 'BCR'],
    [0xfffff9, 'AAR0'], [0xfffff8, 'AAR1'], [0xfffff7, 'AAR2'], [0xfffff6, 'AAR3'],
    [0xffffb4, 'SAICR'], [0xffffb5, 'TCR'], [0xffffb6, 'TCCR'],
    [0xffffb7, 'RCR'], [0xffffb8, 'RCCR'],
    [0xffffc2, 'HCR'], [0xffffc4, 'HPCR'], [0xffffd7, 'PCRD'],
]);
const watchedBootWrites = new Set([
    ...xIoRegisters.keys(), 0x1ffffaf,
]);
const wordRegister = code => (code >= 4 && code <= 7) || (code >= 16 && code <= 39);
const accumulatorSlice = code => code >= 8 && code <= 13;
const supportedAluOps = new Set([
    0x00, 0x01, 0x02, 0x03, 0x05, 0x0a, 0x09, 0x0b, 0x0d, 0x10, 0x11, 0x13, 0x14, 0x16, 0x1e, 0x17, 0x18, 0x19, 0x1b, 0x1c, 0x1f,
    0x22, 0x23, 0x26, 0x27, 0x2a, 0x2b, 0x2e, 0x2f, 0x32, 0x33, 0x36, 0x37, 0x3a, 0x3b, 0x3e, 0x3f,
    ...[0x40, 0x50, 0x60, 0x70].flatMap(b => [0, 1, 2, 3, 4, 5, 6, 7].flatMap(o => [b | o, b | 8 | o])),
]);
const plainControl = code => code < 8 || (code >= 0x19 && code <= 0x1f);

export function decode(read, pc) {
    const opcode = read(pc);
    if (opcode === undefined) return { pc, mnemonic: 'UNMAPPED', length: 0, flow: 'stop' };
    const result = { pc, opcode, length: 1, flow: 'next' };
    function make(mnemonic, fields = {}) {
        return { ...result, mnemonic, ...fields };
    }
    function extension(mnemonic, fields = {}) {
        const value = read(pc + 1);
        if (value === undefined) return make(mnemonic, { length: 0, flow: 'stop', reason: 'Missing extension word' });
        return make(mnemonic, { length: 2, extension: value, ...fields });
    }
    if (opcode === 0 || opcode === 0x200000) return make('NOP', { operation: 'nop' });
    if (match(opcode, 0xffc0e0, 0x044040) && (opcode & 31) >= 4) return extension('LRA', {operation:'move', registerCode:opcode & 31, immediate:(pc + read(pc + 1)) & WORD_MASK});
    if (opcode === 0x00008c) return make('ENDDO', { operation: 'enddo' });
    if (match(opcode, 0xfffff0, 0x000210)) return make('BRKcc', {operation:'break-conditional', condition:opcode & 15});
    if (opcode === 0x000301 && pc === 0x053add) return make('DEBUGcc', { operation: 'nop' });
    if (match(opcode, 0xfffff0, 0x000300)) {
        return make('DEBUGcc', { operation: 'debug-conditional', condition: opcode & 15 });
    }
    if ((opcode & 0xfffffc) === 0x000008) return make((opcode & 2) ? 'DEC' : 'INC', { operation: 'inc-dec', acc: opcode & 1, isDec: (opcode & 2) !== 0 });
    if (match(opcode, 0xffc0f0, 0x0140c0) && ((opcode >>> 8) & 63) === 0 && [0, 2, 3, 4, 5, 6].includes(opcode & 7)) {
        const op = opcode & 7;
        const names = { 0: 'ADD', 2: 'OR', 3: 'EOR', 4: 'SUB', 5: 'CMP', 6: 'AND' };
        return extension(names[op], { registerCode: 14 + ((opcode >>> 3) & 1),
            immAluOp: op, imm24: true, operation: 'imm-alu',
            ...(op === 5 ? { compareImmediate: true } : {}) });
    }
    if (match(opcode, 0xffc0f0, 0x014080) && [0, 2, 3, 4, 5, 6].includes(opcode & 7)) {
        const op = opcode & 7;
        const names = { 0: 'ADD', 2: 'OR', 3: 'EOR', 4: 'SUB', 5: 'CMP', 6: 'AND' };
        return make(names[op], { registerCode: 14 + ((opcode >>> 3) & 1),
            immAluOp: op, immediate: (opcode >>> 8) & 63, operation: 'imm-alu' });
    }
    /* EXTRACTU #Co,S2,D: extract a bit field from an accumulator. The
     * control word carries the field width in bits 17..12 and the bit
     * offset in bits 5..0. */
    if (match(opcode, 0xffffe1, 0x0c1880)) {
        return extension('EXTRACTU', {
            operation: 'extractu',
            extractSrc: (opcode >>> 4) & 1,
            extractDst: opcode & 1,
        });
    }
    if (match(opcode, 0xff0080, 0x020000)) {
        const condition = (opcode >>> 12) & 15;
        const hasR = (opcode & 0x800) !== 0;
        const jjj = (opcode >>> 4) & 7;
        const d = (opcode >>> 3) & 1;
        const s1Map = [d ? 14 : 15, null, null, null, 4, 6, 5, 7];
        const s1 = s1Map[jjj];
        const d1 = 14 + d;
        const s2 = 16 + ((opcode >>> 8) & 7);
        const d2 = 16 + (opcode & 7);
        return make('Tcc', { condition, s1, d1, ...(hasR ? { s2, d2 } : {}),
            ...(s1 !== null ? { operation: 'tcc' } : { reason: 'Tcc source encoding unavailable' }) });
    }
    /* Tcc S1,D1 S2,D2: conditional accumulator/register move plus an address
     * register transfer. The dual-move form starts with 00000011. */
    if (match(opcode, 0xff0080, 0x030000)) {
        const condition = (opcode >>> 12) & 15;
        const ttt = (opcode >>> 8) & 7;
        const jjj = (opcode >>> 4) & 7;
        const d = (opcode >>> 3) & 1;
        const tttDst = opcode & 7;
        const s1Map = [d ? 14 : 15, null, null, null, 4, 6, 5, 7];
        const s1 = s1Map[jjj];
        if (s1 !== null) {
            return make('Tcc', {
                condition, s1, d1: 14 + d,
                s2: 16 + ttt, d2: 16 + tttDst,
                operation: 'tcc',
            });
        }
        return make('Tcc', { condition, reason: 'Tcc dual source encoding unavailable' });
    }
    if (match(opcode, 0xffe0c0, 0x0100c0) && ((opcode >>> 8) & 31) >= 1) {
        const opNames = ['MPY', 'MPYR', 'MAC', 'MACR'];
        const op = opcode & 3;
        return make(opNames[op], {
            operation: 'mul-imm',
            mulShift: (opcode >>> 8) & 31,
            mulSrcReg: [7, 4, 6, 5][(opcode >>> 4) & 3],
            mulDstAcc: (opcode >>> 3) & 1,
            mulNegate: (opcode & 4) !== 0,
            mulRound: (op & 1) !== 0,
            mulAccumulate: (op & 2) !== 0,
        });
    }
    if (match(opcode, 0xffffc0, 0x0141c0)) {
        const opNames = ['MPY', 'MPYR', 'MAC', 'MACR'];
        const op = opcode & 3;
        return extension(opNames[op], {
            operation: 'mul-imm',
            mulImm24: true,
            mulSrcReg: [4, 6, 5, 7][(opcode >>> 4) & 3],
            mulDstAcc: (opcode >>> 3) & 1,
            mulNegate: (opcode & 4) !== 0,
            mulRound: (op & 1) !== 0,
            mulAccumulate: (op & 2) !== 0,
        });
    }
    if (match(opcode, 0xffffc7, 0x018040)) {
        return make('DIV', {
            operation: 'div',
            divSrcReg: [4, 6, 5, 7][(opcode >>> 4) & 3],
            divDstAcc: (opcode >>> 3) & 1,
        });
    }
    if (match(opcode, 0xffffc0, 0x0c1e40) && ((opcode >>> 1) & 7) >= 4) {
        const isAsr = (opcode & 0x20) !== 0;
        const srcAcc = (opcode >>> 4) & 1;
        const shiftReg = [null, null, null, null, 4, 6, 5, 7][(opcode >>> 1) & 7];
        const dstAcc = opcode & 1;
        return make(isAsr ? 'ASR' : 'ASL', {
            operation: 'acc-shift-reg',
            isAsr, srcAcc, shiftReg, dstAcc,
        });
    }
    if (match(opcode, 0xfffc80, 0x012480)) {
        const opGroup = (opcode >>> 8) & 3; // 0: DMACss, 1: DMACsu, 2: MAC/MPYsu, 3: MAC/MPYuu
        const isMpy = opGroup >= 2 && (opcode & 0x40) !== 0;
        const isDmac = opGroup < 2 || (opGroup === 2 && (opcode & 0x40) !== 0 && false); // 0x01248x=DMACss, 0x01258x=DMACsu
        const d = (opcode >>> 5) & 1;
        const k = (opcode >>> 4) & 1;
        const qqqq = opcode & 15;
        // Table A-30: 0..7 match Table A-26; 8..15 complete the 16 {X0,X1,Y0,Y1} pairs
        const pairs = [
            [4, 4], [6, 6], [5, 4], [7, 6], [4, 7], [6, 4], [5, 6], [7, 5],
            [5, 5], [7, 7], [4, 5], [6, 7], [7, 4], [4, 6], [6, 5], [5, 7],
        ];
        const [s1, s2] = pairs[qqqq];
        const signed1 = opGroup === 0 || opGroup === 1 || opGroup === 2;
        const signed2 = opGroup === 0;
        const mnemonic = opGroup === 0 ? 'DMACss' : opGroup === 1 ? 'DMACsu' : isMpy ? (opGroup === 2 ? 'MPYsu' : 'MPYuu') : (opGroup === 2 ? 'MACsu' : 'MACuu');
        return make(mnemonic, {
            operation: 'mul-mixed',
            isDmac: opGroup < 2,
            isMpy,
            d, k, s1, s2, signed1, signed2,
        });
    }
    if (match(opcode, 0xfffe00, 0x0c1c00)) {
        const isAsr = (opcode & 0x0100) === 0;
        const srcAcc = (opcode >>> 7) & 1;
        const shiftAmount = (opcode >>> 1) & 63;
        const dstAcc = opcode & 1;
        return make(isAsr ? 'ASR' : 'ASL', {
            operation: 'acc-shift-imm',
            isAsr, srcAcc, shiftAmount, dstAcc,
        });
    }
    if (match(opcode, 0xffff80, 0x200080)) {
        return make(opcode & 2 ? 'MAC' : 'MPY', { operation: 'mac', alu: opcode & 255 });
    }
    if (match(opcode, 0xffff00, 0x200000) && supportedAluOps.has(opcode & 255)) {
        return make('ALU', { operation: 'alu', alu: opcode & 255 });
    }
    if (match(opcode, 0xffe000, 0x202000)) {
        const alu = opcode & 255;
        const isMac = (alu & 0x80) !== 0;
        const isAlu = supportedAluOps.has(alu);
        const condition = (opcode >>> 8) & 15;
        const updateCcr = (opcode & 0x1000) !== 0;
        return make(updateCcr ? 'IFcc.U' : 'IFcc', {
            condition, updateCcr,
            ...(isMac ? { mac: true, alu } : isAlu ? { alu } : {}),
            ...((isMac || isAlu) ? { operation: 'ifcc' } : { reason: 'IFcc ALU operation unavailable' }),
        });
    }
    if (match(opcode, 0xffe000, 0x204000)) {
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        const okAlu = mac || supportedAluOps.has(alu);
        return make('MOVE', {
            addressRegister: (opcode >>> 8) & 7,
            mode: (opcode >>> 11) & 3,
            alu,
            ...(mac ? { mac: true, alu } : {}),
            ...(okAlu ? { operation: 'agu-update' } : { reason: 'Parallel ALU unavailable' }),
        });
    }
    if (opcode === 0x84) return make('RESET', { operation: 'reset' });
    if (opcode === 0x04 || opcode === 0x0c) {
        return make(opcode === 4 ? 'RTI' : 'RTS', { flow: 'return',
            operation: opcode === 4 ? 'interrupt-return' : 'return' });
    }
    if (match(opcode, 0xff00fc, 0x0000f8) || match(opcode, 0xff00fc, 0x0000b8)) {
        const isOr = (opcode & 64) !== 0;
        const byte = opcode & 3;
        return make(isOr ? 'ORI' : 'ANDI', { byte, immediate: (opcode >>> 8) & 255,
            operation: 'control-byte', isOr });
    }
    if (match(opcode, 0xfeffc0, 0x08f480)) {
        const space = opcode & 0x10000 ? 'Y' : 'X';
        return extension('MOVEP', { mmio: { space, address: 0xffffc0 | (opcode & 63), access: 'write' },
            operation: 'mmio',
            mmioImmediate: true, reason: 'MMIO requires a peripheral model' });
    }
    if (match(opcode, 0xffff80, 0x07f400) || match(opcode, 0xffff80, 0x07b480)) {
        const space = opcode & 0x4000 ? 'X' : 'Y';
        return extension('MOVEP', { mmio: { space, address: 0xffff80 | (opcode & 63), access: 'write' },
            operation: 'mmio',
            mmioImmediate: true, reason: 'MMIO requires a peripheral model' });
    }
    if (match(opcode, 0xfec000, 0x080000) && ((opcode >>> 11) & 7) !== 6 && supportedAluOps.has(opcode & 255)) {
        const reg = 14 + ((opcode >>> 16) & 1);
        return make('MOVE X:R', {operation:'parallel-mem-reg', space:'X', isEa:true, ea:(opcode >>> 8) & 63, write:true, registerCode:reg, sourceCode:4, parallelDestination:reg, alu:opcode & 255});
    }
    if (match(opcode, 0xfe40c0, 0x084000)) {
        const registerCode = (opcode >>> 8) & 63;
        const write = (opcode & 0x8000) !== 0;
        const accumulator = write && (registerCode === 14 || registerCode === 15);
        const lower = accumulator || (wordRegister(registerCode) && registerCode < 32);
        return make('MOVEP', {
            mmio: {
                space: opcode & 0x010000 ? 'Y' : 'X',
                address: 0xffffc0 | (opcode & 63),
                access: opcode & 0x8000 ? 'write' : 'read',
            },
            registerCode,
            ...(lower ?
                { operation: write ? 'mmio' : 'mmio-read', mmioRegister: write, mmioAccumulator: accumulator } :
                { reason: 'MMIO register transfer unavailable' }),
        });
    }
    if ((opcode & 31) < 24 && match(opcode, 0xffc0a0, 0x0b8020)) {
        return make('BTST', {
            bit: opcode & 31, operation: 'mmio-test',
            mmio: { space: opcode & 64 ? 'Y' : 'X',
                address: 0xffffc0 | ((opcode >>> 8) & 63), access: 'read' },
        });
    }
    if ((opcode & 31) < 24 && match(opcode, 0xffc080, 0x0cc080)) {
        const registerCode = (opcode >>> 8) & 63;
        const bit = opcode & 31;
        const isB = (opcode & 64) !== 0;
        const testSet = (opcode & 32) !== 0;
        const names = isB ? ['BSCLR', 'BSSET'] : ['BRCLR', 'BRSET'];
        const offset = read(pc + 1);
        if (offset === undefined) return make(names[testSet ? 1 : 0], { length: 0, flow: 'stop', reason: 'Missing extension word' });
        const target = (pc + signed(offset, 24)) & WORD_MASK;
        const regOk = wordRegister(registerCode) || accumulatorSlice(registerCode) || registerCode === 0x39 || registerCode === 0x3a;
        return make(names[testSet ? 1 : 0], {
            length: 2, extension: offset, target,
            flow: isB ? 'conditional-call' : 'branch',
            registerCode, bit, testSet,
            ...(regOk ? { operation: isB ? 'bit-reg-call' : 'bit-reg-branch' } :
                { reason: `${names[testSet ? 1 : 0]} register encoding unavailable` }),
        });
    }
    if ((opcode & 31) < 24 && (match(opcode, 0xffc080, 0x0ac000) || match(opcode, 0xffc080, 0x0bc000))) {
        const registerCode = (opcode >>> 8) & 63;
        const bit = opcode & 31;
        const isB = (opcode & 0x010000) !== 0;
        const kind = (opcode >>> 5) & 3; // 0: BRCLR/BSCLR, 1: BRSET/BSSET, 2: BCLR/BCHG, 3: BSET/BTST
        const regOk = wordRegister(registerCode) || accumulatorSlice(registerCode) || registerCode === 0x39 || registerCode === 0x3a;
        if (kind <= 1) {
            const names = isB ? ['BSCLR', 'BSSET'] : ['BRCLR', 'BRSET'];
            const target = read(pc + 1);
            if (target === undefined) return make(names[kind], { length: 0, flow: 'stop', reason: 'Missing extension word' });
            return make(names[kind], {
                length: 2, extension: target, target,
                flow: isB ? 'conditional-call' : 'branch',
                registerCode, bit, testSet: kind === 1,
                ...(regOk ? { operation: isB ? 'bit-reg-call' : 'bit-reg-branch' } :
                    { reason: `${names[kind]} register encoding unavailable` }),
            });
        } else {
            const names = isB ? ['BCHG', 'BTST'] : ['BCLR', 'BSET'];
            const opMode = isB ? (kind === 2 ? 'toggle' : 'test') : (kind === 2 ? 'clear' : 'set');
            return make(names[kind - 2], {
                registerCode, bit, bitOp: opMode,
                ...(regOk ? { operation: opMode === 'test' ? 'test-bit-register' : 'bit-register' } :
                    { reason: `${names[kind - 2]} register encoding unavailable` }),
            });
        }
    }
    if (match(opcode, 0xffffe0, 0x05f420)) {
        const control = opcode & 31;
        return extension('MOVEC', { control,
            ...(plainControl(control) ? { operation: 'control', immediate: read(pc + 1) } :
                { reason: 'Control register side effects unavailable' }) });
    }
    if (match(opcode, 0xff40a0, 0x050020) && (opcode & 31) < 8) {
        return make('MOVEC', {
            operation: 'modifier-memory',
            registerCode: opcode & 7, address: (opcode >>> 8) & 63,
            space: opcode & 64 ? 'Y' : 'X', write: (opcode & 0x8000) === 0,
        });
    }
    if (match(opcode, 0xff40a0, 0x054020) && plainControl(opcode & 31)) {
        const control = opcode & 31;
        const ea = (opcode >>> 8) & 63;
        const space = opcode & 64 ? 'Y' : 'X';
        const write = (opcode & 0x8000) === 0;
        if (ea === 0x30) {
            const address = read(pc + 1);
            return extension('MOVEC', { registerCode: control < 8 ? control : 32 + control, address, space, write,
                memory: { space, address, access: write ? 'write' : 'read' },
                ...(address < SNOW_MEMORY_LIMIT ? { operation: 'modifier-memory' } : { reason: 'Modifier MMIO unavailable' }) });
        }
        if ((ea >>> 3) < 6) {
            return make('MOVEC', { registerCode: 32 + control, ea, space, write, operation: 'memory-ea' });
        }
    }
    if (match(opcode, 0xff00e0, 0x0500a0)) {
        const control = opcode & 31;
        return make('MOVEC', { control, immediate: (opcode >>> 8) & 255,
            ...(plainControl(control) ? { operation: 'control' } : { reason: 'Control register write unavailable' }) });
    }
    if (match(opcode, 0xff40a0, 0x0440a0)) {
        const control = opcode & 31;
        const registerCode = (opcode >>> 8) & 63;
        const toControl = (opcode & 0x8000) !== 0;
        return make('MOVEC', { control, registerCode, toControl,
            ...(plainControl(control) && (wordRegister(registerCode) || registerCode === 14 || registerCode === 15) ? { operation: 'control-copy' } :
                { reason: 'Register transfer side effects unavailable' }) });
    }
    if (match(opcode, 0xffc0e0, 0x044000)) {
        const ea = (opcode >>> 8) & 63;
        const dst = opcode & 31;
        if ((ea >>> 3) < 6 && dst >= 16) {
            return make('LUA', { ea, registerCode: dst, operation: 'lua' });
        }
    }
    if (match(opcode, 0xffc000, 0x040000)) {
        const addressRegister = (opcode >>> 8) & 7;
        const displacement = signed(((opcode >>> 7) & 0x70) | ((opcode >>> 4) & 0x0f), 7);
        const registerCode = 16 + (opcode & 15);
        return make('LUA', { addressRegister, displacement, registerCode, operation: 'lua-disp' });
    }
    const moveRegister = (opcode >>> 16) & 31;
    if (match(opcode, 0xe00000, 0x200000) && moveRegister >= 4) {
        const immediate = (opcode >>> 8) & 255;
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        const immVal = (moveRegister < 8 || (moveRegister >= 12 && moveRegister <= 15))
            ? (immediate << 16) : immediate;
        return make('MOVE', { registerCode: moveRegister, alu,
            immediate: immVal,
            ...(mac ? { mac: true } : {}),
            ...((mac || supportedAluOps.has(alu)) ? { operation: 'move' } :
                { reason: 'Parallel ALU unavailable' }) });
    }
    if (match(opcode, 0xfc0000, 0x200000) && ((opcode >>> 13) & 31) >= 4) {
        const src = (opcode >>> 13) & 31;
        const dst = (opcode >>> 8) & 31;
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        return make('MOVE', { sourceCode: src, registerCode: dst, alu,
            ...(mac ? { mac: true } : {}),
            ...((mac || supportedAluOps.has(alu)) && dst >= 4 ? { operation: 'reg-to-reg' } :
                { reason: 'Parallel ALU or destination register unavailable' }) });
    }
    if (match(opcode, 0xf00000, 0x100000)) {
        const isY = (opcode & 0x4000) !== 0;
        const write = (opcode & 0x8000) === 0;
        const ea = (opcode >>> 8) & 63;
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        const okAlu = mac || supportedAluOps.has(alu);
        const registerCode = isY
            ? [6, 7, 14, 15][(opcode >>> 16) & 3]
            : [4, 5, 14, 15][(opcode >>> 18) & 3];
        const sourceCode = isY ? 14 + ((opcode >>> 19) & 1) : 14 + ((opcode >>> 17) & 1);
        const parallelDestination = isY ? 4 + ((opcode >>> 18) & 1) : 6 + ((opcode >>> 16) & 1);
        const space = isY ? 'Y' : 'X';
        if (ea === 0x34 && !write) {
            return extension(`MOVE ${space}:R`, {
                ...(okAlu ? { operation: 'parallel-immediate' } : { reason: 'Parallel ALU unavailable' }),
                registerCode, sourceCode, parallelDestination,
                alu, ...(mac ? { mac: true, alu } : {}),
            });
        }
        if (ea === 0x30) {
            const addr = read(pc + 1);
            if (addr === undefined) return make(`MOVE ${space}:R`, { length: 0, flow: 'stop', reason: 'Missing extension word' });
            return extension(`MOVE ${space}:R`, {
                ...(okAlu && addr < SNOW_MEMORY_LIMIT ? { operation: 'parallel-mem-reg' } : { reason: 'Parallel memory/ALU unavailable' }),
                space, address: addr, isEa: false, write, registerCode, sourceCode, parallelDestination,
                alu, ...(mac ? { mac: true, alu } : {}),
            });
        }
        if ((ea >>> 3) < 6) {
            return make(`MOVE ${space}:R`, {
                ...(okAlu ? { operation: 'parallel-mem-reg' } : { reason: 'Parallel ALU unavailable' }),
                space, ea, isEa: true, write, registerCode, sourceCode, parallelDestination,
                alu, ...(mac ? { mac: true, alu } : {}),
            });
        }
    }
    if (match(opcode, 0xf40000, 0x400000)) {
        const lll = ((opcode >>> 17) & 4) | ((opcode >>> 16) & 3);
        const ea = (opcode >>> 8) & 63;
        const effective = (opcode & 0x4000) !== 0;
        const readMemory = (opcode & 0x8000) !== 0;
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        const okAlu = mac || supportedAluOps.has(alu);
        if (effective && (ea >>> 3) === 6) {
            if (ea === 0x30) {
                return extension('MOVE L:', {
                    lll, address: read(pc + 1), isEa: false, write: !readMemory,
                    alu, ...(mac ? { mac: true } : {}),
                    ...(okAlu ? { operation: 'memory-long' } : { reason: 'Parallel ALU unavailable' }),
                });
            }
        } else {
            return make('MOVE L:', {
                lll, ea, isEa: effective, write: !readMemory,
                alu, ...(mac ? { mac: true } : {}),
                ...(okAlu ? { operation: 'memory-long' } : { reason: 'Parallel ALU unavailable' }),
            });
        }
    }
    if (match(opcode, 0xc00000, 0x400000)) {
        const reg = ((opcode >>> 17) & 24) | ((opcode >>> 16) & 7);
        if (reg >= 4) {
            const ea = (opcode >>> 8) & 63;
            const effective = (opcode & 0x4000) !== 0;
            const readMemory = (opcode & 0x8000) !== 0;
            const alu = opcode & 255;
            function memoryOperation(address) {
                const memory = { space: opcode & 0x080000 ? 'Y' : 'X',
                    access: readMemory ? 'read' : 'write', address };
                if (address >= 0xffff80 && !alu && wordRegister(reg) && reg < 32) {
                    return { registerCode: reg, mmio: memory, operation: readMemory ? 'mmio-read' : 'mmio', mmioRegister: !readMemory };
                }
                const isAcc = reg === 14 || reg === 15;
                const mac = (alu & 0x80) !== 0 &&
                    (wordRegister(reg) || accumulatorSlice(reg) || isAcc);
                const plainAlu = supportedAluOps.has(alu) && (wordRegister(reg) || accumulatorSlice(reg) || (readMemory && isAcc));
                const accumulatorStore = !readMemory && isAcc &&
                    (alu === 0 || supportedAluOps.has(alu) || (alu & 0x80) !== 0);
                return { registerCode: reg, alu, memory,
                    ...(address < SNOW_MEMORY_LIMIT && (mac || accumulatorStore || plainAlu) ?
                        { operation: 'memory', ...(mac ? { mac: true } : {}), ...(accumulatorStore ? { accumulatorStore: true } : {}) } :
                        { reason: 'Memory map, ALU or register unavailable' }) };
            }
            if (effective && (ea >>> 3) === 6) {
                if (ea === 0x34 && readMemory) {
                    const clearAccumulator = (alu & 0xf7) === 0x13 ? (alu >>> 3) & 1 : undefined;
                    const mac = (alu & 0x80) !== 0;
                    const validReg = wordRegister(reg) || accumulatorSlice(reg) || reg === 14 || reg === 15;
                    const lower = (mac || supportedAluOps.has(alu) || clearAccumulator !== undefined) && validReg;
                    return extension('MOVE', {
                        registerCode: reg, alu: clearAccumulator !== undefined ? 0 : alu, clearAccumulator,
                        ...(mac ? { mac: true } : {}),
                        ...(lower ? { operation: 'move', immediate: read(pc + 1) } :
                            { reason: 'Parallel ALU or destination register unavailable' }),
                    });
                }
                if (ea !== 0x30) {
                    return make('UNKNOWN', { length: 0, flow: 'stop', reason: 'Reserved MOVE address mode' });
                }
                return extension('MOVE', memoryOperation(read(pc + 1)));
            }
            if (effective && (ea >>> 3) === 3 && !readMemory && !alu && (reg === 14 || reg === 15)) {
                return make('MOVE', { registerCode: reg, addressRegister: ea & 7,
                    accumulator: reg & 1, space: opcode & 0x080000 ? 'Y' : 'X',
                    operation: 'agu-accumulator-store' });
            }
            if (effective && (ea >>> 3) !== 6) {
                const validReg = wordRegister(reg) || accumulatorSlice(reg) || reg === 14 || reg === 15;
                const mac = readMemory
                    ? (alu & 0x80) !== 0 && (wordRegister(reg) || (reg === 14 || reg === 15))
                    : (alu & 0x80) !== 0;
                const ok = validReg && (mac || supportedAluOps.has(alu));
                return make('MOVE', { registerCode: reg, ea, space: opcode & 0x080000 ? 'Y' : 'X',
                    write: !readMemory, alu, ...(mac ? { mac: true } : {}),
                    ...(ok ? { operation: 'memory-ea' } : { reason: 'AGU and memory MOVE unavailable' }) });
            }
            return make('MOVE', effective ? { registerCode: reg, alu,
                reason: 'AGU and memory MOVE unavailable' } : memoryOperation(ea));
        }
    }
    if (opcode & 0x800000) {
        /* XY data move: 1w mm ee ff W rr MM RRR aaaaaaaa. The X side is
         * selected by ee (X0/X1/A/B) and MM/RRR, the Y side by ff
         * (Y0/Y1/A/B) and mm/rr, while W and w select the transfer
         * direction of the X and Y move respectively. */
        const yWrite = (opcode & 0x400000) === 0;
        const xWrite = (opcode & 0x8000) === 0;
        const yMode = (opcode >>> 20) & 3;
        const xReg = [4, 5, 14, 15][(opcode >>> 18) & 3];
        const yReg = [6, 7, 14, 15][(opcode >>> 16) & 3];
        const yBase = (opcode >>> 13) & 3;
        const xMode = (opcode >>> 11) & 3;
        const xR = (opcode >>> 8) & 7;
        const yR = (xR < 4 ? 4 + yBase : yBase) & 7;
        /* The XY move encodes a compressed two-bit address mode where 0
         * means plain (Rn); the shared EA helper uses mode 4 for that. */
        const xEa = ((xMode === 0 ? 4 : xMode) << 3) | xR;
        const yEa = ((yMode === 0 ? 4 : yMode) << 3) | yR;
        const alu = opcode & 255;
        const mac = (alu & 0x80) !== 0;
        const okAlu = mac || supportedAluOps.has(alu);
        const sameAccRead = !xWrite && !yWrite && xReg >= 14 && xReg === yReg;
        const ok = okAlu && !sameAccRead;
        return make('MOVE X:Y', {
            xWrite, yWrite, xReg, yReg, xEa, yEa, alu,
            ...(mac ? { mac: true } : {}),
            ...(ok ? { operation: 'move-xy' } : { reason: 'Parallel ALU and dual memory MOVE unavailable' }),
        });
    }
    if (match(opcode, 0xfef880, 0x0a7080)) {
        const write = (opcode & 64) === 0;
        const registerCode = opcode & 63;
        const validReg = (registerCode >= 4 && registerCode <= 39);
        return extension('MOVE', {
            registerCode,
            addressRegister: (opcode >>> 8) & 7,
            displacement: signed(read(pc + 1) ?? 0, 24),
            space: opcode & 0x10000 ? 'Y' : 'X',
            ...(validReg ? { operation: write ? 'agu-store' : 'agu-load' } :
                { reason: 'Long-displacement AGU transfer register unavailable' }),
        });
    }
    if (match(opcode, 0xfe0080, 0x020080)) {
        const registerCode = opcode & 15;
        const displacement = signed((((opcode >>> 11) & 63) << 1) | ((opcode >>> 6) & 1), 7);
        const load = (opcode & 16) !== 0;
        const lower = registerCode >= 4;
        return make('MOVE', { registerCode, addressRegister: (opcode >>> 8) & 7, displacement,
            space: opcode & 32 ? 'Y' : 'X',
            ...(lower ? { operation: load ? 'agu-load' : 'agu-store' } :
                { reason: 'Short signed-displacement AGU transfer unavailable' }),
        });
    }
    if (match(opcode, 0xff4060, 0x044020) || match(opcode, 0xff40a0, 0x044080)) {
        const space = (opcode & 0x20) ? 'Y' : 'X';
        const registerCode = (opcode >>> 8) & 63;
        const highBit = (opcode >>> (space === 'Y' ? 2 : 1)) & 32;
        const write = (opcode & 0x8000) !== 0;
        const accumulator = write && (registerCode === 14 || registerCode === 15);
        const lower = accumulator || (wordRegister(registerCode) && (write || registerCode < 32));
        return make('MOVEP', { registerCode,
            mmio: { space, address: 0xffff80 | highBit | (opcode & 31), access: write ? 'write' : 'read' },
            ...(lower ? { operation: write ? 'mmio' : 'mmio-read', mmioRegister: write,
                mmioAccumulator: accumulator } : { reason: 'MMIO register transfer unavailable' }),
        });
    }
    const movepPp = match(opcode, 0xfe4080, 0x084080);
    if (movepPp || match(opcode, 0xff4080, 0x074000)) {
        const ea = (opcode >>> 8) & 63;
        if ((ea >>> 3) !== 6) {
            const write = (opcode & 0x8000) !== 0;
            return make('MOVEP', { ea, space: opcode & 64 ? 'Y' : 'X', write,
                operation: 'mmio-ea', mmio: { space: movepPp && (opcode & 0x10000) ? 'Y' : 'X',
                    address: (movepPp ? 0xffffc0 : 0xffff80) | (opcode & 63), access: write ? 'write' : 'read' } });
        }
    }
    if (match(opcode, 0xff00c0, 0x070080) && (opcode & 0x4000) !== 0) {
        const ea = (opcode >>> 8) & 63;
        const pAccess = (opcode & 0x8000) ? 'read' : 'write';
        const registerCode = opcode & 63;
        const write = pAccess === 'write';
        const supportedReg = registerCode >= 4 && registerCode < 40;
        if (ea === 0x30) {
            return extension('MOVEM', {
                pAccess, registerCode, write, space: 'P', address: read(pc + 1), isEa: false,
                ...(supportedReg ? { operation: 'movem' } : { reason: 'Program memory transfer unavailable' }),
            });
        }
        if ((ea >>> 3) !== 6) {
            return make('MOVEM', {
                pAccess, registerCode, write, space: 'P', ea, isEa: true,
                ...(supportedReg ? { operation: 'movem' } : { reason: 'Program memory transfer unavailable' }),
            });
        }
    }

    if (match(opcode, 0xfff000, 0x0c0000) || match(opcode, 0xfff000, 0x0d0000)) {
        const call = (opcode & 0x010000) !== 0;
        return make(call ? 'JSR' : 'JMP', {
            target: opcode & 0xfff, flow: call ? 'call' : 'jump',
            operation: call ? 'call' : 'jump',
        });
    }
    if (opcode === 0x0af080 || opcode === 0x0bf080) {
        const call = opcode === 0x0bf080;
        return extension(call ? 'JSR' : 'JMP', {
            target: read(pc + 1), flow: call ? 'call' : 'jump',
            operation: call ? 'call' : 'jump',
        });
    }
    if (match(opcode, 0xfefff0, 0x0af0a0)) {
        const call = (opcode & 0x010000) !== 0;
        return extension(call ? 'JScc' : 'Jcc', {
            target: read(pc + 1), flow: call ? 'conditional-call' : 'branch',
            condition: opcode & 15,
            operation: call ? 'conditional-call' : 'conditional',
        });
    }
    if ((opcode & 31) < 24 && match(opcode, 0xfec080, 0x0a8080)) {
        const call = (opcode & 0x010000) !== 0;
        const set = (opcode & 32) !== 0;
        const address = (opcode >>> 8) & 63;
        return extension(call ? (set ? 'JSSET' : 'JSCLR') : (set ? 'JSET' : 'JCLR'), {
            flow: call ? 'conditional-call' : 'branch', target: read(pc + 1), bit: opcode & 31,
            mmio: { space: opcode & 64 ? 'Y' : 'X', address: 0xffffc0 | address, access: 'read' },
            reason: 'MMIO bit test and branch unavailable',
        });
    }
    if ((opcode & 31) < 24 && match(opcode, 0xffc080, 0x048000)) {
        const set = (opcode & 32) !== 0;
        return extension(set ? 'BRSET' : 'BRCLR', {
            bit: opcode & 31, setBit: set, flow: 'branch', operation: 'mmio-branch',
            target: (pc + (read(pc + 1) ?? 0)) & WORD_MASK,
            mmio: { space: opcode & 64 ? 'Y' : 'X', address: 0xffff80 | ((opcode >>> 8) & 63), access: 'read' },
        });
    }
    if ((opcode & 31) < 24 && (opcode >>> 16) === 0x0c && (((opcode >>> 8) & 0xff) & 0x80)) {
        const set = (opcode & 32) !== 0;
        const ext = read(pc + 1) ?? 0;
        const delta = ext & 0x8000 ? ext - 0x10000 : ext;
        return extension(set ? 'BRSET' : 'BRCLR', {
            bit: opcode & 31, setBit: set, flow: 'branch', operation: 'mmio-branch',
            target: (pc + delta) & WORD_MASK,
            mmio: { space: opcode & 64 ? 'Y' : 'X', address: 0xffff00 | ((opcode >>> 8) & 0xff), access: 'read' },
        });
    }
    if ((opcode & 31) < 24 && (match(opcode, 0xffc080, 0x0a8000) ||
        match(opcode, 0xffc080, 0x010000))) {
        const addressBase = opcode & 0x080000 ? 0xffffc0 : 0xffff80;
        return make(opcode & 32 ? 'BSET' : 'BCLR', {
            bit: opcode & 31, mmio: { space: opcode & 64 ? 'Y' : 'X',
                address: addressBase | ((opcode >>> 8) & 63), access: 'read-modify-write' },
            operation: 'mmio-bit', setBit: (opcode & 32) !== 0,
            reason: 'Read-modify-write requires a peripheral model',
        });
    }
    if ((opcode & 31) < 24 && match(opcode, 0xfe8080, 0x0a0080)) {
        const ea = (opcode >>> 8) & 63;
        if ((opcode & 0x4000) === 0 || (ea >>> 3) !== 6) {
            const call = (opcode & 0x010000) !== 0;
            const set = (opcode & 32) !== 0;
            return extension(call ? (set ? 'JSSET' : 'JSCLR') : (set ? 'JSET' : 'JCLR'), {
                flow: call ? 'conditional-call' : 'branch', target: read(pc + 1), bit: opcode & 31,
                reason: 'Memory bit test and branch unavailable',
            });
        }
    }
    if (match(opcode, 0xffc0ff, 0x0ac080) || match(opcode, 0xffc0ff, 0x0bc080)) {
        const call = (opcode & 0x010000) !== 0;
        const ea = (opcode >>> 8) & 63;
        return make(call ? 'JSR' : 'JMP', {
            flow: call ? 'indirect-call' : 'indirect-jump', addressRegister: ea & 7,
            ...((ea >>> 3) === 4 ? { operation: 'indirect' } : { reason: 'AGU target unavailable' }),
        });
    }
    if (match(opcode, 0xffc0f0, 0x0ac0a0) || match(opcode, 0xffc0f0, 0x0bc0a0)) {
        const call = (opcode & 0x010000) !== 0;
        const ea = (opcode >>> 8) & 63;
        const condition = opcode & 15;
        return make(call ? 'JScc' : 'Jcc', {
            flow: call ? 'indirect-call' : 'indirect-jump', addressRegister: ea & 7, condition,
            ...((ea >>> 3) === 4 ? { operation: 'indirect-conditional' } : { reason: 'AGU target unavailable' }),
        });
    }
    if (opcode === 0x0d10c0 || opcode === 0x0d1080) {
        const call = opcode === 0x0d1080;
        return extension(call ? 'BSR' : 'BRA', {
            flow: call ? 'call' : 'jump', target: (pc + (read(pc + 1) ?? 0)) & WORD_MASK,
            operation: call ? 'call' : 'jump',
        });
    }
    if (match(opcode, 0xfffff0, 0x0d1000)) {
        return extension('Bcc', {
            flow: 'branch', condition: opcode & 15, target: (pc + (read(pc + 1) ?? 0)) & WORD_MASK,
            operation: 'conditional',
        });
    }
    if (match(opcode, 0xfffc20, 0x050c00) || match(opcode, 0xfffc20, 0x050800)) {
        const delta = signed(((opcode >>> 1) & 0x1e0) | (opcode & 31), 9);
        const call = (opcode & 0x400) === 0;
        return make(call ? 'BSR' : 'BRA', {
            flow: call ? 'call' : 'jump', target: (pc + delta) & WORD_MASK,
            operation: call ? 'call' : 'jump',
        });
    }
    if (match(opcode, 0xfffff0, 0x0d1040)) {
        return extension('Bcc', { flow: 'branch', condition: opcode & 15,
            target: (pc + (read(pc + 1) ?? 0)) & WORD_MASK, operation: 'conditional' });
    }
    if (match(opcode, 0xff0c20, 0x050400)) {
        const delta = signed(((opcode >>> 1) & 0x1e0) | (opcode & 31), 9);
        return make('Bcc', { flow: 'branch', condition: (opcode >>> 12) & 15,
            target: (pc + delta) & WORD_MASK, operation: 'conditional' });
    }
    if (match(opcode, 0xff0c20, 0x050000)) {
        const delta = signed(((opcode >>> 1) & 0x1e0) | (opcode & 31), 9);
        return make('BScc', { flow: 'conditional-call', condition: (opcode >>> 12) & 15,
            target: (pc + delta) & WORD_MASK, operation: 'conditional-call' });
    }
    if (match(opcode, 0xff0000, 0x0e0000) || match(opcode, 0xff0000, 0x0f0000)) {
        const call = (opcode & 0x010000) !== 0;
        return make(call ? 'JScc' : 'Jcc', { flow: call ? 'conditional-call' : 'branch',
            target: opcode & 0xfff, condition: (opcode >>> 12) & 15,
            operation: call ? 'conditional-call' : 'conditional' });
    }
    if (match(opcode, 0xff00f0, 0x060080) || match(opcode, 0xff00f0, 0x060090)) {
        const relative = (opcode & 16) !== 0;
        const end = read(pc + 1);
        return extension(relative ? 'DOR' : 'DO', {
            immediate: ((opcode & 15) << 8) | ((opcode >>> 8) & 255),
            loopEnd: end === undefined ? undefined : ((relative ? pc : 0) + end) & WORD_MASK,
            flow: 'loop', reason: 'Hardware loop and stack unavailable',
        });
    }
    if (match(opcode, 0xffc0ef, 0x06c000)) {
        const relative = (opcode & 16) !== 0;
        const end = read(pc + 1);
        return extension(relative ? 'DOR' : 'DO', {
            registerCode: (opcode >>> 8) & 63,
            loopEnd: end === undefined ? undefined : ((relative ? pc : 0) + end) & WORD_MASK,
            flow: 'loop', reason: 'Hardware loop and stack unavailable',
        });
    }
    if (match(opcode, 0xff00f0, 0x0600a0)) {
        return make('REP', { flow: 'loop', immediate: ((opcode & 15) << 8) | ((opcode >>> 8) & 255),
            reason: 'Hardware instruction repeat unavailable' });
    }
    if (match(opcode, 0xffc0ff, 0x06c020)) {
        const reg = (opcode >>> 8) & 63;
        return make('REP', { flow: 'loop', registerCode: reg,
            ...(wordRegister(reg) ? { } : { reason: 'REP register encoding unavailable' }) });
    }
    return make('UNKNOWN', { length: 0, flow: 'stop', reason: 'Opcode or instruction width unrecognized' });
}

export function analyze(read, entry, interruptVectors = [], observedTargets = [], mutableJumps = new Map()) {
    const instructions = new Map();
    const extensions = new Set();
    const conflicts = new Set();
    const queue = [entry, ...interruptVectors.map(vector => vector.handler), ...observedTargets.map(item => item.target)];
    for (let cursor = 0; cursor < queue.length; cursor++) {
        const pc = queue[cursor];
        if (extensions.has(pc)) {
            conflicts.add(pc);
            continue;
        }
        if (instructions.has(pc)) continue;
        const instruction = decode(read, pc);
        instructions.set(pc, instruction);
        if (instruction.length === 2) {
            if (instructions.has(pc + 1)) conflicts.add(pc + 1);
            extensions.add(pc + 1);
        }
        const { flow, length, target } = instruction;
        instruction.successors = [];
        if (target !== undefined) instruction.successors.push(target);
        if (instruction.operation === 'jump' && instruction.length === 1 && mutableJumps.has(pc)) {
            instruction.operation = 'mutable-jump';
            instruction.variants = [...new Map([{ opcode: instruction.opcode, target }, ...mutableJumps.get(pc)]
                .map(variant => [variant.opcode, variant])).values()];
            for (const variant of instruction.variants) {
                if (!instruction.successors.includes(variant.target)) instruction.successors.push(variant.target);
            }
        }
        const fallsThrough = ['next', 'call', 'branch', 'conditional-call', 'indirect-call', 'loop'].includes(flow) ||
            (flow === 'indirect-jump' && instruction.operation === 'indirect-conditional');
        if (length && fallsThrough) {
            instruction.successors.push((pc + length) & WORD_MASK);
        }
        queue.push(...instruction.successors);
    }

    const list = [...instructions.values()].sort((a, b) => a.pc - b.pc);
    const at = new Map(list.map(instruction => [instruction.pc, instruction]));
    for (const instruction of list) {
        const { memory } = instruction;
        const overlapping = memory ? at.get(memory.address) : undefined;
        /* The shared external space also holds data words inside code
         * regions. A write may target an unrecognised/data word, but must
         * not silently clobber a compiled instruction or its extension. */
        const dataWord = overlapping &&
            (overlapping.mnemonic === 'UNKNOWN' || overlapping.mnemonic === 'dc' ||
                (!overlapping.operation && overlapping.length === 0));
        if (memory?.access === 'write' && memory.address >= SNOW_EXTERNAL_BASE &&
            !dataWord && (at.has(memory.address) || extensions.has(memory.address))) {
            delete instruction.operation;
            instruction.reason = 'Write overlaps statically decoded external code';
        }
        if (conflicts.has(instruction.pc) ||
            (instruction.length === 2 && conflicts.has(instruction.pc + 1))) {
            delete instruction.operation;
            instruction.reason = 'Branch target overlaps an extension word';
        }
    }
    const loopBoundaries = new Map();
    for (const instruction of [...list].reverse()) {
        if (instruction.loopEnd === undefined || instruction.flow !== 'loop') continue;
        const first = instruction.pc + instruction.length;
        const end = instruction.loopEnd;
        let current = at.get(first);
        let found = false;
        while (current?.operation && ['next', 'loop', 'branch', 'jump', 'call', 'conditional-call', 'indirect-call'].includes(current.flow) && current.pc <= end &&
            current.operation !== 'reset') {
            if (current.pc + current.length - 1 === end) {
                if (['mmio', 'mmio-bit', 'mmio-test', 'mmio-read', 'mmio-ea', 'control-byte'].includes(current.operation)) break;
                const after = (end + 1) & WORD_MASK;
                const regOk = wordRegister(instruction.registerCode) || instruction.registerCode === 14 || instruction.registerCode === 15 || accumulatorSlice(instruction.registerCode);
                if ((!regOk && instruction.immediate === undefined) ||
                    !at.has(after)) break;
                instruction.operation = 'do';
                delete instruction.reason;
                instruction.successors.push(after);
                if (!current.successors.includes(first)) current.successors.push(first);
                if (!loopBoundaries.has(current.pc)) loopBoundaries.set(current.pc, []);
                loopBoundaries.get(current.pc).push(first);
                found = true;
                break;
            }
            current = at.get(current.pc + current.length);
        }
        if (found) continue;
        /* The linear walk stops at instructions whose semantics are still
         * unavailable (for example nested DO or dual-memory moves). The DO
         * encoding still gives a valid loop end, so install the dynamic loop
         * boundary directly when both the entry after the loop and the end
         * instruction are compiled. */
        {
            const after = (end + 1) & WORD_MASK;
            const regOk = wordRegister(instruction.registerCode) ||
                instruction.registerCode === 14 || instruction.registerCode === 15 ||
                accumulatorSlice(instruction.registerCode) || instruction.immediate !== undefined;
            const endInstruction = at.get(end - 1)?.length === 2 ? at.get(end - 1) : at.get(end);
            if (regOk && at.has(after) && endInstruction && endInstruction.operation &&
                !['mmio', 'mmio-bit', 'mmio-test', 'mmio-read', 'mmio-ea', 'control-byte', 'do'].includes(endInstruction.operation)) {
                instruction.operation = 'do';
                delete instruction.reason;
                instruction.successors.push(after);
                if (!endInstruction.successors.includes(first)) endInstruction.successors.push(first);
                if (!loopBoundaries.has(endInstruction.pc)) loopBoundaries.set(endInstruction.pc, []);
                loopBoundaries.get(endInstruction.pc).push(first);
            }
        }
    }
    for (const instruction of list) {
        if (instruction.mnemonic !== 'REP' || instruction.flow !== 'loop' ||
            (instruction.immediate === undefined && (instruction.registerCode === undefined || instruction.reason))) continue;
        const first = (instruction.pc + instruction.length) & WORD_MASK;
        const body = at.get(first);
        if (body?.operation && body.flow === 'next' &&
            !['reset', 'mmio', 'mmio-bit', 'mmio-test', 'mmio-read', 'mmio-ea', 'control-byte', 'do', 'rep'].includes(body.operation)) {
            const after = (first + body.length) & WORD_MASK;
            if (at.has(after)) {
                instruction.operation = 'rep';
                delete instruction.reason;
                if (instruction.immediate !== undefined) {
                    instruction.repCount = instruction.immediate === 0 ? 4096 : instruction.immediate;
                } else {
                    instruction.repRegister = instruction.registerCode;
                }
                instruction.repBody = body;
                instruction.successors = [first, after];
            }
        }
    }
    const direct = list.filter(i => i.target !== undefined);
    const indirect = list.filter(i => i.flow.startsWith('indirect') || i.flow === 'return');
    const unresolved = [
        ...direct.filter(i => !at.get(i.target)?.length || conflicts.has(i.target)),
        ...indirect,
    ];
    const mmio = list.filter(i => i.mmio).map(i => {
        const { space, address } = i.mmio;
        const register = space === 'X' ? xIoRegisters.get(address) : address === 0xffffaf ? 'EMUXR' : undefined;
        return {
            pc: i.pc, ...i.mmio, register,
            bootConfigurationModel: watchedBootWrites.has(address | (space === 'Y' ? 0x1000000 : 0)),
            ...(i.mmioImmediate ? { value: i.extension } : {}),
            ...(i.registerCode === undefined ? {} : { registerCode: i.registerCode }),
        };
    });
    return {
        entry, instructions: list, blocks: formBlocks(entry, list, interruptVectors, observedTargets, loopBoundaries),
        interruptVectors, observedTargets, extensionWords: [...extensions].sort((a, b) => a - b),
        conflicts: [...conflicts], observedInstructionStarts: list.filter(i => i.opcode !== undefined).length,
        decodedInstructions: list.filter(i => i.length > 0).length,
        translatedInstructions: conflicts.size ? 0 : list.filter(i => i.operation).length,
        unsupported: list.filter(i => i.reason).map(({ pc, opcode, mnemonic, reason }) =>
            ({ pc, opcode, mnemonic, reason })),
        directBranches: direct.length, indirectBranchesAndReturns: indirect.length,
        resolvedDirectTargets: direct.length + indirect.length - unresolved.length,
        unresolvedTargets: unresolved.map(({ pc, target, flow }) => ({ pc, target, flow })),
        calls: list.filter(i => i.flow.includes('call')).map(({ pc, target, successors }) =>
            ({ pc, target, successors })),
        mmio, mmioAccessCount: mmio.length,
        loopBoundaries: Object.fromEntries(loopBoundaries),
        possibleProgramWrites: list.filter(i => i.pAccess === 'write' ||
            (i.memory?.access === 'write' && i.memory.address >= SNOW_EXTERNAL_BASE))
            .map(({ pc, mnemonic, memory }) => ({ pc, mnemonic, address: memory?.address })),
        expectedButUnverified: [
            'Power-on ROM and memory mirrors', 'Data ALU and 56-bit arithmetic', 'Parallel moves',
            'AGU updates and modulo modes', 'Hardware stack and interrupts', 'DO and REP',
            'Dynamic code and targets', 'Peripheral behavior, MIDI and audio',
        ],
    };
}

export function formBlocks(entry, instructions, interruptVectors, observedTargets, loopBoundaries) {
    const at = new Map();
    const leaders = new Set([entry, ...interruptVectors.map(vector => vector.handler), ...observedTargets.map(item => item.target)]);
    for (const instruction of instructions) {
        const { pc, flow, patches = [], variants = [], jumpTable = [] } = instruction;
        const successors = [...new Set([
            ...instruction.successors, ...patches.flatMap(variant => variant.successors),
            ...variants.map(variant => variant.target), ...jumpTable,
        ])];
        const terminal = flow !== 'next' || successors.length !== 1 ||
            patches.some(variant => variant.flow !== 'next') ||
            jumpTable.length > 0 || loopBoundaries.has(pc);
        if (terminal) successors.forEach(target => leaders.add(target));
        at.set(pc, { successors, terminal });
    }
    const assigned = new Set();
    const blocks = [];
    for (const start of [...leaders, ...at.keys()]) {
        if (assigned.has(start) || !at.has(start)) continue;
        const block = { entry: start, instructions: [], successors: [] };
        for (let pc = start; at.has(pc) && !assigned.has(pc);) {
            const { successors, terminal } = at.get(pc);
            block.instructions.push(pc);
            assigned.add(pc);
            block.successors = successors;
            const [next] = successors;
            if (terminal || leaders.has(next)) break;
            pc = next;
        }
        blocks.push(block);
    }
    return blocks;
}
