# DSP CPU 行为与 PCM 一致性验证

在仓库根目录的 VS x64 Developer PowerShell 中执行。验证对象是候选 devirus native 库，参考是修改前已验证的 native 库或生成器的 reference build。同一组输入跑通、DSP 状态对齐、PCM 逐位一致是不同层面的证据。Native 与 AsmJit 的 CPU 占用评测使用独立的 `bench` 工程，只比较这两路，不加入 sd88me AOT。构建和运行见 [StandardBench.md](StandardBench.md)。性能对比不要求两路 PCM 一致；下文的逐位基线只用于 devirus。

## DSP CPU 行为

1. 用 [snow_verify](EngineGenerator/verify/verify.c) 跑完整负载。确认初始化、预设载入、MIDI 输入和音频渲染均成功，进程退出码为 0，输出帧数符合基线且有非零帧。失败时保存 `render failed` 一行，里面有 ABI 返回码、DSP PC、地址和指令字。诊断字段定义见 [virus_abi.h](EngineGenerator/runtime/virus_abi.h)。
2. 修改指令 lowering、寻址、CCR、硬件循环或外设时序时，对受影响路径追加定向差分。用相同的初始 P/X/Y、寄存器、指令字、预算和外设输入驱动参考与候选。指令和块边界用 [SnowAotRun](EngineGenerator/runtime/snow_aot.h)，涉及 timer、DMA、HDI08、ESAI 或中断派发时用 [SnowBootRun](EngineGenerator/runtime/snow_boot.h)。
3. 在同一 DSP 指令或外设事件边界逐字段比较返回状态、PC、剩余预算、SR/CCR、累加器、通用与地址寄存器、循环和栈状态，以及写入的内存与 MMIO 事件顺序。根据变更扫过预算为 0、恰好耗尽和差一条指令的边界，并覆盖快路径及其精确回退。记录首个不一致的初始状态、预算和字段。PCM 一致只能验证渲染负载中可观察到的输出，无法覆盖所有内部状态。

`snow_verify` 提供 ABI 端到端验证。定向状态差分需按受影响的 PC 和路径构造输入；此负载不会导出逐指令状态。`snow_train` 只驱动 DSP 热度采集和 LLVM PGO。两者共用 [workload.h](EngineGenerator/verify/workload.h)。

## 对照已保存的 PCM 基线

用 `snow_verify.exe <输出路径>` 运行完整负载。固定种子从整张预设表抽取 25 次，初始预设在 0.8 秒预热前加载，此后录制期间每秒换一次预设，不重新初始化引擎。8 个音符槽错峰启动，每个槽持音 0.8 秒后发送 Note Off 并补一个 Note On；实际活跃声部数由固件和音色决定。录制 25 秒，共 1,102,500 帧、8,820,000 字节，采样率 44.1 kHz；每个 441 帧输出块先写左声道，再写右声道，格式为小端 float32。

新负载的哈希及五次实测记录在 [verify-baseline.json](EngineGenerator/verify/verify-baseline.json)。旧负载的 PCM 哈希不能用于比较。`snow_verify.exe -` 不落盘，但仍复制并校验 PCM。性能字段 `wall_s`、`cpu_s` 包括预设加载、MIDI、渲染（含不落盘的 0.8 秒预热）和 PCM 内存复制，不含初始化、PCM 检查及磁盘 I/O；`cpu_percent = 100 × cpu_s / 25`。比较时使用相同机器、编译选项和负载，重复运行取中位数。

下面直接把当前的验证程序源码与静态库链接。修改 `$candidateLib` 可检查另一个 ABI 兼容的候选库。使用它配套的 `virus_abi.h` 时，相应修改 include 路径。

```powershell
$clang = 'D:/Program Files/LLVM/bin/clang-cl.exe'
$candidateLib = 'engine/native/lib/virus_abi.lib'
$work = 'EngineGenerator/work/verify-pcm'
New-Item -ItemType Directory -Force $work | Out-Null

& $clang /nologo /O2 /MD /Iengine/native/include /Imintest EngineGenerator/verify/verify.c "/Fo$work/snow_verify.obj" "/Fe$work/snow_verify.exe" /link $candidateLib
if ($LASTEXITCODE -ne 0) { throw 'snow_verify build failed' }

$pcm = "$work/candidate.f32"
& "$work/snow_verify.exe" $pcm
if ($LASTEXITCODE -ne 0) { throw 'snow_verify render failed' }

$expected = (Get-Content EngineGenerator/verify/verify-baseline.json -Raw | ConvertFrom-Json).expectedPcm
$bytes = (Get-Item -LiteralPath $pcm).Length
$sha256 = (Get-FileHash -LiteralPath $pcm -Algorithm SHA256).Hash.ToLowerInvariant()
"bytes=$bytes sha256=$sha256"
if ($bytes -ne $expected.bytes -or $sha256 -ne $expected.sha256) {
    throw 'PCM differs from the saved baseline'
}
```

从生成器验证时，在 reference 和候选均按当前源码重新构建后执行 `powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 validate`。该阶段调用两路 `snow_verify` 检查有限值和非静音、打印性能统计，再由生成流程逐字节比较 PCM 并输出帧数及 SHA-256。候选优先使用已有 PGO 构建，否则使用 Release 构建。输出文件是 `EngineGenerator/work/reference.f32` 和 `EngineGenerator/work/pgo.f32` 或 `release.f32`。[比较实现](EngineGenerator/depack_analyze.mjs) · [构建与发布流程](1HowToGenerateEngine.txt)

## 保留和更新默认 PCM 哈希

- **只修改引擎时**，保留上一轮通过验证的 PCM 哈希，用它检查候选。出现差异时先定位首个不同的 PCM 样本或 DSP 状态。
- **验证程序、预设表、负载参数或 PCM 写出格式有修改时**，先把原基线 JSON 和哈希保存到版本历史，并保留原先通过验证的参考库。用修改后的验证代码重新编译 `snow_verify`，链接原参考库，用新负载生成默认 PCM。随后使用同一套新验证代码渲染候选，比较字节数和 SHA-256。这样可以把验证输入的变化与引擎行为的变化区分开。
- 新基线确认后，在 [verify-baseline.json](EngineGenerator/verify/verify-baseline.json) 更新参考库 SHA-256、负载和验证代码及预设表的 Git blob ID、运行参数、帧数、字节数及 PCM SHA-256。可用 `git hash-object EngineGenerator/verify/workload.h EngineGenerator/verify/verify.c mintest/virus_presets.h` 获取 blob ID，用 `Get-FileHash -Algorithm SHA256` 获取库和 PCM 的哈希。基线记录建议纳入版本控制，便于复核前后两次结果。
