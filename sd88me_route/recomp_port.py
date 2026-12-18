"""Adapt the pinned sd88me block emitter to versioned Snow code sites."""

from collections import defaultdict
import re


def site_code(trace, symbols):
    names = {int(m[1], 16): m[2] for line in symbols.splitlines()
             if (m := re.match(r"([0-9a-f]+) T dsp56k::DSP::(.+)\(unsigned int\)$", line))}
    counts = defaultdict(dict)
    for line in trace.splitlines():
        row = line.split()
        if row[0] in ("I", "V"):
            pc, a, b = (int(x, 16) for x in row[1:4])
            length = int(row[4])
            counts[pc][(a, b, length)] = row
    # A following instruction can share the same word as an extension at
    # another entry. Treat both entry points as mutable in that case.
    rewritten = set()
    for pc, versions in counts.items():
        if len(versions) > 1:
            rewritten.add(pc)
            if any(length == 2 for _, _, length in versions):
                rewritten.add(pc + 1)

    slots = {}
    for pc, versions in counts.items():
        length = max(item[2] for item in versions)
        # A one-time upload of a single observed version can use the ordinary
        # verified block. A new word will invalidate it and interpret safely.
        if not any(pc + i in rewritten for i in range(length)):
            continue
        known = []
        for (a, b, size), row in sorted(versions.items(), key=lambda x: -int(x[1][10])):
            if row[5] == "2":
                continue
            handlers = [names.get(int(idx, 16), "") for idx in row[7:10]]
            if any("Movep" in name for name in handlers):
                continue
            known.append(row)
        slots[pc] = (length, known)
    return slots


def port_generator(generator, slots, timing, single):
    fast = timing == "upstream"
    optimized = timing == "optimized"
    strict = timing == "strict"
    generator = generator.replace("__attribute__((flatten))", "ROUTE_FLATTEN")
    serial = {}
    for pc, (length, rows) in slots.items():
        variants = []
        for row in rows:
            _, _, a, b, size, kind, par, op, move, alu, count, latch, reads, ccr, *_ = row
            item = dict(a=int(a, 16), b=int(b, 16), len=int(size), kind=int(kind),
                        par=par == "1", op=int(op, 16), mv=int(move, 16), alu=int(alu, 16),
                        count=int(count), moveAB=latch == "1", readsPC=reads == "1",
                        ccr=int(ccr), cy=int(row[18]))
            variants.append(item)
        serial[pc] = (length, variants)
    generator = generator.replace("for pc, i in ins.items():\n    if i['kind'] != 0:",
        f"""route_slots = {serial!r}
for pc in route_slots:
    leaders.update((pc, pc + 1, pc + 2))
    ins[pc]['kind'] = 2

for pc, i in ins.items():
    if i['kind'] != 0:""")
    generator = generator.replace("if start not in ins or ins[start]['kind'] == 2: continue",
                                  "if start not in ins or ins[start]['kind'] == 2: continue\n"
                                  "    if ins[start]['count'] < 256: continue")
    if single:
        generator = generator.replace("MAX_INSTR = 64", "MAX_INSTR = 1")
        generator = generator.replace("leaders = set(entries)", "leaders = set(ins)")

    # Each slot variant uses the same instruction emitter as ordinary blocks.
    # Its key names a C++ specialization only. The body still uses the actual
    # Snow address for branch semantics and the correct fall-through position.
    generator = generator.replace("for pcs in blocks:", """route_blocks = [(pcs[0], pcs, None) for pcs in blocks]
next_route_key = 0x1000000
route_cases = {}
for pc, (length, variants) in sorted(route_slots.items()):
    if not variants:
        continue
    route_cases[pc] = []
    for variant in variants:
        route_blocks.append((next_route_key, [pc], variant))
        route_cases[pc].append((next_route_key, variant))
        next_route_key += 1
for key, pcs, variant in route_blocks:
    saved = ins[pcs[0]]
    if variant is not None:
        ins[pcs[0]] = variant""", 1)
    generator = generator.replace("    blocks_words = nwords", "    ins[start] = saved\n    blocks_words = nwords")
    generator = generator.replace("DSP::recompBlock<0x{start:06x}>", "DSP::recompBlock<0x{key:06x}>")
    generator = generator.replace("if loop_body_ok(pcs):", "if variant is None and loop_body_ok(pcs):")
    generator = generator.replace("    out.append(f'static constexpr TWord g_recompWords_", "    if variant is None: out.append(f'static constexpr TWord g_recompWords_")
    generator = generator.replace("top = min(starts), max(b[-1] for b in blocks)",
                                  "top = min(starts + list(route_cases)), max([b[-1] for b in blocks] + list(route_cases))")
    generator = generator.replace("out.append('const DSP::RecompProgram* DSP::recompProgram()')", """for pc, variants in route_cases.items():
    out.append(f'template<> bool DSP::recompBlock<0x{pc:06x}>(DSP* d) noexcept')
    out += ['{', '\\tTWord a, b;', f'\\td->memReadOpcode(0x{pc:06x}u, a, b);', '\\tswitch (a) {']
    for opcode in dict.fromkeys(variant['a'] for _, variant in variants):
        out.append(f'\\tcase 0x{opcode:06x}u:')
        for key, variant in variants:
            if variant['a'] != opcode:
                continue
            cond = f'if (b == 0x{variant["b"]:06x}u) ' if variant['len'] == 2 else ''
            out.append(f'\\t\\t{cond}{{')
            out.append(f'\\t\\t\\tstatic const RecompBlock selected{{&DSP::recompBlock<0x{key:06x}>,'
                       f' nullptr, 0x{pc:06x}, {variant["len"]}, nullptr, 1, true}};')
            out.append(f'\\t\\t\\td->m_recompFast[0x{pc:06x} - d->m_recomp->base] = &selected;')
            out += ['#ifdef DSP56K_RECOMP_STATS', '\\t\\t\\t++d->m_routeVersionHits;', '#endif']
            out.append(f'\\t\\t\\treturn recompBlock<0x{key:06x}>(d);')
            out.append('\\t\\t}')
        if all(v['len'] == 2 for _, v in variants if v['a'] == opcode):
            out.append('\\t\\tbreak;')
    out += ['\\t}', '#ifdef DSP56K_RECOMP_STATS', '\\t++d->m_routeVersionMisses;', '#endif']
    out.append(f'\\tconst auto index = 0x{pc:06x} - d->m_recomp->base;')
    out += ['\\td->m_recompState[d->m_recomp->index[index]] = 2;',
            '\\td->m_recompFast[index] = nullptr;', '\\treturn false;', '}', '']
out.append('const DSP::RecompProgram* DSP::recompProgram()')""")
    generator = generator.replace("out.append('\\t};')", """for pc in route_cases:
    nw = route_slots[pc][0]
    out.append(f'\\t\\t{{&DSP::recompBlock<0x{pc:06x}>, nullptr, 0x{pc:06x}, {nw}, nullptr, 1}},')
out.append('\\t};')""", 1)
    generator = generator.replace("{nw}, {lf}}}", "{nw}, {lf}, {len(b)}}}")
    generator = generator.replace("assert len(blocks) < 65535", "assert len(blocks) + len(route_cases) < 65535")
    generator = generator.replace("covered = sum(ins[pc]['count'] for pc in {pc for b in blocks for pc in b})",
                                  "covered = sum(ins[pc]['count'] for pc in {pc for b in blocks for pc in b} - set(route_cases))"
                                  " + sum(v['count'] for vs in route_cases.values() for _, v in vs)")
    generator = generator.replace("alln = sum(i['count'] for i in ins.values())",
                                  "with open(sys.argv[1]) as route_trace:\n"
                                  "    alln = sum(int(line.split()[10]) for line in route_trace"
                                  " if line.startswith(('I ', 'V ')))")
    generator = generator.replace("f'{len(blocks)} blocks", "f'{len(route_cases)} dynamic sites, {next_route_key - 0x1000000} versions; {len(blocks)} blocks")

    # Preserve exact continuation at program-memory writes. A known dynamic
    # site reads canonical P memory, so no separate shadow state can go stale.
    #
    # In the bounded tier batch instruction counts between observable
    # operations. End the batch if an operation schedules an earlier event or
    # invalidates its current block. Do not shift an interrupt across it.
    anchor = "    last = pcs[-1]; end = last + ins[last]['len']"
    if strict:
        generator = generator.replace("if i['kind'] == 1 or i['readsPC'] or h.startswith(('op_Lra', 'op_Stop')):",
                                      "if True:")
    if optimized:
        # Keep the upstream transformations only where added exits and
        # observable effects leave their original assumptions valid.
        generator = generator.replace("def reorderable(i):", "def reorderable(i):\n    if not route_ram_only(i): return False")
        generator = generator.replace("if alu in DEAD_CCR_VARIANT", "if route_register_only(i) and alu in DEAD_CCR_VARIANT")
        generator = generator.replace("        j = ins[pc]\n        if is_killer(j)",
                                      "        j = ins[pc]\n        if not route_register_only(j): return False\n        if is_killer(j)")
        generator = generator.replace("elif i['par'] and i['moveAB']:",
                                      "elif i['par'] and not handler(i['mv']).startswith('opCE_Movexy<'):")
    elif not fast:
        generator = generator.replace("def reorderable(i):", "def reorderable(i):\n    return False")
        generator = generator.replace("if alu in DEAD_CCR_VARIANT", "if False and alu in DEAD_CCR_VARIANT")
        generator = generator.replace("elif i['par'] and i['moveAB']:", "elif i['par']:")
        if strict:
            generator = generator.replace("if variant is None and loop_body_ok(pcs):", "if False:")
    if strict:
        generator = generator.replace("        if i['len'] == 2:\n",
                                      "        body.append('\\td->m_currentOpLen = 1;')\n"
                                      "        if i['len'] == 2:\n")
        generator = generator.replace(anchor, """        body.append(f'\\tif(d->pcCurrentInstruction != 0x{pc:06x}) return true;')
        body.append('\\t++d->m_instructions;')
        if n + 1 < len(pcs):
            body.append(f'\\tif(d->reg.pc.var != 0x{pcs[n + 1]:06x} || '
                        'd->m_interruptFunc != d->m_execPeripheralsFunc || '
                        '!d->getRemainingPeripheralsCycles() || '
                        f'!d->m_recompFast[0x{start:06x} - d->m_recomp->base]) return true;')
""" + anchor)
        generator = generator.replace("    out.append(f'\\td->m_instructions += {len(pcs)};')", "    # Counted per op.")
        generator = generator.replace("    if ins[last]['kind'] != 1:", "    if False:")
    else:
        # The small set of register ALU handlers can neither mutate code nor
        # bring a peripheral deadline forward. Other handlers are barriers.
        generator = generator.replace("for key, pcs, variant in route_blocks:", """def route_register_only(i):
    return all(re.fullmatch(r'op_(?:Nop|Move_Nop|Movenop|Mover|Move_ea|Move_xx|Add_SD|Sub_SD|'
                            r'Mac_S1S2|Macr_S1S2|Mpy_S1S2D|Mpyr_S1S2D|Asl_ii|Asr_ii|Clr|Tst|'
                            r'Cmp_S1S2|Tfr|Eor_SD|And_SD|Or_SD|Abs|Neg|Not|Ror|Rol|Rnds?|Inc|Dec)', name)
               for name in names_of(i))
def route_ram_only(i):
    return any(name.startswith(('opCE_Movexy<', 'op_Movel_ea', 'op_Movel_aa'))
               for name in names_of(i))
for key, pcs, variant in route_blocks:""")
        generator = generator.replace("    body = []", """    body = []
    if len(pcs) > 1:
        body.append('\\tconst auto routeStart = d->m_instructions;')""")
        generator = generator.replace("        # PC bookkeeping", """        ram = route_ram_only(i)
        hazard = not route_register_only(i) and not ram
        if hazard and len(pcs) > 1:
            body.append(f'\\td->m_instructions = routeStart + {n};')
        # PC bookkeeping""")
        generator = generator.replace(anchor, """        if (hazard or ram) and n + 1 < len(pcs):
            condition = f'!d->m_recompFast[0x{start:06x} - d->m_recomp->base]'
            if hazard:
                condition += (' || d->m_interruptFunc != d->m_execPeripheralsFunc'
                              f' || d->getRemainingPeripheralsCycles() <= {len(pcs) - n - 1}')
            body.append(f'\\tif ({condition}) {{ '
                        f'd->m_instructions = routeStart + {n + 1}; '
                        f'd->pcCurrentInstruction = 0x{pc:06x}; d->reg.pc.var = 0x{pcs[n + 1]:06x}; return true; }}')
""" + anchor)
        generator = generator.replace("    out.append(f'\\td->m_instructions += {len(pcs)};')",
                                      "    out.append(f'\\td->m_instructions = routeStart + {len(pcs)};' if len(pcs) > 1 else '\\t++d->m_instructions;')")
        generator = generator.replace("if variant is None and loop_body_ok(pcs):",
                                      "if variant is None and all(route_register_only(ins[pc]) or route_ram_only(ins[pc])"
                                      " for pc in pcs) and loop_body_ok(pcs):")
        generator = generator.replace("        out += ['{', '\\tfor(;;)', '\\t{']", """        out += ['{', f'\\tif (uint64_t(d->reg.lc.var) * {len(pcs)}u > d->getRemainingPeripheralsCycles()) return false;',
                '\\tfor(;;)', '\\t{']""")
        generator = generator.replace("out += ['\\t' + l for l in body]",
                                      "out += ['\\t' + l.replace('return true;', 'return false;') for l in body]")
        generator = generator.replace("        out.append('\\t\\t--d->reg.lc.var;')",
                                      """        out.append('\\t\\t--d->reg.lc.var;')
        if any(route_ram_only(ins[pc]) for pc in pcs):
            out.append(f'\\t\\tif (!d->m_recompFast[0x{start:06x} - d->m_recomp->base]) '
                       f'{{ d->setPC(0x{start:06x}); return false; }}')""")
    return generator
