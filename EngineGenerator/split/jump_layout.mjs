import {readFileSync} from 'node:fs';

// Keep the address-indexed page table. Multiple slots may share one function.
export function jumpLayout(file, labels, hot, shift) {
    const owner = new Map(), groups = new Map(), sizes = new Map();
    for (const pc of labels) {
        const p = pc >>> shift;
        owner.set(p, p);
        sizes.set(p, (sizes.get(p) ?? 0) + 1);
    }
    for (const p of owner.keys()) groups.set(p, [p]);
    const pairs = new Map(), edges = [];
    let total = 0, cross = 0, localized = 0;
    if (file) for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const m = line.match(/^(\d+) -> (\d+)(?: : (\d+))?$/);
        if (!m) throw Error('Invalid jump graph row: ' + line);
        const from = +m[1], to = +m[2], n = Number(m[3] ?? 0);
        if (!n || !labels.has(from) || !labels.has(to)) continue;
        edges.push({from,to,n});
        total += n;
        const a = from >>> shift, b = to >>> shift;
        if (a === b) continue;
        cross += n;
        const key = Math.min(a,b) + ':' + Math.max(a,b);
        const pair = pairs.get(key) ?? {a,b,n:0};
        pair.n += n;
        pairs.set(key,pair);
    }
    // Bound switch size and compiler cost. Ignore cold links between clusters.
    for (const pair of [...pairs.values()].sort((x,y) => y.n-x.n)) {
        if (pair.n < total / 500) break;
        let a = owner.get(pair.a), b = owner.get(pair.b);
        if (a === b || sizes.get(a)+sizes.get(b)>1152 ||
            groups.get(a).length+groups.get(b).length>3) continue;
        if (hot.has(b) && !hot.has(a)) [a,b] = [b,a];
        for (const p of groups.get(b)) owner.set(p,a);
        groups.get(a).push(...groups.get(b));
        groups.delete(b);
        sizes.set(a,sizes.get(a)+sizes.get(b));
    }
    const targets = new Map();
    for (const {from,to,n} of edges.sort((x,y)=>y.n-x.n)) {
        if (owner.get(from >>> shift) !== owner.get(to >>> shift)) continue;
        if ((from >>> shift) !== (to >>> shift)) localized += n;
        if (n < total / 10000) continue;
        const list = targets.get(from) ?? [];
        if (list.length < 2) list.push(to);
        targets.set(from,list);
    }
    return {owner,groups,targets,stats:{total,cross,localized,
        clusters:[...groups.values()].filter(g=>g.length>1)}};
}
