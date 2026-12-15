# devirus — AOT 优化工程交接文档

更新：2026-12-15。供新对话接续开发使用。本文是工程需求、现状、技术判断和实验记录，不是已经实现的功能清单。

## 1. 接续基准与恢复状态

- 公共仓库：https://github.com/hiirofox/devirus
- 用户指定最新原始工程：`devirus_ok(4).zip`。下一轮应以用户重新上传的这份工程为基准，不要擅自改用 GitHub HEAD 或之前的实验版。
- `devirus_ok(3).zip` 是较旧的工程，曾用于动态 P 内存追踪。
- `devirus_aot_block_optimized.zip` 是此前输出的实验工程，主要做了 Patch 缓存、块级校验和写入失效，未完成真正的基本块执行，用户反馈实际使用时感觉更卡。不建议继承这套运行时监控设计。
- 上一轮提出 EngineGenerator 全流程重构后会话无响应。本次检查 `/mnt/data`、`/tmp`、用户目录及常见工作目录，只发现上述三个旧 ZIP，没有找到未完成的重构代码、临时编译产物或新增脚本。因此没有可恢复的新工程包，本次只交付本文档。
- 本次直接读取了本地 `(4)` 压缩包内的源码、构建脚本及固件说明，未重新下载、生成或编译工程。历史实验数据来自此前对话的报告，原始日志和测试脚本未恢复，必须在后续实验中复核。

## 2. 用户目标（优先级最高）

项目将固定的 Virus TI Snow DSP 固件静态翻译为 C，再使用 Clang AOT 编译为宿主机器码。用户希望充分发挥 Clang O3、PGO、LTO、代码布局和跨 DSP 指令优化能力，最终性能目标是超过 Gearmulator 的 DSP JIT（AsmJit）实现。这个性能目标尚未达成或进行公平对比；不能仅凭采用 AOT 就断言更快。

用户明确要求：

1. `EngineGenerator` 负责完整的固件解包/分析、AOT 生成、正确性验证、动态代码分析、热点训练、split/区域划分、PGO、最终 engine 构建。不要新增一个与 EngineGenerator 平级的 EnginePipeline 作为主要入口。
2. `node EngineGenerator/generate.mjs` 之后接着执行热点分析和后续优化。提供 `depack_analyze.ps1` 与 `depack_analyze.sh`（具体位置可在 EngineGenerator 中，或根目录提供薄入口）；一条入口串起整个离线流程。保留单独运行各阶段以便增量开发、调试和复用缓存的能力。
3. 最终 `engine/` 自带 CMake，提供 Virus ABI 的可链接目标，可供外部 App 通过 CMake 使用，也可导出静态库（Windows `.lib` / Linux `.a`；必要时另设共享库选项）。这些方案集中在 engine CMake 中。生成产物应包括优化、split 后的源码与必要的构建/PGO 信息；可选择预构建最终库供直接使用。
4. `mintest` 及之后的其他 App 只调用 `VirusInit`、`VirusProcessBlock` 等 Virus ABI，链接已完成优化的裸跑 DSP。App 不做 split、不 train、不重新分析热点、不生成 Profile、不重新执行代码生成流程。
5. 保护性退出、可消除的边界、fallback、热点识别等全部在 mintest 前处理和验证。最终 Release 实时路径去掉不必要的校验、监控和诊断；不能用大量运行时 guard 换取所谓静态化。
6. 优化实际执行粒度从单 PC/指令转换为基本块或热点区域，而非仅将代码验证粒度改成块。向 Clang 暴露足够透明的 C 数据流，使它自己进行优化。
7. 优化后必须与未修改版本比较声音，优先要求 float32 逐位一致，并验证事件、状态、时序、参数等。性能必须实测；不要只报告静态分析或编译成功。
8. 编译和测试必须严格考虑时间、内存与并行度。用户特别提醒某些 Clang 编译会很久并卡爆机器。不要直接开 20 路并行 O3 / LTO，不要把失败/超时当成完成。

用户对“裸跑”的原意：

> 热点代码、可消除边界、保护性退出等应在 mintest 之前测试好。mintest 以及后续其他 App 都直接用无脑裸跑版 DSP，所有 fallback 都已在前置阶段测试兜底。裸跑就是尽力让 Clang O3 优化、PGO 以及各种热点优化，热点也要在裸跑前分析出来。

工程边界：裸跑移除的是为验证 AOT 假设而存在的检查、追踪和保护性 fallback；DSP 实际语义需要的 MIDI、MMIO、中断、硬件循环、指令计费、暂停/恢复及真正动态的控制流仍必须正确表达。不能简单删除所有 return、switch、边界判断。前置测试通过也不能自动证明未知输入永远不可达；应尽量明确闭世界输入范围、静态证明、验证覆盖及未证明假设。对于不能安全移除的路径，应离线解决或保持原有真实语义，不能默默改变输出。

## 3. 原始工程源码现状（已重新核对 `(4)` ZIP）

目录如下（省略部分文件）：

```text
EngineGenerator/
  generate.mjs
  firmware.mjs
  translator.mjs
  c_backend.mjs
  runtime/
    boot.c
    dsp_runtime.c
    esai.c
    params.c
    virus_abi.c / virus_abi.h
    snow_aot.h / snow_boot.h / snow_esai.h / virus_params.h
firmware/
  overlays.json
  overlay_entries.json
  pxybootrom/
  snow_bootrom_stream_be.bin
  snow_command_stream_be.bin
  snow_command_manifest.csv
  README.txt
engine/
  snow.c
  [runtime 的生成拷贝]
mintest/
  CMakeLists.txt
  split.mjs
  build-pgo.ps1
  test.c
  virus_presets.h
1HowToGenerateEngine.txt
2HowToBuildMinimalTest.txt
```

当前生成说明是 `node EngineGenerator/generate.mjs`；测试构建说明是运行 `mintest/build-pgo.ps1`。ZIP 中没有 `engine/CMakeLists.txt` 或 `depack_analyze.ps1/sh`。用户希望由新流程补齐这些文件。源码修改以 EngineGenerator 下的生成器和 Runtime 为源，不要只手工改 `engine/` 生成拷贝。原始 `engine/snow.c` 为 21,618,437 字节（约 21.6 MB）。

### 3.1 译码、CFG 与 Patch

- `generate.mjs:11–25` 加载 firmware，使用 `overlays.json` 覆盖静态分析时读取的 P 字，支持运行时从 X 搬运到 P 的已知代码。
- `generate.mjs` 还包含 interruptVectors、observedTargets、从 X 内存描述符恢复间接目标、特例等。需要保留原本的可达性信息，不要随意丢掉已知固件特例。
- `translator.mjs:865–885` 对 REP 有专门处理，形成 repBody 和后继；硬件循环、loopBoundaries 等会影响安全基本块边界。
- `translator.mjs:886–905` 已生成 `blocks`：entry、instructions（PC 列表）、successors。leader 包括 entry、中断处理入口、observedTargets 和非 next 指令的后继。现有块定义需要进一步审计，不应直接假设所有入口、所有 Patch 变体和恢复路径都覆盖。
- `generate.mjs:165–189` 生成 mutableJumps 及 18 个地址的 patchWords，并预先 decode 每个备选 opcode，收集后继到 observedTargets。注意：`analyze()` 之后才把 `i.patches` 附到指令；因此虽然部分变体后继已经作为 observedTargets 输入，最终块划分依然可能没有准确表达变体自身终止条件与所有边。应在最终 CFG/块划分时纳入完整变体语义（包括条件跳转、调用、fallthrough、长度、循环边界）。
- `generate.mjs:191–194` 给 `0x50AAB`、`0x50AE0` 设置各 6 个动态扩展字目标的 jumpTable。
- `generate.mjs:195–201` 调用 `emitC(main, 'SnowAotRun')`，复制 Runtime 至 `engine/` 并写入 `snow.c`。未导出供热点分析使用的完整 CFG 或计数 Profile。

### 3.2 当前执行粒度（必须明确）

当前是指令级生成、指令级计费、PC 分页级宿主函数调度；并没有真正实现基本块执行或完整 DSP 函数级编译。

`c_backend.mjs:1086–1107`：每个 PC 生成标签；设置 `state->pc`；检查 `instructions_left` 并递减；动态指令读取 `SnowProgramWord` 并按 opcode 选择变体；外部指令调用 `SnowVerifyInstruction`。同页直接 goto 可被 Clang 合并，不能把每个标签误解为一次宿主函数调用，但每条指令可暂停/可观测状态更新会限制跨指令消除。

`c_backend.mjs:1112` 起的调用逻辑使用 `SnowCallPush/Pop` 模拟 DSP 返回地址和栈；RTS、间接跳转等进入 dispatch。未经分析不可全部变成原生 CALL/RET。REP 另有循环执行和预算处理（约 1291 行）。mutable-jump 约 1332 行仍读取程序字。unsupported 出口约 1358 行返回 1。

`mintest/split.mjs` 实际按正则拆解 `pcNNN: {`，变量虽然叫 blocks，实质是 PC 标签。`shift = 9`，`page = pc >>> 9`，512 地址一页；同页保留直接 goto，跨页改写 PC 并返回 SNOW_CONTINUE，由 `SnowAotRun` 通过函数指针表重新分发。普通页按 `page % units` 分组，指定热页单独生成并复制 Runtime 函数为 always_inline。该机制可用于快速建立基准，但不能当成最终 CFG 区域优化。

### 3.3 当前 train/split/PGO 的问题

`mintest/CMakeLists.txt`：Windows/Clang 专用，Ninja 模式查找 VS SDK，`units=16`，手工 `hot_pages = 2 5 4 1 8 681 6 690 0 635 7 10 3 689`（14 个热页）。自定义命令执行 split；将 split 和 Runtime 源直接编入 `test`；Release 默认 `-O3 -ffast-math`。`SNOW_TRAIN` 模式启用 `-fprofile-generate`；`SNOW_PROFILE` 模式启用 `-flto=thin -fprofile-use=...`。现有手工热页列表不是自动热点分析结果。

`mintest/build-pgo.ps1`：构建训练版（并行 20），运行 `test.exe` 生成 `snow.profraw`，使用同工具链 `llvm-profdata.exe merge` 生成 `snow.profdata`，构建正式版（并行 10）。整个流程目前绑定 mintest。

`mintest/test.c:226–257`：训练嵌在 main 的 `#ifdef SNOW_TRAIN` 中，44.1 kHz，复音 1/2/4/8/16，每次 Note On/Off，音高从 48 起，Note On 渲染 128 个 BLOCK_FRAMES，Note Off 64 个。默认仅使用初始化音色，没有完整覆盖音色、参数及所有动态指令组合。其余是 Windows 实时播放与键盘等 UI。应抽出独立的跨平台 headless trainer，不应依赖音频设备来训练。

### 3.4 Runtime 与 ABI

`EngineGenerator/runtime/virus_abi.h` 定义 ABI version 1，隔离的 VirusInstance；`VirusConfig` 包含 sample_rate、max_block_frames、flags、firmware_path 等；API 有 VirusInit、VirusClose、VirusProcessBlock（float 左右声道）、VirusProcessMidi、VirusLoadParams、VirusSaveParams、VirusChangeParam、VirusSetOutputSource、VirusGetDiagnostics。现有接口应保持兼容。`firmware_path` 的实际加载与 header 所述 NULL 嵌入模式需核对，不要擅自改变原始固件启动方式。

`virus_abi.c:136–178` 附近的 `advance()` 根据 DSP 指令预算和 ESAI 时钟推进，`slice - instructions_left` 用于计费。真正的块级预算优化不能改变这个计费和中断/音频事件时间。

`dsp_runtime.c:168` 起的 `data_cell()` 将外部 0x020000–0x0FFFFF 地址的 P/X/Y 映射为共享内存。因此 X、Y 写入也可能改变 P 的取指内容。DMA、长字写入、并行 MOVE、Boot 等必须纳入离线分析。

### 3.5 固件输入

`firmware/README.txt`：HDI08 bootrom 流是 219 字节（73 个 24 位字），command stream 是 489120 字节（163040 个 24 位字）；均为 24 位大端格式。原始流和顺序权威，保留最后一条 command 原样。P/X/Y 的 `.le.bin` 是重建内存镜像，仅供分析，不应当作回放流。命令 ID 0/1/2 分别写 P/X/Y，3 写 Y 并拆为两个 12 位值，4 跳转（Snow entry P:0x000D0C）。新 `depack_analyze` 入口应复用已有 firmware loader，并兼容本 ZIP 已解包的 firmware 数据；如果没有原始固件容器或解包器源码，必须说明实际支持的输入，不能假装实现了任意固件格式解包。

## 4. 动态 P 内存与静态化策略

### 4.1 现状和历史观测

宿主机器码始终 AOT，未发现运行时生成新的宿主机器码。DSP P 内存则可变：Overlay 搬运、已知指令修补、动态跳转与扩展字修改。现有未知指令路径一般返回 unsupported，没有 JIT。

`(4)` 源码确认的 18 个 patchWords 地址：

```text
000478 000481 000488 000498 0004A3 0004A9 0004AA 0004F7
04F829 04F839 04F861 04F875 04FA28 04FA4D
0500AD 0500B1 0500B5 0500BA
```

另有 `0x293` mutableJumps，动态中断向量和前述两个动态扩展字跳转表。应以当前源码生成的 base opcode 和所有 variant 为准。

历史 `(3)` 追踪报告（尚未恢复原始日志）：Overlay `P:0x1253–0x1BFB`，2473 个连续程序字（7419 bytes），由 X 复制到 P；初始化加默认音色 Note On/Off，0.3s 发声 + 0.1s 后续渲染，发现初始化后七处变化共 4140 次（相同值重复写入未计）。

| P 地址 | 两种程序字（历史观测） | 变化次数 |
|---|---|---:|
| 00005A | 0D0265 / 0D0267 | 306 |
| 000478 | 000000 / 0D05B3 | 726 |
| 000498 | 000000 / 0FD5D1 | 726 |
| 0004A3 | 4DD0AA / 0C051A | 552 |
| 0004A9 | BAC300 / 18A300 | 552 |
| 0004AA | 000000 / 4E5E00 | 552 |
| 04F829 | 000000 / 0D05B3 | 726 |

0x478/0x4F829 可在 NOP 和 JSR 0x05B3 间切换；0x4A3 的一个变体为 JMP 0x051A，明显会改变 CFG；0x4A9/0x4AA 切换 MOVE 等操作。曾观察相同写入次数，但这不足以证明三者原子同步或只有两种联合模式。需要记录 writer PC、实际 store 顺序、执行入口、变体切换及 fetch 时的 opcode/extension。

历史初始化还报告 `000056 000293 000481 000488 0004CF 0004D8 0004EC 0004F7 000508 04F839 04F875` 等变化；外部代码掩码覆盖范围发现 0x54E76、0x5AF9C、0x55DDA、0x55E03、0x55E1E、0x55E3F、0x55E56、0x55E6D、0x55EB1 等，以及 writer PC 0x58302 写 X 的 49 个地址（0x58A8B–0x58A94、0x58AC4–0x58ACD、0x58AF2–0x58AFC、0x58B31–0x58B38、0x58B6E–0x58B77）。这些外部位置可能是数据或被复用区域，要结合真实取指验证，不能仅因为 CFG 标记为代码就将所有写入解释为动态指令。以前的追踪只覆盖部分掩码，不能用它当成完备白名单。

### 4.2 SnowVerifyInstruction 的职责和正确拆分

`dsp_runtime.c:234–238`：

```c
int SnowVerifyInstruction(SnowAotState *state, uint32_t address, uint32_t opcode, uint32_t extension) {
    if (!state->verify_program_words) return 1;
    return SnowProgramWord(state, address) == opcode &&
        (extension == UINT32_MAX || SnowProgramWord(state, address + 1) == extension);
}
```

AOT 生成时用的 opcode 和实际 P 内存是否相符；UINT32_MAX 表示无扩展字。原始生成器主要对 >=0x020000 的外部指令发出此调用。`VirusInit` 把 `verify_program_words` 设为 1。

危险点：**不能仅把 `verify_program_words` 设为 0 来去掉校验。** 它还影响真实内存操作。源码 `SnowCodeWriteProtected()` 返回 `address == UINT32_MAX || !state->verify_program_words`，配合生成的 write mask；`SnowDmaFillYToX()` 在 `!verify_program_words` 且目标跨外部地址时返回 0；`SnowDmaCopy()` 在 P 为目标且 `verify_program_words` 为真时返回 0。必须按实际调用者、返回值语义和已验证的参考行为解耦，不可根据函数名猜测。第一步可以只从 release backend 不发射校验调用，同时保持原有 Runtime 内存策略，然后单独审计可消除的 write guard。

### 4.3 为什么上一版没有达到目标

之前 `devirus_aot_block_optimized.zip` 实现块级校验缓存、写入通知、Patch 模式缓存，未将预算、PC 状态写回和普通指令生成转换成块级。历史报告只优化 11 个块、73 条校验条目，7 个复杂 Patch 地址保留保守路径；约 23,813 个 `SnowVerifyInstruction` 调用点降到 23,728 个（静态调用点计数，非动态执行次数），另加约 87 个块验证调用点。又在共享内存写入端增加位图检查（范围约 326,723 words、约 40 KB bitmap）及 old/new 比较，给大量普通数据写入增加开销。用户在实际 App 中感觉更卡。不要再把这套 Dirty Bitmap、全地址写入监听、块级保护验证移植到裸跑版本中。

### 4.4 推荐的最终静态化方式

- 固件和 Overlay 提前解码；证明代码在首次执行前已按预期加载。初始化和实际内存语义保留，非必要的取指一致性校验只出现在离线诊断版。
- 已知 Patch 的所有可达变体预编译，并构建变体 CFG；能在写入处静态识别 opcode 的，直接更新语义相关模式或选择目标，避免通用监控和逐条 opcode 重新解码。P 内存读/写必须保持实际 DSP 可观测行为。
- 如果 Patch 模式在块/区域内保持不变，入口选择静态版本，内部直接执行连续 C。证明联合模式合法后再合并相关 Patch；不要产生全局 2^N 版本。对很冷或组合爆炸的区域优先控制代码体积，只特化热点。
- 若块中可能修改后续将执行的代码、或发生影响 Patch 的中断/DMA/调用，须在生成器分析时切断该区域，或精确地在必要的语义边界重新选择版本。不要无条件将模式读取提前。
- Runtime 仍需表达真实的动态分支/跳转。可以比较直接读取程序字、局部模式索引、已知 writer 专门化等方案的成本；不要求为了“缓存”而引入每次共享内存写入追踪。不要把任何未证实的变体默默映射为默认值。
- 对未知变体、未映射 PC、非法假设等，诊断版记录并失败，完善分析/输入覆盖后再生成发布产物。发布版以明确的固定固件和受支持输入为契约，不依赖运行时保护性 fallback 保证正常路径。完整性诊断可用单独 build target 保留。

## 5. 真正的块级执行与 Clang 优化

### 5.1 目标与方法

将安全的连续 DSP 指令合并成一个 C 控制流区域，在块入口统一管理必要的预算、版本选择和状态同步。原先每个 PC 都是可恢复入口，不可直接移除所有 PC 标签；需要先设计暂停、恢复及事件语义。正常热路径不能依旧每条指令更新 PC、检查预算、返回 dispatch，否则只是换了名称。

示意（不是现有实现）：

```c
block100:
    if (state->instructions_left < 3) goto partial100;
    state->instructions_left -= 3;
    state->registers[0] += state->registers[1];
    state->sr = flags(state->registers[0]);
    state->registers[0] ^= state->registers[2];
    state->sr = flags(state->registers[0]);
    state->registers[0] &= 0xffffffu;
    state->sr = flags(state->registers[0]);
    goto block103;
```

以上仅说明块内连续执行：预算不足时所需的 partial 执行是 DSP 正常时序语义，不是未知 opcode 的保护性 fallback。用户希望能在离线阶段进一步消除这些边界。应先分析 `advance()` 的事件和预算来源，判断能否通过改变调度单位、块边界设计、短块、恢复入口等避免热路径反复检查；未经证明不能简单跨越预算或事件。可先实现正确的块快速路径和精确剩余预算路径，再用实测决定进一步消除方案。必须保持循环计数、interrupt、MMIO、硬件栈和指令数一致。

选择安全块时检查所有可能的入口（包括间接控制流、动态 variant、interrupt、REP/DO、resume）、正常及变体长度、块内可观察事件、helper 的返回值和对 state->pc / instructions_left 的依赖、代码写入与别名。普通块可批量计费，但存在提前退出的指令需要精确处理。不要仅以 `flow == next` 作为充分安全条件。对于大量短块，可以用 edge profile 合并区域，保留必要的侧出口；不要强行恢复所有 DSP 函数。确定安全的 JSR/RTS 子程序才考虑宿主原生 CALL/RET，DSP 硬件栈可被访问，且存在暂停恢复和中断。

### 5.2 让 LLVM 自己做优化，不在 JS 重复造轮子

LLVM 在 O3 下具有 DCE/ADCE、DSE、GVN/EarlyCSE、InstCombine、常量传播、SROA、Mem2Reg/SSA、SimplifyCFG、JumpThreading、LICM、循环展开、SLP/LoopVectorize、内联、寄存器分配、指令选择和调度等能力。是否生效取决于 C 表达的副作用、控制流与别名等条件，不保证每个 Pass 都适用于每条路径。优先改生成的 C，不立即做独立的通用 IR 或手写 DCE/CSE/SSA 优化器。

- 连续覆盖的 SR、ACC、寄存器写入若中间没有可观察的边界，LLVM 可自行消除，直接使用 `state->field` 也有机会被优化。每条指令返回、写 PC、预算检查、不透明 helper 会让中间状态可能被观察，阻止消除。先解决这些问题，再考虑显式寄存器缓存。
- 纯运算 helper 尽量用值传递和返回值，而非 `SnowXXX(State *s, dst, src)` 读写全状态；小 helper 暴露实现为 static inline，必要的多个结果可用小结构体（SROA 可优化）。EA 参数、寄存器索引、space/read/write 方向等已知常量保留给编译器，允许内联和特化。不要把所有巨大 helper 强制 always_inline，避免编译时间、指令缓存和代码膨胀。
- SR 按位语义可在编译区域内解包为局部变量 Z/N/V 等，边界再同步。粘滞标志及依赖旧 SR 的操作必须保留真实语义；SR 整体读写、调用、中断、暂停时保持同步。无需首先手写完整标志活跃性 pass。
- DSP 寄存器、ACC、寻址状态若不逃逸可保留在 C 局部变量中，Clang 自动 SSA 化与分配宿主寄存器。只有证明无别名才用 restrict；外部 P/X/Y 共享内存绝不能无条件加 restrict。采用明确定义的无符号运算、位宽截断、符号扩展和移位，避免 C signed overflow、越界移位等 UB 在 O3 中破坏精确 DSP 语义。
- 已知静态跳转直接 goto，而非把目标写入 state->pc 后走统一 switch dispatch。可把高频边的源和目标放入同一区域/宿主函数，减少跨区 dispatch 和状态写回。每个 PC 的公共 switch 入口会限制支配关系及跨指令数据流；热区应尽量入口受限，必要的恢复入口单独组织。
- 指令分区、DSP 特有控制流恢复、Patch 稳定性、程序存储器不变性、MMIO、预算和事件是前端职责。LLVM PGO 不能自行替代这些 DSP 语义分析。

验证实际优化可用 `clang -O3 -S -emit-llvm ...`、`clang -O3 -S ...`、`-fsave-optimization-record` 和针对具体 Pass 的 `-Rpass` 等，避免对所有巨大翻译单元输出无限量报告。观察优化后 IR 的 load/store/call/br/icmp、热点机器码、实际性能、text size、I-cache；ThinLTO 需要观察最终链接产物。此前简化 C 模型实验报告称：直接连续覆盖 A/SR 可只保留最后一次写回，插入未知 helper 或每指令可退出预算检查后会保留中间状态。其原始实验文件未恢复，此机制可在下一轮用小型示例快速复验。

## 6. EngineGenerator 离线流水线设计（用户已确认方向）

建议结构（命名可按现有工程风格调整）：

```text
EngineGenerator/
  generate.mjs
  firmware.mjs
  translator.mjs
  c_backend.mjs
  depack_analyze.ps1
  depack_analyze.sh
  analyze/             # CFG/动态变体/写入/热点分析
  train/               # 无音频设备的 ABI trainer、场景、profile 输出
  split/               # 按 CFG 与边热度划分区域、生成 TU
  validate/            # reference-vs-candidate、trace/音频回归
  runtime/             # 公共 ABI、DSP runtime
  cmake/               # 生成 engine CMake 或模板
  work/                # 临时输出、构建与 profile，可缓存，不属于 app
engine/
  CMakeLists.txt
  virus_abi.h
  ...                  # final Runtime、分区后的源码、manifest 等
  ...                  # 可选预构建库、配套 profile / package 导出
mintest/
  CMakeLists.txt       # add_subdirectory(../engine ...) 或链接其导出 target
  test.c              # 只保留 app 的调用和播放/UI
  virus_presets.h
```

关键流程：

1. 读取/解包 firmware，生成固件与工具链身份信息；`node EngineGenerator/generate.mjs` 完成初始分析与 AOT 生成，输出结构化 CFG、指令/变体、扩展字、间接目标、循环和入口元数据。可增加模式参数，但保持旧入口兼容。
2. 编译诊断/参考版和初始训练版。可先沿用原分页以降低迁移风险，但将 split/trainer 完整移出 mintest。诊断版开启取指校验、写入追踪、未覆盖路径诊断等，不污染最终代码。
3. Headless trainer 经 Virus ABI 进行多音色、复音、MIDI、参数等场景；收集 DSP block/edge/patch profile（稳定 ID 对应 PC/变体等），并收集动态代码可达性证据。统计块执行次数、边权重、各 variant 热度、循环、调用、writer 与 fetch。统计阶段必须验证声学和真实行为，不以 Profile 本身替代正确性验证。
4. 分析 Profile，根据热点覆盖、边权、代码体积、编译成本、有效的区域入口与出口划分区域。避免按 PC 固定地址切割；热区高频相连块优先同宿主函数/编译单元，冷区可按大小分组，必要时分离初始化冷代码。对热区选择性内联小 helper、Patch 多版本化；避免全面复制代码。输出可审计热点报告、区域清单、生成器参数。
5. 生成最终 Release 拓扑和 C 源。Debug 与 Release 的语义必须一致，但 Release 不发射取指校验、dirty bitmap、热点计数器、诊断追踪和非语义 fallback。对生成后的源码/IR/汇编进行检查，避免只在 flag 上关闭却留有 call/branch。
6. **在最终拓扑确定后重新进行 LLVM PGO 训练**。DSP Profile 与 LLVM Profile 是两种数据。早期的 profile 用来决定 split；改变生成 C、函数名、内联结构、CFG 后，早期的 LLVM instrumentation profile 可能因 hash/结构不匹配而失效。因此应用最终 split/region 布局生成 instrumented build，以同一源和对应优化/工具链训练，`llvm-profdata merge` 后对同一拓扑执行 `-O3 -fprofile-use=...` 与必要的 ThinLTO。检查 missing/out-of-date profile 诊断，不要静默忽略。若使用 PGO 引起新的拓扑重写，应重新训练。
7. 编译 final engine，进行离线 reference/candidate 测试与性能基准，成功才发布 `engine/` 产物。记录 firmware hash、源码/配置 hash、profile ID、compiler target/版本、编译 flags、验证范围和结果。异常应使流水线失败，不能发布半成品并声称已优化。建议暂存目录生成成功后再切换正式 engine。
8. `mintest` 及其他应用只消费 final engine CMake target 或库。可额外跑最终 App smoke test，但它不再是验证和训练流水线的承担者。

### 6.1 engine CMake 的约束

- 提供清晰稳定的目标（例如 `virus_abi`、`devirus::virus_abi`），C11、公开 include、源列表由生成的 manifest 或 CMake 文件管理，外部 app 不手工维护 split 文件名；可选 install/export/package config 支持库和头文件复用。不要改变原始 ABI 函数签名或多实例隔离语义。
- 区分已完成机器码的静态库与含 ThinLTO bitcode 的 archive。ThinLTO 有时在最终可执行程序链接时才完成；若要求外部 App 完全不执行优化/PGO 链接工作，需明确发布原生机器码库，或将 whole-engine LTO 在 engine 构建阶段封闭完成（例如最终共享库或合适的部分链接流程，具体依平台验证）。不能宣称任意 CMake consumer 链接 bitcode 静态库都等同于预先完成 LTO。允许同时提供可再链接 LTO 版本和原生预构建库，但必须明确各自契约。
- Windows Clang/Ninja 或 ClangCL 为原工程目标环境；离线 trainer 与 ABI benchmark 尽量支持 Linux 便于当前容器实验。Windows 音频设备/WinMM/User32/Avrt 依赖留给 mintest，不应拖入跨平台核心 DSP。现有固件依赖及加载路径要妥善分发。不要直接把旧 mintest CMake 全复制到最终 engine target。
- Release flag 要可配置，默认采用验证过的 O3/PGO 策略。`-ffast-math` 有浮点语义影响，音频一致性要在相同选项下测，并在变更 flags 时重新回归。`-march=native` 可用于本机基准，不宜不加说明用于通用发布。

## 7. 实验历史、结论边界与下一步性能验证

以下历史数字仅为对话中曾报告的结果，当前没有原始二进制、日志、测试 harness 可重复验证；它们是定位方向的线索，不能当作新版本性能证明。

- 早期报告 AOT 生成 28,207 条指令，123 个 PC 页。此前 block validation 实验用 Linux Clang `-O1 -ffast-math`，6 个预设、3 个音高，合计 595,350 立体声帧，逐位一致，max error 0。两次音频渲染计时原始 11.93–11.99 s，实验版 11.63–11.77 s，约 1–3% 时间改善；但用户在自己的运行环境反而感觉更卡。该实验未跑正式 Windows O3/ThinLTO/完整 PGO，因此不能说明发布性能。且 11 个块的校验优化没有实现真正 PC→Block 执行。
- 上一轮重构前曾报告 21 MB C 源即使拆成 8 个编译单元，串行 O3 编译超过 180 s；未恢复对应日志或产物。当前 ZIP 的 `snow.c` 大小已确认，但编译耗时需重测。没有完成新的 Pipeline、没有完成新的音频回归、没有新性能结果、没有对 Gearmulator 的实测结果。

### 7.1 测试矩阵和验收

先制作独立可复用的 headless harness（放 EngineGenerator/validate 或 train）：同样固件、同样 preset/参数、同样 MIDI 和时刻、随机状态/种子、采样率、buffer sizes、音频输入、输出 bank、复音和渲染长度，分别链接原始和候选库；输出原始 float32 或可靠 hash，逐样本 bitwise 比较，报告第一处差异、max abs error、失败场景与诊断。确认音频不是全零，Note On/Off 与 release 真实有效。区分初始化与稳定渲染耗时，避免把编译或文件 IO 算进实时性能。

建议至少覆盖：多个 preset（充分时全量）、不同音高/velocity、1/2/4/8/16 及其他支持的复音、重复 Note On/Off、参数变化、音色切换、不同块长（含极短块）、多采样率、持续渲染、重建实例、多个独立 instance、硬件循环、interrupt、DMA、overlay、所有已知动态变体和间接跳转。在诊断版本中收集缺失边、未知 opcode、写入/取指覆盖、停止原因、cycle/预算和边界差异。必要时对 DSP state/内存/ESAI 输出逐 checkpoint 比较。对没有观察到的 variant 不得直接删除，应结合静态证明或构造可触发的输入。全量测试如太慢，先小型 smoke/CI，再按场景扩大；明确实际覆盖情况。

功能验收需要实际生成并检查 final 代码：无 `SnowVerifyInstruction`/`SnowAotVerifyPatchBlock` 热路径调用、无 debug dirty bitmap 或全写入追踪、无训练计数器；不能仅统计调用点数或看宏。报告基本块长度分布、热区覆盖、动态执行中每条指令平均预算检查/PC 写回/跨区 dispatch 次数，证明真正改变执行粒度。确认 `mintest` 的 CMake、源文件与构建日志不再运行 split/train；外部最小 CMake consumer 仅通过 ABI 链接运行，预构建库可独立使用。

性能对比建议做可归因的 A/B 版本：原始同等级编译选项；仅取消验证但保持原始内存语义；块级执行；Patch 特化与热点分区；O3+PGO（及适用 LTO）。比较总渲染吞吐、实时因子（渲染音频秒数 / wall seconds）、CPU 时间、每帧耗时、复音增长曲线、重复运行中位数和范围、代码体积、峰值内存及编译耗时。固定编译器、CPU target、线程/亲和、机器环境和测试场景；预热，交替运行版本以减少系统噪声。不要拿 O1 baseline 对 O3 candidate 的差直接声称是 block 优化收益。

与 Gearmulator 比较需要其实际可用构建/版本、同一 CPU、同一 Snow 固件/模型、采样率、音色与 MIDI、同等输出行为及复音，尽量剥离 UI/音频设备/宿主开销。若不能构建或获取公平基准，就只报告本项目相对提升并明确 Gearmulator 未测。用户目标是超过 AsmJit，但 AOT 优势取决于数据流透明性、代码布局、真实动态语义、指令缓存与 JIT 的局部特化质量；不能保证单纯去掉取指/解释开销即可胜出。

### 7.2 编译资源约束

- 起步先查看工具链、可用 RAM/CPU/cgroup 限额，使用小型/低优化 build 快速验证生成器；之后逐级 O2/O3、PGO、LTO，不要一上来构建全工程多套 O3/ThinLTO。
- 默认保守并行 1–2（依机器实测可调），脚本接受 `--jobs`/`-Jobs` 或 `CMAKE_BUILD_PARALLEL_LEVEL` 等；独立限制 ThinLTO jobs/缓存；可按预估 TU 规模和实测 RSS 调整。不要沿用硬编码 `--parallel 20`。
- 大 C 文件不要整块交给一个 Clang O3。按 CFG 区域与大小控制函数和 TU，热点内联应有上限。复用已构建的参考版、编译缓存和 profile，哈希不变时跳过重复生成。先在小热区或缩短训练场景建立可运行闭环，再扩大。
- 每个子过程要有可配置超时、输出日志、失败退出码、清理子进程和可恢复的阶段产物。不得假设 shell/容器可一直留在下一轮；阶段完成后及时把改动和可重现脚本打包保存，不要将长时间编译当作唯一交付路径。超时或未完成时明确标注未验证，不编造结果。

## 8. 建议下一轮的实施顺序

优先取得可重现闭环，而非同时进行所有激进改造：

1. 解压用户提供的 `(4)` baseline，确认源文件和生成结果；建立 git diff 或两个独立目录，保存 baseline hash。首先写可跨平台/无声卡运行的 ABI reference harness，保留基准输出和计时。
2. 将现有 split、train 和 PGO 迁出 mintest 到 EngineGenerator，新增 engine CMake 及 depack_analyze 入口，先复用原有代码布局与语义以便单独验收架构迁移。把旧的训练 main 抽出而不是复制到 app；同时解决 Windows SDK/Clang 和 Linux 支持。生成可消费的 engine library，验证 mintest/最小 consumer 只依赖 ABI。
3. 诊断版和裸跑版分离。首先去掉 release 逐指令 SnowVerifyInstruction 的发射，保持原始 DMA/write guard 语义，跑差分；对各内存保护分支继续独立分析。用离线动态代码追踪审计 variant 和真实写入路径，确认未覆盖变体和地址、Overlay 加载条件，更新分析而不是新增实时监控。
4. 改 CFG 与块生成器，实现真正的安全基本块执行（含精确预算和恢复），再特化热点动态 Patch。以音频差分和动态粒度计数确认收益。先小范围可运行，再扩大热点覆盖；对变体相关性和自修改时序明确依据。
5. 使用 DSP block/edge profile 替换手工热页列表，区域划分和内联策略由 profile 及编译规模约束驱动。最终拓扑生成后单独 LLVM PGO train/merge/build，检查 profile 匹配；逐步开启 ThinLTO，测量独立收益与库分发语义。
6. 完成前置验证，生成可独立消费的裸跑 engine；更新文档/构建入口，打包源码和实际可重现的命令、验证数据、性能报告。若资源有限先交付已完成并可运行的阶段，列出真实未完成项，不把部分校验改造称为块级完成。

## 9. 后续沟通约定

用户熟悉编译器和工程实现，不需要科普或过度包装。按已明确要求直接修改和验证；不要重复提出平级 EnginePipeline、让 mintest 训练或添加保护性实时校验的设计。代码除明确要求外不写冗余注释，避免无关重构。报告必须分清源码事实、实际执行测试、未证实假设和设计建议。优先提供工程 ZIP（真实存在且核验过），附命令、改动、测试覆盖、性能和失败边界。新对话把这份 project.md 与原始 `(4)` ZIP 一起上传即可接续，不需要重新从公开仓库拉取不同版本。
