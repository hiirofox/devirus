# sd88me DSP56300 AOT · Virus TI Snow

本目录从本机已有的 Snow HDI08 命令流生成 Windows x64 静态库。生成器从
`sd88me/dsp56300` 的 `arm32` 固定版本
`7725f4f8210fcdfed3e4966e1442c57567cf179a` 提取源码，以解释器采集实际启动、
载入预设和演奏路径，再运行 `tools/gearmulator_study/recomp_gen_gm.py`。
本地薄宿主接管 HDI08 MIDI、Snow 参数、ESAI 输出和静态库封装。

上游 `dsp56300` 是默认分支，`arm32` 才包含静态重编译器和 Gearmulator 对照工具。
`recomp-fixes` 提供 MSVC 模板实参修补。上游的 Force 研究使用 ARMv7，
Virus 部分涉及 Virus A/B/C，文档中没有 TI ROM 的基准。见
[arm32 的实验记录](https://github.com/sd88me/dsp56300/blob/7725f4f8210fcdfed3e4966e1442c57567cf179a/docs/ARM32_JIT.md)。

## 生成、测试与运行

从仓库根目录打开 Visual Studio x64 Developer PowerShell。需要 Python 3.12+、
CMake、Ninja 和 C++17 工具链。以下命令使用 ClangCL。

```powershell
python sd88me_route/generate.py --llvm 'D:/Program Files/LLVM/bin' --jit
./sd88me_route/build/aot/mintest.exe
```

如 `sd88me_route/dsp56300` 尚未准备，先在同一位置初始化源码。完整的
`--jit` 比较还需要该 checkout 的 AsmJit 子模块。

```powershell
git clone https://github.com/sd88me/dsp56300.git sd88me_route/dsp56300
git -C sd88me_route/dsp56300 submodule update --init source/asmjit
```

默认输入是 `../firmware/snow_command_stream_be.bin`。可用 `--firmware` 指定
等格式输入。生成器重建 P/X/Y 初始内容，再从命令流终止记录给出的 DSP 入口运行；
BootROM 握手由这个加载步骤代替。P/X/Y 在 `0x20000` 以上共用外部存储。
ABI 使用 X ESAI TX0 的左右时隙，ADC 输入为零。未覆盖或失效的代码仍由同一 DSP
解释器执行。整套运行在调用方线程内。

| 产物 | 位置 |
|---|---|
| 执行轨迹和 opcode handler 索引 | `build/generated/discovery.txt`、`symbols.txt` |
| 动态指令站点、实测字对及执行次数 | `build/generated/dynamic_sites.json` |
| 固件和静态重编译 C++ | `build/generated/firmware.inl`、`dsp56k_recomp.inl` |
| C ABI 和 Release 静态库 | `native/include/virus_abi.h`、`native/lib/virus_sd88me.lib` |
| 键盘和预设试音 | `build/aot/mintest.exe` |
| 校验与 CPU 对照 | `build/native.json`、`build/benchmark.json` |

消费者可将 `sd88me_route/native` 加入 `CMAKE_PREFIX_PATH`，然后调用
`find_package(sd88me_snow CONFIG REQUIRED)`，链接 `sd88me_snow::virus_sd88me`。
从 C 或 C++ 调用 `VirusInit`、`VirusLoadParams`、`VirusProcessMidi` 和
`VirusProcessBlock`，结束时调用 `VirusClose`。配置使用内嵌的固件，
`firmware_path` 传 `NULL`。静态库使用 Windows C/C++ 工具链运行库。
音频设备和键盘依赖在 mintest 可执行文件里。

也可以单独用已安装的库重新链接 mintest。

```powershell
$clang = 'D:/Program Files/LLVM/bin/clang-cl.exe'
cmake -S sd88me_route/mintest -B sd88me_route/build/mintest-installed-clang -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_COMPILER=$clang" "-DCMAKE_CXX_COMPILER=$clang"
cmake --build sd88me_route/build/mintest-installed-clang
```

## 对照口径

采集用预设偏移 0，每 200 ms 切换预设，每 30 ms 发送一组 Note Off、Note On 和
两条 CC。采集分别保留 P 写入和实际取指的指令字版本。动态站点以当前 P 内容选择
原版生成器编译的 native 版本。未知版本回到解释器。改写 P 内存或共享外部区时，
已验证的静态块和已选中的动态版本都经同一条失效路径更新。

验证以 44.1 kHz、441 帧为一块，使用偏移 17 的普通演奏和偏移 41 的压力负载。
两组都检查解释器与 AOT 输出的 float32 PCM SHA-256。统计构建检查动态 native
版本是否真的被执行。Release 库在安装前也通过两组 PCM 校验。

CPU 占用为渲染进程的用户态与内核态 CPU 秒数除以生成的音频秒数，100% 对应每秒
音频消耗一秒单核 CPU 时间。启动、文件 I/O 和播放设备开销在计时区间外。
默认生成在外设期限和代码失效处约束块执行的版本。`--timing upstream` 和
`--timing optimized` 可单独验证较激进的优化候选。`--timing strict` 保留逐指令
时钟作为诊断对照。所选模式需要通过 PCM 校验才会安装。

`existing` 链接工程已有的 `engine/native`。它拥有自己的 Snow 外设和定时实现。
`--jit` 编译相同 Snow 宿主上的 sd88me DSP runtime JIT，对照范围是 DSP 核和这个
宿主。上游 DSP 部分采用 GPL-3.0，生成的源码和许可证分别在 `.upstream` 和
`native/share/sd88me_snow`。

## 首轮基线

Windows x64，i7-13650HX，ClangCL 22.1.4。每组连续渲染 6 秒，取三轮 CPU
占用的中位数。

| 后端 | CPU 占用 | 三轮范围 |
|---|---:|---:|
| sd88me 解释器 | 132.03% | 131.77%–132.29% |
| sd88me Snow AOT | 67.19% | 66.41%–68.49% |
| 工程现有 native 库 | 17.71% | 17.45%–17.71% |
| sd88me x64 JIT | 13.80% | 13.54%–13.80% |

Snow AOT 与 sd88me 解释器的 PCM SHA-256 均为
`652453dc0268465068e3ad4c5ef18ec06863ce9b7e594b445269908c53e5257a`。
预设偏移 41 的独立 2 秒负载同样逐字节一致，SHA-256 为
`cca6bf71c31b9750fb673f55b8cf9d29dcd5361830bdb71152a6d9f07646dad1`。
诊断构建验证了 6,278 个可用 AOT 块、73,748,570 次 AOT 调度，并跳过了
590,927,070 次 ESAI 状态自旋。Release 库关闭了计数。工程现有库和 x64 JIT 的
PCM 各有不同的哈希。CPU 数值对应相同预设编号、音符和帧数的离线负载。

## 动态版本版结果

同一台 Windows x64 主机。普通负载为三轮 6 秒的中位数，压力留出负载各运行一轮
6 秒。下表使用单核等效 CPU 时间。

| 后端 | 普通负载 | 压力留出负载 |
|---|---:|---:|
| sd88me 解释器 | 135.94% | 150.78% |
| Snow 动态版本 AOT | 56.77% | 89.32% |
| 工程现有 native 库 | 17.45% | |
| 同一 Snow 宿主的 sd88me x64 JIT | 14.06% | |

Release AOT 与同宿主解释器在两组负载下的 float32 PCM 分别逐字节一致。
普通负载 SHA-256 为 `652453dc0268465068e3ad4c5ef18ec06863ce9b7e594b445269908c53e5257a`，
压力留出负载为 `4b3d697d53c86ebff906cfb5debe96e188ee8ed43be8bc2c662f81a82a013618`。
生成器从 30 个动态站点生成了 65 个版本，并生成了 129 个可整段融合的 DO 循环候选。
压力留出负载在诊断构建中执行了 19,183,303 次 native 版本，并发生了 2,680 次
未知版本解析未命中。后续同一未知版本可直接走解释器，直到再次有写入使其失效。

更激进的候选在普通负载的单次诊断运行中用了 50.52% CPU，PCM 校验失败。
安装的是通过普通和压力两组校验的 `guarded` Release 版本，统计计数已关闭。
