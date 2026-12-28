# Virus TI Native 与 AsmJit 性能评测

在仓库根目录的 Windows PowerShell 运行。默认两路共用 10 秒墙钟时间。参数是正整数秒。

```powershell
powershell -ExecutionPolicy Bypass -File bench/run.ps1
powershell -ExecutionPolicy Bypass -File bench/run.ps1 60
```

脚本加载 VS x64 环境，配置 Release、增量编译并运行。每次发布新 Native 库后用此入口重新链接。已有最新构建时也可以直接运行以下命令。

```powershell
node bench/bench.mjs
node bench/bench.mjs --seconds 60
node bench/bench.mjs --audio-seconds 40
```

`--audio-seconds` 固定每路渲染帧数。跨版本比较时用同一参数重复运行，两路会经过相同的预设、MIDI 和分块序列。

复测已归档的 Native 包时，用独立 CMake 构建目录和 `-DSNOW_NATIVE_PACKAGE=<包目录>` 构建 `bench_native`。在运行控制器前设置 `SNOW_BENCH_NATIVE_PACKAGE` 和 `SNOW_BENCH_NATIVE_RUNNER`，分别指向该包及新链接的运行器。AsmJit 继续使用 `bench/build` 中的原运行器。比较完成后清除两个环境变量。

## 构建依赖

需要 VS 2022 C++ x64 工具链及 Windows SDK、clang-cl、CMake、Ninja、Node.js 20+。准备 [已发布引擎](1HowToGenerateEngine.txt)、同源的 `firmware/snow_command_stream_be.bin` 和预设表。首次准备 JIT 需要 Python 3.12+ 和 Git。没有 sd88me_route/dsp56300 时执行以下命令。

```powershell
git clone --no-checkout https://github.com/sd88me/dsp56300.git sd88me_route/dsp56300
git -C sd88me_route/dsp56300 checkout --detach 7725f4f8210fcdfed3e4966e1442c57567cf179a
git -C sd88me_route/dsp56300 submodule update --init source/asmjit
```

如更换了 DSP 源码版本或固件文件时间戳未更新，可以手动刷新 JIT 输入，再运行 run.ps1。

```powershell
py -3.12 -c "import sys; sys.path.insert(0, 'sd88me_route'); import generate; generate.prepare(); generate.embed(generate.DEFAULT_FIRMWARE)"
```

## 评测内容

[控制器](bench/bench.mjs) 启动两个独立进程。它们用同一份 [runner.cpp](bench/runner.cpp) 调用 Virus ABI，分别链接下列引擎，不打开声卡。

| 进程 | 链接对象 |
| --- | --- |
| bench/build/bench_native.exe | 根目录 mintest 使用的 engine/native/lib/virus_abi.lib |
| bench/build/bench_asmjit.exe | sd88me_route 的 ROUTE_MODE=jit，使用其 mintest 的完整引擎和外设 |

- 启动前核对固件命令流和构建产物时间。各自初始化并预热 0.5 秒音频，随后开始计时。编译、启动和预热均不占用指定预算。
- 固定种子 `0x71af2305`，每 20 秒音频循环同一段演奏，包含 10 个预设，每 2 秒音频换一次。循环边界释放剩余按键。全程保持同一引擎实例。
- 键号 24–108，最多同时按下 32 个不同键，计划按键时间 0.4–12 秒。包含随机力度、弯音、CC 和复音触后。换音色时先松键，再重发仍按住的音符。循环、切换和停止会截断部分音符，按键数与固件声部数可能不同。
- 44.1 kHz 双声道，每块至多 441 帧，在事件边界分块。每轮向两路发送相同的 0.1 秒音频负载，顺序逐轮交替。墙钟模式在两路完成后检查截止时间，固定音频模式在完成指定帧数后结束。
- 该固定曲目用于可重复的应用性能测试。更广的随机覆盖、PCM 逐位对比和错误回放见 [auto_verify](auto_verify/README.md)。

## 读数

| 字段 | 含义 |
| --- | --- |
| elapsed / audio_each | 整场实耗秒数 / 每路渲染音频秒数 |
| preset_changes / MIDI / peak_keys | 换音次数（不含初始载入）、每路 MIDI 消息数、峰值按键数 |
| CPU | 100 × 进程 CPU 秒数 ÷ 每路音频秒数，表示相对单核实时预算的开销 |
| cpu_s | 各进程计时段的内核和用户态 CPU 时间，含命令解析和进程通信开销 |
| wall_s | 累计载入、MIDI、渲染和 PCM 统计耗时，排除等待另一进程和读写命令 |
| active / RMS | 至少一个声道非零的帧占比 / 双声道均方根 |
| Native CPU saving | 100 × (1 − Native CPU 时间 ÷ AsmJit CPU 时间)，负数表示 Native 较慢 |

任一引擎返回错误、计时无效、出现非有限样本或整段静音会以非零状态退出。非零帧占比相差超过 1 个百分点时提示警告。两路音色加载行为不同，即使 MIDI 输入相同，实际发声工作量仍可能不同。结果适合比较应用开销，无法单独推算 DSP 指令执行效率。短测受 Windows CPU 计时粒度影响，建议在空闲机器上重复长测。

生成器的 [snow_verify](Verify.md) 继续负责 Native 发布回归。sd88me_route 内的 bench 仍服务于该路线的指令发现和内部校验。
