# 动态指令训练

在仓库根目录运行以下命令。第一步训练并生成 reference 和 release 源码，第二步构建 release 验证程序。两步均不会发布根目录的 engine。

```powershell
powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 profile 16 1800
powershell -ExecutionPolicy Bypass -File EngineGenerator/depack_analyze.ps1 release 16 1800
```

完整的 `all` 流程包括同一训练步骤。单独执行 `prepare` 会重新生成两个目录。若希望独立调用生成器或 dynamic_debug 复用训练结果，可在构建前设置以下环境变量。只应使用相同固件和译码规则生成的报告。

```powershell
$env:SNOW_SMC_PROFILE = (Resolve-Path EngineGenerator/work/smc-profile.json).Path
```

## 数据和分派

- `work/smc-profile.json` 的 `sites` 使用十六进制 PC、OPC 作为两层键，值为最终一次完整训练时的取指次数。`observations` 保留生成器使用的数字样本。分支保留不同目标以扩展 CFG，普通立即数共享一个模板。部分训练轮次的次数不会重复计入。
- `snow_profile.mjs` 保留已知的启动样本和可达入口。训练在 reference 取指校验失败或动态分派遇到新 OPC 时导出候选，重建并从头重放。无进展、异常退出、无法译码或超过 32 轮会停止。最后一次候选在 `work/smc-candidate.json`，成功结果与候选文件分开。
- `runtime/snow_smc.h` 的字段规则由生成器和 C 共用。单字 OPE 保留原位，OPC 与 OPE 按位或可恢复原指令。长立即数和绝对跳转扩展字读取实时 P[PC+1]。
- 每实例按 P 地址直接索引 2^20 个槽，每槽 8 字节。启动镜像按需初始化，MOVEM 和 DMA 直接更新，外部共享 X/Y 的别名写入由动态取指核对。普通静态 PC 在部署侧没有逐条取指校验。
- 目前抽取短绝对跳转和调用、短立即数 MOVE 和立即数 ALU 的操作数字段，支持部分双字立即数及绝对跳转。其他支持的单字编码保留完整字作为细粒度 OPC。没有任意动态代码解释器。变长替换、动态 REP 体和不支持的双字模板会停止生成。未编译目标仍可能产生 UNMAPPED。训练只能覆盖实际走到的路径。

## 独立回归

在已加载 SDK 的 VS x64 开发环境中运行 `node EngineGenerator/verify/smc_test.mjs`。需要 clang 在 PATH 中，或用 CC 指定 clang.exe 的完整路径。测试编译小型合成程序，检查 MOVEM、DMA、扩展字、立即数、未知 OPC 和无种子的自动重训。
