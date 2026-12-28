import { deferNzue, keepsDeferredNzue, nzue, pendingNzue, publishNzue } from './ccr.mjs';
import { emitPreflight, lowerInstruction, regionState } from './regions.mjs';
import { planGraphRam } from './graph_ram.mjs';
import { planNativeValues } from './native_values.mjs';

const materialize = `${publishNzue(true)}snow_ccr_pending = 0; `;
const test = condition => `snow_graph_condition(snow_regs.sr, snow_ccr_pending, snow_ccr_acc, ${condition}u)`;
const localTest = condition => test(condition).replace('snow_regs.sr', 'state->sr');

function getBodies({ pc, rawCode }) {
    const starts = [...rawCode.matchAll(new RegExp(`^pc${pc}(?:_(\\d+))?: \\{\\n`, 'gm'))];
    return new Map(starts.map((match, index) => {
        const body = rawCode.slice(match.index + match[0].length, starts[index + 1]?.index);
        const charged = body.match(/^    state->pc = \d+;\n    if \(state->instructions_left == 0\) goto suspend;\n    state->instructions_left--;\n([\s\S]*)\}\s*$/);
        return [match[1] === undefined ? undefined : Number(match[1]), charged?.[1]];
    }));
}

function lowerFlagBody(i, body) {
    if (i.operation === 'tcc' || i.operation === 'ifcc') {
        const prefix = body.match(/^    uint32_t ((?:tcc)?sr_\d+) = state->sr;\n    uint32_t (?:tcc)?nv_\d+ = [^\n]+;\n    if \([^\n]+\) \{\n/);
        if (!prefix || !body.endsWith('    }\n')) return;
        const snapshot = i.operation === 'ifcc' && !i.updateCcr;
        const restore = `        state->sr = ${prefix[1]};\n`;
        let inner = body.slice(prefix[0].length, -'    }\n'.length);
        if (snapshot && !inner.endsWith(restore)) return;
        if (snapshot) inner = inner.slice(0, -restore.length);
        const commit = inner.indexOf('state->sr =');
        const escapesAfterFlags = snapshot && commit >= 0 && /\b(?:goto|return)\b/.test(inner.slice(commit));
        const lazy = !escapesAfterFlags && keepsDeferredNzue(inner);
        if (lazy) inner = snapshot ? inner.replace(nzue, '') : deferNzue(inner);
        return {
            materialize: !lazy,
            body: (snapshot ? `    uint32_t ${prefix[1]} = state->sr;\n` : '') +
                `    if (${localTest(i.condition)}) {\n` + inner + (snapshot ? restore : '') + '    }\n',
        };
    }
    const lazy = keepsDeferredNzue(body);
    return { materialize: !lazy, body: lazy ? deferNzue(body) : body };
}

function lowerVariant(i, body) {
    if (!body || i.jumpTable) return;
    if (i.operation === 'conditional' || i.operation === 'conditional-call') {
        const [taken, next] = i.successors;
        // The cache cannot cross a stack mutation or arbitrary callee. The
        // untaken arm still belongs to the region and charges one instruction.
        const expected = i.operation === 'conditional'
            ? `goto pc${taken}; else goto pc${next};`
            : `} else goto pc${next};`;
        if (!body.trimEnd().endsWith(expected)) return;
        return { next, taken: i.operation === 'conditional' ? taken : undefined,
            condition: i.condition, call: i.operation === 'conditional-call' };
    }
    if (i.flow !== 'next' && i.operation !== 'jump') return;
    const boundary = body.match(/^    uint32_t bnd_\d+ = SnowDoBoundary\(state, (\d+)\);\n    switch \(bnd_\d+\) \{\n[\s\S]+\n    }\n$/m);
    if (boundary) body = body.slice(0, boundary.index);
    else {
        const exit = `    goto pc${i.successors[0]};\n`;
        if (!body.endsWith(exit)) return;
        body = body.slice(0, -exit.length);
    }
    const checked = body.replace(/\bgoto (?:unsupported|unmapped);/g, '')
        .replace(/if \((\w+) != 0\) return \1;/g, '');
    if (/\b(?:goto|return)\b/.test(checked)) return;
    const lowered = lowerFlagBody(i, body);
    if (!lowered) return;
    const op = lowerInstruction(i, lowered.body);
    if (op) return { op, materialize: lowered.materialize,
        next: i.successors[0], boundary: boundary ? Number(boundary[1]) : undefined };
}

function successors(node, loop) {
    return [...new Set([...node.variants.values()].flatMap(variant => {
        if (!variant) return [];
        if (variant.boundary !== undefined) return variant.boundary === loop?.last ? [loop.first] : [];
        return [variant.next, variant.taken].filter(pc => pc !== undefined);
    }))];
}

const crossesTimingSlot = (from, to) => (from >>> 9) !== (to >>> 9);

function emittedCost(node) {
    return [...node.variants.values()].reduce((sum, v) => sum + 120 + (v?.op?.body.length ?? 0), 0);
}

function reachable(seed, candidates, loop, weight, limit) {
    const selected = new Map();
    const queue = new Map([[seed, weight(seed)]]);
    let bytes = 0;
    while (queue.size) {
        const [pc] = [...queue].reduce((a, b) => a[1] >= b[1] ? a : b);
        queue.delete(pc);
        const node = candidates.get(pc);
        if (!node || selected.has(pc)) continue;
        const cost = emittedCost(node);
        if (bytes + cost > limit) continue;
        bytes += cost;
        selected.set(pc, node);
        for (const next of successors(node, loop)) {
            if (candidates.has(next) && !selected.has(next)) queue.set(next, weight(next, pc));
        }
    }
    return selected;
}

function segments(nodes, entrances, loop) {
    const incoming = new Map();
    const leaders = new Set(entrances);
    for (const [pc, node] of nodes) {
        const next = successors(node, loop);
        for (const target of next) {
            if (!nodes.has(target)) continue;
            incoming.set(target, (incoming.get(target) ?? 0) + 1);
            const single = node.variants.size === 1 ? node.variants.values().next().value : undefined;
            if (!single || single.condition !== undefined || single.boundary !== undefined || target <= pc ||
                crossesTimingSlot(pc, target)) leaders.add(target);
        }
    }
    for (const pc of nodes.keys()) if (incoming.get(pc) !== 1) leaders.add(pc);
    const assigned = new Set();
    const groups = [];
    for (const first of [...leaders, ...nodes.keys()]) {
        if (assigned.has(first)) continue;
        const group = [];
        let pc = first;
        while (nodes.has(pc) && !assigned.has(pc)) {
            const node = nodes.get(pc);
            group.push(node);
            assigned.add(pc);
            const single = node.variants.size === 1 ? node.variants.values().next().value : undefined;
            if (!single || single.condition !== undefined || single.boundary !== undefined || leaders.has(single.next)) break;
            pc = single.next;
        }
        groups.push(group);
    }
    return groups;
}

function budgetBounds(graph) {
    const { nodes, entrances } = graph;
    const costs = new Map();
    function remaining(pc) {
        if (!nodes.has(pc)) return 0;
        if (costs.has(pc)) return costs.get(pc);
        // A normal guest branch cycle needs a bounded check at each segment.
        // A DO backedge has its own check and is excluded from this traversal.
        costs.set(pc, Infinity);
        const edges = successors(nodes.get(pc));
        const cost = 1 + Math.max(0, ...edges.map(remaining));
        costs.set(pc, cost);
        return cost;
    }
    const budgets = new Map(entrances.map(pc => [pc, remaining(pc)]));
    return [...budgets.values()].every(Number.isFinite) ? budgets : undefined;
}

function shortestBackedge(graph) {
    const { nodes, loop } = graph;
    const costs = new Map();
    function remaining(pc) {
        if (!nodes.has(pc)) return Infinity;
        if (costs.has(pc)) return costs.get(pc);
        costs.set(pc, Infinity);
        const choices = [...nodes.get(pc).variants.values()].flatMap(variant => {
            if (!variant) return [];
            if (variant.boundary !== undefined) return variant.boundary === loop.last ? [0] : [];
            return [remaining(variant.next), remaining(variant.taken)];
        });
        const cost = 1 + Math.min(...choices);
        costs.set(pc, cost);
        return cost;
    }
    return remaining(loop.first);
}

function segmentPrefixes({ groups, entrances, loop }) {
    const chunks = new Map(groups.map(group => [group[0].pc, group]));
    const inputs = new Map();
    for (const group of groups) {
        for (const target of successors(group.at(-1), loop)) {
            if (!chunks.has(target)) continue;
            if (!inputs.has(target)) inputs.set(target, []);
            inputs.get(target).push(group);
        }
    }
    const prefixes = new Map(entrances.map(pc => [pc, 0]));
    function prefix(pc) {
        if (prefixes.has(pc)) return prefixes.get(pc);
        prefixes.set(pc, 0);
        const incoming = inputs.get(pc);
        if (incoming?.length === 1) {
            const predecessor = incoming[0];
            prefixes.set(pc, prefix(predecessor[0].pc) + predecessor.length);
        }
        return prefixes.get(pc);
    }
    for (const pc of chunks.keys()) prefix(pc);
    return prefixes;
}

// Arithmetic mode, scaling and rounding bits are fixed in the common banked
// version. Recognize the generated CCR-only assignments before making that
// assumption. The resident move helpers can only change CCR.L, and the AGU
// helpers leave SR alone.
const fixedModeMask = 0x326c00;

function preservesMode({ body }) {
    const saved = new Set();
    const flags = new Set();
    const writes = /\b(newsr_\w+|snow_regs\.sr|sr_\w+)\s*((?:<<|>>|[|&^+\-*/%])?=(?!=)|\+\+|--)\s*([^;]*);/g;
    for (const [, value, operator, rhs] of body.matchAll(writes)) {
        if (value.startsWith('sr_') && operator === '=' && rhs === 'snow_regs.sr') {
            saved.add(value);
            continue;
        }
        if (value === 'snow_regs.sr') {
            if (operator === '=' && (flags.has(rhs) || saved.has(rhs))) continue;
            return false;
        }
        if (!value.startsWith('newsr_')) return false;
        const initial = rhs.match(/^\(?snow_regs\.sr\)? & (0x[\da-f]+)u$/);
        if (operator === '=' && initial && (Number(initial[1]) & fixedModeMask) === fixedModeMask) {
            flags.add(value);
        } else if (operator !== '|=' || !flags.has(value) || !/^(\d+|0x[\da-f]+)u$/.test(rhs) ||
            (Number(rhs.slice(0, -1)) & fixedModeMask)) return false;
    }
    return true;
}

export function planGraphs(entries, instructions, predecessors, returnPcs, profile, hotEnough) {
    const candidates = new Map();
    const allEntries = new Set(entries.map(({ pc }) => pc));
    const measured = !!profile?.hits.size;
    const hits = pc => measured ? (profile.hits.get(pc) ?? 0) : Number(hotEnough(pc, 0));
    for (const entry of entries) {
        const i = instructions.get(entry.pc);
        if (!i || !hits(i.pc)) continue;
        const bodies = getBodies(entry);
        const patched = !!i.patches;
        const variants = new Map([i, ...(i.patches ?? [])].map(variant => {
            const opcode = patched ? variant.opc : undefined;
            return [opcode, variant.field || variant.extended ? undefined : lowerVariant(variant, bodies.get(opcode))];
        }));
        if ([...variants.values()].some(Boolean)) candidates.set(i.pc, { pc: i.pc, patched, variants });
    }
    const weight = (to, from) => from === undefined ? hits(to) :
        profile?.edges.get(`${from}:${to}`) ?? (profile?.completeEdges ? 0 : Math.min(hits(to), hits(from)));
    // Spend a fraction of the region's generated source on duplicate fast
    // paths. Charge a second copy when the DO RAM version may be emitted.
    let room = entries.reduce((sum, entry) => sum + entry.rawCode.length, 0) / 8;
    const codePrice = entries.reduce((sum, entry) => sum + hits(entry.pc), 0) /
        Math.max(1, entries.reduce((sum, entry) => sum + entry.rawCode.length, 0));
    const options = [];
    function accept(first, nodes, loop) {
        if (!nodes.has(first)) return;
        const entrances = loop ? [...nodes.keys()].filter(pc => pc === first || returnPcs.has(pc) ||
            (predecessors.get(pc) ?? []).some(from => !nodes.has(from))) : [first];
        const groups = segments(nodes, entrances, loop);
        const localIncoming = new Map();
        let savings = 0;
        for (const [pc, node] of nodes) for (const dest of successors(node, loop)) {
            if (!nodes.has(dest)) continue;
            const variants = [...node.variants.values()];
            const access = Math.max(0, ...variants.map(v => v?.op?.accesses.length ?? 0));
            const writes = Math.max(0, ...variants.map(v => (v?.op?.dirty.size ?? 0) + (v?.op?.eaWrites.size ?? 0)));
            const nextWrites = Math.max(0, ...[...nodes.get(dest).variants.values()].map(v =>
                (v?.op?.dirty.size ?? 0) + (v?.op?.eaWrites.size ?? 0)));
            const executions = weight(dest, pc);
            localIncoming.set(dest, (localIncoming.get(dest) ?? 0) + executions);
            savings += executions * (1 + access * Number(!!loop) + Math.min(writes, nextWrites) -
                Number(crossesTimingSlot(pc, dest)));
        }
        const bytes = [...nodes.values()].reduce((sum, node) => sum + emittedCost(node), 0) * (loop ? 2 : 1);
        const entryCost = entrances.reduce((sum, pc) => sum + Math.max(0, hits(pc) - (localIncoming.get(pc) ?? 0)), 0) * 2;
        if (bytes > room || savings <= entryCost + bytes * codePrice) return;
        options.push({ first, loop, nodes, entrances, allEntries, groups });
        room -= bytes;
        for (const pc of nodes.keys()) candidates.delete(pc);
    }

    const loops = [...instructions.values()].filter(i => i.operation === 'do' &&
        allEntries.has(i.successors[0]) && allEntries.has(i.loopEnd) && candidates.has(i.successors[0]));
    for (const i of loops.sort((a, b) => hits(b.successors[0]) - hits(a.successors[0]))) {
        const first = i.successors[0];
        const last = i.loopEnd;
        const loop = { first, last };
        const inside = new Map([...candidates].filter(([pc, node]) => pc >= first && pc <= last &&
            [...node.variants.values()].some(v => v && (v.boundary === undefined || v.boundary === last))));
        const nodes = reachable(first, inside, loop, weight, room / 2);
        if ([...nodes.values()].some(node => [...node.variants.values()].some(v => v?.boundary === last))) {
            accept(first, nodes, loop);
        }
    }

    const forward = new Map([...candidates].filter(([, node]) =>
        ![...node.variants.values()].some(v => v?.boundary !== undefined)));
    for (const first of [...forward.keys()].sort((a, b) => hits(b) - hits(a))) {
        if (!forward.has(first) || room < emittedCost(forward.get(first))) continue;
        const nodes = reachable(first, forward, undefined, weight, room);
        const before = options.length;
        accept(first, nodes);
        if (options.length !== before) for (const pc of nodes.keys()) forward.delete(pc);
    }
    return options;
}

function hotOpcodes({ nodes, loop, first }, profile) {
    if (!loop || !profile) return new Map();
    const candidates = [];
    const floor = (profile.hits.get(first) ?? 0) / 16;
    for (const node of nodes.values()) {
        if (!node.patched || node.pc >= 0x20000) continue;
        const counts = profile.opcodes.get(node.pc);
        if (!counts?.size) continue;
        const [word, count] = [...counts].reduce((a, b) => a[1] >= b[1] ? a : b);
        if (node.variants.get(word) && count >= floor && count >= (profile.hits.get(node.pc) ?? 0) * 0.95) {
            candidates.push({ pc: node.pc, word, count });
        }
    }
    return new Map(candidates.sort((a, b) => b.count - a.count).slice(0, 6).map(({ pc, word }) => [pc, word]));
}

// Track whether NZUE is already represented by a pending result at each
// graph PC. A node can be reached after a fresh entry or a native backedge.
// Uncertain joins retain the dynamic tag, including all observable exits.
function pendingAt({ entrances, loop }, nodes) {
    const incoming = new Map(entrances.map(pc => [pc, 1]));
    const work = new Set(entrances);
    while (work.size) {
        const [pc] = work;
        work.delete(pc);
        for (const variant of nodes.get(pc).variants.values()) {
            if (!variant || (variant.boundary !== undefined && variant.boundary !== loop?.last)) continue;
            let flags = variant.materialize ? 1 : incoming.get(pc);
            const update = variant.op?.body.indexOf('snow_ccr_pending = 1;') ?? -1;
            if (update >= 0) {
                const prefix = variant.op.body.slice(0, update);
                const depth = (prefix.match(/\{/g)?.length ?? 0) - (prefix.match(/\}/g)?.length ?? 0);
                flags = depth === 0 ? 2 : flags | 2;
            }
            for (const next of variant.boundary !== undefined ? [loop.first] : [variant.next, variant.taken]) {
                if (!nodes.has(next)) continue;
                const previous = incoming.get(next) ?? 0;
                const state = previous | flags;
                if (previous !== state) {
                    incoming.set(next, state);
                    work.add(next);
                }
            }
        }
    }
    return incoming;
}

export function emitGraph(graph, exactEntries, profile, directExit) {
    const { first, loop, groups, entrances, nodes, allEntries } = graph;
    const label = (pc, banked) => `snow_graph_${first}_${pc}${banked ? '_ram' : ''}`;
    const sideExit = `snow_graph_${first}_exit`;
    const nativeExit = `snow_graph_${first}_native_exit`;
    const budgets = budgetBounds(graph);
    const prefixes = budgets ? segmentPrefixes(graph) : undefined;
    const retries = new Set();
    const nativeRetries = new Set();
    const ops = [...nodes.values()].flatMap(node =>
        [...node.variants.values()].flatMap(variant => variant?.op ? [variant.op] : []));
    const { init, commit } = regionState(ops);
    const shortestTrip = budgets && loop ? shortestBackedge(graph) : 0;
    const opcodes = hotOpcodes(graph, profile);
    const specialized = opcodes.size ? new Map([...nodes].map(([pc, node]) => {
        const word = opcodes.get(pc);
        return [pc, word === undefined ? node : { ...node, variants: new Map([[word, node.variants.get(word)]]) }];
    })) : nodes;
    const bankedOps = opcodes.size ? [...specialized.values()].flatMap(node =>
        [...node.variants.values()].flatMap(variant => variant?.op ? [variant.op] : [])) : ops;
    const ram = budgets && loop && Number.isFinite(shortestTrip) ?
        planGraphRam(bankedOps, { ...graph, nodes: specialized }, shortestTrip) : undefined;
    if (!ram) opcodes.clear();
    const fixedMode = ram && bankedOps.every(preservesMode);
    const native = fixedMode ? planNativeValues(bankedOps, ram, (op, bail) =>
        emitPreflight(op.accesses, bail, (access, failure) => ram.preflight(access, failure, true))) : undefined;
    const flagsAt = native ? pendingAt(graph, specialized) : undefined;
    const genericFlags = pendingAt(graph, nodes);
    const mode = `((snow_regs.sr & 0x${fixedModeMask.toString(16)}u) == 0)`;
    const nativeNzue = 'snow_native_sr = snow_nzue_value(snow_native_sr, snow_ccr_acc); ';
    const publish = banked => (banked && native ? `if (snow_ccr_pending) ${nativeNzue}${native.commit}` :
        `${publishNzue(true)}${commit}`) +
        (loop ? 'state->lc = snow_lc; ' : '') +
        'state->instructions_left = snow_left; ';
    // Straight-through edges share a compile-time instruction prefix. Only
    // a join, loop backedge or observable exit settles the accumulated cost.
    const charge = cost => cost === 0 ? '' : `snow_left ${cost < 0 ? '+=' : '-='} ${Math.abs(cost)}u; `;
    const exact = (pc, cost = 0, banked = false) => {
        exactEntries.add(pc);
        const fromNative = banked && native;
        (fromNative ? nativeRetries : retries).add(pc);
        return `snow_exit_pc = ${pc}u; ${charge(cost)}snow_status = -1; goto ${fromNative ? nativeExit : sideExit};`;
    };
    const hostExit = 'state->host_exit_pending && !state->irq_depth';
    const checkpoint = (from, pc, banked, cost) => crossesTimingSlot(from, pc) ?
        `if (!(snow_left - (${cost})) || (${hostExit})) { ${charge(cost)}${publish(banked)}` +
        `state->pc = ${pc}u; return snow_left ? SNOW_HOST_YIELD : SNOW_AOT_BUDGET; } ` : '';
    const leave = (pc, from) => allEntries.has(pc) ?
        (crossesTimingSlot(from, pc) ? `state->pc = ${pc}u; if (!snow_left) return SNOW_AOT_BUDGET; ` +
            `if (${hostExit}) return SNOW_HOST_YIELD; ` : '') + `goto pc${pc};` :
        `/* dispatch-from ${from} */ state->pc = ${pc}u; return ${directExit(from, pc) ? 'SNOW_CONTINUE_DIRECT' :
            'snow_left ? SNOW_CONTINUE : SNOW_AOT_BUDGET'};`;
    const edge = (pc, banked, finished, from) => nodes.has(pc) ?
        checkpoint(from, pc, banked, finished) +
            `${prefixes?.get(pc) === finished ? '' : charge(finished)}goto ${label(pc, banked)};` :
        `${charge(finished)}${publish(banked)}${leave(pc, from)}`;
    const body = (variant, pc, cost, terminal, banked) => {
        const fromNative = banked && native;
        if (!variant || (variant.boundary !== undefined && variant.boundary !== loop?.last)) return exact(pc, cost, banked);
        const pending = (fromNative ? flagsAt : genericFlags).get(pc);
        const known = pending === 1 ? '0' : pending === 2 ? '1' : undefined;
        if (variant.condition !== undefined) {
            let condition = test(variant.condition);
            // C and L are never deferred. For the other conditions a unique
            // incoming representation avoids a runtime CCR tag test.
            if (!fromNative && known !== undefined)
                condition = condition.replace('snow_ccr_pending,', `${known},`);
            if (fromNative) {
                condition = native.rewrite(condition);
                if (known !== undefined) condition = condition.replace('snow_ccr_pending,', `${known},`);
            }
            const taken = profile?.edges.get(`${pc}:${variant.taken}`) ?? 0;
            const next = profile?.edges.get(`${pc}:${variant.next}`) ?? 0;
            if (taken > 9 * next) condition = `__builtin_expect(${condition}, 1)`;
            if (next > 9 * taken && !variant.call) condition = `__builtin_expect(${condition}, 0)`;
            return `if (${condition}) { ${variant.call ? exact(pc, cost, banked) : edge(variant.taken, banked, cost + 1, pc)} }\n` +
                edge(variant.next, banked, cost + 1, pc);
        }
        const exit = status => `snow_exit_pc = ${pc}u; ${charge(cost + 1)}` +
            `snow_status = ${status}; goto ${fromNative ? nativeExit : sideExit};`;
        const values = fromNative && native.values(variant.op);
        let preflight = '';
        if (variant.op.accesses.length) {
            const bail = exact(pc, cost, banked);
            preflight = values ? native.rewrite(values.prep.replaceAll('SNOW_NATIVE_EXACT;', bail)) :
                emitPreflight(variant.op.accesses, bail, banked ?
                    (access, failure) => ram.preflight(access, failure, fixedMode) : undefined);
        }
        let statusFlags = variant.materialize && known !== '0' ? materialize : '';
        if (variant.materialize && fromNative) {
            statusFlags = (known === '0' ? '' : (known === '1' ? '' : 'if (snow_ccr_pending) ') + nativeNzue) +
                'snow_ccr_pending = 0; ';
        }
        let payload = values ? native.rewrite(values.text) : banked ? ram.update(variant.op, fixedMode) : variant.op.body;
        if (values && (known !== undefined || variant.materialize)) {
            payload = payload.replace(/snow_graph_condition\(snow_native_sr, snow_ccr_pending,/g,
                `snow_graph_condition(snow_native_sr, ${variant.materialize ? '0' : known},`);
        }
        const code = preflight + statusFlags + '\n' + payload
                .replace(/\bgoto (unsupported|unmapped);/g, (_, status) => `do { ${exit(status === 'unsupported' ?
                    'SNOW_AOT_UNSUPPORTED' : 'SNOW_AOT_UNMAPPED')} } while (0);`)
                .replace(/\breturn (\w+);/g, (_, status) => `do { ${exit(status)} } while (0);`);
        if (variant.boundary !== undefined) return code + charge(cost + 1) +
            '    if (snow_lc > 1u) { --snow_lc; ' + checkpoint(pc, loop.first, banked, 0) + (budgets ?
                `if (snow_left < ${budgets.get(loop.first)}u) { ${publish(banked)}${leave(loop.first, pc)} } ` : '') +
            `goto ${label(loop.first, banked)}; }\n` +
            `${publish(banked)}SnowDoBoundary(state, ${loop.last}u); ${leave(loop.last + 1, pc)}`;
        return code + (terminal ? edge(variant.next, banked, cost + 1, pc) : '');
    };

    const snapshots = [...nodes.values()].filter(node => node.patched && node.pc < 0x20000);
    let code = `snow_graph_${first}: {\n` + init + pendingNzue +
        '    uint32_t snow_left = state->instructions_left;\n    uint32_t snow_exit_pc;\n    int snow_status;\n' +
        (loop ? '    uint32_t snow_lc = state->lc;\n' : '') +
        snapshots.map(({ pc }) => `    const uint32_t snow_opcode_${pc} = SnowFetch(state, ${pc}u).opc;\n`).join('');
    function dispatch(banked) {
        if (entrances.length === 1) return `    goto ${label(first, banked)};\n`;
        return '    switch (snow_graph_entry) {\n' +
            entrances.map(pc => `    case ${pc}u: goto ${label(pc, banked)};\n`).join('') + '    default: goto unsupported;\n    }\n';
    }
    function emitGroups(banked) {
        let output = '';
        for (const group of groups) {
            const head = group[0].pc;
            output += `${label(head, banked)}:;\n`;
            if (!budgets) output += `    if (snow_left < ${group.length}u) { ${exact(head, 0, banked)} }\n` +
                `    ${charge(group.length)}\n`;
            for (const [index, node] of group.entries()) {
                const cost = (prefixes?.get(head) ?? -group.length) + index;
                output += '    {\n';
                if (banked && fixedMode) output += `    __builtin_assume(${native ? native.rewrite(mode) : mode});\n`;
                const fixedOpcode = banked ? opcodes.get(node.pc) : undefined;
                if (fixedOpcode !== undefined) {
                    output += body(node.variants.get(fixedOpcode), node.pc, cost, true, banked);
                } else if (node.patched) {
                    const opcode = node.pc < 0x20000 ? `snow_opcode_${node.pc}` : `SnowFetch(state, ${node.pc}u).opc`;
                    output += `    switch (${opcode}) {\n`;
                    for (const [word, variant] of node.variants) {
                        output += `    case ${word}u: {\n${body(variant, node.pc, cost, true, banked)}\n    }\n`;
                    }
                    output += `    default: { ${exact(node.pc, cost, banked)} }\n    }\n`;
                } else output += body(node.variants.get(undefined), node.pc, cost, index === group.length - 1, banked);
                output += '\n    }\n';
            }
        }
        return output;
    }
    function emitExit(banked) {
        const fromNative = banked && native;
        return `${fromNative ? nativeExit : sideExit}:;\n${publish(banked)}state->pc = snow_exit_pc;\n` +
            '    if (snow_status >= 0) return snow_status;\n    switch (snow_exit_pc) {\n' +
            [...(fromNative ? nativeRetries : retries)].map(pc => `    case ${pc}u: goto snow_exact_${pc};\n`).join('') +
            '    default: goto unsupported;\n    }\n';
    }
    if (ram) {
        // A native region only writes X/Y. Internal P is a separate bank, so
        // these words stay valid until an exact exit or the next invocation.
        const words = [...opcodes].map(([pc, word]) => {
            const equal = `snow_opcode_${pc} == ${word}u`;
            return equal;
        });
        const guard = [...(fixedMode ? [mode] : []), ...words].join(' && ');
        // Delay the range arithmetic until the cheap version guards pass.
        // Keeping these locals in the native arm also shortens their live ranges.
        code += guard ? `    if (${guard}) {\n` : '    {\n';
        code += ram.header + `    if (${ram.guard}) {\n${native?.init ?? ''}${dispatch(true)}${emitGroups(true)}` +
            (native ? emitExit(true) : '') + '    }\n    }\n';
    }
    code += dispatch(false) + emitGroups(false);
    code += emitExit(false) + '}\n';
    const enter = pc => {
        const frame = loop ? ` && (state->sr & 0x8000u) && state->la == ${loop.last}u && state->lc && ` +
            `(state->sp & 15u) >= 2u && state->sc >= 2u && (state->stack[state->sp & 15u] >> 24) == ${loop.first}u` : '';
        return `    if (state->instructions_left >= ${budgets?.get(pc) ?? 1}u${frame}) { ` +
            (entrances.length > 1 ? `snow_graph_entry = ${pc}u; ` : '') + `goto snow_graph_${first}; }\n`;
    };
    return { code, enter, budgets, ramSlots: ram?.slots ?? 0, fixedMode: !!fixedMode, opcodes, nativeValues: native?.count ?? 0 };
}

export const graphHelpers = `
static inline __attribute__((always_inline)) int snow_graph_condition(
    uint32_t sr, int pending, uint64_t acc, unsigned condition) {
    const unsigned base = condition & 7u;
    const unsigned n = pending ? (unsigned)(acc >> 55) : (sr >> 3) & 1u;
    const unsigned z = pending ? acc == 0 : (sr >> 2) & 1u;
    const unsigned nv = n ^ ((sr >> 1) & 1u);
    int take;
    switch (base) {
    case 0: take = !(sr & 1u); break;
    case 1: take = !nv; break;
    case 2: take = !z; break;
    case 3: take = !n; break;
    case 4:
    case 5: {
        const unsigned fraction = 47u + ((sr >> 10) & 1u) - ((sr >> 11) & 1u);
        const int64_t signed_acc = (int64_t)(acc << 8) >> 8;
        const int e = pending ? (uint64_t)((signed_acc >> fraction) + 1) > 1 : (sr & 32u) != 0;
        const unsigned pair = (acc >> (fraction - 1u)) & 3u;
        const int u = pending ? ((pair + 1u) & 3u) < 2u : (sr & 16u) != 0;
        take = base == 5 ? !e : e || u || z;
        break;
    }
    case 6: take = !(sr & 64u); break;
    default: take = !(nv | z); break;
    }
    return take != (condition >= 8u);
}
`;
