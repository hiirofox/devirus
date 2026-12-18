"""Build the Snow discovery tool, run sd88me's generator and package the native library."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tarfile
from recomp_port import port_generator, site_code


ROOT = Path(__file__).resolve().parent
UPSTREAM = ROOT / ".upstream"
FORK = ROOT / "dsp56300"
BUILD = ROOT / "build"
GENERATED = BUILD / "generated"
REVISION = "7725f4f8210fcdfed3e4966e1442c57567cf179a"
GENERATOR = UPSTREAM / "tools/gearmulator_study/recomp_gen_gm.py"
DEFAULT_FIRMWARE = ROOT.parent / "firmware/snow_command_stream_be.bin"


def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], cwd=ROOT, check=True, **kwargs)


def write(path, data):
    if not path.exists() or path.read_text(encoding="utf-8") != data:
        path.write_text(data, encoding="utf-8")


def edit(path, before, after):
    data = path.read_text(encoding="utf-8", errors="surrogateescape")
    if data.count(before) != 1:
        raise ValueError(f"Upstream source layout changed at {path.name}: {before[:80]}")
    path.write_text(data.replace(before, after), encoding="utf-8", errors="surrogateescape")


def prepare():
    paths = ["source/dsp56kEmu", "source/dsp56kBase", "tools/gearmulator_study/recomp_gen_gm.py",
             "docs/ARM32_JIT.md", "LICENSE.md"]
    UPSTREAM.mkdir(exist_ok=True)
    # Extract into a staging directory. Updating the generator need not recompile
    # unmodified upstream objects or alter the user's checkout.
    staging = UPSTREAM / "stage"
    if UPSTREAM.resolve().parent != ROOT or staging.resolve().parent != UPSTREAM.resolve():
        raise ValueError("Upstream staging directory must be inside sd88me_route")
    staging.mkdir(exist_ok=True)
    archive = UPSTREAM / "branch.tar"
    run("git", "-C", FORK, "archive", f"--output={archive}", REVISION, *paths)
    with tarfile.open(archive) as tar:
        tar.extractall(staging, filter="data")
    archive.unlink()
    emu = staging / "source/dsp56kEmu"

    # 5d9b04ba and 397e4fdd on recomp-fixes.
    for operation in ("readMem", "writeMem"):
        edit(emu / "dsp_ops_move.inl", f"{operation}<Inst, MMM>(op, Area", f"{operation}<Inst, MMM, nullptr>(op, Area")
    header = emu / "dsp.h"
    source = emu / "dsp.cpp"
    edit(header, '#include "jit.h"\n#include "jittypes.h"', '''#ifdef ROUTE_THIN
#include "thin_jit.h"
#else
#include "jit.h"
#include "jittypes.h"
#endif''')
    edit(source, '#include "jit.h"', '')
    data = header.read_bytes().decode("utf-8", "surrogateescape").replace("\r\n", "\n")
    begin = data.index("\t\t// arm32 Stage 2: exec_jump")
    end = data.index("\t\tbool runRecompiled", begin)
    header.write_bytes((data[:begin] + '''#ifdef DSP56K_RECOMP_DISCOVERY
        static unsigned routeHandler(Instruction inst, TWord opcode);
        static void routeWriteSymbols(std::ostream& out);
        static inline void (*s_routeWriteHook)(DSP*, TWord, TWord, bool) = nullptr;
#endif
''' + data[end:]).encode("utf-8", "surrogateescape"))
    # MSVC has a different member-pointer layout. Emit stable jump table indices
    # and names, including the exact template arguments used by resolve().
    jump = emu / "dsp_jumptable.inl"
    data = jump.read_text(encoding="utf-8")
    direct, perm = data.split("constexpr size_t g_opcodeFuncsSize", 1)
    names = re.findall(r"^\s*(?:&DSP::(\w+)|nullptr),", direct, re.M)
    families = dict(re.findall(r"Functor\w+.*?return &DSP::(opCE_(\w+))<", perm))
    assert len(names) > 200 and len(families) == 8
    direct += '#ifdef DSP56K_RECOMP_DISCOVERY\nconstexpr const char* routeNames[] = {\n'
    direct += "".join(f'    "{name}",\n' for name in names)
    direct += '};\n#endif\n'
    jump.write_text(direct + "constexpr size_t g_opcodeFuncsSize" + perm, encoding="utf-8")
    edit(jump, "m_jumpTable.reserve(g_opcodeFuncsSize);", """m_jumpTable.reserve(g_opcodeFuncsSize);
#ifdef DSP56K_RECOMP_DISCOVERY
            static_assert(std::size(routeNames) == g_opcodeFuncsSize);
            m_routeNames.assign(std::begin(routeNames), std::end(routeNames));
#endif""")
    edit(jump, "m_jumpTable.push_back(p.func);", """m_jumpTable.push_back(p.func);
#ifdef DSP56K_RECOMP_DISCOVERY
                std::string name;
                switch (I) {
""" + "".join(f'                    case {inst}: name = "{family}"; break;\n'
              for family, inst in families.items()) + """                    default: std::abort();
                }
                name += '<';
                for (size_t field = 0; field < p.fields.size(); ++field) {
                    if (field) name += ", ";
                    name += std::to_string(p.fields[field].second) + 'u';
                }
                m_routeNames.push_back(name + '>');
#endif""")
    # Add the discovery-only names beside the existing table.
    edit(jump, "class Jumptable\n\t{\n\tpublic:", """class Jumptable
    {
    public:
#ifdef DSP56K_RECOMP_DISCOVERY
        std::vector<std::string> m_routeNames;
#endif""")
    edit(source, "Jumptable g_jumptable;", """Jumptable g_jumptable;
#ifdef DSP56K_RECOMP_DISCOVERY
    unsigned DSP::routeHandler(Instruction inst, TWord opcode)
    {
        return inst != Invalid ? g_jumptable.resolve(inst, opcode) + 1 : 0;
    }
    void DSP::routeWriteSymbols(std::ostream& out)
    {
        unsigned index = 0;
        for (const auto& name : g_jumptable.m_routeNames) {
            ++index;
            if (!name.empty())
                out << std::hex << index << " T dsp56k::DSP::" << name << "(unsigned int)\\n";
        }
    }
#endif""")
    edit(header, "const auto& b = *pb;\n\t\t\t// an active DO", """const auto& b = *pb;
#ifdef ROUTE_STRICT
            if (m_processingMode != Default)
                return false;
#else
            if (b.instructionCount > 1 &&
                (m_interruptFunc != m_execPeripheralsFunc ||
                 getRemainingPeripheralsCycles() < b.instructionCount))
                return false;
#endif
            // an active DO""")
    edit(header, "TWord numWords; RecompFunc loopFunc; };",
         "TWord numWords; RecompFunc loopFunc; TWord instructionCount; bool selectedVersion = false; };")
    edit(header, "++m_recompExecuted;\n#endif\n\t\t\treturn b.func(this);\n\t\t}\n\t\t// do_exec's loop",
         "++m_recompExecuted;\n            if (b.selectedVersion) ++m_routeVersionHits;\n#endif"
         "\n\t\t\treturn b.func(this);\n\t\t}\n\t\t// do_exec's loop")
    edit(header, "if(b.pc + b.numWords != reg.la.toWord() + 1)", "if(!b.words || b.pc + b.numWords != reg.la.toWord() + 1)")
    edit(header, "if(!b.words || b.pc + b.numWords != reg.la.toWord() + 1)",
         """if(!b.words || b.pc + b.numWords != reg.la.toWord() + 1 ||
                m_interruptFunc != m_execPeripheralsFunc ||
                getRemainingPeripheralsCycles() < b.instructionCount)""")
    edit(header, "const auto& b = m_recomp->blocks[bi];\n\t\t\tif(!b.loopFunc", """const auto& b = m_recomp->blocks[bi];
            if (m_interruptFunc != m_execPeripheralsFunc) return false;
            if(!b.loopFunc""")
    edit(header, "uint64_t recompExecutedBlocks() const", """#ifdef DSP56K_RECOMP_STATS
        uint64_t routeSkippedPolls() const { return m_routeSkippedPolls; }
        uint64_t m_routeSkippedPolls = 0;
        uint64_t m_routeVersionHits = 0, m_routeVersionMisses = 0;
#endif
        uint64_t recompExecutedBlocks() const""")
    edit(source, "#ifdef DSP56K_RECOMP\n\t\tif(execRecompiledLoop())",
         "#if defined(DSP56K_RECOMP) && !defined(ROUTE_STRICT)\n\t\tif(execRecompiledLoop())")
    edit(source, "#ifdef DSP56K_RECOMP\n\t\t\tif(!execRecompiledLoopBody())",
         "#if defined(DSP56K_RECOMP) && !defined(ROUTE_STRICT)\n\t\t\tif(!execRecompiledLoopBody())")
    edit(source, "++m_instructions;\n\n\t\t\tif(g_traceSupported", """++m_instructions;
#ifdef DSP56K_RECOMP
            // BRCLR/BRSET #n,X:$ffffb3,* poll a read-only ESAI status bit.
            // A taken self-branch leaves registers unchanged. With an idle
            // interrupt dispatcher no host/peripheral state can change before
            // its next scheduled deadline, so these iterations can be skipped.
            if ((op & 0xffffc0u) == 0x04b300u && m_opWordB == 0 &&
                reg.pc.toWord() == currentOp && m_processingMode == Default &&
                (!(reg.sr.var & SR_LF) || reg.la.toWord() + 1 != currentOp) &&
                m_interruptFunc == m_execPeripheralsFunc) {
                const auto next = perif[0]->getTargetClock();
                if (next > m_instructions) {
#ifdef DSP56K_RECOMP_STATS
                    m_routeSkippedPolls += next - m_instructions;
#endif
                    m_instructions = next;
                }
            }
#endif

            if(g_traceSupported""")
    # An XY store can modify P through shared external RAM. Invalidate only
    # addresses covered by a generated block, avoiding an extra read per store.
    edit(source, "return mem.dspWrite( _area, _offset, _value );", """#ifdef DSP56K_RECOMP_DISCOVERY
        if (s_routeWriteHook && _offset >= mem.getBridgedMemoryAddress())
            s_routeWriteHook(this, _offset, _value, false);
#endif
        const auto ok = mem.dspWrite( _area, _offset, _value );
        if (ok && mem.getBridgedMemoryAddress() && _offset >= mem.getBridgedMemoryAddress()) {
            const bool decoded = _offset < m_opcodeCache.size() &&
                                 m_opcodeCache[_offset].op != &DSP::op_ResolveCache;
            if (decoded || (m_recomp && _offset - m_recomp->base < m_recomp->indexSize &&
                            m_recomp->covered[_offset - m_recomp->base]))
                notifyProgramMemWrite(_offset);
        }
        return ok;""")
    edit(source, "const auto res = mem.set(MemArea_P, _offset, _value);", """#ifdef DSP56K_RECOMP_DISCOVERY
        if (s_routeWriteHook)
            s_routeWriteHook(this, _offset, _value, true);
#endif
        const auto res = mem.set(MemArea_P, _offset, _value);""")
    edit(source, "for(TWord i = 0; i < b.numWords; ++i)\n\t\t{", "for(TWord i = 0; b.words && i < b.numWords; ++i)\n\t\t{")
    edit(emu / "dspBootCode.cpp", "m_dsp.getJit().notifyProgramMemWrite(m_address);",
         "m_dsp.clearOpcodeCache(m_address);")
    logging = staging / "source/dsp56kBase/logging.h"
    edit(logging, "#define HEX(S)", """#undef LOG
#undef LOGF
#define LOG(S) do {} while (false)
#define LOGF(S) do {} while (false)

#define HEX(S)""")
    # File lists follow the pinned upstream CMake sources.
    excluded = {"assemblertest.cpp", "interpreterunittests.cpp", "unittests.cpp",
                "jitunittests.cpp", "jitoptimizertests.cpp", "dspthread.cpp"}
    lists = []
    for variable, directory, source_var in (
        ("route_base_sources", "dsp56kBase", "SOURCES"),
        ("route_dsp_sources", "dsp56kEmu", "SOURCES"),
        ("route_jit_sources", "dsp56kEmu", "SOURCES_JIT"),
    ):
        cmake = (staging / "source" / directory / "CMakeLists.txt").read_text(encoding="utf-8")
        files = re.search(rf"set\({source_var}\s+(.*?)\n\)", cmake, re.S)[1].split()
        lists.append(f"set({variable}\n" + "".join(
            f'    "${{CMAKE_CURRENT_LIST_DIR}}/source/{directory}/{item}"\n'
            for item in files if item.endswith(".cpp") and item not in excluded) + ")\n")
    write(staging / "sources.cmake", "".join(lists))
    for src in staging.rglob("*"):
        if not src.is_file():
            continue
        dst = UPSTREAM / src.relative_to(staging)
        dst.parent.mkdir(parents=True, exist_ok=True)
        contents = src.read_bytes()
        if not dst.exists() or dst.read_bytes() != contents:
            dst.write_bytes(contents)
    shutil.rmtree(staging)


def embed(firmware):
    raw = firmware.read_bytes()
    if not raw or len(raw) % 3:
        raise ValueError("Expected a nonempty 24-bit BE Snow HDI08 command stream")
    words = [int.from_bytes(raw[i:i + 3], "big") for i in range(0, len(raw), 3)]
    GENERATED.mkdir(parents=True, exist_ok=True)
    write(GENERATED / "firmware.inl", "static constexpr uint32_t firmwareWords[] = {\n" +
          "".join("    " + ", ".join(f"0x{x:06x}" for x in words[i:i + 12]) + ",\n"
                  for i in range(0, len(words), 12)) + "};\n")
    return hashlib.sha256(raw).hexdigest()


def configure(directory, mode, args, strict=False, stats=False):
    flags = [f"-DROUTE_MODE={mode}", f"-DROUTE_STRICT={'ON' if strict else 'OFF'}",
             f"-DROUTE_STATS={'ON' if stats else 'OFF'}"]
    if args.llvm:
        llvm = args.llvm.resolve()
        cc = llvm / ("clang-cl.exe" if os.name == "nt" else "clang")
        cxx = cc if os.name == "nt" else llvm / "clang++"
        flags += [f"-DCMAKE_C_COMPILER={cc}", f"-DCMAKE_CXX_COMPILER={cxx}"]
    run("cmake", "-S", ROOT, "-B", directory, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release", *flags)


def compile_target(directory, args, *targets):
    run("cmake", "--build", directory, "--parallel", args.jobs, "--target", *targets)


def bench(directory, *args):
    program = directory / ("bench.exe" if os.name == "nt" else "bench")
    result = run(program, *args, stdout=subprocess.PIPE, text=True, timeout=max(240, int(args[0]) * 20))
    print(result.stdout, end="", flush=True)
    return dict(re.findall(r"(\w+)=([0-9.]+)", result.stdout))


def generate_blocks(timing, single_instruction):
    trace, symbols = GENERATED / "discovery.txt", GENERATED / "symbols.txt"
    slots = site_code(trace.read_text(encoding="utf-8"), symbols.read_text(encoding="utf-8"))
    write(GENERATED / "dynamic_sites.json", json.dumps({
        f"{pc:06x}": {"span_words": length, "versions": [
            {"opcode": f[2], "extension": f[3] if f[4] == "2" else None, "executions": int(f[10])}
            for f in versions
        ]}
        for pc, (length, versions) in sorted(slots.items())
    }, indent=2) + "\n")
    generator = port_generator(GENERATOR.read_text(encoding="utf-8"), slots, timing, single_instruction)
    port = GENERATED / "recomp_gen.py"
    write(port, generator)
    result = run(sys.executable, port, trace, symbols, stdout=subprocess.PIPE, text=True)
    write(GENERATED / "dsp56k_recomp.inl", """#if defined(__clang__) || !defined(_MSC_VER)
#define ROUTE_FLATTEN __attribute__((flatten))
#else
#define ROUTE_FLATTEN
#endif
""" + result.stdout + "\n#undef ROUTE_FLATTEN\n")


def compare(args, mode, directory, offset, repetitions, stress=False):
    pcm = BUILD / f"{mode}-{offset}{'-stress' if stress else ''}.f32"
    workload = ["stress"] if stress else []
    readings = [bench(directory, args.seconds, offset, pcm if rep == 0 else "-", *workload)
                for rep in range(repetitions)]
    return {
        "cpu_percent": round(statistics.median(float(row["cpu_percent"]) for row in readings), 3),
        "pcm_sha256": hashlib.sha256(pcm.read_bytes()).hexdigest(),
        "runs": readings,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--firmware", type=Path, default=DEFAULT_FIRMWARE)
    parser.add_argument("--llvm", type=Path, help="LLVM bin directory, optional")
    parser.add_argument("--jobs", type=int, default=6)
    parser.add_argument("--seconds", type=int, default=6)
    parser.add_argument("--repetitions", type=int, default=3)
    parser.add_argument("--jit", action="store_true", help="Also compare the fork's x64 runtime JIT")
    parser.add_argument("--reuse-trace", action="store_true", help="Reuse a trace from the same firmware and source revision")
    parser.add_argument("--strict", action="store_true", help="Select per-instruction timing for diagnosis")
    parser.add_argument("--timing", choices=("upstream", "optimized", "guarded", "strict"),
                        help="Validate only the selected scheduling strategy")
    parser.add_argument("--stage", choices=("all", "trace", "native", "bench"), default="all")
    args = parser.parse_args()
    if not 1 <= args.seconds <= 120 or args.jobs < 1 or args.repetitions < 1:
        parser.error("Invalid duration, jobs or repetitions")

    prepare()
    firmware_hash = embed(args.firmware)
    identity = {"upstream": REVISION, "firmware_sha256": firmware_hash, "seconds": args.seconds,
                "trace_format": 2}
    trace_identity = GENERATED / "trace.json"
    if args.stage in ("all", "trace") and not args.reuse_trace:
        directory = BUILD / "discover"
        configure(directory, "discover", args)
        compile_target(directory, args, "bench")
        bench(directory, args.seconds, 0, "-", GENERATED / "discovery.txt", GENERATED / "symbols.txt", "stress")
        write(trace_identity, json.dumps(identity))
    if args.stage == "trace":
        return
    if not trace_identity.exists() or json.loads(trace_identity.read_text()) != identity:
        raise ValueError("Discovery trace is absent or does not match the firmware and duration")

    strict = False
    if args.stage != "bench":
        interp = BUILD / "interp"
        configure(interp, "interp", args)
        compile_target(interp, args, "bench")
        reference = compare(args, "interp", interp, 17, 1)
        reference_stress = compare(args, "interp", interp, 41, 1, stress=True)
        verify = BUILD / "verify"
        selected_timing = args.timing or ("strict" if args.strict else "guarded")
        attempts = [(selected_timing, False)]
        if selected_timing == "strict":
            attempts.append(("strict", True))
        for timing, single_instruction in attempts:
            strict = timing == "strict"
            generate_blocks(timing, single_instruction)
            configure(verify, "aot", args, strict, stats=True)
            compile_target(verify, args, "bench")
            candidate = compare(args, "verify", verify, 17, 1)
            if (candidate["pcm_sha256"] == reference["pcm_sha256"] and
                    any(row.get("version_hits", "0") != "0" for row in candidate["runs"])):
                stress = compare(args, "verify", verify, 41, 1, stress=True)
                if stress["pcm_sha256"] == reference_stress["pcm_sha256"]:
                    break
            print(f"{timing}: PCM differs from the interpreter", flush=True)
        else:
            raise RuntimeError("No AOT build passed the PCM parity gate")
        directory = BUILD / "aot"
        configure(directory, "aot", args, strict)
        targets = ["bench", "mintest"] if os.name == "nt" else ["bench"]
        compile_target(directory, args, *targets)
        released = compare(args, "release-check", directory, 17, 1)
        released_stress = compare(args, "release-check", directory, 41, 1, stress=True)
        if (released["pcm_sha256"] != reference["pcm_sha256"] or
                released_stress["pcm_sha256"] != reference_stress["pcm_sha256"]):
            raise RuntimeError("Release build failed the PCM parity gate before installation")
        run("cmake", "--install", directory, "--prefix", ROOT / "native")
        write(BUILD / "native.json", json.dumps({**identity, "strict": strict, "timing": timing,
                                                "single_instruction": single_instruction,
                                                "checked": candidate, "stress_checked": stress}, indent=2))

    if args.stage in ("all", "bench"):
        modes = ["interp", "aot", "existing"] + (["jit"] if args.jit else [])
        report = {"native": json.loads((BUILD / "native.json").read_text()), "sample_rate": 44100,
                  "block_frames": 441, "preset_offset": 17, "results": {}}
        results = report["results"]
        for mode in modes:
            directory = BUILD / mode
            if mode in ("existing", "jit"):
                configure(directory, mode, args)
                compile_target(directory, args, "bench")
            results[mode] = compare(args, mode, directory, 17, args.repetitions)
            write(BUILD / "benchmark.json", json.dumps(report, indent=2) + "\n")
        if results["aot"]["pcm_sha256"] != results["interp"]["pcm_sha256"]:
            raise RuntimeError("Installed AOT build failed the PCM parity gate")
        report["stress"] = {
            mode: compare(args, mode, BUILD / mode, 41, 1, stress=True)
            for mode in ("interp", "aot")
        }
        if report["stress"]["aot"]["pcm_sha256"] != report["stress"]["interp"]["pcm_sha256"]:
            raise RuntimeError("Installed AOT build failed the stress PCM parity gate")
        write(BUILD / "benchmark.json", json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
