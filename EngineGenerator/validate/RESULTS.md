# Snow AOT 本轮验证

Windows x64，Intel Core i7-13650HX。参考与候选均使用 Clang 22.1.4 Release，`-O3 -ffast-math`。候选增加 LLVM PGO。静态库为原生机器码。

## 工程产物

- `EngineGenerator/train` 提供无声卡 ABI trainer，`EngineGenerator/split` 提供独立分区阶段。DSP PC 计数用于选择热页，LLVM instrumentation 在最终布局上单独训练。
- 123 个页函数分布在 16 个普通翻译单元和 14 个热页翻译单元。14 个热页占训练记录的 89.14% 指令计数，REP 内部迭代未单独计入。
- 生成 3,864 条批量计费快路径，覆盖 17,191 个静态 PC，单条快路径执行 2 到 8 条 DSP 指令。预算不足走精确单步入口。已知变体、间接目标和硬件事件继续按原语义处理。
- 候选生成的代码没有逐指令取指校验调用、写掩码查询或 DSP 训练计数。固定 ABI 的内部和共享外部地址使用初始化时已分配完整的地址区间。DMA 仍使用原有运行时策略。
- `mintest` 已用 Ninja 编译并链接 `engine/native` 的预构建库。构建只编译应用源并链接，实时声卡界面未运行。

## 音频差分

默认音色和 3 个内置预设，44.1 kHz，1、2、4、8、16 复音，MIDI Note On/Off，以及 1、440、441 帧的 ABI 块长。共 1,675,800 个立体声帧逐位一致，1,559,615 帧非零。PCM SHA-256 为 `be5db16c42ac83fefe3a53614dbeb1209b1c6453f25ffecbba2a4ac1fa3bedf5`。

捕获文件为本机端序 float32，每次调用按左声道整块、右声道整块写出。未覆盖全部预设、采样率、动态 P 变体和多实例。当前布局仍使用 PC 页作为宿主函数边界，尚未根据动态边权合并跨页区域。

## 性能复测

默认音色，44.1 kHz，5 档复音，共 418,950 帧。交替执行 5 轮，计时剔除初始化与文件 I/O。

| 路线 | 中位数 | 范围 |
| --- | ---: | ---: |
| 原始 AOT，Clang O3 | 2.487 秒 | 2.418–2.501 秒 |
| 候选 AOT，Clang O3 + PGO | 1.626 秒 | 1.608–1.630 秒 |
| Gearmulator DSP56300 AsmJit | 0.866 秒 | 0.861–0.998 秒 |

候选较原始 AOT 用时减少 34.6%。Gearmulator 对照直接调用 DSP56300 的 AsmJit，使用同一固件和相同的复音、音高、音量与帧数序列，采用其独立的 HDI08 和 ESAI 模型。AOT 与 JIT 分别产生 303,036 和 302,651 个非零帧。此结果是两套 DSP 实现的吞吐量对照，等价输出的跨实现性能验收仍未完成。JIT 使用本机已有的 Release 库，源码目录 HEAD 为 `08d50cb565883e19f5e4325bc2f1da0ef6da5648`，本地 `dsp.h` 含已有改动。

## 历史复测命令

本节命令仅供历史参考。复现时须从当时的 Git 版本取出脚本和旧版 `snow_train --default-preset`。当前 `compare.mjs` 已改为仅对比两路 `snow_verify`。当前 Native PCM 基线见 [Verify.md](../../Verify.md)，Native/AsmJit 对比见 [StandardBench.md](../../StandardBench.md)。

从 VS x64 开发者命令行配置原生 JIT 对照程序。参数指向已构建的 DSP56300 Release 库和匹配头文件。

```powershell
cmake -S EngineGenerator/validate -B EngineGenerator/work/build-jit -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_TRY_COMPILE_CONFIGURATION=Release -DDSP56300_SOURCE="D:/Projects/codex_test/TirusWind/gearmulator/source/dsp56300/source" -DDSP56300_LIB_ROOT="D:/Projects/c++/devirus/build/ref/source"
cmake --build EngineGenerator/work/build-jit --parallel 1
node EngineGenerator/validate/compare.mjs firmware/snow_command_stream_be.bin EngineGenerator/work/build-reference/snow_train.exe EngineGenerator/work/build-pgo/snow_train.exe EngineGenerator/work/build-jit/snow_jit_bench.exe 5
```

运行日志位于 `EngineGenerator/validate/benchmark.txt`。生成器命令见根目录 `1HowToGenerateEngine.txt`。

## 本机 CPU 特化实验

另测了 split 的 `--blocks --locals`，将 PC 和指令预算保存在页函数的局部变量中，在退出和 REP 边界同步，并用 `-march=native` 在对应源码拓扑上重新训练 LLVM PGO。完整 1,675,800 帧仍逐位一致。另一次三轮交替实测中，通用候选、本机特化和 AsmJit 的中位数依次为 1.589、1.502 和 0.852 秒。ZIP 中的库采用通用候选。两项改动在这轮合测，收益未单独归因。

运行日志位于 `EngineGenerator/validate/benchmark-native.txt`。该轮日志的 reference 指通用 PGO 候选，candidate 指本机特化。
