export const nzue = /^    \/\* snow-ccr-nzue-begin \*\/\n[\s\S]*?^    \/\* snow-ccr-nzue-end \*\/\n/gm;
export const pendingNzue = '    uint64_t snow_ccr_acc = 0;\n    int snow_ccr_pending = 0;\n';

export function deferNzue(body) {
    return body.replace(nzue, flags => {
        const [, acc] = flags.match(/\/\* snow-nzue-result (accout_\w+) \*\//);
        return `    snow_ccr_acc = ${acc}; snow_ccr_pending = 1;\n`;
    });
}

export function publishNzue(region) {
    return `if (snow_ccr_pending) snow_write_nzue(${region ? '&snow_regs' : 'state'}, snow_ccr_acc); `;
}

export function keepsDeferredNzue(body) {
    const flags = body.match(nzue) ?? [];
    if (flags.length > 1 || flags.some(block => !block.includes('snow-nzue-result')) ||
        body.includes('SnowRotateAccumulator(')) return false;
    // Resident helpers only read mode bits or set sticky L. Check all direct
    // SR uses outside the deferred producer as well.
    const remainder = body.replace(nzue, '');
    const rest = (flags.length ? remainder.replace(/state->sr = newsr_\w+(?: \| \w+)?;/g, '') : remainder)
        .replace(/(?:\(state->sr\)|state->sr) & (0x[\da-f]+|\d+)u/g,
            (read, mask) => (Number(mask) & 0x3c) === 0 ? '' : read);
    return !rest.includes('state->sr');
}
