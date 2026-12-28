# devirus_ok 工程上下文

这是一份交接快照。先读本页，再按症状查 [notice.md](notice.md)。文中“本次发布”指本机 2026-12-27 热页合并、开启 PC 裁剪后的版本。代码、训练文件、CMake 缓存和已链接的 exe 可能分属不同批次。换环境后先核对实际文件。

## 一分钟定位

- 目标是在普通宿主上把 DSP56300 固件提前编译为原生计算代码。Virus TI Snow 是主要应用和验证负载。通用 DSP 语义、固件入口知识、合成器 Host 协议分层放置。最终应用走 mintest 所用的 Virus ABI 和 native 静态库。轻量、少宿主依赖很重要，当前按模拟指令预算推进时间，没有用宿主线程定时抢占 DSP。
- 源码入口在 [EngineGenerator](EngineGenerator/)。根目录 engine 是发布包，EngineGenerator/work 和各工具 build 目录是不同的构建树。手改生成 C 不会回到生成器。发布替换 engine，静态链接的消费程序仍须重链接。
- 本次交接时 Git HEAD 为 705d7b3，工作树另有热页合并、生成流程和 PC 统计修改。尤其 [jump_layout.mjs](EngineGenerator/split/jump_layout.mjs) 当时未跟踪但已被导入。仅检出 HEAD 不等于这里的版本。不要覆盖现存修改或清空训练、录制和报告。
- 调试侧允许昂贵的指令检查、写入追踪和状态对比。部署侧保留架构可观察行为，避免引入训练文件读写、调试锁、逐条日志。追踪功能是否存在取决于具体构建目标。
- 证据分层：指令规则查 [DSP56300 手册](docs/DSP56300FM.pdf)，当前实现查源码与生成 C，实际成本查目标码与测量。固件样本、Train、AsmJit 和曾通过的 PCM 都有覆盖边界。一次观测不能证明某个寄存器恒定、某条边不可达或某个写入不可能发生。

## 从固件到可执行文件

| 层 | 入口与职责 |
|---|---|
| 固件与入口 | [firmware.mjs](EngineGenerator/firmware.mjs)、[snow_profile.mjs](EngineGenerator/snow_profile.mjs) 处理固件镜像、Snow 描述符、覆盖区和入口提示。按故障 PC、preset 或异常数据硬编码语义会掩盖上游问题。 |
| 指令与 CFG | [generate.mjs](EngineGenerator/generate.mjs) 串联生成。 [translator.mjs](EngineGenerator/translator.mjs) 中 analyze、formBlocks 处理指令、后继、入口和循环边界。生成目录的 cfg.json 可按十进制 pc 查指令、长度、flow、successors、patches 和 blocks。间接目标的已知集合有局限。 |
| 基础 C | [c_backend.mjs](EngineGenerator/c_backend.mjs) 发射 snow.c。标号、分支、模式检查、状态字段、注释标记也被下游当成匹配接口。原始 snow.c 不是最终编译形态。 |
| 切分与优化 | [split.mjs](EngineGenerator/split/split.mjs) 生成 dispatch.c、hot_*.c、part_*.c、sources.cmake、layout.json。多处依靠正则匹配 C 文本。改空格、标签或辅助函数名可能让优化静默失效，也可能改变调度边界。对照 reference 和 release 两边的实际输出。 |
| 运行时 | [runtime](EngineGenerator/runtime/) 下 snow_aot.h 定义实例状态，dsp_runtime.c 实现寻址、运算和栈等，boot.c 管预算、事件和中断，esai.c 管串口，virus_abi.c 管实例、启动、块渲染和 FIFO，virus_host.h、params.c 管协议。 |
| 发布 | [depack_analyze.mjs](EngineGenerator/depack_analyze.mjs) 编排追踪、生成、CMake、LLVM PGO、PCM 比较和安装。engine/native/lib/virus_abi.lib 是 Windows 消费端链接对象。engine/validation.json 记录源码、profile、编译器和 PCM 摘要。 |

### 几个名字容易混淆

- **PC** 是 DSP 字地址。文档中的 $ 前缀表示十六进制。生成标签 pc1164、训练文本和 CFG 的数值通常是十进制。一条指令可能占多个字，扩展字并非自然入口。
- **基本块** 来自 CFG。**Page** 是生成的 C 函数和 dispatch 范围。**Graph** 是页内另行规划的优化控制流区域。**编译单元** 是 hot 或 part 文件，一个文件可含多个页。以上四者互不等价。
- **Reference** 是本项目自己生成的带检查 AOT，和 Release 共享大量语义。**AsmJit** 是另一条 CPU 实现。bench 和 auto_verify 的 AsmJit 外设适配也不同。三类结果不能互相替代。

## 训练数据和发布开关

| 数据 | 实际含义 |
|---|---|
| EngineGenerator/work/pc-hits.txt、smc-profile.json | 离线 snow_train 的指令执行、边、动态取指观测。guest_profile.mjs 读取热度，smc_training.mjs 在发现新取指变体后重跑。另有 host_pages.json 宿主热点快照。详见 [SMC.md](EngineGenerator/SMC.md)。 |
| train_collect/pc_hit.txt | 带 SNOW_PC_HIT_TEST 的工具实际到达 dispatch 的目的 PC 集合。十进制、空格分隔。包含启动、中断和恢复入口。 |
| train_collect/jump_graph.txt | 每行形如 1164 -> 1170 : 257979535。只计有已知来源的 dispatch 边。已有直接 goto、顺序执行和新 SnowAotRun 的未知来源不在其中。计数跨线程、进程和运行累计，旧无计数行从零开始。旧布局和不同工具的数据可以混在一起。 |
| snow.profraw、snow.profdata | LLVM 对生成后宿主代码的 PGO 数据。与 DSP 热度文件不同，必须与实际生成源码匹配。 |

[pc_hit.mjs](EngineGenerator/pc_hit.mjs) 插桩， [pc_hit.c](EngineGenerator/pc_hit.c) 约每秒合并落盘。训练时的 dispatch 图不等于完整 DSP 控制流图。正常退出让最后一批数据写盘。切换统计批次前保存旧文件。

当前发布生成流程有 jump_graph.txt 时自动读取。基础索引仍是 pc 右移 9 位，每槽 512 个字。jump_layout.mjs 按双向累计频次合并原有槽，多个槽可以指向同一个函数。当前每组最多 3 槽、1152 个入口，低于总权重 1/500 的页对不参与合并。局部热点间接转移最多猜两个目标，运行时核对真实 PC，未命中保留正常分派。跨原槽的预算和 Host 边界仍保留。热页合并没有消灭所有跨函数跳转。

**SNOW_PC_HIT_OPTIM 默认关闭，本次发布显式开启。** 它与采集开关独立，已能和热页合并共存。[dispatch_hits.mjs](EngineGenerator/split/dispatch_hits.mjs) 对未记录的 switch case 加条件编译保护，静态引用需要的标签仍保留。合法的未观测动态入口仍可能返回 SNOW_AOT_UNMAPPED，没有通用回退。这是有覆盖风险的实验配置。首次 PGO 在 $0503D7 即十进制 328663 失败，后用同布局未裁剪副本补录训练 2 个、bench 4 个入口。通过现有测试不意味着所有音色均已覆盖。关闭裁剪有助于区分缺失分派和真正的 CFG 缺口。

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

- split.mjs 的 addBlockPaths 匹配连续可融合指令，热页长度上限 12，其他页 8，遇入口、分支、未知 helper 等会截断。另有 DO 循环批处理。regions.mjs 负责指令降级、区域寄存器和访存预检，widths.mjs 处理部分 MAC 位宽，ccr.mjs 延迟部分 NZUE 更新。
- graphs.mjs 的 planGraphs / emitGraph 有独立入口、预算、分组与退出，graph_ram.mjs 和 native_values.mjs 处理 RAM 与宿主值。布局文件中本次有 11 个 Graph。热点命中、快速路径命中和检查失败后的通用路径都可能抵达同一 DSP PC。
- 预算不足、模式不符、地址越界、可变操作码、部分执行、异常和中断退出时，PC、预算、寄存器、SR、栈及已提交内存写必须对应同一时刻。snow_exact_* 是精确重试入口。预检失败与执行后失败不能采用相同的回滚量。延迟标志位在被读取和离开区域时要有正确表示。
- 发布版用 Clang、O3、fast-math、march=native 和 LLVM PGO。生成 C 里的局部变量、状态写回、goto 和 helper 数量不能直接当宿主开销。曾把初始化字段从约 43 降为 10，固定负载 CPU 时间从 8.172s 变为 8.208s，该实验已撤销。目标码中的静态调用点数也不等于动态执行次数。

## 工具、构建与验证

在仓库根目录使用 PowerShell。需要 Node.js、CMake、Ninja、LLVM、Visual Studio x64 C++ 工具和 Windows SDK。直接在普通终端运行缓存中的 clang-cl 构建曾因缺少 SDK 环境找不到 math.h。优先使用仓库脚本。以下命令独立按需运行，完整发布会替换 engine。

~~~powershell
# 本次发布的开关组合。想使用未裁剪基线则把 1 改为 0。
$env:SNOW_PC_HIT_OPTIM = "1"
powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 all 16 10800
Remove-Item Env:SNOW_PC_HIT_OPTIM
powershell -ExecutionPolicy Bypass -File bench/run.ps1 10
~~~

all 包含离线训练、布局、reference、PGO、验证与发布。单独运行 pgo 消费已有 release 源码，publish 校验已有构建，单改环境变量不会重新切分旧源码。本次实际复用了先前生成和训练输入，重切 release 后执行 pgo 与 publish。环境或统计文件不同不保证重建出同一二进制。

~~~powershell
powershell -ExecutionPolicy Bypass -File dynamic_debug/build.ps1 -Test
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1
./auto_verify/build/auto_train.exe --seconds 10 --threads 4 --seed 123
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Published -StateDiff -Test
~~~

- **dynamic_debug** 默认单独生成 reference 加探针。录制、回放和历史回归在这个工具中。--replay 对照原返回码，--regression 用于检查旧崩溃消失。旧录制的 -9 变成功可能被前者报告为差异。确认 CTest 真正枚举到了本地录制。
- **auto_train** 纯 AOT，和 auto_verify 共用 workload.h。默认 16 线程一直运行，每 2 秒模拟音频换 preset，随机 MIDI，最多 32 个活动键，音长 0.4–12 秒。仅采集 dispatch 数据和报告执行错误，不校验 PCM。默认构建使用 auto_verify/build/gen，不能据此声称验证了发布库。运行采集工具会修改 train_collect。
- **auto_verify** 同一输入对照 AOT 与 AsmJit，比较起始偏移后的逐位 PCM。关注 EXACT、带偏移的 EXACT、DIVERGED 和 DSP_ERROR。state_diff 为独立调试目标，单步与 align-idle 都可能改变时序。-Published 指向 engine，但仅在 SNOW_PC_HIT_TEST=OFF 且包存在时直接导入静态库，检查 CMakeCache.txt 和链接命令。本机交接时 build-published 缓存中该开关为 ON。
- **已知阻塞**：新版调度后 auto_verify 曾单线程 seed 123 在首个 preset 卡死。auto_verify/bus.c 复用 boot.c，jit_step 自计指令，曾在 $000276 捕获 cpu_slice=0、instructions_left=1，导致无符号结算下溢。临时仅对 JIT 禁用续跑回调后短测恢复。未将临时改法写入正式源码，不能把旧差分结果当本版通过记录。不要长时间无人值守运行未确认的差分工具。
- **bench** 从已发布 ABI 静态库测应用吞吐，AsmJit 使用独立适配。重建后可用 node bench/bench.mjs 10。固定种子 0x71af2305，交替执行，按墙钟截止。不同轮可能覆盖不同音色和帧数。CPU 为 CPU 时间相对渲染音频时长的比例，越低越好。不要和训练、编译同时跑。RMS 或吞吐接近不能证明音频一致。

## 交接时的证据与未决项

本次 PGO 与同版 AOT reference 的 1,102,500 帧逐位一致。SHA-256 为 272545c5344613a3a45740b34289ef4fb3bf63b7fcb09a290260896e1e04ff29。仅说明这一负载下两种生成结果相符。更早调度版的哈希不同。

| 本机单轮 10 秒 bench | Native CPU | AsmJit CPU |
|---|---:|---:|
| 热页合并前 | 20.545% | 13.516% |
| 热页合并 | 20.259% | 13.739% |
| 合并并开启 PC 裁剪 | 20.726% | 13.370% |

126 个页函数合并为 108 个。按历史权重约 47.2% 的原跨页跳转变成函数内跳转。139 个位置生成了局部目标检查。5299 个命中 PC 保留，26880 个分派 case 被裁剪。三次单轮结果未显示稳定提速，不能据此断言某类操作一定是瓶颈。性能比较同时记录输入、版本、编译开关、CPU 秒、帧数和重复测量分布。

历史回归索引详见 notice.md。以下是容易误判的现场。

- 20261226-171806-630-30636，preset 5579，$05971F 曾漏掉间接回调入口。见 [最小录制](dynamic_debug/5579.events.txt)。
- 20261226-172511-074-2296，$04F595 高地址 X 访问。完整历史到第 12743577 帧，单载最后音色不足以复现。-9 是 ABI 层 DSP 错误，区分无映射取指、数据访问失败、未知动态指令和指令超限。
- [preset 1309](auto_verify/1309.events.txt) 第 32187 帧右声道曾分歧。旧版通过值见 notice.md。不要将所有分歧都归咎于 AOT、AsmJit、固件或固定音频偏移。按同一录制追踪第一处状态差异，再区分语义、外设时刻及后续放大。
- 旧阶段 51 份差分录制仍有 15 份 DIVERGED。后续调度与布局有变化，未声称重新跑完。报告、完整录制、构建日志及训练数据可能只在本机。缺少输入或未实际运行的检查必须明确说明。
