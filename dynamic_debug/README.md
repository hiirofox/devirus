# dynamic_debug

## 快速构建

在仓库根目录打开普通 PowerShell。需要 VS 2022 x64 C++ 工具链、Windows SDK、ClangCL、CMake、Ninja 和 Node.js。构建脚本默认从当前源码生成 `build/gen` 中的 reference 引擎，逐指令校验程序字，并记录 DMA 和部分 CPU 存储的最近写入者。

```powershell
powershell -ExecutionPolicy Bypass -File dynamic_debug/build.ps1 -Test
.\dynamic_debug\build\dynamic_debug.exe
```

脚本自动加载 VS 环境，默认以 16 路并行编译，调试引擎使用 `-O1`。省略 `-Test` 仅构建。运行生成的程序才会开始录制。

```powershell
powershell -ExecutionPolicy Bypass -File dynamic_debug/build.ps1 -Jobs 8 -Engine auto_verify/build/gen -WatchPcs "471,507,56bb3"
```

`-Engine` 相对当前工作目录解析，目录应包含 `sources.cmake`、`cfg.json` 和拆分后的 C 源码。省略 `-Engine` 或 `-WatchPcs` 会恢复对应默认值。`analyze.mjs` 优先读取 `build/gen`，不存在时回退到根目录 `engine/`。自选引擎需同步设置环境变量 `SNOW_ENGINE`。

## 切换音色与原始重放

默认在完整 Single 数据包之前插入通道 1 的 CC120，切断旧声部。这个主控策略会改变 PCM，不恢复启动快照。设置 `$env:SNOW_RAW_SINGLE="1"` 可在重放旧录制时仅发送原始数据包，对应 ABI 的 `VIRUS_FLAG_RAW_SINGLE`。恢复默认可执行 `Remove-Item Env:SNOW_RAW_SINGLE`。`DEBUG_TRAP` 表示 DSP 执行 DEBUG 或条件成立的 DEBUGcc，`CODE_CHANGED` 表示取指校验失败。部署版省去逐条校验，只有生成时收录的动态代码变体支持分派。

## 崩溃回归

配置 CMake 时会将本地 `err_report/` 下以 `B <帧数> -9` 和 `END 1` 结束的 DSP 错误录制加入 CTest。构建后在仓库根目录运行 `ctest --test-dir dynamic_debug/build -j 8 --output-on-failure`。单条可用 `dynamic_debug/build/dynamic_debug.exe --regression <录制.events.txt>`。该模式要求之前的返回码保持一致，原先失败的最后一个音频块必须成功，随后必须读到原始失败结束标记。普通 `--replay` 仍严格比较所有返回码。测试不检查音色或波形一致性。

切换音色是否恢复启动快照取决于选用引擎的 `VirusLoadParams`。连续运行时，复现错误需要保留切换前的完整输入历史。

Windows 上的交互式 DSP 调试工具。复用 `mintest/test.c` 的键盘、换预设和音频播放代码，但直接编译现有生成的 C 和 runtime，不链接发布的 `virus_abi.lib`。插桩只作用于本次调试构建，不改生成目录或发布库，也不会修复或中止于发现的动态指令字不匹配。

## 手动构建与指定录制文件

在仓库根目录的 VS x64 Developer PowerShell 中执行：

```powershell
$clang = 'D:/Program Files/LLVM/bin/clang-cl.exe'
$build = 'dynamic_debug/build'
$report = 'dynamic_debug/err_report'
cmake -S dynamic_debug -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_COMPILER=$clang"
cmake --build $build --parallel 8
ctest --test-dir $build --output-on-failure

New-Item -ItemType Directory -Force $report | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$events = "$report/$stamp.events.txt"
& "$build/dynamic_debug.exe" --record $events 2> "$report/$stamp.session.log"
```

操作和 `mintest` 一致：上下键换预设，字母/数字弹奏，Esc 结束。发生渲染错误时停止，不再向故障状态提交后续操作。`<时间戳>.events.txt` 按原顺序保存预设索引、MIDI 字节、请求的渲染帧数和 ABI 返回码；对应的错误现场在 `<时间戳>.session.log`。使用同一套引擎、固件和预设表无声卡重放：

```powershell
$replayStamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
& "$build/dynamic_debug.exe" --replay $events 2> "$report/$stamp.replay-$replayStamp.log"
```

回放退出码：`0` 正常结束，`1` 返回码分歧或会话失败，`2` 输入文件无效或不完整，`3` 复现了录制中的 DSP 渲染错误，`4` 录制因声卡错误结束（无声卡回放不复现该错误）。CTest 同时回放正常会话和符合条件的崩溃录制。共享问题时请保留事件文件和日志，并注明生成引擎/固件版本。双击 `build/dynamic_debug.exe`（或无参数运行）会自动开始录制，并在相对 exe 的 `../err_report/` 下创建同名配对的 `<时间戳>-<进程号>.events.txt` 和 `<时间戳>-<进程号>.session.log`。不受当前工作目录影响，也不需要手动重定向。若传 `--record` 指定文件，则日志仍由调用方用 `2>` 保存。

日志按操作编号和已输出帧数关联事件：

- `[p-word]`：探针入口的真实 P 字不在生成器已知版本中。相同 PC/字的后续命中会计入摘要，不刷屏。默认关注 `471,472,48c,492,4a0,4a1,4cc,4d9,4e4,507`；可用 `-DSNOW_WATCH_PCS=471,507,5fdc8` 覆盖。探针计数是入口观测，不是退休指令数；图内无单独标签的指令不保证被采到。它不会改用观测到的指令版本。
- `[p-write]`：监视地址的最近一次、已成功改变 P 字的 `MOVEM`，记录 writer PC、目标、旧字、新字和 AOT 切片编号。只监控生成代码中的显式 `MOVEM`，不覆盖 DMA 或外部 X/Y 别名写；没有此记录不代表 P 未被改写。
- `[boot]` / `[abi]` / `[dsp-stop]`：区分 `SnowBootRun` 错误和音频指令预算超限；输出 PC、实际 P 首字/后续字、SR/OMR、事件目标和原始 scratch 值。`ffffffff` 表示 P 字未映射；scratch 不一定来自本次失败。
- `[agu]`、`[stack]`、`[bus]`：保存全部 R/N/M、硬件栈、循环和外围状态；`[slice]` 给出最近 64 次底层 `SnowAotRun` 调用的起止 PC、预算和未归并状态。它是执行切片记录，不是逐指令分支记录，不能单凭起止 PC 推断最后一条跳转指令。

## 自动追溯失败前的内存写入

在已加载 VS x64 工具链的 PowerShell 中，从项目根目录运行：

```powershell
node dynamic_debug/analyze.mjs
```

默认选择 `err_report/` 中事件文件最短的 DSP 故障录制，追踪外部 P/X/Y 共享物理字 `$53E9C`。也可显式指定录制文件、地址和怀疑值：

```powershell
node dynamic_debug/analyze.mjs dynamic_debug/err_report/20261218-221426-331-24148.events.txt --address=53e9c --bad=000005
```

脚本只对所选引擎的临时副本插桩，重新编译并无声卡重放一次。摘要（Markdown 和 JSON）、编译日志和重放日志带时间戳保存在 `dynamic_debug/err_report_analyze/`，临时引擎和构建在结束后删除。按物理指针捕获生成代码和 runtime 中启用的存储探针（包括 DMA 的逐字复制）；切片边界还会记录没有匹配到具体存储点的变化（`boundary-only`）。后者不指认 writer。`--bad` 默认取原故障 PC，分析数据错误时请按实际坏值传入。

### 从上一轮继续追溯

```powershell
node dynamic_debug/analyze.mjs --next 'dynamic_debug/err_report_analyze/<上一轮报告>.json'
```

每次 `--next` 读取脚本生成的一个 JSON，复用原始录制，并输出新的报告。Markdown 末尾给出可复制的下一轮命令；旧的纯 Markdown 报告不能直接续跑，可从原始 `.session.log` 或 `.events.txt` 重建首轮。当前支持的链是：**共享物理字 → DMA 通道及完成时刻 → DSR/DDR/DCO/DCR 配置 → DDR 的 MOVEP 操作数 → 附近的寄存器写入**。最后一层仅监视局部寄存器传送和绝对地址读入，不是通用的寄存器数据流分析。故障位置不一致、配置不能解释传输、或没有可靠的探针证据时，不会生成下一步。续跑会校验录制、CFG 和 `boot.c` 的哈希；请使用同一份生成引擎。

可用 `-DSNOW_ENGINE=<绝对路径>` 切换到另一个已生成并 split 的源目录。需要 `cfg.json` 和 `sources.cmake` 所列文件，Release 使用 `region_*.c`，Reference 使用 `hot_*.c` 和 `part_*.c`。调试构建不回用 PGO 数据，也不用于性能比较。交互录制时会同步写事件文件，音频表现不应作为实时性能依据。
