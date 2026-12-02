# Arm Ethos-U65 NPU 指令集框架与设计分析

**依据**为 Arm Ethos-U65 NPU TRM，r0p0，Issue 06，文档号 `102023_0000_06_en`。页码为手册印刷页码。重点覆盖第 3 章、§4.2–4.3 与 §4.6–4.9。本文把可观察的命令语义和推测的设计动机分开。 [Arm 原版手册](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2)

## 1. 指令集在系统中的位置

Ethos-U65 把一次推理分区编译为顺序命令流。主机通过 APB 寄存器提交命令流及运行时数据基址，NPU 通过 DMA 取命令。命令流写入张量、算子、缓冲区等内部状态，再发出计算、搬运、等待和通知命令。硬件将一次计算命令指定的输出 stripe 分成多个 block，并为这些 block 调度取数、运算和写回。 [TRM §3.1、§3.3.2–3.3.3、§4.6](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=75)

| 层次 | 接口与职责 |
| --- | --- |
| 编译器 | 把受支持的图分区降级成 kernel stripe，选择张量布局、block 尺寸、内部缓冲分区和依赖，生成命令流和打包常量。Vela 按目标架构及 MAC 配置生成命令流。 |
| 主机驱动 | 设置 `QBASE0/1`、`QSIZE`、`QCONFIG` 和所需的 region 基址及访问配置，经 `CMD` 启动，读取 `STATUS` 或处理 IRQ。`QREAD` 提供命令流读取偏移。 |
| 命令流 | 以 `NPU_SET_*` 更新当前配置，以 `NPU_OP_*` 启动任务、等待或向主机报告进度。 |
| 硬件执行 | 接收并分发任务，遍历 block，自动触发 IFM、权重、bias/scale 和 OFM 等专用 DMA 通道，并驱动权重解码器、MAC 和输出单元。 |

[TRM §4.2–4.3](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=28) · [Arm Vela 集成说明](https://arm-software.github.io/CMSIS-Ethos-U/main/general/index.html)

## 2. 编码与配置状态

### 2.1 命令字

两种格式都从 4 字节对齐地址开始。首字的低 16 位是命令标识，高 16 位是命令参数。以下以表 4-107 及同节示例为准。

| 格式 | 首字低半字 | 参数与附加字 | 总长度 |
| --- | --- | --- | --- |
| `cmd0` | `[15:10]=000000`，`[9:0]=opcode` | `[31:16]=param` | 4 B |
| `cmd1` | `[15:10]=010000`，`[9:0]=opcode` | `[31:16]=param`，紧跟 32 位 payload | 8 B |

以 32 位字的数值表示，卷积示例里的 `SET_OFM_BLK_WIDTH_M1(3)` 为 `0x00030115`，`SET_WEIGHT_BASE(0x400)` 为 `0x00004020, 0x00000400`。对标成 `extu_47_32` 或 `exts_47_32` 的字段，参数提供高 16 位，payload 提供低 32 位，分别按无符号或有符号 48 位解释。长度、scale 等字段各自有定义，例如 `SET_OFM_SCALE` 的参数是 shift，payload 是 scale。 [TRM §4.6，表 4-107、4-110、4-111](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=75)

### 2.2 状态按功能组织

| 状态组 | 典型命令和语义 |
| --- | --- |
| IFM / IFM2 / OFM | `*_BASE0..3`、`*_STRIDE_X/Y/C`、`*_REGION`、精度、布局、零点和尺寸。对外部张量，地址由 region 基址加 tile 偏移，再按布局和 stride 计算。最多四个空间 tile 分别设置起始偏移。IFM2 另有按 H/W/C 广播、标量广播和交换操作数次序的控制。 |
| kernel 几何 | `SET_IFM_PAD_*`、`SET_IFM_UPSCALE`、`SET_KERNEL_*_M1`、`SET_KERNEL_STRIDE`。后者同时携带 stride、dilation、权重遍历次序及 kernel 分解选择。 |
| 权重与量化 | 权重流与 bias/scale 流各有 region、offset 和 length。精度状态指定有符号性、布局和舍入等模式，配合累加器格式、输入/输出 scale 与零点、激活和夹紧范围。 |
| 分块与并行 | `SET_OFM_{WIDTH,HEIGHT,DEPTH}_M1` 描述 stripe，`SET_OFM_BLK_{WIDTH,HEIGHT,DEPTH}_M1` 描述 block。另有 `SET_PARALLEL_MODE`、`SET_IFM_IB_END`、`SET_IFM2_IB_START`、`SET_AB_START` 和 `SET_BLOCKDEP`。 |
| 用户 DMA | `SET_DMA0_{SRC,DST}_REGION` 选择目标空间及 stride 模式，配合 `SRC/DST/LEN/SIZE0/SIZE1/SKIP0/SKIP1` 描述 1D、2D 或 3D 搬运。region 字段还可选择内部空间，例如将 LUT 装入共享缓冲。 |

`SET` 完成时写入相应状态，后续相关 kernel 使用新状态，直到它被覆盖。已经开始的 kernel 继续使用其原有配置。因此命令流能在早先的计算仍运行时配置下一条计算，并能在状态有效时省略重复写入。 [TRM §4.3、§4.6.2、表 4-110 至 4-111](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=78)

## 3. 执行命令与同步

下表用 `cmd0` 的 10 位 opcode 表示。指令按接收顺序处理，完成时点依各自语义而定。

| Opcode | 命令 | 参数与执行语义 |
| --- | --- | --- |
| `0x002` | `NPU_OP_CONV` | 以当前状态启动一个卷积或反卷积 stripe，参数为 0。 |
| `0x003` | `NPU_OP_DEPTHWISE` | 启动深度卷积类 stripe，参数为 0。 |
| `0x005` | `NPU_OP_POOL` | 表 4-110 明列参数 0 为 MaxPool，1 为 AveragePool。 |
| `0x006` | `NPU_OP_ELEMENTWISE` | 表 4-110 明列 0–6 为 Mul、Add、Sub、Min、Max、LReLU、ABS。 |
| `0x010` | `NPU_OP_DMA_START` | 等到 DMA 能接收描述符后入队即完成。用户通道为 0。 |
| `0x011` | `NPU_OP_DMA_WAIT` | `k=0/1`，等待用户 DMA 未完成描述符数降到不超过 `k`，完成的结果已经写入内存。 |
| `0x012` | `NPU_OP_KERNEL_WAIT` | `n=0..3`，等待未完成 kernel 数降到不超过 `n`。可放在 DMA 前，避免搬运覆盖仍被前序 kernel 读取的区域。 |
| `0x001` | `NPU_OP_IRQ` | 先前任务完成时将 mask 写入状态高位并报告 IRQ，保持运行；报告时后续任务可能已经开始。 |
| `0x000` | `NPU_OP_STOP` | 先前任务完成后进入停止态并报告 IRQ。之后的命令即使已缓冲，也尚未启动。 |

计算命令为非阻塞，结果张量写入内存时才算完成。`DMA_START` 在队列满时阻塞，成功接收描述符后命令流即可继续。用户 DMA 有两个描述符位置，可用 `WAIT #1` 表达只需等到队列剩至多一个任务的情形，前提是编译器已验证消费者依赖的数据届时可用。`WAIT #0` 对应等待该类任务排空。手册将输入数据未准备好就启动 operation 的情况定义为 `UNPREDICTABLE`。 [TRM §4.6.1–4.6.4](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=77)

### 3.1 Kernel 间的块依赖

`NPU_SET_BLOCKDEP`（`0x12F`）的 `k` 为 0–3。按 §4.9 的定义，当前 kernel 的第 `n` 个 IFM 块读开始前，上一个 kernel 的 OFM 块写可以仍有至多 `max(k−n, 0)` 个未完成。于是 `k=0` 要求当前 kernel 的块读等到前一 kernel 的块写全部完成。较大的 `k` 允许早期读与前序尾部写重叠，必须根据真正的数据覆盖范围选择。

图 4-2 中，A 有五个块 A0–A4，B0 受卷积窗口影响需要 A1 写回。取 `k=3` 时，B0 可在 A0、A1 已写回且还有三个 A 块未完成时读入，B1 需等 A2，B2 需等 A3，B3 需等 A4。普通 Conv2D 的同一 OFM 块还可能遍历多个 IFM 深度块，每次遍历都计作一个 block operation。调度器需要按真实访问顺序和地址范围推导依赖。 [TRM §4.9，图 4-2](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=109)

## 4. 命令怎样映射到数据通路

### 4.1 Stripe、block 与共享缓冲

一条计算命令处理一个 OFM stripe。硬件按深度、横向、纵向的次序推进 OFM block，边界可执行部分 block。Conv2D 为每个 OFM block 遍历所需的 IFM 深度块，硬件可以由输出 block 尺寸、卷积核、stride、dilation 和 upscale 推导 IFM 空间需求。编译器要为当前配置选择合法的 block 形状和共享缓冲边界。

SHRAM 内可放 IFM/IFM2、累加/输出缓冲与 LUT。IFM 的 IB0/IB1 和累加的 ACC0/ACC1 可用于双缓冲，上一块在消费或写出时可准备后续块。bank 边界能随 stripe 改变。256 和 512 MAC/cycle 配置分别有 48 KB 和 96 KB SHRAM，block 合法性还受并行模式、最低块尺寸和对齐约束。涉及宽度上界时，§4.9 给出整体框架的 1–64 范围，Issue 06 的 `SET_OFM_BLK_WIDTH_M1` 参数表则列为 0–31，生成命令时应对目标实现复核。 [TRM §4.2.11、§4.6.4、§4.9](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=107)

### 4.2 布局、权重与输出处理

NHWC 便于与外部框架交换，NHCWB16 按 16 个通道组织一组，手册描述了跨层处理中读入转换及最终输出的反向转换。张量描述中的字节 stride、tile 基址、精度及布局共同决定访存方式。权重由专用通道流入解码器，采用无损压缩，对零序列编码，非零值借助 Golomb–Rice 编码与可配置查找表。权重还按解码及计算所需的顺序打包。输出单元负责 bias、scale、舍入、激活等处理，卷积可用逐输出通道 scale/bias。`ACTIVATION_MIN/MAX` 可做夹紧，LUT 可实现特定非线性变换。

算子能力表与 opcode 表分属两个层次。例如全连接向量积可用 1×1 Conv2D 表达，紧凑 NHWC 的 Reshape 可以只重新解释形状。8、16、32 位的支持范围随操作而异，手册给出的 8×16 位吞吐为 8×8 位的一半。 [TRM §3.1.1、§3.3.5–3.3.7、§4.7–4.8](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=86)

### 4.3 手册卷积示例的执行顺序

§4.6 给出 256 MAC 配置、输入 `8×8×16`、卷积核 `2×2`、stride `2×2`、输出 `4×4×16` 的例子。下面按阶段概括，省略设置项。

1. 配置 DMA 源 region 0 和目标 region 1，将 736 B 权重搬到目标偏移 `0x400`，随后执行 `DMA_START #0`。
2. 在搬运期间配置 OFM stripe/block 均为 `4×4×16`，设置 SHRAM 边界、卷积核、权重和 scale 地址、布局、零点和输出夹紧等状态。
3. 设置 IFM 在 region 1 的偏移 `0`、OFM 偏移 `0x6e0`。NHWC 的 IFM `stride_C/X/Y` 分别为 `1/16/128` B，OFM 为 `1/16/64` B。
4. 执行 `DMA_WAIT #0`，保证权重已经能被读取，再发出 `SET_BLOCKDEP #3`、`CONV #0` 和 `STOP #65535`。本例只有一个 kernel，重点是 DMA 到计算的依赖。

该顺序把等待尽量推迟到消费者之前，DMA 搬运可以覆盖一部分配置开销。 [TRM §4.6，pp. 75–77](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=75)

## 5. 设计动机与代价

下列动机是根据公开接口和数据流作出的工程推断。

| 设计 | 可能的收益 | 代价或约束 |
| --- | --- | --- |
| **细粒度配置，粗粒度启动** | 一条启动命令可驱动整个 stripe，固定功能单元内的空间与通道迭代由硬件完成。多个算子族共享张量、量化等描述，连续任务可复用相同状态。 | 单独的启动字无法解释完整操作。反汇编、调试和验证需要追踪此前状态，也要验证新配置和在途任务之间互不干扰。 |
| **4/8 B 两种命令长度** | 控制、零点和小范围配置通常只取一个字，大偏移、stride、scale 按需加第二个字。两种长度都以 4 B 对齐，前端按简单格式位判定取字步数。 | 解码器仍要检查保留编码和 payload 截断。首次配置一个复杂 stripe 时会有一串 `SET`，小任务更容易受提交和配置开销影响。 |
| **驱动交基址，编译器交偏移** | 运行时可通过更换 region 基址绑定不同 scratch 或张量缓冲，编译期确定的相对布局可保持稳定。region 同时关联访问配置，便于按数据用途组织内存流量。 | 可迁移性受 region 数量、既定相对布局、地址范围和访问配置约束。 |
| **显式 SHRAM 划分，硬件遍历 block** | 编译器可根据整层的形状、位宽和片上容量选 tile 与 bank 分区。硬件自动处理块内访问和边界，减少逐块命令开销。 | block 过小会增加边界与重复读开销，过大会压缩双缓冲和重叠空间。吞吐配置变化也会影响合法形状与容量预算。 |
| **DMA 和 kernel 异步，显式等待与有限块依赖** | 能重叠权重准备、当前计算和下一阶段的部分访存。有限的 `BLOCKDEP` 用少量状态表达相邻 kernel 的流水约束。 | 编译器需要追踪真实读写区间，验证 RAW/WAR/WAW 及缓冲重用。不能表达或无法证明安全的重叠需要更保守的等待。 |
| **固定功能算子与融合后处理** | 卷积、池化及逐元素覆盖常见推理运算，内联重定标、舍入、夹紧和激活可减少中间张量往返。压缩权重与通道分块也有机会降低数据供给压力。 | 算子能力受精度组合、布局、权重顺序和舍入语义约束。新算子通常需要合法的 lowering 或由运行时安排其他执行后端。 |

对自研 NPU，最值得先写进规范的是**任务何时采样配置、何时入队、何时写回可见**，以及 DMA、kernel 和同一缓冲区复用分别由谁建立依赖。可用参考执行器先验证三个场景：预取权重与计算重叠、相邻层存在卷积窗口块依赖、DMA 复用仍被 kernel 访问的缓冲。之后再用实际模型衡量命令字节数、等待周期、外存流量与 SHRAM 峰值，决定哪些配置保留在 ISA 里、哪些交给硬件推导。

## 6. Issue 06 的核对点

- §4.6 首段的 “16-bit commands” 与随后的 32/64 位存储格式容易混淆。低 16 位用于标识命令，最短编码占一个 32 位字。
- §4.6.5 的 `bits[15:14] = 1` 容易误读成两个 bit 均置位。表 4-107 与示例 `0x4020` 一致表明该字段取值 `01₂`。
- §4.6.2 的表 4-109 标题仍写作 non-blocking，正文和表中完成条件描述的是 blocking。`DMA_START` 的阻塞点在描述符入队。
- §4.6.3 写作 `NPU_OP_SET_BLOCKDEP`。表 4-110 和 §4.9 使用 `NPU_SET_BLOCKDEP`。表 4-110 的 `0x185` 重用了 `NPU_SET_IFM_PRECISION` 名称，字段描述指向 IFM2。
- §4.8 的逐元素能力还提到 CLZ、移位等操作，§4.6 的 `ELEMENTWISE` 参数表只明列 0–6。本文按表列出已明确的编码，对这些扩展操作的具体编码留待目标工具链或更新的规范确认。
- 表 4-111 的 DMA 3D 总长度说明出现 `DMA_SIZE2`，同章配置项列的是 `DMA0_SIZE0` 与 `DMA0_SIZE1`。实现兼容编码器时应以目标工具链或实现复核计数语义。

[TRM §4.6、§4.8、§4.9](https://documentation-service.arm.com/static/6305f99ffc87ea23a5e0a8f2#page=75)
