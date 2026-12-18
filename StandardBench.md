# devirus Native 与 AsmJit 性能对比

标准对比只有两路：已发布的 `engine/native/lib/virus_abi.lib`（`ROUTE_MODE=existing`）与 DSP56300 x64 AsmJit（`ROUTE_MODE=jit`）。sd88me 的 AOT 和解释器不参与。两路都编译同一个 [`verify.c`](EngineGenerator/verify/verify.c)，共用 [`workload.h`](EngineGenerator/workload.h) 和预设表：25 秒录制音频加 0.8 秒丢弃预热、44.1 kHz、每输出块 441 帧、同一固定种子的 25 次预设抽取，以及 8 个错峰更新的音符槽。对比不打开声卡。

## 准备与构建

在仓库根目录的 VS x64 Developer PowerShell 中运行，需要 Node、CMake、Ninja 和 ClangCL。准备已发布的 Native 库及同源的 `firmware/snow_command_stream_be.bin`。Native 从库内读取固件，AsmJit 从同一命令流生成嵌入文件。Native 发布入口见 [1HowToGenerateEngine.txt](1HowToGenerateEngine.txt)。

如果还没有 `sd88me_route/dsp56300`，执行：

```powershell
git clone --no-checkout https://github.com/sd88me/dsp56300.git sd88me_route/dsp56300
git -C sd88me_route/dsp56300 checkout --detach 7725f4f8210fcdfed3e4966e1442c57567cf179a
git -C sd88me_route/dsp56300 submodule update --init source/asmjit
```

首次构建或固件变更后，使用 Python 3.12+ 准备 JIT 源码和固件：

```powershell
python -c "import sys; sys.path.insert(0, 'sd88me_route'); import generate; generate.prepare(); print(generate.embed(generate.DEFAULT_FIRMWARE))"
```

`prepare()` 从固定提交 `7725f4f8210fcdfed3e4966e1442c57567cf179a` 提取 DSP 源码；AsmJit 子模块基线为 `3577608cab0bc509f856ebf6e41b2f9d9f71acc4`。

```powershell
$clang = 'D:/Program Files/LLVM/bin/clang-cl.exe'
foreach ($mode in 'existing', 'jit') {
    $build = "sd88me_route/build/$mode"
    cmake -S sd88me_route -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release "-DROUTE_MODE=$mode" "-DCMAKE_C_COMPILER=$clang" "-DCMAKE_CXX_COMPILER=$clang"
    if ($LASTEXITCODE -ne 0) { throw "Configure failed for $mode" }
    cmake --build $build --parallel 4 --target snow_verify
    if ($LASTEXITCODE -ne 0) { throw "Build failed for $mode" }
}
```

替换 Native 库后重新构建 `existing`，确保链接待测库。

## 运行与解读

```powershell
node EngineGenerator/validate/compare.mjs sd88me_route/build/existing/snow_verify.exe sd88me_route/build/jit/snow_verify.exe 5
```

脚本每次启动新进程，顺序执行、每轮交替先后，两路各运行 5 次。传 `-` 禁止 PCM 落盘，但仍复制和检查 PCM。脚本核对渲染帧数和音频时长，并报告每路进程 CPU 占用、墙钟耗时的中位数和范围，以及 Native 减 AsmJit 的百分点差。`cpu_percent = 100 × 进程 CPU 秒数 / 25`，计时包含预设加载、MIDI、渲染（含 0.8 秒预热）和 PCM 内存复制，不含初始化、PCM 检查和写盘。记录 CPU、编译器、固件和待测库 SHA-256；尽可能控制 CPU 频率和后台负载。

两路的外设、时序和 DSP 实现不同。这里对比同一输入负载下的性能，不要求 AsmJit 与 Native 的 PCM 哈希或内部指令数相同。**Native PCM 正确性**仍按 [Verify.md](Verify.md) 对照 Native 基线，生成器发布仍做 reference 和候选的逐字节比较。

## 本机参考结果

Windows x64、Intel Core i7-13650HX、ClangCL 22.1.4。Native 库及固件命令流的 SHA-256 见 [verify-baseline.json](EngineGenerator/verify/verify-baseline.json)。两路均输出 1,102,500 帧。下表是第二组五轮交替实测：

| 后端 | CPU 占用中位数（范围） | 墙钟中位数（范围） |
| --- | ---: | ---: |
| devirus Native | 30.250%（29.875%–30.500%） | 7.675 s（7.642–7.767 s） |
| AsmJit | 21.500%（21.250%–21.562%） | 5.433 s（5.422–5.457 s） |

Native 高 8.750 个百分点。第一组五轮中 Native 有两次异常慢的结果（63.500%、65.125%），原因未确认；第一组中位数为 Native 29.812%、AsmJit 21.438%。此结果不与旧 16 秒验证负载或 `bench.exe 6 17 -` 数据直接比较。
