import { readFileSync } from 'node:fs';

// Approximate optimizer workload, including variant fan-out and the cost of
// lowered memory/stack/event paths. A decoded instruction is not a unit of C.
function cost(i) {
    const weight = op => 2 + (op.alu || op.mac ? 8 : 0) +
        (op.ea !== undefined || op.space ? 8 : 0) + (op.operation === 'move-xy' ? 14 : 0) +
        (op.flow !== 'next' ? 5 : 0) + 3 * Math.max(0, (op.successors?.length ?? 0) - 1) +
        (op.repBody ? 8 + weight(op.repBody) : 0);
    return i ? weight(i) + (i.patches?.reduce((sum, op) => sum + weight(op) + 6, 6) ?? 0) : 2;
}

export function controlLayout(labels, instructions, profile, dispatchFile, shift, hotSlots) {
    const owner = new Map();
    const regions = new Map();
    const edges = new Map();
    const addEdge = (from, to) => {
        if (!labels.has(from) || !labels.has(to)) return;
        const key = `${from}:${to}`;
        if (!edges.has(key)) edges.set(key, { from, to, count: 0, affinity: 0, dynamic: false });
        return edges.get(key);
    };
    const hits = pc => profile?.hits.get(pc) ?? 0;
    const totalHits = [...labels].reduce((sum, pc) => sum + hits(pc), 0);
    for (const pc of labels) {
        owner.set(pc, pc);
        regions.set(pc, { pcs: [pc], weight: cost(instructions.get(pc)), hits: hits(pc) });
        const i = instructions.get(pc);
        if (!i) continue;
        for (const v of [i, ...(i.patches ?? [])]) for (const [index, to] of v.successors.entries()) {
            const edge = addEdge(pc, to);
            if (!edge) continue;
            const fallthrough = v.flow === 'next' && to === pc + v.length;
            // Small baseline preference keeps cold straight lines and DO
            // bodies together even in the absence of observations.
            const loop = (v.operation === 'do' && index === 0) || (v.flow === 'next' && to < pc);
            edge.affinity = Math.max(edge.affinity, loop ? 12 : fallthrough ? 5 : 1);
            if (!profile?.completeEdges && !i.patches && v.successors.length === 1 &&
                ['next', 'jump', 'call'].includes(v.flow) && !v.branch) {
                edge.count = Math.min(hits(pc), hits(to));
            }
        }
    }
    for (const [key, count] of profile?.edges ?? []) {
        const [from, to] = key.split(':').map(Number);
        const edge = addEdge(from, to);
        if (edge) edge.count = count;
    }
    for (const [key, count] of profile?.transfers ?? []) {
        const [from, to, kind] = key.split(':').map(Number);
        if (kind === 2) continue; // RTI resumes the interrupted context.
        const edge = addEdge(from, to);
        if (edge) {
            edge.count += count;
            edge.dynamic ||= kind === 0;
        }
    }
    if (!profile?.completeEdges && dispatchFile) {
        // Old dispatch counters have a different workload and sampling basis.
        // Use them only for affinity and guarded indirect guesses.
        const legacy = new Map();
        let maximum = 0;
        for (const row of readFileSync(dispatchFile, 'utf8').split(/\r?\n/).filter(line => line.trim())) {
            const match = row.match(/^(\d+) -> (\d+)(?: : (\d+))?$/);
            if (!match) throw Error('Invalid jump graph row: ' + row);
            const edge = addEdge(+match[1], +match[2]);
            const count = Number(match[3] ?? 0);
            if (edge && count) {
                legacy.set(edge, count);
                maximum = Math.max(maximum, count);
            }
        }
        for (const [edge, count] of legacy) {
            edge.affinity += count / maximum * Math.max(10, totalHits / 5000);
            edge.dynamic = true;
        }
    }
    const limit = 7400;
    const score = edge => edge.affinity + edge.count * (edge.dynamic ? 2 : 1);
    const ranked = [...edges.values()].sort((a, b) => score(b) - score(a));
    function merge(a, b, cap) {
        if (a === b) return false;
        let first = regions.get(a), second = regions.get(b);
        if (first.weight + second.weight > cap) return false;
        if (first.pcs.length < second.pcs.length) {
            [a, b] = [b, a];
            [first, second] = [second, first];
        }
        for (const pc of second.pcs) owner.set(pc, a);
        first.pcs.push(...second.pcs);
        first.weight += second.weight;
        first.hits += second.hits;
        regions.delete(b);
        return true;
    }
    for (const { from, to } of ranked) merge(owner.get(from), owner.get(to), limit);
    // Coalesce small disconnected fragments for compilation. This step has
    // no bearing on reachability or which case labels have to be emitted.
    let previous;
    for (const [id, region] of [...regions].sort((a, b) => Math.min(...a[1].pcs) - Math.min(...b[1].pcs))) {
        if (previous !== undefined && region.weight < limit / 3 && merge(owner.get(previous), id, limit)) continue;
        previous = id;
    }
    const hot = new Set([...regions].filter(([, region]) => totalHits
        ? region.hits >= totalHits * 0.002
        : region.pcs.some(pc => hotSlots.has(pc >>> shift))).map(([id]) => id));
    const targets = new Map();
    let observedWeight = 0, crossWeight = 0, slotCrossWeight = 0;
    for (const { from, to, count, affinity, dynamic } of ranked) {
        observedWeight += count;
        if ((from >>> shift) !== (to >>> shift)) slotCrossWeight += count;
        if (owner.get(from) !== owner.get(to)) {
            crossWeight += count;
            continue;
        }
        if (!dynamic || Math.max(count, affinity) < Math.max(10, hits(from) / 32, totalHits / 1000000)) continue;
        const list = targets.get(from) ?? [];
        if (list.length < 2) list.push(to);
        targets.set(from, list);
    }
    return { owner, hot, targets, regions, stats: { observedWeight, crossWeight, slotCrossWeight,
        completeEdges: !!profile?.completeEdges,
        regions: [...regions].map(([id, { pcs, weight, hits }]) => ({ id, pcs: pcs.length, weight, hits, hot: hot.has(id) })) } };
}
