Ethos-U65 的 **BLOCKDEP 让后一个 kernel 的 IFM 读取在安全时提前启动**，从而减少层间流水线空档。Vela 的 **cascading** 通过滚动缓冲降低中间张量的存储需求。**硬件直通**还可以省掉经张量内存的一写一读，但需要额外的数据回送和调度支持。

# BLOCKDEP 如何控制层间重叠

设 A 写输出特征图（OFM），B 读同一份数据作为输入特征图（IFM）。`NPU_SET_BLOCKDEP k` 为 B 设置块依赖。按 TRM 的编号，B 的第 n 次 IFM 块读取（n 从 0 开始）启动时，A 最多还可有 `max(k - n, 0)` 次 OFM 块写未完成。k 为 0 时，B 的首块读要等 A 的所有 OFM 块写完成。普通 Conv2D 中，同一个 OFM 块可以对应多个沿输入通道分块的 IFM 读取，这些分别计入块操作。 [Arm U65 TRM，第 108–109 页](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=108)

TRM 的例子里，A 有 A0～A4 五块。B0 因卷积窗口边界需要等 A1 写完，此时 A2～A4 三块仍可未完成，所以可设 `k = 3`。B1 开始时最多允许两块未完成，即至少等 A2 写完。到 B3 时，A 的未完成写必须归零。阈值允许 B 启动后，调度仍受缓冲和流水线资源约束。 [Arm U65 TRM，第 109–111 页](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=109)

Vela 在生成寄存器命令流时选择块依赖。U65 r0p0 RTL 中，`ethosu65_cc_tsu_reg_bank_stripe.sv:279` 接收每个 stripe 的配置，`ethosu65_cc_tsu.sv:183` 对上一 stripe 的未完成块计数与当前 IFM 块计数求和，再与 `blockdep` 比较。当前 IFM 块计数的更新条件可看同文件第 298 行。 [Vela 低层 API 说明](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/API.md)

# 三种优化各自省掉什么

| 机制 | 数据如何交接 | 主要收益 |
| - | - | - |
| BLOCKDEP | A 写 OFM，B 在所需块可用后从张量内存读 IFM | 减少层间等待和流水线空档 |
| Vela cascading | A、B 交替按条带运行，复用张量内存中的滚动缓冲 | 缩小中间张量占用。缓冲分配在 SRAM 时可避免该部分 DRAM 往返 |
| 卷积层间硬件直通 | A 的最终量化输出经内部回送或专用通路进入 B 可用的局部缓冲 | 可省掉中间结果经张量内存的一写一读 |

这里的张量内存是 OFM、IFM 地址指向的 SRAM 或 DRAM。TRM 所说的内部 Shared buffer 则容纳 IFM 块、累加器、输出流缓冲和 LUT。查看波形时，先确认讨论的是哪一级存储。Vela 旧版级联实现会检查消费者数量、是否需要完整特征图以及内存预算。 [Arm U65 TRM Shared buffer](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=109) · [Vela 级联调度源码](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.12.49_2.2.0/ethosu/vela/cascade_builder.py)

# 为什么通用卷积直通有成本

**滑窗要保留数据。** 对步长为 1 的 3×3 Conv2，算下一行时要重用上一窗口里的两行。行缓冲可以直接接住 Conv1 的输出，容量和带宽随特征图宽度、通道布局以及 stride、dilation 等条件变化。残差分支或多个消费者还会延长数据的存活时间。

**MAC 资源要在两层间分配。** 共用一套 MAC 时，可以先算 Conv1 的一块，再切到 Conv2，但回送路径要保留中间激活，并处理权重切换、布局与量化。给两层分别分配 MAC 可以流式并行，两层算量不匹配时则容易出现一侧等待另一侧。对于已经能用 SRAM 滚动缓冲的网络，要将可省的本地访存与这些新增成本一起比较。 [FPGA 卷积资源划分研究](https://arxiv.org/abs/1607.00064)

## 小规模快路径

两个 1×1 Conv 串联时，假设 Conv1 对一个像素输出 16 个 INT8 通道，逻辑中间数据只有 16 字节。若 Conv2 所需通道已经齐全，而且硬件能保留并回送量化结果，共用一套 MAC 也可以按像素或小块依次计算两层。适用范围取决于**需要同时保留的中间数据量**、数据布局、权重切换成本和计算阵列利用率。16 字节是示例中的逻辑数据量，实际缓冲还可能受对齐和分块约束。

# NVDLA 与已有实现

**NVDLA v1** 的 fused mode 能把卷积输出流式送到 SDP 等后处理单元。两个普通 Conv2D 串联时，公开流水线走 `Conv1 → SDP → SRAM/DRAM → CDMA → CBUF → Conv2`。CBUF 缓存从 CDMA 收到的输入和权重。 [NVDLA 架构与 fused mode](https://nvdla.org/hw/v1/hwarch.html) · [NVDLA CDMA 与流水线](https://nvdla.org/hw/v1/ias/unit_description.html)

**跨卷积融合已有实例。** MICRO 2016 的 FPGA 原型对 VGGNet-E 前五层卷积做跨层分块，使用 362 KB 片上存储，将该实验每张图的片外流量从 77 MB 降到 3.6 MB。这个结果量化的是片外流量，局部缓存承担了跨层交接和复用。 [Fused-Layer CNN Accelerators](https://www.petermilder.com/assets/pdf/papers/16micro.pdf)

# 如何在 U65 上区分三种收益

1. **查命令流。** 在支持对应选项的 Vela 编译路径上，用 `--verbose-register-command-stream` 查看 B 前的 `NPU_SET_BLOCKDEP`。可用默认配置与 `--max-block-dependency 0` 对照，同时核对 block 配置和内存地址。

2. **看时间。** 比较 A 最后一次 OFM 块写完成与 B 首次 IFM 块读启动的时间，并核对 B 首次读取依赖的 A 块已写完。越早启动体现的是调度重叠。

3. **看地址与字节数。** 观察中间结果是否仍经过张量内存，以及地址是否按条带回绕复用。分别统计 SRAM 和 DRAM 的读写量。只有确认 B 已消费该结果，同时张量内存没有对应的写和读，才能把这部分收益归于内部直通。 [Vela 命令行选项](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/OPTIONS.md)
