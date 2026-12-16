import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORD_MASK = 0xffffff;
export const SNOW_EXTERNAL_BASE = 0x020000;
export const SNOW_MEMORY_LIMIT = 0x100000;

export function unpack(bytes, endian) {
    if (bytes.length % 3) throw Error('Incomplete 24-bit word');
    if (endian !== 'LE' && endian !== 'BE') throw Error('Invalid byte order');
    return Uint32Array.from({ length: bytes.length / 3 }, (_, i) =>
        endian === 'BE' ? bytes.readUIntBE(i * 3, 3) : bytes.readUIntLE(i * 3, 3));
}

const images = {
    P: 'pxybootrom/dspmem.p.le.bin',
    X: 'pxybootrom/dspmem.x.le.bin',
    Y: 'pxybootrom/dspmem.y.le.bin',
    bootstrap: 'pxybootrom/dsp.bootrom.le.bin',
};

export function loadFirmware(root) {
    const files = [];
    function read(path, endian, kind) {
        const bytes = readFileSync(join(root, path));
        const words = unpack(bytes, endian);
        const nonzeroWords = words.reduce((count, word) => count + Number(word !== 0), 0);
        files.push({
            path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
            words: words.length, bytesPerWord: 3, endian, kind, nonzeroWords,
        });
        return words;
    }

    const bootStream = read('snow_bootrom_stream_be.bin', 'BE', 'bootstrap transport');
    const stream = read('snow_command_stream_be.bin', 'BE', 'HDI08 commands');
    const memory = Object.fromEntries(Object.entries(images).map(([space, path]) =>
        [space, read(path, 'LE', space === 'bootstrap' ? 'downloaded bootstrap' : space)]));
    const [count, bootAddress] = bootStream;
    if (count === undefined || bootStream.length !== count + 2 || bootAddress + count > WORD_MASK + 1 ||
        memory.bootstrap.length !== count ||
        memory.bootstrap.some((word, i) => word !== bootStream[i + 2])) {
        throw Error('Bootstrap transport and reconstructed image differ');
    }

    const writes = Object.fromEntries(['P', 'X', 'Y'].map(space =>
        [space, new Uint8Array(memory[space].length)]));
    const records = [];
    const external = new Uint32Array(SNOW_MEMORY_LIMIT - SNOW_EXTERNAL_BASE);
    const externalWritten = new Uint8Array(external.length);
    const origin = new Uint8Array(external.length);
    const reconstructed = Object.fromEntries(Object.entries(writes).map(([space, mask]) =>
        [space, new Uint32Array(mask.length)]));
    let entry;
    for (let offset = 0; offset < stream.length;) {
        if (offset + 3 > stream.length) throw Error('Truncated HDI08 record');
        const [command, address, field3] = stream.subarray(offset, offset + 3);
        const payload = offset + 3;
        if (command === 4) {
            if (payload !== stream.length) throw Error('Data after terminal jump');
            entry = address;
            records.push({ offset, command, address, field3, payloadWords: 0 });
            break;
        }
        const space = ['P', 'X', 'Y', 'Y'][command];
        const split = command === 3;
        const end = address + field3 * (split ? 2 : 1);
        if (!space || payload + field3 > stream.length || end > memory[space].length ||
            end > SNOW_MEMORY_LIMIT) throw Error(`Invalid HDI08 write at word ${offset}`);
        function write(address, word) {
            reconstructed[space][address] = word;
            if (address >= SNOW_EXTERNAL_BASE) {
                const index = address - SNOW_EXTERNAL_BASE;
                external[index] = word;
                externalWritten[index] = 1;
                origin[index] = 'PXY'.indexOf(space);
            }
        }
        for (let i = 0; i < field3; i++) {
            const word = stream[payload + i];
            if (split) {
                write(address + i * 2, (word >>> 12) << 12);
                write(address + i * 2 + 1, (word & 0xfff) << 12);
            } else {
                write(address + i, word);
            }
        }
        writes[space].fill(1, address, end);
        records.push({ offset, command, address, field3, space, endExclusive: end, payloadWords: field3 });
        offset = payload + field3;
    }
    if (!writes.P[entry]) throw Error('Missing jump to populated P image');
    for (const space of ['P', 'X', 'Y']) {
        const mask = writes[space];
        const mismatch = memory[space].findIndex((word, address) => word !== reconstructed[space][address]);
        if (mismatch !== -1) throw Error(`HDI08 replay differs at ${space}:$${mismatch.toString(16)}`);
        const written = mask.reduce((sum, value) => sum + value, 0);
        Object.assign(files.find(file => file.kind === space), {
            baseWordAddress: 0, writtenWords: written, paddingWords: mask.length - written,
        });
    }
    Object.assign(files.find(file => file.kind === 'downloaded bootstrap'), {
        baseWordAddress: bootAddress, paddingWords: 0,
    });
    return {
        memory, writes, stream,
        readProgram(address) {
            if (address < SNOW_EXTERNAL_BASE) return writes.P[address] ? memory.P[address] : undefined;
            const index = address - SNOW_EXTERNAL_BASE;
            return externalWritten[index] ? external[index] : undefined;
        },
        programOrigin(address) {
            if (address < SNOW_EXTERNAL_BASE) return writes.P[address] ? 'P' : undefined;
            const index = address - SNOW_EXTERNAL_BASE;
            return externalWritten[index] ? 'PXY'[origin[index]] : undefined;
        },
        manifest: {
            files, records, entry, bootstrapAddress: bootAddress,
            device: { family: 'DSP56300', candidate: 'DSP56367', revision: null },
            firmwareVersion: null,
            externalMemory: { base: SNOW_EXTERNAL_BASE, endExclusive: SNOW_MEMORY_LIMIT,
                spaces: ['P', 'X', 'Y'], policy: 'Shared cells, with HDI08 writes applied in transport order',
                evidence: 'Local Gearmulator DspSingleSnow and DspSingle constructors and Memory address translation. Board measurements pending.' },
        },
    };
}

