# Virus TI 自动差分验证

## 状态分歧定位器（Windows 可选调试目标）

从仓库根目录构建并回放一份 auto_verify 的 SNOW_DEBUG_V1 录制。将示例路径替换成实际的 .events.txt 文件。

```powershell
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Published -StateDiff
$exe = 'auto_verify/build-published/state_diff.exe'
& $exe auto_verify/continuous.events.txt
& $exe auto_verify/continuous.events.txt 1000 --align-idle
```

默认在每次派发前检查 PC、指令字、寄存器、栈、总线时钟、HDI08 接收数量、定时器挂起位及 DMA 寄存器。加载音色、渲染块结束和发现状态分歧时检查内存。可选正整数指定额外的内存检查间隔（派发次数），设为 1 可查找首次可见的写入差异，速度很慢。每块还会逐位比较 PCM。

出现分歧时查看标准错误中的录制行号、块起始帧、最近 16 次派发和两侧现场。clock 和 step 为十进制，PC、操作码、寄存器和事件参数为十六进制。event 是 AOT 的事件描述，jit_read / jit_write 是 JIT 端口访问值，参数含义可能不同。退出码 0 表示本次检查匹配，1 表示观察到分歧，2 表示输入或执行失败。支持 44100 Hz、441 帧块的 P/M/B/END 序列。

单步调度与正常块执行不同，REP 可能一次执行多条。首个观察到的分歧不一定是音频差异的根因。默认保留双方各自的等待处理。可选 --align-idle 在双方执行同一 ESAI 状态轮询回跳时，让 JIT 也消耗剩余时间片，用于继续寻找后续差异。aligned_waits 记录干预次数。仅定位器启用这些调试行为，无需重新生成发布库。

## 常规验证

在仓库根目录打开普通 PowerShell。需要 VS 2022 x64 C++ 工具链及 Windows SDK、Node、Python 3.12+、Ninja、CMake、clang-cl、项目固件和预设表。首次按 [StandardBench](../StandardBench.md) 的准备步骤检出指定版本的 dsp56300 和 asmjit。脚本自动加载 VS 环境，缺少预处理源码时调用 generate.prepare()。

```powershell
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Test
Set-Location auto_verify
.\build\auto_verify.exe
```

默认使用 16 路并行编译，在 build/gen 下生成当前源码的 Release AOT，不修改发布库。可用 -Jobs 8 调整并行度。-Test 在构建后运行固定音色及回放测试。脚本不会自动启动无限挂机。

从仓库根目录执行以下命令可以改用已发布的 engine/native 库及同版生成源码，产物为 auto_verify/build-published/auto_verify.exe。

```powershell
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Published -Test
```

连续换音色时两路都保留运行历史。若旧发布库在加载音色时恢复启动快照，参考器也重新初始化。-Test 包含对齐测试、固定音色、连续切换和历史崩溃回放。

## 挂机与复现

无参数时启动 16 个线程，Ctrl+C 结束。下列命令从 auto_verify 目录执行。

```powershell
.\build\auto_verify.exe --seconds 600 --threads 16 --seed 123 --reports reports
.\build\auto_verify.exe --check 0 17 441 2825
$record = Get-ChildItem reports -Recurse -Filter *.events.txt | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($record) { .\build\auto_verify.exe --replay $record.FullName }
```

时限按实际时间计算。每个任务每 88200 个音频帧切换一次音色，随机发送音符、弯音、控制器和复音触后。最多同时按下 32 个不同键，按键时间 0.4 到 12 秒。跨段的松键仍按原时刻发送。每个任务使用独立种子，多线程的任务分配顺序取决于调度，精确复现请用录制。

进度行汇总全部线程。presets 是加载尝试次数，full2s 是完整通过的段数，errors 是已保存的错误数，audio_s 是成功比较的累计音频秒数。定时结束即使有报告也正常退出，需查看 errors。写报告失败会停止运行。默认报告目录是当前工作目录下的 reports，每次运行独立建目录，长期运行请留意磁盘空间。

- 每次发现 DSP 返回错误或 PCM 差异，保存从本次任务开始的完整 SNOW_DEBUG_V1 输入序列和同名 .session.log，随后重建实例并更换种子。日志包含首个差异、双路哈希、寄存器、栈和 DMA 状态。旧录制若缺失换音色前的输入，可能无法复现。进程级崩溃或死锁没有隔离恢复。
- --replay 对当前两路重放输入，不要求旧返回码仍然出现。--check 对每个音色渲染 0.4 秒，在第 2205 帧按下中央 C。两种模式通过返回 0，发现差异返回 1，参数或文件错误返回 2。audible_passes 统计含非零样本的通过项。

## 比较范围

dsp563_asmjit_pcm_ref 是静态参考库。两路独立初始化，参考器使用原生引擎的预热及音色载入状态，随后由 DSP56300 AsmJit 执行 DSP 指令，使用项目的外设和调度。启动、载入和共用外设中的共性错误可能漏检。差异也可能来自参考器或调度，需要结合录制定位。

双路以 44.1 kHz、每块至多 441 帧渲染，在事件边界切块。仅在任务开头根据首个非静音帧确定 ±512 帧以内的整数偏移。如果两路从第 0 帧已经发声且内容不同，寻找连续 64 帧完全相同的最小偏移。偏移一旦确定，全程固定，换音色也不重新对齐。

正 shift 表示 JIT 较晚，比较 Native[i] 和 JIT[i + shift]。仅对重叠部分逐帧比较左右声道 float32 位模式并计算 FNV-1a 64 位哈希。frames 为渲染帧数，compared 为实际比较帧数。

- EXACT 或 SHIFT_EXACT 表示原始或对齐后的重叠部分逐位一致。
- DIVERGED 表示发现位差异，frame 从对齐后的第 0 帧开始计数。日志同时列出两路原始帧号。
- DSP_ERROR 表示执行失败。根据 AOT 和 JIT 返回码判断出错侧，JIT 失败的样本不能用来判定 AOT 错误。
