# 修改 DSP56300 AOT 前先读

本项目要让通用 DSP56300 AOT 正确、高效地执行 Virus TI Snow 固件。**改动前先保存可复现输入和旧版结果。遇到差异，先找第一处可观察状态变化，再判断哪一端有错。** 本文记录的是已验证过的故障和工程假设，不等同于真机规格。

## 先按症状定位

| 症状 | 先查什么 | 已有证据 |
|---|---|---|
| ABI 返回 `-9`，状态为 `UNMAPPED` | 对照故障 PC、指令字、CFG、有效地址和寄存器。区分取指失败与数据访问失败 | 以下两次崩溃的返回码相同，原因不同 |
| `$05971F`，preset 5579 | 间接跳转目标是否进入生成代码 | 原录制 `20261226-171806-630-30636`。加载音色后等 1323 帧，再发一个 Note On 即可复现旧错误。见 [最小用例](dynamic_debug/5579.events.txt) |
| `$04F595`，R2 为 `$F7FFFF` 等高地址 | 查看 `$04F58B–$04F591` 的输入、A 和 R2，再查 X/Y 映射 | 原录制 `20261226-172511-074-2296`。完整回放在第 12743577 帧复现。只加载最后一个音色无法复现 |
| 切换音色后卡住、MIDI 堆积 | 查看 `confirmed/sent`、`reply_left`、MIDI、命令队列和 RX | 曾因短状态包吞掉回复头导致主控一直等待。RX 为空不代表 DSP 已完成处理 |
| 仍返回音频，但 PC 长期为零 | 查实际 PC 轨迹、间接跳转指针及 ACK 进度 | 固定种子 bench 曾在第 705600 帧附近触发。AsmJit 也曾陷入零地址循环而未返回错误 |
| preset 1309 第 32187 帧右声道分歧 | 先确认参考器配置、运行的二进制和输入录制 | [固定录制](auto_verify/1309.events.txt) 的历史通过值为 `EXACT shift=0 compared=32518`。按本次 JIT 适配重跑，旧布局和新区发布库均在同一帧分歧，哈希均为 `7b2055e6f1ed209d/d19e66834476377d` |

## 改动边界

- **源码与产物分开。** 修改 [EngineGenerator](EngineGenerator/) 的生成器、运行时和切分器。根目录 `engine/` 是发布产物，手改会被下一次生成覆盖。发布后重新链接静态库的使用方，尤其是 bench 和 auto_verify。
- **固件知识集中放置。** Snow 的描述符、覆盖区和入口提示放在 [snow_profile.mjs](EngineGenerator/snow_profile.mjs)，合成器业务放在 ABI 和 [virus_host.h](EngineGenerator/runtime/virus_host.h)。避免在通用 DSP 指令实现中按故障 PC、音色或具体坏值分支。
- **调试与部署分开。** dynamic_debug 使用带检查的生成代码。state_diff 是独立调试目标。重型追踪、逐指令比较、全内存扫描留在调试端。Release 快速路径仍须保证合法指令、内存、外设和中断的可观察行为。

## 最容易复发的机制

### 1. 间接入口、自修改代码和外部别名

- `$000E89` 的 `JMP (R5)` 可跳到固件描述符指向的回调。旧版只识别少数首指令，漏掉 `$05971F`。后来发现把任意单条地址寄存器加载都当成入口会引入指令边界冲突。保留描述符结构及连续加载等约束，检查 CFG 冲突和新增入口。训练没命中不等于不可达。
- OPC/OPE 属于**每个实例的目标指令地址**。MOVEM、DMA 和共享外部 X/Y 写入都可能改变取指结果。程序字既可能是代码，也可能是数据或扩展字。不要屏蔽合法 P 写入、固定目标操作数，或只给某个 MOVEM 写入点维护状态。
- [SnowFetch](EngineGenerator/runtime/snow_aot.h) 会核对当前字与缓存解码。把读取移到循环外之前，证明期间没有写入、别名或可改变代码的中断，或者提供失效和重新派发路径。训练统计的是可变 PC 和出现过的 OPC，未知情况不能静默当作 NOP。

### 2. 高地址 X/Y 与 P、MMIO 的边界

- 当前实现中，`$020000–$0FFFFF` 为 P/X/Y 共享外部区，`$100000–$FFFF7F` 为 X/Y 共享的扩展数据区，`$FFFF80–$FFFFFF` 保留给外设。高地址数据区不能顺带扩大可执行 P 空间。修改时同时检查 [运行时寻址](EngineGenerator/runtime/dsp_runtime.c)、[ABI 分配](EngineGenerator/runtime/virus_abi.c) 和 [参考器内存绑定](auto_verify/ref.cpp)。
- `$04F595` 执行 `MOVE X:(R2)+,X0`。原现场从 `$05E444` 读到的 `95E3CF、9DE3E9` 在原始固件中就存在。经运算后，`$04F591` 的并行 MOVE 把移位前的 A 写给 R2。不要因数值异常就认定 DMA 写坏了数据，也不要钳制 R2 或让失败的读一律返回零。
- **仍有假设。** 扩展映射后历史回放通过，但尚未确认真机的物理地址译码和上游索引是否完全正确。该区每实例约 60 MiB。若改用稀疏分配，须验证读写保持、X/Y 别名、实例隔离及 MMIO 边界。

### 3. Host、HDI08 与音色切换

- 正常模式连续运行 DSP。不要在每次加载 Single 时恢复启动快照。保留默认 Single 前的 CC120 行为，`VIRUS_FLAG_RAW_SINGLE` 是不同的原始传输路径。记录复现时要注明模式。
- 同帧先处理 Single。只有连续、尚未发出的 Single 可以合并，不能跨参数编辑合并。保持 RX 背压和 MIDI 字节顺序，避免在回复完成前投递新 MIDI。不要用固定延时替代确认。
- `F50000` 状态包可能提前结束。此时 `F400F4` 回复头或 `F4F4F4` 确认优先。但进入 512 字节 Single 的 171 字载荷后，载荷内相同的字不能再解释为包头。见 [协议回归](EngineGenerator/verify/host_test.c)。

### 4. 指令语义、时钟和优化退出

- **DIV / REP DIV** 的 V 比较左移前后的符号位，发生在加减除数之前。C 取决于运算结果，L 保留历史溢出。单条与批量路径都要检查。见 [7000 组回归](EngineGenerator/verify/rep_div_test.c)。
- **LSR / LSL** 的 Z 判断结果位 47–24。x64 AsmJit 曾因批量清除掩码缺少 Z 而保留旧值。参考器的构建适配位于 [auto_verify/CMakeLists.txt](auto_verify/CMakeLists.txt)。升级上游时核对实际生成代码。指令语义以 [本地 DSP56300 手册](docs/DSP56300FM.pdf) 为准。
- ESAI 状态轮询只有在读取相应状态位并实际回跳自身时才能跳过空闲时间。曾只识别 `$52005` 而漏掉 `$52003`。保留时钟、定时器、DMA 截止点、Host 排空与中断边界。
- REP 可能一次更新结果、分段消耗时间。中断进入可能耗尽最后一个预算单位。优化基本块、DO 循环、寄存器驻留或延迟 CCR 时，分别验证预算不足、预检失败、部分执行、异常和中断退出。应恢复正确的 PC、剩余预算、寄存器、SR 和栈，避免重复执行或提交未来指令的写入。

## 比较结果怎么解释

- **auto_verify** 共用生成的总线和 ABI，AsmJit 参考器固定 `maxInstructionsPerBlock = 1`。放宽后 preset 1309 曾重新分歧。改音频块大小、关闭 JIT 优化器或单独推迟 DMA 均未消除这一问题。单指令模式也不能保证所有事件边界完全一致。
- **新布局的定向对照**用旧布局的未裁剪 PGO 库和新发布库分别链接同一个 `auto_verify`。两个已知分歧为 preset 1309 第 32187 帧和 preset 5599 第 9774 帧，两个版本在这两项的首个分歧和哈希均相同。保留差分失败和原有 PCM 判定。
- **bench** 的 AsmJit 使用独立外设适配，适合衡量应用吞吐。不要为追求胜出而把它也限制成单指令块。比较优化前后时固定输入、音频总帧数、预热和编译配置，交替重复测量。仅固定墙钟时长会让快慢版本跑到不同音色。RMS 相近不能证明 PCM 逐位相同。
- **state_diff** 报告首次观察到的差异。单步会改变调度，`--align-idle` 还会主动对齐等待，只能作为对照。先跑严格模式。曾在 `$053BD3` 附近观察到 DMA 完成及中断时刻不同，尚未证明它是所有 PCM 差异的根因。
- 上一次选择性加载寄存器的实验已撤销。生成 C 的平均初始化字段从 43 降到约 10，三轮固定负载 CPU 时间仍从 8.172s 变为 8.208s。再次投入前先采样宿主机器码热点。

## 动工和交付检查

在仓库根目录使用 PowerShell，按影响范围选择。先保留旧版 bench、录制、种子和哈希。**第 2 条命令会重新训练、验证并发布到根目录 engine。** 只调查问题时无需发布。

```powershell
powershell -ExecutionPolicy Bypass -File dynamic_debug/build.ps1 -Test
powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 all 16 10800
powershell -ExecutionPolicy Bypass -File auto_verify/build.ps1 -Published -StateDiff -Test
auto_verify/build-published/auto_verify.exe --replay auto_verify/1309.events.txt
auto_verify/build-published/state_diff.exe auto_verify/1309.events.txt
powershell -ExecutionPolicy Bypass -File bench/run.ps1 30
```

1. dynamic_debug 用 `--regression` 检查旧崩溃是否消失。普通 `--replay` 会对比录制的返回码，旧录制里的 `-9` 变成成功也会报告差异。确认 CTest 实际枚举到了目标录制。
2. 同版 AOT Reference 与 PGO 应逐位一致。上次为 1,102,500 帧。两者共用的语义错误仍可能同时通过，需要独立参考器和指令测试。
3. 上次本机 dynamic_debug 为 20/20，auto_verify 为 9/9。历史 51 份差分录制中 36 份 EXACT、15 份 DIVERGED、0 份 DSP_ERROR。**15 份差异尚未解决。** 按录制逐个比较，不要只比较总数。随机验证遇到 PCM 分歧会重置实例，不能替代长时间崩溃回放。
4. `dynamic_debug/err_report/` 和 `auto_verify/build-published/reports/` 下的本地历史报告可能未纳入 Git。新环境缺少录制时明确说明覆盖缺口。新增可稳定复现的问题，优先提交缩减后的用例并注册 CTest。
