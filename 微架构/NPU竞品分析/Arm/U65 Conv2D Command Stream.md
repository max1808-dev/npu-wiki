---
title: Arm Ethos-U65 Conv2D Command Stream 指令清单
source: Arm Ethos-U65 NPU Technical Reference Manual, Issue 06, Section 4.6, pp. 75–76
tags:
  - NPU
  - Arm
  - Ethos-U65
  - Command-Stream
  - Conv2D
---

# Arm Ethos-U65 Conv2D Command Stream 指令清单

## 1. 文档说明

本文整理 Arm Ethos-U65 NPU Technical Reference Manual 第 75～76 页给出的 Conv2D Command Stream 示例，按命令在示例中的出现顺序列出指令，并说明各指令的参数和作用。

示例网络参数：

| 项目 | 参数 |
|---|---|
| IFM 输入尺寸 | 8 × 8 × 16 |
| Weight Tensor | 16 × 2 × 2 × 16 |
| Kernel | 2 × 2 |
| Stride | 2 × 2 |
| OFM 输出尺寸 | 4 × 4 × 16 |
| MAC 数量 | 256 |

> 注意：Command Stream 中的 `cmd0` 是 32-bit 命令，不带额外 Payload；`cmd1` 是 32-bit 命令，后面还跟一个 32-bit Payload。命令的低 16 bit 用于标识命令及格式，高 16 bit 是命令参数。Payload 中的地址偏移、Stride 和长度以 Byte 为单位。

## 2. DMA 数据搬运配置

这一阶段设置 DMA 源地址、目标地址和传输长度，然后提交 DMA 任务。

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 1 | `0x0130` | `NPU_SET_DMA0_SRC_REGION` | 0 | — | 设置 DMA 源地址使用的 Region。本例选择 Region 0。 |
| 2 | `0x4030` | `NPU_SET_DMA0_SRC` | 0 | `0x00000000` | 设置 DMA 源地址偏移。本例从源 Region 的偏移 0 开始读取。 |
| 3 | `0x0131` | `NPU_SET_DMA0_DST_REGION` | 1 | — | 设置 DMA 目标地址使用的 Region。本例选择 Region 1。 |
| 4 | `0x4031` | `NPU_SET_DMA0_DST` | 0 | `0x00000400` | 设置 DMA 目标地址偏移，即目标 Region 内偏移 1024 Bytes。 |
| 5 | `0x4032` | `NPU_SET_DMA0_LEN` | 0 | `0x000002E0` | 设置 DMA 传输长度，本例为 736 Bytes。 |
| 6 | `0x0010` | `NPU_OP_DMA_START` | 0 | — | 提交 DMA 传输任务。该命令完成表示 DMA Descriptor 已入队，不代表数据传输已经结束。 |

## 3. NPU 内部计算 Buffer 配置

这一阶段设置 OFM 计算 Block，以及 IFM Buffer 和 Accumulator Buffer 在 Shared Buffer 中的边界。

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 7 | `0x0116` | `NPU_SET_OFM_BLK_HEIGHT_M1` | 3 | — | 设置 OFM Block 高度，实际高度为 `3 + 1 = 4`。 |
| 8 | `0x0115` | `NPU_SET_OFM_BLK_WIDTH_M1` | 3 | — | 设置 OFM Block 宽度，实际宽度为 `3 + 1 = 4`。 |
| 9 | `0x0117` | `NPU_SET_OFM_BLK_DEPTH_M1` | 15 | — | 设置 OFM Block 深度，实际深度为 `15 + 1 = 16` 个 Channel。 |
| 10 | `0x010D` | `NPU_SET_IFM_IB_END` | 10 | — | 设置 IFM 双缓冲 IB0、IB1 在 Shared Buffer 中的结束位置，单位为 KB。 |
| 11 | `0x012D` | `NPU_SET_AB_START` | 30 | — | 设置 Accumulator 双缓冲 ACC0、ACC1 在 Shared Buffer 中的起始位置，单位为 KB。 |
| 12 | `0x0124` | `NPU_SET_ACC_FORMAT` | 0 | — | 设置 Accumulator 格式。0 表示 32-bit 整数格式。 |

说明：

- `M1` 表示配置值为实际尺寸减 1。
- IFM Buffer 用于保存输入特征图 Block。
- Accumulator Buffer 用于保存计算过程中的累加结果。
- Shared Buffer 是 NPU 内部多个 Buffer 使用的共享存储空间。

## 4. Conv2D 输入处理及卷积核配置

这一阶段配置 IFM 放大、Padding、Kernel 尺寸和 Stride 等计算参数。

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 13 | `0x0107` | `NPU_SET_IFM_UPSCALE` | 0 | — | 设置 IFM 放大模式。0：不放大；1：2×2 最近邻插值；2：2×2 插零。 |
| 14 | `0x0100` | `NPU_SET_IFM_PAD_TOP` | 0 | — | 设置 IFM 上方 Padding，本例为 0。 |
| 15 | `0x0101` | `NPU_SET_IFM_PAD_LEFT` | 0 | — | 设置 IFM 左侧 Padding，本例为 0。 |
| 16 | `0x0103` | `NPU_SET_IFM_PAD_BOTTOM` | 0 | — | 设置 IFM 下方 Padding，本例为 0。 |
| 17 | `0x0102` | `NPU_SET_IFM_PAD_RIGHT` | 0 | — | 设置 IFM 右侧 Padding，本例为 0。 |
| 18 | `0x0121` | `NPU_SET_KERNEL_HEIGHT_M1` | 1 | — | 设置卷积核高度，实际高度为 `1 + 1 = 2`。 |
| 19 | `0x0120` | `NPU_SET_KERNEL_WIDTH_M1` | 1 | — | 设置卷积核宽度，实际宽度为 `1 + 1 = 2`。 |
| 20 | `0x0122` | `NPU_SET_KERNEL_STRIDE` | 7 | — | 配置 X/Y Stride、Weight Order、Dilation 和 Kernel Split Size 等字段。参数 7 不是表示 Stride 为 7。 |

### 4.1 `NPU_SET_KERNEL_STRIDE` 的 Bitfield

本例 Param = 7，即低位二进制为 `0b000000000111`。

| Bit | 含义 | 本例值 | 解释 |
|---|---|---:|---|
| bit[0] | X Stride 低位 | 1 | 与扩展位共同编码 X Stride。 |
| bit[1] | Y Stride 低位 | 1 | 与扩展位共同编码 Y Stride。 |
| bit[2] | Weight Order | 1 | 选择 part-kernel-first weight order。 |
| bit[3] | X Dilation - 1 | 0 | X 方向不进行 dilation。 |
| bit[4] | Y Dilation - 1 | 0 | Y 方向不进行 dilation。 |
| bit[5] | Kernel Split Size | 0 | 选择 kernel split size = 8。 |
| bit[8:6] | X Stride 扩展位 | 0 | 与 bit[0] 共同编码 X Stride。 |
| bit[11:9] | Y Stride 扩展位 | 0 | 与 bit[1] 共同编码 Y Stride。 |

因此，本例 X/Y Stride 均为 2，X/Y Dilation 均为 1。

## 5. Weight 和 Scale 地址配置

这一阶段配置 Weight Stream 和 Scale Stream 的起始偏移、长度及 Region。

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 21 | `0x4020` | `NPU_SET_WEIGHT_BASE` | 0 | `0x00000400` | 设置 Weight Stream 起始偏移为 `0x400`，即 1024 Bytes。 |
| 22 | `0x4021` | `NPU_SET_WEIGHT_LENGTH` | 0 | `0x000002E0` | 设置 Weight Stream 长度为 736 Bytes。 |
| 23 | `0x0128` | `NPU_SET_WEIGHT_REGION` | 1 | — | 设置 Weight Stream 使用 Region 1。 |
| 24 | `0x4022` | `NPU_SET_SCALE_BASE` | 0 | `0x000002E0` | 设置 Scale Stream 起始偏移为 `0x2E0`，即 736 Bytes。 |
| 25 | `0x4023` | `NPU_SET_SCALE_LENGTH` | 0 | `0x000000A0` | 设置 Scale Stream 长度为 160 Bytes。 |
| 26 | `0x0129` | `NPU_SET_SCALE_REGION` | 0 | — | 设置 Scale Stream 使用 Region 0。 |

本例地址配置：

- Weight：Region 1，Offset `0x400`。
- Scale：Region 0，Offset `0x2E0`。

## 6. 激活函数配置

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 27 | `0x0125` | `NPU_SET_ACTIVATION` | 0 | — | 设置激活函数类型。0：None/ReLU；3：Tanh；4：Sigmoid；`0x10+n`：使用 LUT。 |
| 28 | `0x0126` | `NPU_SET_ACTIVATION_MIN` | 0 | — | 设置激活结果下限裁剪值，本例为 0。 |
| 29 | `0x0127` | `NPU_SET_ACTIVATION_MAX` | 255 | — | 设置激活结果上限裁剪值，本例为 255。 |

## 7. IFM 和 OFM Tensor 尺寸配置

这一阶段设置输入、输出 Tensor 的维度，以及 IFM Tile 尺寸和地址 Region。

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 30 | `0x0112` | `NPU_SET_OFM_HEIGHT_M1` | 3 | — | 设置 OFM 高度，实际为 4。 |
| 31 | `0x0111` | `NPU_SET_OFM_WIDTH_M1` | 3 | — | 设置 OFM 宽度，实际为 4。 |
| 32 | `0x0113` | `NPU_SET_OFM_DEPTH_M1` | 15 | — | 设置 OFM 深度，实际为 16。 |
| 33 | `0x0104` | `NPU_SET_IFM_DEPTH_M1` | 15 | — | 设置 IFM Channel 数量，实际为 16。 |
| 34 | `0x0109` | `NPU_SET_IFM_ZERO_POINT` | 128 | — | 设置 IFM 量化 Zero Point。 |
| 35 | `0x010B` | `NPU_SET_IFM_HEIGHT0_M1` | 7 | — | 设置 IFM Tile 0 的高度，实际为 8。 |
| 36 | `0x010C` | `NPU_SET_IFM_HEIGHT1_M1` | 7 | — | 设置 IFM Tile 1 的高度，实际为 8。 |
| 37 | `0x010A` | `NPU_SET_IFM_WIDTH0_M1` | 7 | — | 设置 IFM Tile 0 和 Tile 2 的宽度，实际为 8。 |
| 38 | `0x010F` | `NPU_SET_IFM_REGION` | 1 | — | 设置 IFM 地址访问使用 Region 1。 |

说明：

- `IFM_DEPTH_M1` 描述输入 Tensor 的 Channel 深度。
- `IFM_HEIGHT0/1_M1` 和 `IFM_WIDTH0_M1` 描述 IFM Tile 的空间尺寸。
- `IFM_REGION` 指定 IFM 地址计算使用的 Region。

## 8. IFM 输入地址及步长配置

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 39 | `0x4000` | `NPU_SET_IFM_BASE0` | 0 | `0x00000000` | 设置 IFM Tile 0 的起始地址偏移。 |
| 40 | `0x4001` | `NPU_SET_IFM_BASE1` | 0 | `0x00000000` | 设置 IFM Tile 1 的起始地址偏移。 |
| 41 | `0x4002` | `NPU_SET_IFM_BASE2` | 0 | `0x00000000` | 设置 IFM Tile 2 的起始地址偏移。 |
| 42 | `0x4003` | `NPU_SET_IFM_BASE3` | 0 | `0x00000000` | 设置 IFM Tile 3 的起始地址偏移。 |
| 43 | `0x4006` | `NPU_SET_IFM_STRIDE_C` | 0 | `0x00000001` | 设置 IFM Channel 方向的字节步长，本例为 1 Byte。 |
| 44 | `0x4004` | `NPU_SET_IFM_STRIDE_X` | 0 | `0x00000010` | 设置 IFM X 方向的字节步长，本例为 16 Bytes。 |
| 45 | `0x4005` | `NPU_SET_IFM_STRIDE_Y` | 0 | `0x00000080` | 设置 IFM Y 方向的字节步长，本例为 128 Bytes。 |

本例 IFM 为 8×8×16、UINT8、NHWC，因此：

- `Stride_C = 1 Byte`
- `Stride_X = 16 × 1 = 16 Bytes`
- `Stride_Y = 8 × 16 × 1 = 128 Bytes`

## 9. OFM 输出地址及步长配置

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 46 | `0x0118` | `NPU_SET_OFM_ZERO_POINT` | 128 | — | 设置 OFM 量化 Zero Point。 |
| 47 | `0x011B` | `NPU_SET_OFM_HEIGHT0_M1` | 3 | — | 设置 OFM Tile 0 的高度，实际为 4。 |
| 48 | `0x011C` | `NPU_SET_OFM_HEIGHT1_M1` | 3 | — | 设置 OFM Tile 1 的高度，实际为 4。 |
| 49 | `0x011A` | `NPU_SET_OFM_WIDTH0_M1` | 3 | — | 设置 OFM Tile 0 和 Tile 2 的宽度，实际为 4。 |
| 50 | `0x011F` | `NPU_SET_OFM_REGION` | 1 | — | 设置 OFM 地址访问使用 Region 1。 |
| 51 | `0x4010` | `NPU_SET_OFM_BASE0` | 0 | `0x000006E0` | 设置 OFM Tile 0 的起始偏移，为 1760 Bytes。 |
| 52 | `0x4011` | `NPU_SET_OFM_BASE1` | 0 | `0x00000000` | 设置 OFM Tile 1 的起始偏移。 |
| 53 | `0x4012` | `NPU_SET_OFM_BASE2` | 0 | `0x00000000` | 设置 OFM Tile 2 的起始偏移。 |
| 54 | `0x4013` | `NPU_SET_OFM_BASE3` | 0 | `0x00000000` | 设置 OFM Tile 3 的起始偏移。 |
| 55 | `0x4016` | `NPU_SET_OFM_STRIDE_C` | 0 | `0x00000001` | 设置 OFM Channel 方向的字节步长，本例为 1 Byte。 |
| 56 | `0x4014` | `NPU_SET_OFM_STRIDE_X` | 0 | `0x00000010` | 设置 OFM X 方向的字节步长，本例为 16 Bytes。 |
| 57 | `0x4015` | `NPU_SET_OFM_STRIDE_Y` | 0 | `0x00000040` | 设置 OFM Y 方向的字节步长，本例为 64 Bytes。 |

本例 OFM 为 4×4×16、UINT8、NHWC，因此：

- `Stride_C = 1 Byte`
- `Stride_X = 16 × 1 = 16 Bytes`
- `Stride_Y = 4 × 16 × 1 = 64 Bytes`

## 10. 数据精度、同步、计算和停止

| 序号 | Command Code | 指令名称 | Param | Payload | 功能说明 |
|---:|---|---|---:|---:|---|
| 58 | `0x0114` | `NPU_SET_OFM_PRECISION` | 0 | — | 设置 OFM 数据类型和格式。本例为 unsigned 8-bit、NHWC。 |
| 59 | `0x0105` | `NPU_SET_IFM_PRECISION` | 0 | — | 设置 IFM 数据类型和格式。本例为 unsigned 8-bit、NHWC。 |
| 60 | `0x0011` | `NPU_OP_DMA_WAIT` | 0 | — | 等待 DMA 通道的未完成 Descriptor 数量降至 0，确保 DMA 写入完成。 |
| 61 | `0x012F` | `NPU_SET_BLOCKDEP` | 3 | — | 设置相邻 Kernel Operation 之间的 Block Dependency 参数。 |
| 62 | `0x0002` | `NPU_OP_CONV` | 0 | — | 启动 Conv2D 计算，使用之前配置的 IFM、Weight、Scale、Accumulator 和 OFM 参数。 |
| 63 | `0x0000` | `NPU_OP_STOP` | 65535 | — | 停止 NPU 命令流，更新 BASE_STATUS 并向 CPU 产生 IRQ。 |

## 11. 指令分类汇总

| 功能类别 | 指令数量 | 主要作用 |
|---|---:|---|
| DMA 配置与启动 | 6 | 配置外部数据搬运 |
| 内部 Buffer 配置 | 6 | 配置 IFM、Accumulator 和计算 Block |
| Conv2D 参数配置 | 8 | 配置 Kernel、Stride、Padding |
| Weight/Scale 配置 | 6 | 配置权重和量化参数地址 |
| 激活函数配置 | 3 | 配置激活类型和裁剪范围 |
| Tensor 尺寸配置 | 9 | 配置 IFM、OFM 和 Tile 尺寸 |
| IFM 地址配置 | 7 | 配置输入地址和步长 |
| OFM 地址配置 | 12 | 配置输出地址和步长 |
| 精度、同步与执行 | 6 | 配置精度、同步、计算和停止 |
| **合计** | **63** | |

## 12. 阅读 Command Stream 时需要注意的规则

1. **M1 编码**：名称带 `M1` 的尺寸字段通常采用实际尺寸减 1 的编码方式，解码时需要加 1。
2. **BASE 与 REGION**：BASE 给出相对于 Region 的地址偏移；需要结合对应 REGION 配置理解地址。
3. **STRIDE**：描述 Tensor 不同维度之间的字节偏移。
4. **PRECISION**：部分精度配置采用 Bitfield，不能简单地把 Param 当成精度数值。
5. **cmd0**：32-bit 命令，不带额外 Payload。
6. **cmd1**：32-bit 命令，后面跟随一个 32-bit Payload。
7. **DMA_START 与 DMA_WAIT**：DMA_START 提交 Descriptor；DMA_WAIT 用于等待指定数量的 Descriptor 完成，两者不能混为一谈。
8. **OP_CONV**：启动卷积 Kernel 的命令。此前的 SET 命令主要用于配置计算所需参数。
9. **BLOCKDEP**：用于描述相邻 Kernel Operation 的 Block 级依赖关系，不是周期数，也不是简单的算子等待计数。

## 13. 参考资料

- Arm, *Arm Ethos-U65 NPU Technical Reference Manual*, Document ID: 102023_0000_06_en, Issue 06.
- Section 4.6, “Command stream”, printed pages 75–76：Conv2D Command Stream 示例。
- Section 4.6.4, “cmd0 commands”：cmd0 命令定义。
- Section 4.6.5, “cmd1 commands”：cmd1 命令定义。
- Section 4.9, “Block based operation”：Block 调度与依赖关系。
