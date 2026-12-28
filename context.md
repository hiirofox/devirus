# devirus_ok 工程上下文

这是一份交接快照。先读本页，再按症状查 [notice.md](notice.md)。本次发布使用加权 CFG 区域和未裁剪分派。`engine/validation.json` 记录发布库实际使用的优化标志、PC 裁剪开关和 PCM 哈希。代码、训练文件、CMake 缓存和已链接的 exe 可能分属不同批次。换环境后先核对实际文件。

## 一分钟定位

- 目标是在普通宿主上把 DSP56300 固件提前编译为原生计算代码。Virus TI Snow 是主要应用和验证负载。通用 DSP 语义、固件入口知识、合成器 Host 协议分层放置。最终应用走 mintest 所用的 Virus ABI 和 native 静态库。轻量、少宿主依赖很重要，当前按模拟指令预算推进时间，没有用宿主线程定时抢占 DSP。
- 源码入口在 [EngineGenerator](EngineGenerator/)。根目录 engine 是发布包，EngineGenerator/work 和各工具 build 目录是不同的构建树。手改生成 C 不会回到生成器。发布替换 engine，静态链接的消费程序仍须重链接。
- 本次原始发布库、运行器、DSP profile 和固定负载 PCM 留存在 `EngineGenerator/work/region-baseline/`。保留原有训练、录制和报告，替换引擎前核对独立静态链接的消费端。
- 调试侧允许昂贵的指令检查、写入追踪和状态对比。部署侧保留架构可观察行为，避免引入训练文件读写、调试锁、逐条日志。追踪功能是否存在取决于具体构建目标。
- 证据分层：指令规则查 [DSP56300 手册](docs/DSP56300FM.pdf)，当前实现查源码与生成 C，实际成本查目标码与测量。固件样本、Train、AsmJit 和曾通过的 PCM 都有覆盖边界。一次观测不能证明某个寄存器恒定、某条边不可达或某个写入不可能发生。

## 从固件到可执行文件

| 层 | 入口与职责 |
|---|---|
| 固件与入口 | [firmware.mjs](EngineGenerator/firmware.mjs)、[snow_profile.mjs](EngineGenerator/snow_profile.mjs) 处理固件镜像、Snow 描述符、覆盖区和入口提示。按故障 PC、preset 或异常数据硬编码语义会掩盖上游问题。 |
| 指令与 CFG | [generate.mjs](EngineGenerator/generate.mjs) 串联生成。 [translator.mjs](EngineGenerator/translator.mjs) 中 analyze、formBlocks 处理指令、后继、入口和循环边界。生成目录的 cfg.json 可按十进制 pc 查指令、长度、flow、successors、patches 和 blocks。间接目标的已知集合有局限。 |
| 基础 C | [c_backend.mjs](EngineGenerator/c_backend.mjs) 发射 snow.c。标号、分支、模式检查、状态字段、注释标记也被下游当成匹配接口。原始 snow.c 不是最终编译形态。 |
| 切分与优化 | [control_layout.mjs](EngineGenerator/split/control_layout.mjs) 从 CFG 和 Train 规划 20 个 Release 区域。[dsp_effects.mjs](EngineGenerator/split/dsp_effects.mjs) 提供局部 NZUE 保留关系与常量地址事实。[split.mjs](EngineGenerator/split/split.mjs) 为 Release 生成 `region_0.c` 到 `region_19.c`、`dispatch.c`、`sources.cmake` 和 `layout.json`。Reference 使用 `hot_*.c` 和 `part_*.c` 分页。 |
| 运行时 | [runtime](EngineGenerator/runtime/) 下 snow_aot.h 定义实例状态，dsp_runtime.c 实现寻址、运算和栈等，boot.c 管预算、事件和中断，esai.c 管串口，virus_abi.c 管实例、启动、块渲染和 FIFO，virus_host.h、params.c 管协议。 |
| 发布 | [depack_analyze.mjs](EngineGenerator/depack_analyze.mjs) 编排追踪、生成、CMake、LLVM PGO、PCM 比较和安装。engine/native/lib/virus_abi.lib 是 Windows 消费端链接对象。engine/validation.json 记录源码、profile、编译器和 PCM 摘要。 |

### 几个名字容易混淆

- **PC** 是 DSP 字地址。文档中的 $ 前缀表示十六进制。生成标签 pc1164、训练文本和 CFG 的数值通常是十进制。一条指令可能占多个字，扩展字并非自然入口。
- **基本块** 来自 CFG。**原地址槽** 是 PC 右移 9 位所得的索引，继续定义历史时间边界。**Release 区域** 是按边权和编译重量聚集的 C 函数，可以包含多个原地址槽的指令。**Graph** 是区域内的寄存器驻留和预检路径。**编译单元** 是 hot 或 part 文件，可包含多个函数。
- **Reference** 是本项目自己生成的带检查 AOT，和 Release 共享大量语义。**AsmJit** 是另一条 CPU 实现。bench 和 auto_verify 的 AsmJit 外设适配也不同。三类结果不能互相替代。

## 训练数据和发布开关

| 数据 | 实际含义 |
|---|---|
| EngineGenerator/work/pc-hits.txt、smc-profile.json | 离线 `snow_train` 记录指令执行、实际直接边、间接转移、返回、事件处理后的续跑、入口和动态取指。Profile 2 中 `edge` 为完成的生成直接边，`transfer` 的类型 0 为动态目标，1 为同步事件恢复，2 为 RTI，3 为嵌套 IRQ 入口，4 为顶层运行入口。REP 记录汇总后的后继，逐次重复体仍折叠。顶层入口目前合并了 Host 恢复和外层调度进入。详见 [SMC.md](EngineGenerator/SMC.md)。 |
| train_collect/pc_hit.txt | 带 SNOW_PC_HIT_TEST 的工具实际到达 dispatch 的目的 PC 集合。十进制、空格分隔。包含启动、中断和恢复入口。 |
| train_collect/jump_graph.txt | 每行形如 1164 -> 1170 : 257979535。只计有已知来源的 dispatch 边。已有直接 goto、顺序执行和新 SnowAotRun 的未知来源不在其中。计数跨线程、进程和运行累计，旧无计数行从零开始。旧布局和不同工具的数据可以混在一起。 |
| snow.profraw、snow.profdata | LLVM 对生成后宿主代码的 PGO 数据。与 DSP 热度文件不同，必须与实际生成源码匹配。 |

[pc_hit.mjs](EngineGenerator/pc_hit.mjs) 插桩， [pc_hit.c](EngineGenerator/pc_hit.c) 约每秒合并落盘。训练时的 dispatch 图不等于完整 DSP 控制流图。正常退出让最后一批数据写盘。切换统计批次前保存旧文件。

Release 可把同一原地址槽分到多个区域，也可以把不连续的 PC 放进一个区域。划分从尚未分配的最高权重边开始，按候选 PC 与已入区 PC 的双向累计连接强度逐区扩张。顺序续跑和 DO 相关边获得额外权重。保留单区编译重量上限和 20 个区域，允许各区热度及重量不同。最后只调整未被本区热边固定的边界 PC。每个区域单独编译，按区域内各 PC 的热度选择驻留、循环和间接目标快路径。同区直接边跳到标签，常见间接边先核对最多两个预测目标，其他间接边走通用分派。跨原地址槽保留预算与 Host 交接，同槽跨区使用直接续跑入口。单归属地址槽使用直接索引，混合槽再按槽内偏移查归属。新版 profile 优先用于划分，旧 `jump_graph.txt` 只作为老格式的布局提示。

**`SNOW_PC_HIT_OPTIM` 默认关闭，本次发布保持关闭。** 该实验允许按覆盖情况裁剪 `switch` 入口。开启时，固定 PCM 负载和 bench 均可通过，历史回放仍曾在 `$05DF2F` 和 `$05EFAD` 等已生成 PC 返回 `SNOW_AOT_UNMAPPED`。正常发布保留所有已生成入口。OPC 变体覆盖由另一套 SMC 机制决定。

## 运行时不可忽略的语义

### 寻址、存储与动态代码

DSP 一个 24 位字通常由一个 uint32_t 承载。Rn 为当前地址，Nn 为偏移，Mn 影响更新方式。有效地址与更新后的 Rn 可能不同，尤其是前后更新、模寻址和并行传送。不能按普通宿主指针自增一概处理。

| DSP 字地址 | 当前 ABI 的宿主映射 |
|---|---|
| $000000–$01FFFF | X、Y、P 三块独立数组。X/Y 用 memory[0/1].words，P 用 p_memory.words。 |
| $020000–$0FFFFF | X/Y/P 同一块 memory[2].words，索引为地址减 $020000。一步 X 写可能改变下一次 P 取指。 |
| $100000–$FFFF7F | X/Y 共享 extra_x_memory，基址 $100000。每实例约 60 MiB 地址空间。此为通过历史回放的工程模型，真机物理译码仍有不确定性。不能扩大 P 可执行区。 |
| $FFFF80–$FFFFFF | X/Y 外设窗口，有读写副作用。SnowMemoryAbs 还识别带空间标记的高地址形式。 |

通用路径为 SnowMemoryEa → SnowEaAddress → SnowMemoryAbs → data_cell / find_data_cell，或外设回调。这里是逻辑层次，实际不一定有这么多函数调用。固定 ABI 的低地址由内联范围判断选择数组基址再索引，无逐级页表。SnowMemoryEaLinear 有地址、模式和 modifier 条件，失败走 snow_memory_ea_slow。Graph 和批处理另有 RAM 预检。多个空间名可以指向同一物理单元，不能因 state 参数有 restrict 就认定 X/Y/P 互不别名。

- OPC/OPE 缓存在每个实例的**目标 PC**，并非按写入者保存。MOVEM、DMA、外部 X/Y 别名都能修改 P 字。P 字还可能是普通数据或扩展字。SnowFetch 对动态点读取当前字，核对缓存并按需解码。未知 OPC 可能报 CODE_CHANGED，不能静默跳过。静态 AOT 不保证执行任意未发现的新代码。
- 并行 MOVE 可能读取 ALU 更新前的值。保持 24/56 位截断、符号扩展、累加器饱和与舍入顺序。DIV 的 V 比较左移前后符号，C 取决于运算结果，L 有历史性。LSR/LSL 的 Z 看结果位 47–24。上游 x64 AsmJit 曾保留旧 Z，项目有构建适配。详见 notice.md。

### 时间、退出和中断

1. VirusProcessBlock 经 advance、SnowBootRun、SnowAotRun 到 snow_page_*。同页静态边通常直接 goto。间接跳转、返回、跨页、动态目标和 ISR 入口可能进入 dispatch。dispatch 标签与 checkpoint 是不同机制。
2. 普通顺序路径仍可能逐条扣 instructions_left，但大量位置省去了逐条检查。控制流边界、可能访问外设的有效地址、可变取指和 REP 等保留检查。仅允许同一原始槽内严格递增的顺序路径延迟结算。历史生成中 32179 个 PC 里 21057 个免单条检查，属于静态计数。
3. instructions_left 是无符号存储，短时欠账按有符号判断。SnowRefillCpu 把欠账转入 rep_cycles_left，再由调度器付清。不能把回绕值当海量正预算，也不能把它直接交给 settle_cpu。批量执行、DO 和 Graph 另有预检。REP 可先产生结果再分段消耗周期，欠账期间不重复执行指令。
4. service_cpu 通常在原 C 调用链内结算、推进外设、续预算。中断可嵌套执行 SnowAotRun。RTI 恢复的 PC/SP/SC 一致才可原地续跑。深度保护为 4，返回状态改变或 ISR 中途退出会退回外层。ESAI 轮询只有实际读取对应状态并回跳自身才允许跳过等待，必须保留 DMA、Timer、Host 和 IRQ 时序。
5. 音频够用时置 host_exit_pending，在非嵌套 dispatch 软退出。固定环形缓冲容量 16384 帧，正常预留 32 帧或 64 个额外 slot。一帧包含左右各一个采样。达到上限、启动阶段或 PLL 变化等可让服务点拒绝续预算，之后由保存 PC 恢复。不存在异步冻结宿主指令的机制。指令超限保护是错误路径。
6. 切换 Single 时保持实例连续运行。默认 CC120 与 RAW_SINGLE 路径有区别。保留 HDI08 背压、确认、参数编辑与 MIDI 顺序。F50000 短状态包、F400F4 回复头、F4F4F4 确认和 171 字 Single 载荷有不同解析上下文。不能用每次恢复启动快照、固定延时或 RX 空判断替代协议。

### 已有优化的范围

- split.mjs 的直线批和 DO 批以 16 KiB 的生成文本估算限制代码复制，遇入口、分支或未知 helper 会截断。Graph 按整个 region 规划，可跨原 512 字槽，跨越时检查预算和 Host 让出。Graph 的选择综合估算转移、固定状态写回和访存检查的收益。regions.mjs 负责指令降级、区域寄存器和访存预检，widths.mjs 处理部分 MAC 位宽，ccr.mjs 延迟部分 NZUE 更新。
- graphs.mjs 的 planGraphs / emitGraph 有独立入口、预算、分组与退出，graph_ram.mjs 和 native_values.mjs 处理 RAM 与宿主值。布局文件中本次有 11 个 Graph。热点命中、快速路径命中和检查失败后的通用路径都可能抵达同一 DSP PC。
- 预算不足、模式不符、地址越界、可变操作码、部分执行、异常和中断退出时，PC、预算、寄存器、SR、栈及已提交内存写必须对应同一时刻。snow_exact_* 是精确重试入口。预检失败与执行后失败不能采用相同的回滚量。延迟标志位在被读取和离开区域时要有正确表示。
- 发布版用 Clang、O3、fast-math、march=native 和 LLVM PGO。生成 C 里的局部变量、状态写回、goto 和 helper 数量不能直接当宿主开销。曾把初始化字段从约 43 降为 10，固定负载 CPU 时间从 8.172s 变为 8.208s，该实验已撤销。目标码中的静态调用点数也不等于动态执行次数。

## 工具、构建与验证

在仓库根目录使用 PowerShell。需要 Node.js、CMake、Ninja、LLVM、Visual Studio x64 C++ 工具和 Windows SDK。直接在普通终端运行缓存中的 clang-cl 构建曾因缺少 SDK 环境找不到 math.h。优先使用仓库脚本。以下命令独立按需运行，完整发布会替换 engine。

~~~powershell
# 发布保留所有分派 case。可指定旧版 PCM 文件做发布门槛。
Remove-Item Env:SNOW_PC_HIT_OPTIM -ErrorAction SilentlyContinue
$env:SNOW_PCM_BASELINE = (Resolve-Path EngineGenerator/work/region-baseline/published.f32).Path
powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 all 20 10800
Remove-Item Env:SNOW_PCM_BASELINE
powershell -ExecutionPolicy Bypass -File bench/run.ps1 10
node bench/bench.mjs --audio-seconds 40
~~~

`all` 包含离线训练、布局、reference、PGO、验证与发布。`SNOW_SMC_SEED` 可用同一固件的已有观测启动 SMC 重训。单独运行 `pgo` 消费已有 release 源码，`publish` 校验已有构建。切换裁剪后重新生成 LLVM profile 并重新构建优化库。

~~~powershell
powershell -ExecutionPolicy Bypass -File dynamic_debug/build.ps1 -Test
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1
./auto_verify/build/auto_train.exe --seconds 10 --threads 4 --seed 123
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Published -StateDiff -Test
~~~

- **dynamic_debug** 默认单独生成 reference 加探针。录制、回放和历史回归在这个工具中。--replay 对照原返回码，--regression 用于检查旧崩溃消失。旧录制的 -9 变成功可能被前者报告为差异。确认 CTest 真正枚举到了本地录制。
- **auto_train** 纯 AOT，和 auto_verify 共用 workload.h。默认 16 线程一直运行，每 2 秒模拟音频换 preset，随机 MIDI，最多 32 个活动键，音长 0.4–12 秒。仅采集 dispatch 数据和报告执行错误，不校验 PCM。默认构建使用 auto_verify/build/gen，不能据此声称验证了发布库。运行采集工具会修改 train_collect。
- **auto_verify** 同一输入对照 AOT 与 AsmJit，比较起始偏移后的逐位 PCM。关注 EXACT、带偏移的 EXACT、DIVERGED 和 DSP_ERROR。`state_diff` 的单步与 `--align-idle` 都可能改变时序。`-Published` 强制关闭探针并链接 `engine/native` 的发布库。
- **AsmJit 测试适配**：`auto_verify/bus.c` 现用独立的 `ref_run_slice`，由 `jit_step` 在返回时结算它自己的预算。此前在 `$000276` 曾捕获 Native MMIO 回调先把 `cpu_slice` 清零，随后 JIT 仍报告 `instructions_left=1`，导致无符号结算下溢。修正适配后 7/9 通过，旧布局和新区发布库均在 preset 1309 的第 32187 帧右声道和 preset 5599 的第 9774 帧右声道记录了相同分歧及相同 PCM 哈希。
- **bench** 从已发布 ABI 静态库测应用吞吐，AsmJit 使用独立适配。固定种子 `0x71af2305` 并交替执行。跨版本对比用 `--audio-seconds 40` 固定帧数，墙钟模式的音色覆盖随吞吐变化。CPU 为进程 CPU 时间相对渲染音频时长的比例。空闲时测量，PCM 由 `snow_verify` 单独逐位对比。

## 交接时的证据与未决项

本次 PGO、同版 AOT Reference 和上一发布库的 1,102,500 帧逐位一致。SHA-256 为 `272545c5344613a3a45740b34289ef4fb3bf63b7fcb09a290260896e1e04ff29`。更早调度版的哈希不同。

本次布局、性能数据和回归矩阵见 [加权区域发布记录](docs/aot-regions.md)。

| 本机单轮 10 秒 bench | Native CPU | AsmJit CPU |
|---|---:|---:|
| 热页合并前 | 20.545% | 13.516% |
| 热页合并 | 20.259% | 13.739% |
| 合并并开启 PC 裁剪 | 20.726% | 13.370% |

历史热页合并把 126 个页函数合并为 108 个，约 47.2% 的原跨页跳转按旧 dispatch 计数转为函数内跳转。新布局的边权来自全程插桩候选边，与旧 dispatch 日志有不同的采样范围。性能比较同时记录输入、版本、编译开关、CPU 秒、帧数和重复测量分布。

历史回归索引详见 notice.md。以下是容易误判的现场。

- 20261226-171806-630-30636，preset 5579，$05971F 曾漏掉间接回调入口。见 [最小录制](dynamic_debug/5579.events.txt)。
- 20261226-172511-074-2296，$04F595 高地址 X 访问。完整历史到第 12743577 帧，单载最后音色不足以复现。-9 是 ABI 层 DSP 错误，区分无映射取指、数据访问失败、未知动态指令和指令超限。
- [preset 1309](auto_verify/1309.events.txt) 第 32187 帧右声道曾分歧。旧版通过值见 notice.md。不要将所有分歧都归咎于 AOT、AsmJit、固件或固定音频偏移。按同一录制追踪第一处状态差异，再区分语义、外设时刻及后续放大。
- 旧阶段 51 份差分录制仍有 15 份 DIVERGED。后续调度与布局有变化，未声称重新跑完。报告、完整录制、构建日志及训练数据可能只在本机。缺少输入或未实际运行的检查必须明确说明。
