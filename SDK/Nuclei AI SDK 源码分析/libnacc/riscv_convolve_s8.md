# INT8 Conv2D · riscv_convolve_wrapper_s8

这是 TFLite Micro 普通 INT8 `CONV_2D` 的 NACC 后端入口。输入、权重和输出为 INT8，bias 为 INT32，输出使用逐通道量化。Depthwise Conv2D 有独立入口。参见 [TFLM 调用点](../tensorflow/lite/micro/kernels/nmsis_nn/conv.cc#L197) 和 [wrapper](riscv_convolve_wrapper_s8.c#L60)。

**每层卷积只启动一次 NACC。** HAL 在这次启动前规划输出宽度 tiling、输出通道分批和输入通道 DMA 分组。示例的 `BASIC_BROADCAST_NUM=0` 关闭跨 NACC 分工，单 NACC 的切块和分批仍由 HAL 配置。参见 [示例构建配置](../examples/Makefile.common#L1) 和 [HAL 卷积切块](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L349)。

## 图 A · 从 TFLM 调用到返回

```mermaid
flowchart TD
    A1(["A1 接收 Conv2D 参数"]) --> A2{"A2 启用 NACC_CONV_ALT？"}
    A2 -- 否 --> A12["A12 CPU 分派，见图 C"]
    A2 -- 是 --> A3["A3 按平台宏切换 NACC0 复位"]
    A3 --> A4{"A4 Cin 为 3 且有非零 padding？"}
    A4 -- 是 --> A5["A5 分配并填充扩边输入"]
    A5 -- 分配失败 --> A12
    A4 -- 否 --> A6["A6 配置 NACC 描述符和 broadcast 模式"]
    A5 -- 成功 --> A6
    A6 --> A7["A7 刷新并失效 DCache，再关 DCache"]
    A7 --> A8["A8 NACC_Init，配置与切块见图 B"]
    A8 -- 失败 --> A9["A9 释放临时输入，转 CPU"]
    A9 --> A12
    A8 -- 成功 --> A10["A10 开完成中断，启动 NACC 并等待"]
    A10 -- 完成标志为 0 --> A10
    A10 -- ISR 置位 --> A11(["A11 清标志、开 DCache、释放临时输入并返回"])
```

| 步骤 | 做了什么 | 为什么这么做 |
|---|---|---|
| A1 | 接收 TFLM 传入的 NHWC 输入、卷积核、输出尺寸、bias、stride、dilation、padding 和量化参数。调用计数加一。 | 上游提供张量形状和量化语义，wrapper 用这些参数配置硬件或调用 CPU kernel。调用计数供调试代码选择要打印的层。 |
| A2 | 该文件整体受 `USE_NACC` 控制。编入后，用 `NACC_CONV_ALT` 选择是否尝试硬件。分支内的无符号计数器条件 `conv_layer_num >= 0` 恒成立。 | 构建时可以独立控制卷积加速。开启后每次都尝试 NACC，能否执行交给后续步骤判断。 |
| A3 | 定义 `MISC_HAS_NACC0_RST` 时依次调用 `nacc0_set_rst(DISABLE)`、`nacc0_set_rst(ENABLE)`。 | 使用平台提供的复位控制为本次 NACC 配置准备硬件状态。 |
| A4 | 检查输入通道数是否为 3，且至少一个方向的 padding 非零。 | 将三通道带 padding 的输入转换为可用零硬件 padding 配置的输入，满足 Fast RGB 的一个前提。 |
| A5 | 分配 `(H+2Ph) × (W+2Pw) × Cin` 字节。用 `riscv_pad_s8` 对称补边，值为 `-input_offset`，随后把硬件 padding 置零。分配失败走 A12。 | 量化零点代表实数零。扩边后的整张图能直接交给 DMA，同时保留原始输入供 CPU 回退。 |
| A6 | 设置 NACC0 的卷积模式、DMA 基地址、HWC、kernel 尺寸、stride、dilation 和 padding。打开 bias 和逐通道 multiplier/shift，设置输出 offset 与 clamp，关闭 LUT 激活，并选择 broadcast 模式。 | 让 NACC 执行卷积、bias、重定标和输出限幅，并告诉 HAL 是否跨多个 NACC 分工。 |
| A7 | 调用 `MFlushInvalDCache()` 和 `DisableDCache()`。 | 输入、权重、量化参数和输出通过 DMA 访问，这段代码用缓存维护及关闭 DCache 处理 CPU 与 DMA 的数据可见性。 |
| A8 | 调用 `NACC_Init()`，配置卷积寄存器并运行图 B 的切块规划。 | 先找到符合片内存储和 DMA 约束的配置，再允许硬件启动。 |
| A9 | 初始化失败时释放已分配的扩边输入，跳到 CPU 分派。此跳转绕过 A11，DCache 仍关闭。 | 让无法完成硬件配置的卷积用原始输入继续执行，并回收临时内存。 |
| A10 | 使能 `FULL_TRANS_DONE` 中断，调用一次 `NACC_FcnStart()`。CPU 忙等 `full_trans_done_flg`。ISR 清除硬件完成状态并置位该标志。 | 让 NACC 内部执行切块和 DMA，wrapper 在整次任务完成后才把输出交给 TFLM。 |
| A11 | 清零软件完成标志，开启 DCache，释放临时扩边输入并返回成功。 | 为下一次调用准备完成标志，并在 DMA 用完输入后回收内存。 |
| A12 | 使用原始输入、卷积参数及 CPU scratch context 进入图 C。 | 保留关闭加速、预补边分配失败和 HAL 初始化失败时的 CPU 执行路径。 |

参见 [预补边与硬件配置](riscv_convolve_wrapper_s8.c#L73)、[初始化和完成等待](riscv_convolve_wrapper_s8.c#L164)、[成功清理](riscv_convolve_wrapper_s8.c#L261) 和 [中断处理](system_setup.cc#L14)。

## 图 B · HAL 怎么选 tiling

```mermaid
flowchart TD
    B1["B1 配置寄存器，检查广播编码并预留片内参数区"] --> B2["B2 从候选宽度 64 开始"]
    B2 --> B3["B3 计算宽块、输入窗口和 kernel 批次上限"]
    B3 -- 容量允许 --> B4["B4 选输出通道批次，检查暂存和边界条件"]
    B3 -- 容量不足 --> B5{"B5 宽度减 1 后还有候选？"}
    B4 -- 不通过 --> B5
    B5 -- 有 --> B3
    B5 -- 无 --> B8(["B8 返回初始化失败"])
    B4 -- 通过 --> B6["B6 选择 Fast RGB，计算 DMA 与广播参数"]
    B1 -- 编码非法 --> B8
    B6 -- kernel 广播批次不足 --> B8
    B6 -- 合法 --> B7(["B7 写切块、批次、DMA 寄存器并返回成功"])
```

| 步骤 | 做了什么 | 为什么这么做 |
|---|---|---|
| B1 | 配置输入输出、kernel、bias、卷积和量化等寄存器。进入 `NACC_DMAParamsInit()` 后检查广播编码是否属于 `{0,1,3,7,15,31}`，从片内地址索引 511 向下预留 bias、shift 和 multiplier 空间。 | 广播路数编码为 `B+1`。预留参数空间后才能计算还可用于输入窗口、权重与暂存结果的容量。 |
| B2 | 将输入通道组数设为 `ceil(Cin/64)`，从宽度候选 64 开始搜索。 | 容量公式按 64 个输入通道分组计入 kernel 存储。搜索顺序优先尝试较宽候选，满足条件后立即采用。 |
| B3 | 根据候选是否需要切宽，算出输出块宽、块数、末块宽度和输入窗口宽度。切宽时输入窗口按 `(tile_ow-1) × stride_w + Kw` 计算。根据片内剩余空间估算单批 kernel 上限。 | 一块输出需要覆盖其卷积感受野。核和输入窗口要同时占用片内存储，宽块大小会影响能容纳的输出通道数。 |
| B4 | 选容量上限以内 `Cout` 的最大约数作为单批通道数，普通模式上限 128，kernel 广播模式的总上限乘 `B+1`。检查 `tile_ow × temp_res_batch_size <= 256` 及 `out_w % candidate_w >= pad_w`。INT8 三通道还要求发生切宽，且输入块宽不超过 20。 | 约数保证输出通道能整批分配。其余条件限制结果暂存、末块和三通道输入块的布局。 |
| B5 | 候选宽度减一，有候选就重新计算，耗尽则失败。 | 缩小宽度可以减少同一块的输入和结果占用，让更多形状适配片内空间。 |
| B6 | 对三通道判断是否开启 Fast RGB。计算输入和输出 DMA 长度、末块、相邻块偏移，以及广播分工所需的参数。kernel 广播模式要求每路至少分到一个 kernel。 | 用 DMA 偏移跨越块边界，让卷积窗口和结果落到正确地址。广播配置让各路处理各自的输出通道或输出行。 |
| B7 | 写入 `NACC_BATCH_SIZE`、`NACC_MEM_RANGE`、`NACC_IN_FM_SPLIT`、`NACC_OUT_FM_SPLIT` 以及 DMA 和广播寄存器。 | 由 NACC 在一次启动内完成块和批次的搬运与执行。 |
| B8 | 返回 `-1`，由 `NACC_Init()` 返回给 wrapper，走 A9。 | 让非法广播参数或无法容纳的卷积形状交给 CPU 路径。 |

参见 [HAL 初始化](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L26)、[宽块和通道批次搜索](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L328)、[DMA 参数计算](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L418) 和 [寄存器写入](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L1035)。

### 单 NACC 切块与多 NACC 分工

- **单 NACC 切块**按输出宽度安排窗口和末块，按输出通道分 kernel 批次。INT8 输入通道大于 64 时，输入 DMA 将传输长度设为 64，并单独配置传输次数。输出 DMA 根据 kernel 是否覆盖全部输出通道和 **16 字节总线宽度**的对齐条件选择传输长度与次数。参见 [DMA 参数](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L462) 和 [总线宽度](../../../SoC/ns_core0/Common/Include/ns_nacc.h#L210)。
- **多 NACC 分工**由 wrapper 选择。令 `B = BASIC_BROADCAST_NUM`。若 `B=0` 或 `Hout<=B`，用 mode 0。否则当 `Cout>64 && Cin!=3` 时用 mode 1 按输出 kernel 分工，其余用 mode 2 按输出高度分工。mode 2 由 HAL 用向上和向下取整的高度及余数掩码分配输出行。参见 [wrapper 广播选择](riscv_convolve_wrapper_s8.c#L136) 和 [HAL 高度分工](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L482)。

## 图 C · CPU 回退如何选 kernel

```mermaid
flowchart TD
    C1{"C1 无 padding 的 1×1，且两轴 dilation 为 1？"}
    C1 -- 是 --> C2{"C2 两轴 stride 均为 1？"}
    C2 -- 是 --> C3["C3 riscv_convolve_1x1_s8_fast"]
    C2 -- 否 --> C4["C4 riscv_convolve_1x1_s8"]
    C1 -- 否 --> C5{"C5 符合 1×N 特化条件？"}
    C5 -- 是 --> C6["C6 riscv_convolve_1_x_n_s8"]
    C5 -- 否 --> C7["C7 riscv_convolve_s8"]
    C3 --> C8(["C8 返回 kernel 状态"])
    C4 --> C8
    C6 --> C8
    C7 --> C8
```

| 步骤 | 做了什么 | 为什么这么做 |
|---|---|---|
| C1 | 检查 kernel 为 1×1、两轴 padding 为 0、两轴 dilation 为 1。 | 满足 1×1 特化入口所需的参数条件。 |
| C2 | 检查两个方向的 stride 是否都为 1。 | 区分可走 fast 入口的连续空间位置与需要按步长采样的情形。 |
| C3 | 调用 `riscv_convolve_1x1_s8_fast()`。 | 使用适合单位步长的 1×1 CPU kernel。 |
| C4 | 调用 `riscv_convolve_1x1_s8()`。 | 保留 1×1 特化，同时处理非单位步长。 |
| C5 | 检查输入和 kernel 高度均为 1、横向 dilation 为 1，且 `stride_w × Cin` 能被 4 整除。 | 按 1×N 特化入口的单行与步进约束筛选。 |
| C6 | 调用 `riscv_convolve_1_x_n_s8()`。 | 使用符合上述条件的单行卷积 kernel。 |
| C7 | 调用通用 `riscv_convolve_s8()`。 | 处理未匹配专用入口的卷积形状。 |
| C8 | 返回被调用 kernel 的状态。 | 让 TFLM 获得实际 CPU 计算结果的状态。 |

参见 [CPU 分派实现](riscv_convolve_wrapper_s8.c#L271)。

## 硬件限制与正确性边界

| 项目 | 代码中观察到的限制 |
|---|---|
| **张量 batch** | NACC 只配置一组 HWC 和基地址，预补边缓冲也按一张图分配。此路径应按 `N=1` 理解，wrapper 无 `N>1` 的主动回退。参见 [NACC 描述符](riscv_convolve_wrapper_s8.c#L87)。 |
| **Fast RGB** | `Cin=3` 时要求方形 kernel，边长为 1、3、7 或 11，且硬件 padding 为 0。条件不符会关闭 Fast RGB。三通道的切宽限制在模式判断之前执行，关闭 Fast RGB 仍需经过三通道筛选。参见 [模式判断](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L405)。 |
| **非对称 padding** | TFLM 可通过 `height_offset/width_offset` 表示底边或右边多补一格，wrapper 只接收每轴主 padding。三通道显式扩边使用对称值，奇数总 padding 的边界形状需要验证。参见 [TFLM padding](../tensorflow/lite/kernels/padding.h#L62)、[参数映射](../tensorflow/lite/micro/kernels/nmsis_nn/conv.cc#L253) 和 [扩边逻辑](riscv_convolve_wrapper_s8.c#L81)。 |
| **Dilation 与字段宽度** | 驱动写入 dilation，但宽切分窗口及块间偏移使用原始 `Kw`。需要验证 `dilation_w>1` 且切宽的形状。Kernel H/W、stride、dilation、硬件 padding 每轴都经 4 位字段编码，越界值可能截断。参见 [宽度公式](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L371)、[偏移公式](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L538) 和 [字段定义](../../../SoC/ns_core0/Common/Include/ns_nacc.h#L568)。 |
| **可选 bias** | 上游可传空 bias，wrapper 无条件设置 bias 使能。空指针场景需要结合硬件行为确认。参见 [上游参数](../tensorflow/lite/micro/kernels/nmsis_nn/conv.cc#L315) 和 [bias 设置](riscv_convolve_wrapper_s8.c#L157)。 |
| **并发和故障恢复** | 全局句柄和完成标志要求调用串行化。等完成中断没有超时，ISR 的总线错误分支只打印。初始化失败后的 CPU 回退绕过 DCache 重新开启。参见 [共享状态和 ISR](system_setup.cc#L14) 和 [等待及回退](riscv_convolve_wrapper_s8.c#L164)。 |

本文基于 SDK v1.0.4 源码静态分析。寄存器字段宽度和 HAL 筛选条件可从代码确认，边界形状的实际支持情况仍需硬件规格或板上对拍确认。
