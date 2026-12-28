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

export function controlLayout(labels, instructions, profile, dispatchFile, shift, count) {
    const weights = new Map();
    const edges = new Map();
    const addEdge = (from, to) => {
        if (!labels.has(from) || !labels.has(to)) return;
        const key = `${from}:${to}`;
        if (!edges.has(key)) edges.set(key, { from, to, count: 0, affinity: 0, dynamic: false, continuation: false });
        return edges.get(key);
    };
    const hits = pc => profile?.hits.get(pc) ?? 0;
    const totalHits = [...labels].reduce((sum, pc) => sum + hits(pc), 0);
    for (const pc of labels) {
        weights.set(pc, cost(instructions.get(pc)));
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
            edge.continuation ||= fallthrough || loop;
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
    const score = edge => edge.affinity + edge.count * (edge.continuation || edge.dynamic ? 2 : 1);
    const ranked = [...edges.values()].sort((a, b) => score(b) - score(a));
    const { owner, regions, idealWeight, weightLimit } = partition(weights, ranked, score, hits,
        Math.min(count, labels.size));
    const targets = new Map();
    let observedWeight = 0, crossWeight = 0, slotCrossWeight = 0, cutEdges = 0, cutCost = 0;
    const incoming = regions.map(() => new Set());
    for (const edge of ranked) {
        const { from, to, count, affinity, dynamic } = edge;
        observedWeight += count;
        if ((from >>> shift) !== (to >>> shift)) slotCrossWeight += count;
        if (owner.get(from) !== owner.get(to)) {
            crossWeight += count;
            cutEdges++;
            cutCost += score(edge);
            incoming[owner.get(to)].add(to);
            continue;
        }
        if (!dynamic || Math.max(count, affinity) < Math.max(10, hits(from) / 32, totalHits / 1000000)) continue;
        const list = targets.get(from) ?? [];
        if (list.length < 2) list.push(to);
        targets.set(from, list);
    }
    const stats = regions.map(({ weight }, id) => ({ id, pcs: 0, weight, hits: 0, incomingPcs: incoming[id].size }));
    for (const [pc, id] of owner) {
        stats[id].pcs++;
        stats[id].hits += hits(pc);
    }
    return { owner, targets, stats: { observedWeight, crossWeight, slotCrossWeight, cutEdges, cutCost, idealWeight, weightLimit,
        completeEdges: !!profile?.completeEdges, regions: stats } };
}

function partition(weights, edges, score, hits, count) {
    const owner = new Map();
    const regions = [];
    const remaining = new Set(weights.keys());
    let remainingWeight = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
    const idealWeight = remainingWeight / count;
    const largest = [...weights.values()].reduce((max, weight) => Math.max(max, weight), 0);
    // Only the compiler envelope and the remaining number of files constrain
    // a hot region. Small synthetic inputs use their actual total weight.
    const capacity = Math.min(remainingWeight, Math.max(32768, Math.ceil(idealWeight)));
    // Reserve room for one whole instruction at a packing boundary.
    const weightLimit = capacity + largest - 1;
    const observedWeight = edges.reduce((sum, edge) => sum + edge.count, 0);
    // Static affinities alone are below this floor. With observations, a
    // frontier link must account for at least five parts per million.
    const hotFloor = Math.max(13, observedWeight / 200000);
    const seedPcs = [...remaining].sort((a, b) => hits(b) - hits(a) || a - b);
    const adjacency = new Map(seedPcs.map(pc => [pc, new Map()]));
    const seeds = edges.filter(edge => edge.from !== edge.to);
    for (const edge of seeds) {
        const { from, to } = edge;
        for (const [a, b] of [[from, to], [to, from]]) {
            const neighbors = adjacency.get(a);
            neighbors.set(b, (neighbors.get(b) ?? 0) + score(edge));
        }
    }
    let nextEdge = 0;
    let nextPc = 0;
    for (let id = 0; id < count; ++id) {
        const later = count - id - 1;
        const minimum = Math.max(1, remainingWeight - later * capacity);
        const frontier = new Map();
        let weight = 0, size = 0;
        function add(pc) {
            remaining.delete(pc);
            owner.set(pc, id);
            frontier.delete(pc);
            weight += weights.get(pc);
            size++;
            remainingWeight -= weights.get(pc);
            for (const [target, value] of adjacency.get(pc)) {
                if (remaining.has(target)) frontier.set(target, (frontier.get(target) ?? 0) + value);
            }
        }
        function bestSeed(limit) {
            while (nextEdge < seeds.length &&
                !(remaining.has(seeds[nextEdge].from) && remaining.has(seeds[nextEdge].to))) ++nextEdge;
            const edge = seeds[nextEdge];
            if (remaining.size - later >= 2 && edge && weights.get(edge.from) + weights.get(edge.to) <= limit) {
                return { pcs: [edge.from, edge.to], value: score(edge) };
            }
            while (nextPc < seedPcs.length && !remaining.has(seedPcs[nextPc])) ++nextPc;
            for (let index = nextPc; index < seedPcs.length; ++index) {
                const pc = seedPcs[index];
                if (remaining.has(pc) && weights.get(pc) <= limit) return { pcs: [pc], value: 0 };
            }
        }
        const seed = bestSeed(weightLimit);
        for (const pc of seed.pcs) add(pc);
        const hot = seed.value >= hotFloor;
        const cutoff = hot ? hotFloor : 0;
        const target = hot ? minimum : Math.ceil((remainingWeight + weight) / (later + 1));
        const ceiling = hot ? weightLimit : target + largest - 1;
        const limit = Math.min(weightLimit, Math.max(ceiling, minimum + largest - 1));
        // Grow one region at a time. Frontier scores sum all connections to
        // its current members. Freeze it when the remaining links turn cold.
        while (remaining.size > later) {
            let best, bond = 0;
            for (const [pc, value] of frontier) {
                if (value <= bond || weights.get(pc) + weight > limit) continue;
                best = pc;
                bond = value;
            }
            if (best !== undefined && bond >= cutoff) {
                add(best);
                continue;
            }
            const fallback = bestSeed(limit - weight);
            if (!fallback) break;
            if (weight >= Math.max(minimum, target) &&
                !(hot && fallback.value >= hotFloor && remaining.size - fallback.pcs.length >= 2 * later)) break;
            for (const pc of fallback.pcs) add(pc);
        }
        regions.push({ weight, size });
    }
    if (remaining.size) throw Error('Region packing left unassigned PCs');

    // Smooth cold seams without pulling a PC off an already local hot
    // path. There is no reward for making compilation weights more equal.
    for (let pass = 0; pass < 4; ++pass) {
        let changed = false;
        for (const pc of seedPcs) {
            const from = owner.get(pc);
            const source = regions[from];
            if (source.size === 1) continue;
            const bonds = new Map();
            let protectedEdge = false;
            for (const [neighbor, value] of adjacency.get(pc)) {
                const id = owner.get(neighbor);
                if (id === from && value >= hotFloor) protectedEdge = true;
                bonds.set(id, (bonds.get(id) ?? 0) + value);
            }
            if (protectedEdge) continue;
            const weight = weights.get(pc);
            let dest = from, best = bonds.get(from) ?? 0;
            for (const [id, bond] of bonds) {
                if (bond <= best || regions[id].weight + weight > weightLimit) continue;
                [dest, best] = [id, bond];
            }
            if (dest === from) continue;
            owner.set(pc, dest);
            source.weight -= weight;
            source.size--;
            regions[dest].weight += weight;
            regions[dest].size++;
            changed = true;
        }
        if (!changed) break;
    }
    return { owner, regions, idealWeight, weightLimit };
}
