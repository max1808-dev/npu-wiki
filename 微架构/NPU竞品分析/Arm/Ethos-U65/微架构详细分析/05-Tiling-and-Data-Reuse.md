# Ethos-U65 RTL 深入分析（五）：Tiling & Data Reuse

> 内部研究文档。**本版直接依据 `logical(3).tar` 中的 RTL 重新分析**，不以旧版专题分析稿作为技术事实来源。源码版本：`ETHOSU65-ML006-r0p0-00eac0`。`logical/config/ethosu65.yaml` 当前配置 `NUM_MACS: 512`。本文讨论的遍历和复用逻辑来自参数化 RTL；若引用 256-MAC 的 uBlock/容量数字，必须以明确配置为前提，不能直接套用到当前 512-MAC 配置。未进行 elaboration、RTL 仿真，也未取得实际 Vela 编译器生成的 command stream。

**证据标记：** `[RTL]` 可由源码直接核实；`[推断]` 是依据 RTL 结构得出的设计解释；`[示例]` 是人为设定的参数和计算；`[待验证]` 是静态源码不足以确认的事项。

---

## 1. 本专题要回答的问题

Tiling（分块）是把一个较大的张量计算拆成硬件可以逐步处理的任务。对 Conv2D 而言，输入特征图（IFM）、输出特征图（OFM）和卷积核（Weight）通常都大于一次计算能够同时处理的数据范围，因此需要沿空间、通道和卷积核维度切分。

本篇聚焦四件事：

1. 软件配置了哪些切分参数，硬件遍历器（TSU）又自动生成了哪些 Block；
2. 一个 OFM Block 对应哪些 IFM patch，边界 padding 如何影响实际输入区域；
3. IFM、Weight 和 Partial Sum 分别在哪些层次复用，复用条件是什么；
4. OFM Block Size 如何影响 IFM 搬运量、任务数和 Shared Buffer（SB）占用。

本篇不把模型图优化、Vela 的候选搜索算法、跨算子直通或真实周期性能当作已确认结论。那些内容需要相应软件源码、完整命令流或仿真证据。

## 2. 首先区分五种不同的“块”

阅读 Tiling RTL 时，最容易混淆的是 Stripe、TSU Block、uBlock、Chunk 和 Burst。它们处于不同层次，并不是同一种切分单位。

| 名称 | 所属层次 | 含义 | 谁决定 |
|---|---|---|---|
| Operation | 算子层 | 一次 Conv2D/Depthwise/Pooling 等操作及其语义 | 软件命令流 |
| Stripe | 命令配置层 | 一组算子配置及其张量范围、地址、stride、padding、格式等 | 软件命令流 |
| TSU Block | 任务调度层 | TSU 根据当前遍历坐标生成的一组 Block 配置 | TSU 根据 Stripe 配置生成 |
| uBlock | MAC 数据通路层 | 计算阵列处理的固定粒度组织 | 硬件参数决定 |
| Chunk / Burst | DMA 传输层 | DMA 将张量访问拆成的内部数据块和 AXI 事务 | DMA 地址、布局和总线逻辑 |

**[RTL]** TSU 输出 `block_cfg_o`，由 Block Dispatcher 接收；Dispatcher 再向 IFM、Weight、Bias/Scale 和 MAC 等路径发出相应 Block 任务。DMA 内部的 Chunk/Burst 进一步组织外部读写。不能把一个 TSU Block 直接称为一个 AXI Burst，也不能认为一个 Stripe 的全部数据会一次性装入 SRAM。

## 3. Tiling 总体结构

下面的图只展示 Tiling 相关的逻辑层次。它不是一张完整的物理连线图：实际中间还存在寄存器 Bank、Dispatcher、DMA 子模块和握手信号。

```mermaid
flowchart TD
    OP["Operation / Tensor Shape"]
    CFG["Stripe Configuration"]
    TSU["TSU Traversal"]
    BLK["Block Configuration"]
    DISP["Block Dispatcher"]
    IFM["IFM DMA / IB Writer"]
    WD["Weight DMA / Decoder"]
    MAC["MAC uTraversal / DPU"]
    AB["Accumulator Buffer"]
    AO["Activation / Output Processing"]
    OB["Output Buffer / OFM DMA"]

    OP -->|"算子语义、张量维度"| CFG
    CFG -->|"Stripe 参数和切分上限"| TSU
    TSU -->|"当前坐标、尾块尺寸、子核偏移"| BLK
    BLK -->|"Block 配置及 valid/ready 握手"| DISP
    DISP -->|"IFM Block 地址、尺寸和选择信息"| IFM
    DISP -->|"Weight 任务控制和权重顺序"| WD
    DISP -->|"MAC Block 配置、累加及输出控制"| MAC
    IFM -->|"IFM 元素写入 IB"| MAC
    WD -->|"解码 Weight 供 MAC 消费"| MAC
    MAC -->|"Partial Sum 读改写"| AB
    AB -->|"最终累加结果供后处理读取"| AO
    AO -->|"量化/激活后的 OFM 数据"| OB
```

### 3.1 节点说明

- **Operation / Tensor Shape**：算子及张量的语义输入，包含 IFM/OFM 形状、卷积核、stride、padding、数据精度等。它描述“要计算什么”，不是硬件内部 SRAM 地址。
- **Stripe Configuration**：软件命令写入的一组配置。TSU 读取这些字段作为遍历边界和切分策略。
- **TSU Traversal**：Tensor Shaping Unit 的遍历逻辑。维护 OFM X/Y/Z、IFM Z 和 Subkernel X/Y 等坐标，并计算当前 Block 的有效尺寸。
- **Block Configuration**：当前 TSU Block 的配置集合，例如 IFM/OFM 坐标、Block 尺寸、子核尺寸、`mac_acc_clr_enable` 和 `output_enable`。
- **Block Dispatcher**：根据 Block 配置把任务分派给相关数据通路，并结合任务条件控制某些 DMA/数据路径是否需要启动。
- **IFM DMA / IB Writer**：从外部存储读取当前 IFM patch，并将数据按 IFM 内部布局写入 Input Buffer（IB）。
- **Weight DMA / Decoder**：读取权重数据流并解码成 MAC 可消费的权重元素。
- **MAC uTraversal / DPU**：在 Block 内继续遍历 uBlock，驱动 IFM/Weight 消费和乘加运算。
- **Accumulator Buffer（AB）**：保存中间累加结果，使不同 IFM 深度段或子核任务能够累加到同一输出结果。
- **Activation / Output Processing（AO）**：对最终累加结果执行缩放、偏置、激活等后处理。具体配置决定实际启用的处理步骤。
- **Output Buffer / OFM DMA（OB）**：暂存后处理输出，并由 DMA 写回外部存储。

### 3.2 边/方向说明

1. `Operation / Tensor Shape → Stripe Configuration`：软件将算子语义和张量参数编码为命令配置；配置寄存器保存后供 TSU 使用。
2. `Stripe Configuration → TSU Traversal`：TSU 读取 Stripe 的边界、精度、Block 上限、Weight Order 和 Kernel Split 等字段，确定遍历范围和步长。
3. `TSU Traversal → Block Configuration`：TSU 根据当前坐标生成本次 Block 的坐标、尾块尺寸和控制字段；这是硬件内部配置生成，不是张量数据搬运。
4. `Block Configuration → Block Dispatcher`：Block 配置连同有效握手送给 Dispatcher；Dispatcher 只有在允许接收/推进时才分派对应任务。
5. `Block Dispatcher → IFM DMA / IB Writer`：传递当前 IFM Block 的任务控制、坐标/尺寸及 IB 选择等信息；IFM 路径据此生成外部读取和内部写入。
6. `Block Dispatcher → Weight DMA / Decoder`：传递权重任务是否需要执行及对应遍历/顺序控制；Weight 路径读取并解码权重。
7. `Block Dispatcher → MAC uTraversal / DPU`：传递本次 MAC Block 的配置，包括 IFM/OFM 深度、Kernel 尺寸、累加清除和最终输出标志。
8. `IFM DMA / IB Writer → MAC uTraversal / DPU`：传递已写入 IB、可供 MAC 读取的 IFM 元素；MAC 按内部地址和遍历顺序消费。
9. `Weight DMA / Decoder → MAC uTraversal / DPU`：传递解码后的 Weight；MAC 将权重与对应 IFM 元素送入乘加阵列。
10. `MAC uTraversal / DPU → Accumulator Buffer`：对输出元素产生部分和，并通过 AB 读改写路径保存或更新累加结果。
11. `Accumulator Buffer → Activation / Output Processing`：当 Block 的 `output_enable` 表示累加任务达到输出条件时，AO 读取对应累加值进行后处理。
12. `Activation / Output Processing → Output Buffer / OFM DMA`：将处理后的 OFM 元素打包写入 OB，再由 OFM DMA 写回外部存储。

### 3.3 图示边界

图中的 IFM/Weight 到 MAC 是“数据可消费关系”，不是声称存在从 DMA 到 MAC 的直连线；真实路径分别经过 IB、WD buffer 和相关读端口。图未画出所有 ready/valid 反馈，因此不能用它推导周期级流水时序。

## 4. 软件配置的切分参数

**[RTL]** `ethosu65_cc_tsu_reg_bank_stripe.sv` 将 Stripe 命令字段保存到配置结构，`ethosu65_cc_tsu_traversal.sv` 使用这些字段生成遍历步长和 Block 尺寸。

| 参数 | 在 Tiling 中的作用 | 需要避免的误解 |
|---|---|---|
| `ofm_block_width_ublk_m1` | OFM X 方向最大 Block 宽度，以 uBlock 数量减一编码 | 不是 IFM patch 宽度 |
| `ofm_block_height_ublk_m1` | OFM Y 方向最大 Block 高度，以 uBlock 数量减一编码 | 不是输入特征图高度 |
| `ofm_block_depth_ublk_m1` | OFM Z 方向最大 Block 深度，以 uBlock 数量减一编码 | 不是整个 OFM channel 数 |
| `ifm_precision_bits` | 参与 IFM depth step 选择 | 不代表所有精度的吞吐完全相同 |
| `kernel_weight_order` | 选择 MAC 权重遍历/组织模式，并影响 IFM depth step | 不只是外存权重地址排序 |
| `kernel_split_size` | 选择卷积核分解粒度 | 不是任意可编程的子核尺寸 |
| `ifm_depth_m1` | IFM 输入深度范围，参与 IFM depth 复用判断 | 不是每个 Block 实际都读取完整深度 |
| `ifm_ib_end` / `ab_start` | 与内部存储布局和 Stripe 资源规划相关 | 不是自动 SRAM 分配器 |

**[RTL]** OFM Block 的宽、高、深度配置按 uBlock 数量编码。TSU 根据当前坐标和 Stripe 结束坐标生成实际 Block 尺寸；最后一个 Block 可以小于配置的最大尺寸。软件应遵守字段定义和 uBlock 粒度约束，不能假设任意非对齐尺寸都能原样编码。

**[待验证]** 仅凭这组 RTL 不能确定实际编译器会采用哪些候选 Block Size，也不能证明某个 Block Size 在所有数据精度、Bank mask 和存储布局下都合法。

## 5. TSU 的遍历维度与步长

**[RTL]** `ethosu65_cc_tsu_traversal.sv` 中维护以下主要遍历坐标：

- `s_ofm_y_ublk`：OFM Y 方向的 uBlock 坐标；
- `s_ofm_x_ublk`：OFM X 方向的 uBlock 坐标；
- `s_ofm_z_ublk`：OFM 输出深度方向的 uBlock 坐标；
- `s_ifm_z_div8`：IFM 输入深度坐标，以 8 个 Channel 为计数单位；
- `s_subkernel_y`：子卷积核 Y 方向坐标；
- `s_subkernel_x`：子卷积核 X 方向坐标。

普通 Conv2D 的逻辑遍历可概括为：先推进 IFM 深度，再推进 Subkernel X/Y，随后推进 OFM Z/X/Y 外层坐标。具体推进条件由算子类型、当前维度是否到末端以及 `i_traverse_enable` 等控制决定。以下伪代码仅表达逻辑遍历关系，不是周期级执行顺序：

```python
for ofm_y in ofm_y_blocks:
    for ofm_x in ofm_x_blocks:
        for ofm_z in ofm_z_blocks:
            for ifm_z in ifm_depth_blocks:
                for subkernel_y in subkernel_y_blocks:
                    for subkernel_x in subkernel_x_blocks:
                        emit_tsu_block(...)
```

### 5.1 IFM Depth Step

**[RTL]** `i_ifm_z_div8_stp_m1` 由精度和 Weight Order 选择：

| 条件（按 RTL 条件优先级） | `i_ifm_z_div8_stp_m1` | 对应 IFM depth step |
|---|---:|---:|
| `ifm_precision_bits == IFM_PRECISION_W8_I32` | 0 | 8 |
| `ifm_precision_bits == IFM_PRECISION_W8_I16` | 1 | 16 |
| `kernel_weight_order == WEIGHT_KERNEL`（且不满足前两项） | 1 | 16 |
| 其他路径 | 3 | 32 |

这里的 step 是 IFM 深度遍历粒度。实际最后一段的有效深度由 `i_ifm_z_is_last` 和 `i_ifm_blk_depth_m1` 裁剪，不会因为 step 是 32 就必然读取 32 个有效 Channel。

**[示例]** 假设普通 INT8 路径选出 step=32，IFM depth=48，则逻辑上生成 32 和 16 两个深度段。第二段实际有效深度为 16。该示例只说明 TSU 尾段裁剪，不代表某个真实模型的 command stream。

### 5.2 OFM 尾块计算

**[RTL]** TSU 通过当前 uBlock 坐标、配置的 Block step 和 Stripe 结束坐标判断是否到达最后一个 Block。若不是最后一个 Block，尺寸采用配置的完整 step；若是最后一个 Block，尺寸按结束坐标与当前坐标之差计算。

**[示例]** 假设 OFM 为 H=10、W=11、Cout=20，最大 OFM Block 为 4×4×16，uBlock 对齐条件满足：

- Y 方向块尺寸：4、4、2，共 3 块；
- X 方向块尺寸：4、4、3，共 3 块；
- Z 方向块尺寸：16、4，共 2 块；
- 完整输出 Block 数：3×3×2=18。

若 IFM depth=48 且 step=32，每个输出 Block 还需两个 IFM depth 段，因此普通无 Kernel Split 的 TSU partial Block 数为 18×2=36。

这 36 是逻辑任务数量，不是 DMA Burst 数量，也不是 MAC 周期数。

## 6. OFM Block 对应的 IFM Patch：Halo 与 Padding

卷积输出块需要读取其感受野覆盖的输入区域。由于卷积核会跨越输出像素的邻域，一个 OFM Block 对应的 IFM patch 通常比 OFM Block 大，这个额外覆盖区域称为 Halo。

对于普通卷积，在不考虑 dilation/upscale 的简单几何情形下，设：

- OFM Block 起点为 `(oy, ox)`，实际大小为 `bh × bw`；
- stride 为 `(sy, sx)`；
- top/left padding 为 `(pt, pl)`；
- 当前子核在完整卷积窗口中的偏移为 `(ky, kx)`；
- 当前子核实际覆盖尺寸为 `kh × kw`。

其未裁剪输入窗口可写为：

```text
raw_x = ox * sx - pl + kx
raw_y = oy * sy - pt + ky
raw_w = (bw - 1) * sx + kw
raw_h = (bh - 1) * sy + kh
```

再与输入边界 `[0, Win)`、`[0, Hin)` 求交，得到有效输入区域。该公式是普通卷积几何关系的推演，不是对所有 RTL 分支的逐位复刻。

### 6.1 3×3 SAME、stride=1 的 4×4 OFM Block

**[示例]** 输入为 16×16，卷积核 3×3，SAME padding，stride=1。一个内部 4×4 OFM Block 需要 6×6 IFM patch；位于边界的 Block 会因 padding 裁剪而少读一部分有效输入。

| OFM Block 起点 `(y,x)` | 未裁剪 IFM 窗口 | 与 16×16 输入相交后的有效区域 | Cin=32、INT8 的有效数据量 |
|---|---|---|---:|
| (0,0) | y=-1..4, x=-1..4 | 5×5 | 800 B |
| (0,4) | y=-1..4, x=3..8 | 5×6 | 960 B |
| (4,4) | y=3..8, x=3..8 | 6×6 | 1152 B |
| (12,12) | y=11..16, x=11..16 | 5×5 | 800 B |

相邻两个内部 4×4 OFM Block 的 IFM patch 会重叠：

```text
OFM A: x = 4..7
OFM B: x = 8..11

IFM A: x = 3..8
IFM B: x = 7..12

重叠: x = 7..8，共 2 列
```

**[RTL]** TSU 源码会计算 IFM 起点、有效尺寸及 padding 信息。**[待验证]** 仅从这些地址计算逻辑不能证明相邻空间 Block 的 Halo 会被保留在 IB 并跨 Block 复用。性能估算应先按各 Block 独立需要的 IFM patch 计算，除非进一步的 RTL/波形证据证明存在跨空间块复用。

### 6.2 Stride 与 Dilation

**[示例]** 对内部 4×4 输出块、3×3 kernel：

- stride=1、dilation=1：IFM 覆盖范围为 6×6；
- stride=2、dilation=1：IFM 覆盖范围为 9×9；
- stride=1、dilation=2：有效覆盖跨度为 8×8，但实际采样仍是 3×3 的九个权重点，不是 8×8 个权重。

dilation 改变采样点之间的距离；不能把空洞位置当成真实 Weight 元素。当前公式只说明几何覆盖范围，具体地址生成还要结合 RTL 的 dilation/resampling 分支。

## 7. Kernel Split 与 Partial Sum

大卷积核可以按硬件支持的子核模式拆分。**[RTL]** `kernel_split_size` 选择 4×4 或 8×8 分解模式；TSU 生成子核偏移、实际子核宽高和最后子核标志。它不是任意尺寸的通用切割器。

**[示例]** 对 9×9 kernel，采用 8×8 分解时，逻辑子核可表示为：

```text
+----------------+--+
|                |K1|  K0: 8×8，offset (0,0)
|       K0       |  |  K1: 8×1，offset (0,8)
|                |  |  K2: 1×8，offset (8,0)
+----------------+--+  K3: 1×1，offset (8,8)
|       K2       |K3|
+----------------+--+
```

### 7.1 子核任务如何累加

一个输出元素可能需要多个 IFM depth 段和多个 Subkernel 共同贡献。每个 partial task 计算部分乘加结果，结果进入累加路径；只有满足最后一个 IFM depth 段且最后一个 Subkernel X/Y 的条件时，TSU 才把普通 Conv2D Block 标记为最终输出。

**[RTL]** `i_last_mac_blk` 由 IFM depth 是否到末端以及 Subkernel X/Y 是否到末端共同决定。`mac_acc_clr_enable` 用 `s_mac_acc_cleared` 跟踪累加器是否已清除。若当前 IFM Block 的有效宽高非零，或已到最后 MAC Block，TSU 才在尚未清除时发出清除使能。这样可以处理前面某些子任务输入区域为空的情况，不能简单假设“任务编号为 0 的 Block 一定是第一次有效累加”。

| 字段/信号 | 作用 |
|---|---|
| `i_last_mac_blk` | 当前 MAC Block 是否为该输出累加序列的最后一个 IFM/Subkernel 任务 |
| `mac_acc_clr_enable` | 当前任务是否需要清除累加器 |
| `output_enable` | 当前任务是否允许输出最终结果；普通 Conv2D 路径取 `i_last_mac_blk` |

**[推断]** Kernel Split 能让硬件以受控的子核窗口处理较大的卷积核，但会增加 partial task 数量以及累加驻留/读改写工作。具体性能收益不能只根据子核数量推导，必须测量 DMA、MAC 和 AB 的实际等待。

## 8. IFM 跨 OFM Depth Block 复用：关键 RTL 优化

这一节讨论的是同一个空间 OFM 区域在计算不同 OFM Channel Group 时，是否可以继续使用之前已经装入 IB 的 IFM 数据。它不是相邻空间 Block 的 Halo 复用。

**[RTL]** `ethosu65_cc_tsu_traversal.sv` 中：

```systemverilog
assign i_conv_no_decomp =
    (i_current_op == OP_CONV) &&
    i_subkernel_x_is_first && i_subkernel_y_is_first &&
    i_subkernel_x_is_last  && i_subkernel_y_is_last;

assign i_ib_reuse =
    i_conv_no_decomp &&
    (stripe_cfg_i.ifm_depth_m1 >> 4) <= i_ifm_z_div8_stp_m1;

assign i_ib_reuse_one_buffer =
    i_conv_no_decomp &&
    (stripe_cfg_i.ifm_depth_m1 >> 3) <= i_ifm_z_div8_stp_m1;

assign skip_dma_ifm_o = i_ib_reuse && !i_ofm_z_is_first;
```

这里比较的是 `ifm_depth_m1`（深度减一编码），不是直接拿深度 D 与 step 比较。对 step S=8/16/32 的普通路径，按 D 表示实际 IFM depth，可化为：

- 双 IB 复用条件：D ≤ 2S；
- 单 IB 复用条件：D ≤ S；
- D > 2S：上述复用条件不成立。

这些简化条件以普通 Conv2D、无 Kernel Decomposition 为前提。

| IFM depth step S | 单 IB 复用范围 | 双 IB 复用范围上限 |
|---:|---:|---:|
| 8 | D≤8 | D≤16 |
| 16 | D≤16 | D≤32 |
| 32 | D≤32 | D≤64 |

### 8.1 复用控制关系图

```mermaid
flowchart TD
    START["当前 TSU Block"]
    CHECK["判断普通 Conv 且无 Kernel Split"]
    DEPTH["比较 IFM depth 与 step"]
    REUSE{"是否满足 D ≤ 2S"}
    FIRST{"是否首个 OFM depth Block"}
    DMA["执行 IFM DMA 填充 IB"]
    SKIP["跳过本 OFM depth Block 的 IFM DMA"]
    CONSUME["MAC 消费 IB 中的 IFM"]

    START -->|"读取当前 Stripe/遍历状态"| CHECK
    CHECK -->|"满足条件后继续复用判断"| DEPTH
    CHECK -->|"不满足：不启用该复用策略"| DMA
    DEPTH -->|"产生 reuse 判定"| REUSE
    REUSE -->|"否"| DMA
    REUSE -->|"是"| FIRST
    FIRST -->|"是：首个 OFM depth Block"| DMA
    FIRST -->|"否：后续 OFM depth Block"| SKIP
    DMA -->|"IFM 数据写入 IB 并达到可消费条件"| CONSUME
    SKIP -->|"沿用先前保留的 IB 内容"| CONSUME
```

### 8.2 节点说明

- **当前 TSU Block**：TSU 当前准备分发的任务，含 OFM/IFM/Subkernel 坐标。
- **判断普通 Conv 且无 Kernel Split**：检查当前操作类型及子核首尾条件；只有普通 Conv 且未拆分卷积核，才进入该复用策略。
- **比较 IFM depth 与 step**：使用 `ifm_depth_m1` 和当前 IFM depth step 的编码比较，决定能否把输入深度分段保留在 IB。
- **是否满足 D≤2S**：表示双 IB 复用条件是否成立。
- **是否首个 OFM depth Block**：判断当前是否是该空间位置的第一个 OFM 输出深度块。
- **执行 IFM DMA 填充 IB**：启动当前需要的 IFM 数据读取，并将其写入 IB。
- **跳过本 OFM depth Block 的 IFM DMA**：后续 OFM depth Block 复用已保留的 IB 数据，不重复执行相同 IFM DMA 任务。
- **MAC 消费 IB 中的 IFM**：MAC 从 IB 读取输入元素，与当前 OFM Channel Group 对应的权重进行乘加。

### 8.3 边/方向说明

1. `当前 TSU Block → 判断普通 Conv 且无 Kernel Split`：提供当前算子类型和子核遍历位置。
2. `判断普通 Conv 且无 Kernel Split → 比较 IFM depth 与 step`：仅在普通 Conv、未分解子核的前提下继续判断深度复用。
3. `判断普通 Conv 且无 Kernel Split → 执行 IFM DMA 填充 IB`：条件不成立时不使用此复用优化，IFM 仍按普通任务路径装载。
4. `比较 IFM depth 与 step → 是否满足 D≤2S`：比较结果形成复用判定。
5. `是否满足 D≤2S → 执行 IFM DMA 填充 IB`：若不满足，不能依赖两份 IB 跨 OFM depth group 保存全部输入深度。
6. `是否满足 D≤2S → 是否首个 OFM depth Block`：若满足，进一步判断是否需要首次装载。
7. `是否首个 OFM depth Block → 执行 IFM DMA 填充 IB`：首个 OFM depth Block 必须先把需要的 IFM 数据装入 IB。
8. `是否首个 OFM depth Block → 跳过本 OFM depth Block 的 IFM DMA`：后续 OFM depth Block 可沿用之前保留的数据。
9. `执行 IFM DMA 填充 IB → MAC 消费 IB 中的 IFM`：IFM 写入和有效握手满足后，MAC 才能消费。
10. `跳过本 OFM depth Block 的 IFM DMA → MAC 消费 IB 中的 IFM`：复用路径直接使用仍然有效的 IB 数据，不产生新的 IFM 装载。

### 8.4 完整任务示例

**[示例]** Cin=64、Cout=64、OFM Block depth=16、IFM depth step=32、普通 INT8 Conv2D、无 Kernel Split。一个空间 OFM Block 对应两个 IFM depth 段和四个 OFM depth group，共 8 个 TSU partial task：

| Task | OFM Channel | IFM Channel | IFM DMA | IB 使用 | AB 行为 | 最终输出 |
|---:|---|---|---|---|---|---|
| 0 | 0–15 | 0–31 | 需要 | 填充 IB0 | 初始化并累加 | 否 |
| 1 | 0–15 | 32–63 | 需要 | 填充 IB1 | 继续累加 | 是 |
| 2 | 16–31 | 0–31 | 跳过 | 复用 IB0 | 新输出组初始化并累加 | 否 |
| 3 | 16–31 | 32–63 | 跳过 | 复用 IB1 | 继续累加 | 是 |
| 4 | 32–47 | 0–31 | 跳过 | 复用 IB0 | 新输出组初始化并累加 | 否 |
| 5 | 32–47 | 32–63 | 跳过 | 复用 IB1 | 继续累加 | 是 |
| 6 | 48–63 | 0–31 | 跳过 | 复用 IB0 | 新输出组初始化并累加 | 否 |
| 7 | 48–63 | 32–63 | 跳过 | 复用 IB1 | 继续累加 | 是 |

表格表达任务依赖和配置语义，不代表这些事件发生在连续周期或无气泡运行。IB 的实际释放还受 MAC/consumer ready 握手约束。

IFM 的逻辑有效数据量：6×6×64=2304 B。若每个 OFM depth group 都重新读取同一 IFM patch，4 组共 9216 B；若跨 OFM depth group 复用，只需装载一次 2304 B。这个 75% 减少是该示例中 IFM 有效数据需求的比较，不包含 Weight、Bias/Scale、对齐和 AXI Burst 开销。

### 8.5 复用阈值的非线性影响

**[示例]** S=32 时，D=64 满足双 IB 复用上限；D=65 不满足。只增加一个 IFM Channel，可能使跨 OFM depth group 的复用策略整体关闭。对 Cout 分成四组的情况，IFM 有效数据搬运可能从一次装载变为四次装载。

这不是说 D=65 的硬件计算量突然增加四倍；增加的是该复用策略不再成立后，IFM 可能需要重复装载的次数。实际事务量还受数据对齐、布局、边界和 DMA 实现影响。

## 9. Weight 与 Bias/Scale 的任务粒度

**[RTL]** TSU 提供 `first_ofd_o`，其条件由 OFM Z、IFM Z、Subkernel X/Y 是否均处于首位置组成。Block Dispatcher 使用该条件及算子类型，控制 Weight DMA、Bias/Scale DMA 等相关任务是否需要启动。

因此，Weight/Bias DMA 的任务粒度不必与每一个 MAC partial task 一一对应。`skip` 某个 Weight DMA 任务，不等于证明所有权重都长期驻留在一个完整 SRAM 中；Weight 仍可能由 DMA 和 decoder 按内部协议流式供应。

**[待验证]** 需要进一步追踪 WD DMA 的实际读取长度、压缩格式、WD buffer 的填充/消费握手、权重重启边界及 AXI 实际读事务，才能计算真实 Weight bytes。不能仅凭 `first_ofd_o` 推导总权重带宽。

## 10. MAC 内部 uTraversal：Depth-first 与 Part-kernel

TSU 生成的是 Block 级任务；MAC 内部还有自己的 uBlock 遍历。两层遍历不能混为一谈。

**[RTL]** `ethosu65_mac_utrav.sv` 根据 `kernel_weight_order` 等配置选择内部遍历方式。源码中的主要模式包括：

| 项目 | Depth-first | Part-kernel |
|---|---|---|
| Weight Order | `WEIGHT_DEPTH` | `WEIGHT_KERNEL` |
| 普通 W8 路径 IFM depth step | 32 | 16 |
| 四步遍历主要推进维度 | IFM depth 的 8-channel 组 | Kernel X/Y |
| 内部局部累加交换 | 与 IFM depth 四步边界有关 | 与 kernel 四步边界有关 |
| 设计影响 | 先完成输入深度方向的局部累加 | 先推进子核位置 |

**[示例]** 一个普通 INT8、32-channel IFM depth segment，在 Depth-first 的概念表示中可分成四个 8-channel 组：

```text
step 0: Cin  0..7
step 1: Cin  8..15
step 2: Cin 16..23
step 3: Cin 24..31
```

这只是帮助理解四步推进维度的逻辑示意，不是所有 uBlock 的固定正向读序列。RTL 还包含 `s_reverse_weight_order`、`nxt_trav_z`、`weight_cycle` 等状态，实际顺序可能反向推进。

Part-kernel 模式在内部四步中推进 Kernel X/Y，并通过前一遍历坐标等状态回到对应 kernel group 起点；末端不足四步时存在 bubble 处理。不同精度路径还可能包含额外子周期。

### 10.1 模式对 IFM 复用的影响

**[示例]** Cin=64、普通 INT8、Cout=64：

- Depth-first 的 IFM depth step 为 32，D=64 满足 D≤2S，因而可能使用双 IB 跨 OFM depth group 复用；
- Part-kernel 的 IFM depth step 为 16，D=64 大于 2S=32，该复用条件不成立。

若其他配置相同，Part-kernel 路径的 IFM 重复装载压力可能更大。但这不证明 Depth-first 在所有模型上都更快；Kernel 遍历、权重供应、尾步利用率和 pipeline stall 都会影响最终结果。

## 11. 数据复用发生在哪些层次

“数据复用”不是单一的 Stationary 策略，而是不同模块在不同时间尺度上避免重复搬运或重复读取。

| 层次 | 复用对象 | RTL 依据 / 限制 |
|---|---|---|
| TSU / IB | 同一空间区域的 IFM 跨 OFM depth group | `skip_dma_ifm_o`；普通 Conv、无 Kernel Split、D≤2S |
| MAC uTraversal / WD | Weight 按遍历模式供应给多个 uBlock | Weight Order 和内部 weight cycle 控制 |
| DPU Array | IFM/Weight 在阵列内部广播或分发 | 需结合 MAC 微架构与具体端口追踪 |
| MAC AI | 避免同一计算阶段重复读取相同 IFM 地址 | `i_dis_ifm_read` 等地址/位置判定逻辑 |
| DPU / AB | Partial Sum 保留并继续累加 | AB 读改写与最终输出控制 |
| 相邻空间 Block | Halo 数据跨 Block 保留 | 当前证据未确认通用机制 |
| 相邻算子 | 前一算子 OFM 直接成为后一算子 IFM | 不属于本篇已确认的 Tiling 复用结论 |

不要把以下概念混为一谈：

- IFM DMA 被跳过：表示当前 Block 不需要重新装载对应 IFM；
- MAC AI 重复读取抑制：表示内部读端口在特定条件下不重复发起相同读取；
- Weight stream 复用：表示权重数据供应和遍历之间的关系；
- AB Partial Sum 驻留：表示中间累加结果继续保存在累加缓冲中。

它们的对象、发生层次和握手条件都不同。

## 12. Block Size 与 Shared Buffer 约束

Block Size 不能只看张量的有效字节数，还必须考虑 IB/AB 的物理 Bank 覆盖、双缓冲方式、端口 mask、数据格式和 OB 固定占用。

**[RTL]** Shared Buffer 的真实组织与 IB/AB 地址映射应以 `ethosu65_pkg.sv`、`ethosu65_shared_pkg.sv`、IB writer、MAC AI 和 Adder Array 的地址生成逻辑为准。以下公式只是用于候选初筛的容量近似，不是完整 allocator，也不是 RTL legality checker。

### 12.1 IB 粗略容量估算

在普通 INT8、2×2 IFM layout 的简化条件下，可先估算：

```text
words_per_spatial_bank
    = ceil(IFM_H / 2) * ceil(IFM_W / 2) * ceil(Bi / 8)

bank_groups
    = ceil(words_per_spatial_bank / 128)
```

IB 的物理覆盖还需乘上每组空间 Bank 数和 Ping-Pong 结构。对 INT16/INT32、stride=2、IFM2、特殊格式不能直接照搬上述简式，必须使用实际 RTL 地址函数枚举 Bank/row。

### 12.2 AB 粗略容量估算

AB 保存的是累加格式数据，不是最终 INT8 OFM。其地址映射受输出 Block 尺寸、累加精度、AB 起点和 Bank 交错方式影响。I32、I40、F16 路径不能共用一个简单的连续 byte array 公式。

### 12.3 候选 Block Size 的容量比较

**[示例/粗估]** 设 IFM=32×32×64、OFM=32×32×64、3×3 SAME、stride=1、Bi=32、Bo=16。下面的数字仅作为旧版 256-MAC/特定布局假设下的粗略估算示例；由于当前 `logical(3).tar` 配置文件设置 `NUM_MACS=512`，不能把该表直接视为当前 512-MAC 配置的合法性结论。

| OFM Block H×W | 最大内部 IFM patch（未裁剪上界） | 资源趋势 |
|---|---|---|
| 2×2 | 4×4×32 | Block 数多，任务调度开销较多 |
| 4×4 | 6×6×32 | IFM patch 增大，空间 Block 数下降 |
| 8×8 | 10×10×32 | 进一步减少 Block 数，但 AB/IB 资源上升 |
| 16×16 | 18×18×32 | 对 IB/AB 容量压力明显增加 |
| 32×32 | 边界裁剪后不超过输入范围 | 单块资源需求可能超过片上存储能力 |

**[待验证]** 需要针对当前 512-MAC 配置重新枚举物理 Bank 地址、端口 mask 和每个精度的 AB layout，才能给出当前配置下的精确容量表。不要把“容量粗估通过”写成“硬件配置合法”。

## 13. Conv2D 的 Tiling 搬运量模型

对一个给定 OFM Block，IFM patch 大小由输出尺寸、stride、kernel、padding 和当前子核偏移共同决定。空间 Block 越小，Block 数越多，相邻 Block 的 Halo 重叠通常也越频繁；空间 Block 越大，单个 Block 对 IB/AB 的驻留需求越大。

对整幅图的 IFM 逻辑需求量，可以先按每个空间 Block 实际裁剪后的 IFM patch 面积求和，再乘以 IFM depth 和数据字节数。该值是“有效数据需求”的估计，不等于 AXI 总线字节数，因为尚未计入：

- 地址对齐和 Burst 边界造成的额外读取；
- Weight、Bias/Scale、Command 和 OFM 访问；
- Weight 压缩/解码造成的实际外存字节数；
- DMA 重试、等待、读响应缓冲和总线空闲周期；
- IFM 是否因跨 OFM depth group 复用而跳过重新装载。

### 13.1 计算量与理论下界

Conv2D 的数学 MAC 数量可以按输出元素、输入 Channel 和 Kernel 采样点计算。对 SAME padding，若统计数学定义中的所有卷积位置，应明确是否把 padding 位置的零乘加计入；若统计实际有效输入位置，则需要扣除落在 padding 区域的采样点。

理想计算时间下界可写为：

```text
T_compute >= MAC_count / effective_MACs_per_cycle
T_dma     >= actual_external_bytes / sustained_bus_bytes_per_cycle
T_total   >= max(T_compute, T_dma, T_weight, T_AO)
```

这只是理想下界模型。真实时间还包括启动/排空、Block 依赖、ready/valid 反压、pipeline bubble 和各缓冲区等待。MAC 峰值、OPS 和 MAC count 必须使用一致口径。

## 14. 编译器候选搜索：建议，不是 Vela 已确认实现

本节给出自研编译器可以采用的候选搜索流程。它是 `[建议]`，不是从 Ethos-U65 RTL 推导出的 Vela 算法，也不代表 Vela 已采用相同成本函数。

```mermaid
flowchart TD
    A["读取算子语义与硬件配置"]
    B["枚举 OFM Block / Weight Order / Kernel Split"]
    C["推导 IFM Patch、IFM Depth Step 和任务数"]
    D{"Bank、端口、字段和依赖是否合法？"}
    E["计算 IFM/Weight/OFM 搬运与 SRAM 占用"]
    F["估算 MAC、DMA、WD、AO 等阶段成本"]
    G["选择满足硬约束的候选"]
    H["生成布局、权重排列和命令配置"]
    I["Golden Model 与 RTL 验证"]

    A -->|"提供 shape、精度和硬件参数"| B
    B -->|"候选切分参数"| C
    C -->|"候选 patch、任务和地址范围"| D
    D -->|"不合法：淘汰该候选"| B
    D -->|"合法：进入成本估算"| E
    E -->|"数据搬运量与存储预算"| F
    F -->|"候选成本"| G
    G -->|"选定参数"| H
    H -->|"生成待验证配置"| I
```

### 14.1 节点说明

- **读取算子语义与硬件配置**：获得张量形状、算子参数、数据精度、MAC 数量、SRAM 容量和硬件限制。
- **枚举 OFM Block / Weight Order / Kernel Split**：产生候选空间 Block、输出深度 Block、权重顺序和子核分解配置。
- **推导 IFM Patch、IFM Depth Step 和任务数**：根据卷积几何和 TSU 规则计算输入覆盖范围、深度切分和 partial task 数。
- **Bank、端口、字段和依赖是否合法？**：检查地址映射、Bank mask、配置字段范围、缓冲区重叠和生产者/消费者依赖。
- **计算 IFM/Weight/OFM 搬运与 SRAM 占用**：估算各类数据的外存需求和片上存储占用。
- **估算 MAC、DMA、WD、AO 等阶段成本**：按计算量、总线带宽和反压等因素估算执行成本。
- **选择满足硬约束的候选**：淘汰非法配置，再按目标成本函数选择候选。
- **生成布局、权重排列和命令配置**：生成运行时需要的内存布局、权重组织和硬件命令。
- **Golden Model 与 RTL 验证**：验证数值正确性、配置合法性和周期级性能。

### 14.2 边/方向说明

1. `读取算子语义与硬件配置 → 枚举候选`：把模型形状、精度和目标硬件能力作为搜索输入。
2. `枚举候选 → 推导 IFM Patch、IFM Depth Step 和任务数`：为每个候选计算实际输入覆盖与任务分解。
3. `推导 → 合法性检查`：将候选的地址范围、任务关系和字段值送入 checker。
4. `合法性检查 → 枚举候选`：若候选不合法，淘汰当前候选并尝试下一组参数。
5. `合法性检查 → 搬运与 SRAM 估算`：只有通过硬约束的候选才进入成本评估。
6. `搬运与 SRAM 估算 → 阶段成本估算`：提供数据量和资源占用，作为 DMA/存储成本输入。
7. `阶段成本估算 → 候选选择`：提供各阶段的估计成本，供成本函数比较。
8. `候选选择 → 生成布局和命令配置`：将选定参数固化为实际可执行配置。
9. `生成布局和命令配置 → Golden Model 与 RTL 验证`：把生成结果送入功能和硬件验证流程。

### 14.3 图示边界

图中的搜索循环是建议的软件算法，不是 Ethos-U65 RTL 内部状态机，也不是已确认的 Vela 流程。实际成本函数、搜索剪枝、合法性规则和权重转换步骤需要自研编译器定义。

## 15. 对自研 NPU 的设计启示

以下均为 `[建议]`，不是 Ethos-U65 的 RTL 事实：

| 设计问题 | 可考虑的设计 | 需要承担的代价 |
|---|---|---|
| 谁决定 OFM Block | 软件/编译器选择 Block 上限，硬件生成坐标和尾块 | 编译器必须做配置合法性检查 |
| IFM Depth Step | 由硬件支持若干固定步长，软件选择模式 | 深度跨阈值可能造成复用效率突降 |
| IFM 双缓冲 | 允许下一段 IFM 装载与当前段 MAC 消费并行 | 需要明确 IB owner、ready/valid 和覆盖保护 |
| Kernel Split | 支持有限且明确的子核模式 | partial task 增加 AB 读改写和调度开销 |
| Weight Order | 让权重布局与 MAC 内部遍历协同 | 编译器权重转换和硬件解码紧密耦合 |
| AB 管理 | 显式定义初始化、累加、最终输出和释放 | 多精度地址映射与消费者反压较复杂 |
| 任务上下文 | 将算子语义、调度参数和 SRAM 布局参数分层 | 配置快照和并发任务隔离需要额外设计 |

对 NICE + Register Configuration 方案，建议把 Tiling 字段纳入完整任务上下文，并在配置阶段检查字段范围、Bank/端口合法性和资源依赖。配置返回值表示配置是否合法；执行结果、错误和中断语义独立定义。不要把硬件内部每个 partial task 都变成 CPU 需要逐个确认的操作。

## 16. 验证计划

| 测试场景 | 重点观察信号/行为 | 验证目标 |
|---|---|---|
| IFM depth = S、S+1、2S、2S+1 | `i_ib_reuse`、`i_ib_reuse_one_buffer`、`skip_dma_ifm_o` | 复用阈值边界正确 |
| OFM Channel 尾块 | `i_ofm_z_is_last`、`i_ofm_blk_depth_m1` | 尾通道尺寸正确 |
| OFM H/W 非整块 | `i_ofm_x/y_is_last`、Block width/height | 尾空间块裁剪正确 |
| 4×4 / 8×8 Kernel Split | Subkernel X/Y、kernel width/height | 子核偏移和尾子核尺寸正确 |
| 前置 IFM patch 为空 | `mac_acc_clr_enable`、`s_mac_acc_cleared` | 首个有效任务正确清累加器 |
| Depth-first 正反向遍历 | `s_reverse_weight_order`、`nxt_trav_z`、`weight_cycle` | Weight 与 IFM 对应关系正确 |
| Part-kernel 尾步 | Kernel X/Y、bubble 状态 | 不产生错误乘积或漏算 |
| 双 IB 复用与消费者反压 | IB valid/ready、DMA skip、MAC release | 不覆盖仍在使用的数据 |
| OFM depth group 切换 | AB valid/ready、`output_enable` | 最终累加完成后才允许输出 |
| 不同 NUM_MACS 配置 | elaboration 参数、uBlock 宏、端口数 | 配置变化后尺寸和吞吐假设仍成立 |

建议先建立软件地址枚举 checker，再开展 RTL 仿真。使用可区分的 IFM/Weight 数值，检查每个 DPU 输入对应关系；性能测试则分别记录 AXI beat、MAC active、DMA wait、IB/AB stall、bubble 和启动/排空时间。

## 17. RTL 源码定位索引

以下路径相对于 `logical/`，行号对应本次 `logical(3).tar` 解包后的文件。

| 文件 | 关键位置 | 本文使用的证据 |
|---|---|---|
| `config/ethosu65.yaml` | `NUM_MACS: 512` | 当前归档的配置值 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | Stripe 配置字段写入处 | OFM Block、Weight Order、Kernel Split 等字段 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv` | 182–202 | Subkernel 和 IFM depth step 选择 |
| 同上 | 213–250 | 各维 last 判定及尾块尺寸 |
| 同上 | 252–365 | TSU 遍历推进逻辑 |
| 同上 | 366–397 | 普通 Conv 判断、IB 复用条件、IFM DMA skip |
| 同上 | 441–575 | IFM 起点、padding、Block 尺寸及深度 |
| 同上 | 577–599 | `i_last_mac_blk`、累加清除和 `output_enable` |
| 同上 | 646 | `first_ofd_o` 生成 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_blk_dispatch.sv` | 任务 dispatch 相关逻辑 | IFM/Weight/Bias-Scale 等任务启动条件 |
| `ethosu65_mac/verilog/ethosu65_mac_utrav.sv` | Weight Order、遍历状态和 weight cycle 逻辑 | Depth-first / Part-kernel 内部遍历 |
| `ethosu65_mac/verilog/ethosu65_mac_ai.sv` | IFM 读地址及重复读取抑制逻辑 | MAC 内部 IFM 读取控制 |
| `ethosu65/verilog/ethosu65_pkg.sv` | uBlock、配置参数和 MAC 数量相关定义 | 参数化硬件组织 |
| `shared/verilog/ethosu65_shared_pkg.sv` | IFM 地址布局函数 | IB 地址映射，需结合 Memory Architecture 专题理解 |
| `ethosu65_mac/verilog/ethosu65_mac_adder_array.sv` | AB 地址与累加路径 | Partial Sum 存储和累加布局 |

## 18. 结论与待验证边界

**[RTL]** Ethos-U65 的 Tiling 是软件 Stripe 配置与硬件 TSU 遍历相结合的方案。软件提供 OFM Block 上限、Weight Order、Kernel Split 和张量参数；TSU 生成 OFM/IFM/Subkernel 维度上的 Block；Block Dispatcher 分派任务；MAC 内部再按 uBlock 和 Weight Order 遍历。

**[RTL]** 对普通 Conv2D、无 Kernel Split 的路径，TSU 存在跨 OFM depth group 的 IFM 复用条件：IFM depth 不超过两倍 IFM depth step 时可使用该复用策略；不超过一步时可单缓冲复用。该策略通过 `skip_dma_ifm_o` 影响后续 OFM depth group 的 IFM DMA 任务。

**[推断]** Block Size 是多目标折中：较小 Block 会增加任务数和空间 Halo 重复；较大 Block 会增加 IFM patch、AB 和其他片上资源压力。最佳 Block Size 不能仅按 MAC 峰值或有效张量字节数确定。

**[待验证]**

1. 当前 `NUM_MACS=512` 配置下，所有 uBlock 尺寸、IB/AB Bank 映射和容量估算需重新按参数展开核对。
2. Vela 实际如何搜索 OFM Block、Weight Order 和 Kernel Split，需查看对应编译器源码及生成命令流。
3. 相邻空间 Block 的 Halo 是否存在额外缓存/复用，需沿完整数据路径和波形确认。
4. Weight DMA 的真实字节数、压缩率、重启范围和 WD buffer 的驻留边界，需继续追踪 DMA/decoder 握手。
5. 所有 Block Size 的合法性必须通过实际地址枚举、Bank mask、字段范围和 RTL assertion 验证。
6. 本文未进行 RTL 仿真，所有性能数字若未明确标为示例/推演，不得视为实测周期或实际带宽。

本篇只讨论单个算子内部的 Tiling 与数据复用。跨算子数据直通、融合和生产者/消费者生命周期不在本篇结论范围内。
