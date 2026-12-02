# 自研 NPU 指令集与控制接口设计

> **文档状态：** 架构方案设计稿  
> **版本：** 0.6  
> **日期：** 2026-12-02  
> **设计范围：** 自研嵌入式 NPU；CPU 通过 Nuclei NICE 或 MMIO 控制 NPU；算子以 INT8 Conv2D、INT32 ReLU、Conv2D+ReLU 融合为验证对象。  
> **参考资料：** Arm Ethos-U65 TRM Issue 06、`logical/` 中对应 NPU RTL、Nuclei NACC v1.0.8、Nuclei NICE Extension。

## Change History

| 版本    | 日期         | 修改内容                                                                                                                   |
| ----- | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| draft | 2026-12-02 | 创建初始版本。                                                                                                                |


---

## 1. 概述

本设计定义 CPU 与 NPU 之间的控制接口、任务参数组织方式、数据访问约定、任务执行语义、同步机制和异常报告机制。设计对象不是单独的 Conv2D 或 ReLU 算子编码，而是覆盖算子从准备、提交、数据搬运、计算、写回到完成回收的完整执行接口。

本文包含三种可选控制方案：

- **方案 A：NICE + Descriptor，NPU-centric。** CPU 通过 NICE 配置 Descriptor 地址和任务控制信息，并通过算子指令提交任务，NPU 读取 Descriptor，自主完成任务解析、DMA 调度、计算派发和结果报告。
- **方案 B：NICE + Register Configuration，CPU-centric。** CPU 通过 NICE 指令逐项写入 NPU 配置寄存器，再通过 NICE START 启动任务；CPU 负责算子顺序和 Tile 级任务调度，NPU 负责单个任务内部的数据搬运和计算。
- **方案 C：MMIO + Register Configuration。** CPU 通过普通 Load/Store 访问 NPU 的 MMIO 寄存器，完成配置、启动、状态查询和中断处理。该方案作为独立的第三种控制接口，与两种 NICE 方案并列比较。

方案 A 与方案 B 均基于 NICE。两者的区别在于任务参数的组织形式及 CPU/NPU 之间的调度职责，而不是 CPU-NPU 接口类型。两种 NICE 方案的自定义指令统一采用 `nx.npu.*` 命名空间。方案 C 才是传统 MMIO 设备控制方式，不使用 NICE 自定义指令。

三种方案均假设 NPU 具备独立的数据搬运通路。NICE 指令或 MMIO 负责控制面交互，Tensor、Weight、Bias 等大块数据通过 NPU DMA 或等效的设备总线主设备访问系统内存。NICE ICB 访存路径不等同于独立 NPU DMA Master。

## 2. 指令集设计目标与范围

### 2.1 三个设计层次

| 层次 | 设计目标 | 需要定义的内容 |
|---|---|---|
| 功能层 | CPU 能够向 NPU 提交任务、提供参数、启动计算并获取结果 | 指令/寄存器接口、算子选择、参数传递、提交语义、状态和异常 |
| 数据通路层 | CPU 可访问的系统内存、NPU 内部 SRAM、DMA 与计算单元之间形成明确的数据路径 | 地址空间、DMA 描述、Tensor 布局、Buffer 分配、Cache 一致性 |
| 执行调度层 | NPU 内部 DMA、计算单元和不同算子任务尽可能并行，减少等待及中间数据搬运 | Tile/Stripe、双缓冲、任务队列、依赖关系、资源仲裁和完成条件 |

### 2.2 算子执行生命周期

指令集按照算子执行生命周期划分为六类功能。

| 编号 | 功能类别 | 主要职责 | 核心问题 |
|---|---|---|---|
| F1 | 数据传输 | 在系统内存和 NPU 本地存储之间搬运 IFM、Weight、Bias、Scale、OFM | 谁发起传输；DMA 是否独立；地址属于哪个空间 |
| F2 | 任务配置 | 描述算子类型、Tensor、Shape、Stride、Padding、量化和激活参数 | 逐项配置还是 Descriptor；配置何时生效 |
| F3 | 任务提交 | 将算子或一批算子提交给 NPU | 提交接受与任务完成是否为同一时点 |
| F4 | 任务调度 | 管理算子、Tile、DMA、计算资源及任务依赖 | CPU 调度还是 NPU 调度；如何 overlap |
| F5 | 状态管理 | 获取运行、完成、错误状态并回收任务记录 | 轮询、GPR 返回值还是中断 |
| F6 | 异常处理 | 检测非法参数、地址错误、DMA 故障、资源冲突和计算错误 | 错误定位、输出有效性、排空和恢复 |

### 2.3 功能边界

以 Conv2D、ReLU 及其融合执行模式建立控制接口：

| 算子            | 语义                                     | 说明                                            |
| ------------- | -------------------------------------- | --------------------------------------------- |
| Conv2D        | INT8 输入、INT8 权重、可选 INT32 Bias、INT32 输出 | Batch=1、Groups=1、Dilation=1；NHWC 输入输出，权重 OHWI |
| ReLU          | INT32 输入、INT32 输出                      | `Y[i] = max(X[i], 0)`                         |
| Conv2D + ReLU | Conv2D 输出饱和到 INT32 后执行 ReLU            | 融合结果与独立 Conv2D 后接 ReLU 逐元素一致                  |

当前算子范围包括 Conv2D 和 ReLU 两个基础算子，并支持 Conv2D+ReLU 融合执行模式。量化输出、DepthwiseConv、Pooling、Elementwise、Concat、Transpose 等算子的接口在扩展时另行定义。

## 3. 指令集与硬件接口设计因素

### 3.1 控制面与数据面分离

控制面负责描述任务、配置设备、提交执行、查询状态和处理异常；数据面负责真正搬运 Tensor 并向计算单元供数。

```text
                    CPU / Runtime / Driver
                              |
             +----------------+----------------+
             |                                 |
       控制面接口                         内存与数据准备
      NICE 或 MMIO                    Tensor / Weight / Bias
             |                                 |
             v                                 |
       NPU Control Unit <----------------------+
             |
       Descriptor / Register State
             |
       Scheduler / Command Control
             |
       +-----+-----------------------+
       |                             |
    NPU DMA                      Compute Engine
       |                             |
       +---------- NPU SRAM ----------+
                     |
                  NPU DMA
                     |
               System Memory
```

NICE 用于提交地址、标量参数和控制操作，不用于逐字传输大规模 Feature Map。若 NPU 需要在 CPU 执行期间独立搬运数据，SoC 必须为 NPU DMA 提供可访问系统内存的总线主设备接口，并完成地址转换、访问权限、仲裁和一致性设计。

### 3.2 地址空间

指令和 Descriptor 中的地址字段必须明确地址空间，不能使用语义不明的通用 `addr`。

| 地址类型 | 使用主体 | 含义 | 典型对象 |
|---|---|---|---|
| CPU Virtual Address（VA） | CPU 软件和 MMU | C 指针及 CPU 程序使用的虚拟地址 | 模型数据、Descriptor 的 CPU 指针 |
| System DMA Address | NPU DMA | NPU DMA 可访问的系统地址；可能是 PA，也可能是 IOVA | DDR、系统 SRAM、共享 SRAM |
| NPU Local Address | NPU 内部 DMA/计算单元 | NPU 内部 SRAM 或本地 Buffer 地址 | IFM、Weight、Accumulator、OFM Buffer |
| NPU Register Address | 控制逻辑 | NPU 控制寄存器地址或索引 | DMA、Scheduler、算子配置寄存器 |

CPU VA 不应默认直接交给 NPU DMA。CPU 指针经过 MMU 映射后，NPU DMA 通常需要 PA 或 IOVA。若系统采用 IOMMU，驱动必须通过 DMA 映射接口取得设备地址。

共享 SRAM 或 DDR 可以由 CPU 与 NPU 访问同一物理存储单元，但两侧的地址数值不一定相同。NPU Local SRAM 也不一定映射到 CPU 地址空间。地址别名、访问权限和可见性规则属于 SoC 内存映射定义。

### 3.3 NPU 内部 Buffer 管理

NPU SRAM 不只是一个供数据临时存放的存储空间，还决定算子之间能否直接传递中间结果、DMA 与计算能否并行，以及不同任务能否安全复用空间。

以 `Conv2D A -> Conv2D B -> ReLU C` 为例，A 的输出可以留在 NPU SRAM，B 直接读取 A 的输出，ReLU 再处理 B 的结果。若中间 Tensor 每次都写回 DDR 并重新读取，将增加总线流量和执行延迟。

Buffer 管理涉及：

- Buffer 的起始地址、容量、Bank 和对齐；
- Tensor 的数据布局、物理步长和 Tile 范围；
- Buffer 生命周期及生产者/消费者关系；
- 双缓冲或多缓冲的所有权；
- DMA 与计算单元对 SRAM Bank/端口的访问冲突；
- 上游任务完成后何时允许下游读取或复用空间。

编译器/runtime 负责逻辑内存规划和生命周期分析，NPU 硬件负责按地址访问、执行冲突检查和必要的资源仲裁。当前设计可以由软件显式提供 Local Address；自动分配可以作为后续扩展。若硬件采用固定 SRAM 分区，接口也必须明确各分区的用途、容量和复用限制。

### 3.4 DMA 设计因素

DMA 描述至少需要覆盖以下字段。

| 字段 | 含义 | 设计要求 |
|---|---|---|
| `src_addr` / `dst_addr` | 源地址和目的地址 | 必须带有明确的地址空间语义 |
| `length` | 总传输字节数 | 定义单位，检查地址加长度溢出 |
| `data_format` | 数据元素格式 | INT8、INT16、INT32 等 |
| `src_stride` / `dst_stride` | 源/目的行或平面步长 | 支持非连续 Tensor |
| `row_bytes` / `rows` | 行长度和行数 | 支持二维传输 |
| `src_space` / `dst_space` | 地址空间标识 | 区分系统地址和 NPU Local Address |
| `completion` | 是否产生完成事件 | 用于 DMA/计算依赖 |
| `dependency` | 前置任务或事件 | 用于流水线调度 |

DMA 的基础能力包括一维连续、二维行步长、多描述符链式传输、传输完成事件、错误地址记录，以及 DMA 与计算并行。是否需要多套物理 DMA Engine，取决于系统带宽、SRAM Bank/端口、IFM/Weight 读流量和 OFM 写流量，而不是单纯由通道数量决定。

### 3.5 配置采样与任务生命周期

配置寄存器或 Descriptor 必须具有明确的采样时点。任务运行过程中，软件修改下一任务的配置不能影响当前任务已经使用的参数。

至少需要定义以下时点：

1. CPU 完成配置或写好 Descriptor；
2. CPU 发布任务；
3. NPU 接受任务并锁存必要配置；
4. NPU 开始 DMA；
5. NPU 开始计算；
6. NPU 完成结果写回；
7. NPU 发布完成状态；
8. CPU 读取任务终态，并按 Job 回收机制释放完成记录及相关软件资源。

NPU 接受任务不代表计算完成；计算完成也不一定代表外部内存写回完成。任务完成的定义应以所有相关 DMA 写响应成功为准。

### 3.6 Tile、Stripe 与调度粒度

算子可按完整 Tensor、Stripe 或 Tile 作为提交和执行单位。提交粒度越粗，CPU 控制开销越低；粒度越细，软件对调度和内存复用的控制越精细，但 CPU 交互次数和任务管理成本也会上升。

Arm Ethos-U65 采用命令流与 Stripe/Block 机制：计算命令启动一个 OFM Stripe，硬件继续遍历 Block；编译器负责选择 Stripe/Block 尺寸和内部缓冲分区。NACC 文档展示软件配置算子形状、DMA 地址和分块参数，再由设备执行对应任务。两者都说明，Tile 规划与硬件执行可以分层，不要求 CPU 为每个 MAC 或内部微操作发指令。

### 3.7 DMA、计算与算子间 Pipeline

单算子内部流水线和跨算子流水线是不同能力。

**单算子内部流水线**可以通过双缓冲重叠 IFM/Weight 加载、MAC 计算和 OFM 写回：

| 时间 | DMA | Compute | Store |
|---|---|---|---|
| T1 | 加载 Tile 0 到 A | 空闲 | 空闲 |
| T2 | 加载 Tile 1 到 B | 计算 Tile 0 | 空闲 |
| T3 | 加载 Tile 2 到 A | 计算 Tile 1 | 写回 Tile 0 |
| T4 | 加载 Tile 3 到 B | 计算 Tile 2 | 写回 Tile 1 |

**跨算子流水线**要求上游 Tile 的输出能够在完整算子结束前交给下游消费，并且依赖关系和 SRAM 生命周期可被证明安全。若 A、B、C 共用唯一计算单元，它们不能同时执行 MAC，但 DMA、计算和写回仍可交错重叠。

实现跨算子 Tile Pipeline 需要任务依赖、块级完成事件、Buffer 所有权、资源仲裁和失败传播。单纯采用 Descriptor 并不会自动产生这些能力。

### 3.8 同步、完成与中断

接口需要区分：

- **请求被接受**：NPU 已经接收任务；
- **任务运行中**：DMA 或计算仍在进行；
- **任务完成**：结果写回已经完成；
- **任务错误**：任务执行失败，可能存在部分写回；
- **任务回收**：软件已读取终态并释放完成记录。

同步接口可以在算子完成后返回状态；异步接口则在接受任务后快速返回 Job ID，之后通过 STATUS/WAIT 或中断获取完成结果。中断只用于通知有事件，不应代替状态寄存器或错误记录。

### 3.9 Cache 一致性与内存顺序

若 CPU Cache 与 NPU DMA 不硬件一致，软件需要在提交前 Clean 输入、权重和 Descriptor 对应的 Cache Line；NPU 写回后，CPU 读取结果前需要按平台规则 Invalidate。还需要硬件内存屏障保证数据准备先于任务提交、任务完成先于结果读取。

RISC-V `FENCE` 用于约束内存访问顺序，不能替代 Cache Clean/Invalidate。编译器的 `memory` clobber 也不能替代硬件屏障或 Cache 维护。

### 3.10 异常和错误语义

错误类别至少包括：

| 错误类别 | 例子 | 需要记录的信息 |
|---|---|---|
| Descriptor Error | 版本、长度、保留位错误 | Descriptor 地址、字段和错误码 |
| Parameter Error | Shape、Stride、Padding、Tile 越界 | 算子类型、参数错误码 |
| Address Error | 地址越界、地址空间错误、权限不足 | 故障地址、读写属性 |
| Alignment Error | 地址不满足 DMA 或元素对齐 | 出错地址、要求对齐值 |
| DMA Error | 总线读错、写错、超时 | DMA 通道、源/目的地址、传输进度 |
| Resource Error | SRAM、Bank 或队列资源不足 | 资源类型、请求量 |
| Dependency Error | 上游失败或依赖事件无效 | Producer/Consumer 任务 |
| Compute Error | 内部状态机或 ECC 错误 | 单元、Tile 和内部错误码 |

参数错误应尽量在输出写入前发现。执行期间发生 DMA/计算错误时，输出可能已经部分写入；失败任务的输出应标记为无效。若软件要求原子性，需要临时 Buffer 和成功后的提交机制，不能假设硬件能够自动回滚。

NICE/ICB 访问异常与 NPU 内部错误码必须区分。NICE 多周期访存错误可能进入 CPU 的 Load Access Fault 路径并抑制 GPR 回写，不一定能转换为普通 `rd` 状态码。

## 4. 参考架构与实现依据

### 4.1 Arm Ethos-U65：命令流驱动的设备自主执行

Ethos-U65 将一次推理分区编译为顺序命令流。主机通过 APB 寄存器配置命令流基址、大小和运行时 Region 信息，再启动设备；NPU 通过命令 DMA 读取命令流。

命令流包含两类主要命令：

- `NPU_SET_*`：更新 IFM、IFM2、OFM、Weight、量化、Stripe/Block、DMA 和依赖等配置状态；
- `NPU_OP_*`：启动 Conv、Depthwise、Pool、Elementwise、DMA、WAIT、IRQ 和 STOP 等操作。

TRM 中的 `cmd0` 为 4 字节，`cmd1` 为 8 字节，第二种格式带附加 32 位 payload。配置命令更新状态，后续相关 Kernel 使用新状态；已经启动的 Kernel 继续使用原有配置。

Ethos-U65 的 DMA_START 在描述符成功入队后即可继续命令流；DMA_WAIT 等待未完成 DMA 数量下降；KERNEL_WAIT 等待未完成 Kernel 数量下降；BLOCKDEP 用于表达相邻 Kernel 的块级依赖。计算命令非阻塞，结果真正写入内存时才算完成。

`logical/` RTL 的静态对照显示：命令 Parser 解析命令字并向 TSU 发送配置；TSU 使用 Stripe 配置 FIFO/Bank 保存在途配置；IFM/IFM2/OFM 访问逻辑根据 Stripe 中的 Region 和基址信息产生地址；DMA 和 Kernel 的 WAIT 分别跟踪未完成任务；TSU 还执行 BLOCKDEP 与 SHRAM 边界检查。

这些机制说明，NPU-centric 不只是把参数放入内存。其完整实现还需要命令取读、解析、配置快照、任务队列、DMA 调度、依赖管理、缓冲区冲突检查和完成管理。

### 4.2 Nuclei NICE：CPU 自定义指令接口

NICE 定义 CPU 自定义指令与协处理单元之间的请求/响应机制。32 位指令采用 R-type 字段组织，`funct3` 的 `xd/xs1/xs2` 位声明目的和源寄存器是否有效；`funct7` 与 major opcode 的可用位受目标核的 MAC、FPU、Pair 和译码配置影响。

NICE 请求通过 `nice_req_valid/ready` 握手，携带指令、源操作数和特权信息。响应可采用单周期或多周期路径。多周期响应支持阻塞或非阻塞模式，具体能力和在途深度必须以目标核配置为准。

NICE 还允许多周期指令通过 ICB 借用 CPU LSU 进行内存访问。访存期间 `nice_mem_holdup` 会影响后续 CPU Load/Store。该机制适合协处理单元访问少量或结构化数据，不等价于独立 NPU DMA Master。

因此，本设计中的 NICE 指令用于控制 NPU，不把 Tensor 大块搬运建立在 NICE ICB 逐次访存上。

### 4.3 Nuclei NACC：设备寄存器编程模型

NACC v1.0.8 是设备编程接口示例。驱动经 ICB/AHBL 写入寄存器，配置 Conv/Pool/Activation 模式、Shape、DMA 地址、偏移、长度、分块和 SRAM 参数，最后通过 `NACC_CTRL.START` 启动。

手册列出的寄存器包括 `NACC_CTRL`、`NACC_KERNEL`、`NACC_IN_FM`、`NACC_OUT_FM`、`NACC_PADDING`、DMA 地址和长度寄存器、Batch/SRAM/切分/广播参数、量化参数及中断状态。设备通过 DMA 搬运数据，计算单元处理后再将结果写回。中断事件包括 ICB Bus Read Error、ICB Bus Write Error 和完整传输完成。

NACC 的设备寄存器模型可作为 CPU-centric 配置方式的参考，但 NACC 文档本身并未定义其通过 NICE 接入的指令映射。本设计方案 B 是将 NACC 式寄存器配置语义映射到 NICE 指令；方案 C 则保留传统 MMIO 访问方式。

## 5. 方案 A：NICE + Descriptor（NPU-centric）

### 5.1 总体结构

CPU/runtime 在 NPU 可访问的内存中构造 Descriptor，通过 NICE 指令提交 Descriptor 地址。NPU 在 CONFIG 阶段读取并检查 Descriptor；算子指令提交后，NPU 根据已锁存的 Context 生成 DMA 任务并驱动计算单元。CPU 不逐项控制算子内部 DMA，也不逐 Tile 发出控制指令。

```text
CPU Runtime
   |
   | 构造 Descriptor / 做 DMA 映射 / Cache Clean
   |
   | NICE: nx.npu.config(desc_addr, desc_size)\n    | NICE: nx.npu.conv2d
   v
NPU Control
   |
   | Descriptor Fetch / Validate
   v
NPU Scheduler
   |
   +---- DMA: IFM / Weight / Bias / Scale
   |
   +---- Compute: Conv2D / ReLU / Fused
   |
   +---- DMA: OFM Writeback
   |
   v
DONE / ERROR -> Completion Status + IRQ -> CPU reads status and error information
```

### 5.2 Descriptor 组织

采用固定长度的算子 Descriptor。每条记录长度为 128 B，首地址按 64 B 对齐。字段布局为候选 ABI，最终偏移和保留位由软件与 RTL 联合冻结。

| 字节偏移   | 字段                               | 说明                       |
| ------ | -------------------------------- | ------------------------ |
| 0      | `abi_version`（u16）               | Descriptor ABI 版本        |
| 2      | `record_size`（u16）               | 当前记录大小，例如 128 B          |
| 4      | `op_type`（u16）                   | 1=Conv2D，2=ReLU          |
| 6      | `flags`（u16）                     | bit0=Conv2D 融合 ReLU，其余保留 |
| 8      | `ifm_addr`（u64）                  | 系统 DMA 地址                |
| 16     | `weight_addr`（u64）               | 系统 DMA 地址                |
| 24     | `bias_addr`（u64）                 | 系统 DMA 地址，0 表示无 Bias     |
| 32     | `ofm_addr`（u64）                  | 系统 DMA 地址                |
| 40–95  | Shape/Kernel/Stride/Padding/Tile | 14 个 u32，字段顺序在 ABI 中固定   |
| 96–127 | Reserved                         | 写零，供后续扩展                 |

ReLU 记录复用公共记录格式：`ifm_addr` 表示 INT32 输入，`ofm_addr` 表示 INT32 输出，偏移 40 的字段表示元素数，其余算子专用字段置零。记录必须声明地址语义；地址字段定义为 System DMA Address，不是 CPU VA，也不是 NPU Local Address。

Descriptor ABI 应固定小端字节序、字段宽度、对齐、总长度和保留位规则。软件结构体必须通过 `_Static_assert` 检查大小和字段偏移，不能依赖编译器默认 Padding。地址宽度应与 SoC DMA 地址能力匹配；RV32 CPU 可以通过两个 32 位字段表达 64 位设备地址，但 Descriptor 指针本身仍受 XLEN 和 CPU 可访问地址范围限制。

### 5.3 NICE 指令接口：Context Configuration + Operation

方案 A 使用 `nx.npu.*` 作为自定义指令命名空间。`nx.npu.config` 读取并校验一个完整算子任务 Descriptor，将其锁存到内部待执行配置槽；`nx.npu.conv2d` 或 `nx.npu.relu` 将该配置提交为一个 Job。CONFIG 的 GPR 返回值只表示配置有效性，不返回 Context ID。

当前方案定义一个待执行配置槽。配置槽中最多保存一个尚未提交的有效 Context。算子指令成功接受任务后，硬件将配置快照转入 Job 上下文并释放待执行配置槽，因此软件可以继续配置和提交后续任务，而不必等待前一个 Job 完成。Job 队列和完成记录的深度由硬件能力参数定义。

#### 5.3.1 指令定义

| 指令 | 汇编格式 | 输入操作数 | 输出操作数 | 功能 |
|---|---|---|---|---|
| `nx.npu.config` | `nx.npu.config rd, rs1, rs2` | `rs1`：Descriptor System DMA Address；`rs2`：Descriptor 字节长度 | `rd`：配置结果 | 读取、校验并锁存完整任务上下文 |
| `nx.npu.conv2d` | `nx.npu.conv2d rd` | 待执行配置槽中的有效 Conv2D Context | `rd`：Job ID 或拒绝码 | 提交 Conv2D 执行 |
| `nx.npu.relu` | `nx.npu.relu rd` | 待执行配置槽中的有效 ReLU Context | `rd`：Job ID 或拒绝码 | 提交 ReLU 执行 |
| `nx.npu.status` | `nx.npu.status rd, rs1` | `rs1`：Job ID | `rd`：Job 状态 | 查询指定 Job 状态 |
| `nx.npu.wait` | `nx.npu.wait rd, rs1` | `rs1`：Job ID | `rd`：完成状态 | 等待指定 Job 进入终态 |

CONFIG 不返回 Context ID。软件通过“配置成功后紧接对应算子执行指令”的顺序使用唯一待执行配置槽。CONFIG 成功后，在该 Context 被算子指令消费之前，不得再次执行 CONFIG；否则新配置可能覆盖尚未提交的上下文。算子指令成功接受 Job 后，配置槽自动释放，允许配置下一项任务。

#### 5.3.2 `nx.npu.config` — Configure Task Context

**Instruction format**

```asm
nx.npu.config rd, rs1, rs2
```

| 字段 | 定义 | 说明 |
|---|---|---|
| `rd` | Output | 配置有效性结果 |
| `rs1` | Input | Descriptor 首地址，System DMA Address |
| `rs2` | Input | Descriptor 长度，单位 Byte |

**Operation**

```text
desc_addr = X[rs1]
desc_size = X[rs2]

if CONFIG_SLOT_VALID:
    X[rd] = NPU_CFG_BUSY
else:
    descriptor = NPU_FETCH_DESCRIPTOR(desc_addr, desc_size)

    if descriptor_fetch_failed:
        X[rd] = NPU_CFG_INVALID
    else if descriptor_format_or_parameter_invalid:
        X[rd] = NPU_CFG_INVALID
    else:
        NPU_LATCH_TASK_CONTEXT(descriptor)
        CONFIG_SLOT_VALID = 1
        X[rd] = NPU_CFG_VALID
```

配置结果定义如下：

| 返回值 | 符号 | 含义 |
|---:|---|---|
| `0` | `NPU_CFG_INVALID` | Descriptor 读取失败、格式非法或参数不合法 |
| `1` | `NPU_CFG_VALID` | 完整任务上下文已成功校验并锁存 |
| `2` | `NPU_CFG_BUSY` | 待执行配置槽已有尚未提交的有效 Context |

CONFIG 不启动 IFM、Weight、Bias 等计算数据搬运，也不启动计算。Descriptor Fetch 属于配置阶段的控制信息读取。配置有效不代表任务已经提交或执行完成。

配置有效表示 Descriptor 格式、算子参数、地址范围、对齐及静态资源约束均通过检查。若硬件采用资源预留机制，则 VALID 还表示所需配置资源已成功预留；若不预留运行期 SRAM/队列资源，则这些动态资源不足情况由算子提交指令返回拒绝码。

#### 5.3.3 `nx.npu.conv2d` / `nx.npu.relu` — Operation Submission

**Instruction format**

```asm
nx.npu.conv2d rd
nx.npu.relu   rd
```

算子执行指令不重新传递 Tensor 地址和算子参数；这些信息来自待执行配置槽中的完整任务上下文。执行指令检查配置槽有效性及 Descriptor 中的 `op_type`，匹配后创建 Job，并将配置快照转入 Job 上下文。

`rd` 返回值定义如下：

| 返回值 | 符号 | 含义 |
|---:|---|---|
| `0` | `NPU_JOBID_INVALID` | 未配置有效 Context、算子类型不匹配或执行队列无可用空间，任务未被接受 |
| `1..MAX_JOB_ID` | Job ID | Job 已被 NPU 接受并进入执行队列 |

Job ID `0` 保留为无效值。非零 Job ID 表示任务已接受；它不表示 DMA、计算或结果写回已经完成。该编码使单一 `rd` 能够同时表达接受/拒绝和成功任务的标识，不再将同一个寄存器结果同时定义为 ACCEPTED 状态和 Job ID。

算子类型匹配规则：

- `nx.npu.conv2d` 仅接受 `op_type=CONV2D` 的 Context；
- `nx.npu.relu` 仅接受 `op_type=RELU` 的 Context；
- 若 Descriptor 设置融合标志，则由 `nx.npu.conv2d` 启动 Conv2D+ReLU 融合任务；
- 指令与 `op_type` 不匹配时，返回 `NPU_JOBID_INVALID`，配置槽保持有效，软件可以使用正确的算子指令重试。

任务成功接受后，配置槽被消费并释放，硬件保留该 Job 所需的配置快照，直至 Job 执行完成及其记录被回收。

#### 5.3.4 `nx.npu.status` — Query Job Status

```asm
nx.npu.status rd, rs1
```

`rs1` 提供 Job ID，`rd` 返回该 Job 的状态。状态编码：

| 返回值 | 符号 | 含义 |
|---:|---|---|
| `0` | `NPU_JOB_UNKNOWN` | Job ID 不存在或已回收 |
| `1` | `NPU_JOB_QUEUED` | 已接受，等待调度 |
| `2` | `NPU_JOB_RUNNING` | DMA 或计算正在执行 |
| `3` | `NPU_JOB_DONE` | 计算及结果写回均成功 |
| `4` | `NPU_JOB_ERROR` | 执行失败，错误信息可通过诊断接口读取 |

STATUS 不改变 Job 状态，也不回收 Job 记录。

#### 5.3.5 `nx.npu.wait` — Wait for Job Completion

```asm
nx.npu.wait rd, rs1
```

`rs1` 提供 Job ID。WAIT 在指定 Job 进入 DONE 或 ERROR 后返回；`rd` 返回最终状态。WAIT 只等待指定 Job，不应阻止 NPU 调度其他独立 Job。其 NICE 阻塞/非阻塞实现方式必须与目标 Nuclei 核的多周期 NICE 响应能力匹配。

#### 5.3.6 Context 与 Job 生命周期

Context 表示完整算子配置，Job 表示一次实际执行。CONFIG 将 Descriptor 内容锁存到唯一待执行配置槽；算子指令成功接受任务后，将配置快照转入 Job 上下文并分配 Job ID。待执行配置槽随即释放，可用于下一任务的 CONFIG。Job 的配置快照在执行期间保持不变，直至 Job 完成并按完成记录回收规则释放。

方案 A 不定义全局 中断状态清除机制。完成记录由 Job ID 对应的完成记录回收机制管理；回收一个 Job 不得阻塞其他 Job 的提交或执行。Job Reap 的具体指令或队列消费 ABI 尚待定义。

### 5.4 执行与完成语义

方案 A 中，一个 Descriptor 描述一个完整算子任务，一个成功的算子执行指令创建一个 Job。Job 执行过程如下：

1. 读取并校验 Descriptor；
2. 检查 Shape、地址、对齐、保留位和静态资源约束；
3. 将 IFM、Weight、Bias 等数据搬入 NPU 本地存储；
4. 执行算子及后处理；
5. 将 OFM 写回系统内存；
6. 在所有相关 DMA 写响应成功后，将 Job 状态更新为 DONE。

若任务执行期间发生 DMA 或计算错误，NPU 排空或安全终止相关在途操作后，将 Job 状态更新为 ERROR，并记录错误类别、故障地址和执行阶段。失败任务可能已经产生部分写回；软件应将该 Job 的输出视为无效。

多个 Job 可以同时处于 QUEUED、RUNNING 或终态，实际并行度由任务队列深度、DMA 通道、计算单元和 SRAM 资源决定。任务被接受不代表硬件必然同时执行多个计算任务。跨算子 Tile Pipeline 还需要显式依赖、块级事件、Buffer 生命周期和 Scheduler 资源管理，不能仅由多个 Descriptor 自动实现。

### 5.5 方案 A 的优缺点

| 项目 | 评价 |
|---|---|
| CPU 控制开销 | 每个算子任务需要 CONFIG 和 OPERATION 两条主要指令 |
| 硬件复杂度 | 较高；需要 Descriptor Fetch、Parser、Scheduler、队列和错误记录 |
| 软件职责 | Runtime/Compiler 生成 Descriptor 和任务顺序；Driver 负责映射、发布和回收 |
| 并行能力 | 易于扩展 CPU 与 NPU 并行；跨算子流水线仍需显式依赖机制 |
| ABI 扩展性 | 较好；可通过版本、长度和扩展区增加字段 |
| 调试可见性 | 需要 Descriptor dump、失败记录索引和阶段状态 |

## 6. 方案 B：NICE + Register Configuration（CPU-centric）

### 6.1 总体结构

方案 B 使用 NICE 指令访问 NPU 配置寄存器。CPU 按算子或 Tile 写入配置，再发出 START。NPU 接受 START 后锁存完整配置，在当前任务内部自主执行 DMA、计算和写回。CPU 决定算子顺序、Tile 划分和每个任务的启动时机。

```text
CPU Runtime / Driver
   |
   | NICE: nx.npu.setcfg(index, value)
   | NICE: nx.npu.start
   v
NPU Register State
   |
   | Snapshot / Validate
   v
NPU Task Engine
   |
   +---- DMA: IFM / Weight / Bias
   |
   +---- Compute
   |
   +---- DMA: OFM Writeback
   |
   v
DONE / ERROR -> Completion Status + IRQ -> CPU reads status and error information
```

### 6.2 配置寄存器组织

寄存器索引是 NICE 指令访问的设备内部配置索引，不是 CPU MMIO 地址。寄存器映射可按以下方式组织：

| 索引   | 内容                                                         |
| ---- | ---------------------------------------------------------- |
| 0    | `MODE`：低 16 位算子编号（1=Conv2D，2=ReLU），bit16 表示 Conv2D 融合 ReLU |
| 1–8  | IFM、Weight、Bias、OFM 的设备地址，每个地址由低/高两个 32 位配置项组成             |
| 9–22 | Shape、Kernel、Stride、Padding、Tile 参数；顺序与方案 A 保持一致           |
|      |                                                            |

ReLU 使用索引 9 表示元素数，其他 Shape 字段和 Weight/Bias 地址写零。寄存器布局应包含版本/能力发现入口，或通过独立能力寄存器报告数据位宽、地址位宽、最大 Shape、对齐和支持算子。

### 6.3 NICE 指令接口

| 指令                           | 操作数                         | 语义                              |
| ---------------------------- | --------------------------- | ------------------------------- |
| `nx.npu.setcfg rd, rs1, rs2` | `rs1` 为配置索引，`rs2` 为 32 位配置值 | 写入指定配置项，返回 OK/BUSY/BAD_CFG      |
| `nx.npu.start rd`            | 无                           | 校验配置并锁存快照；返回 OK 表示任务已接受，不表示计算完成 |
| `nx.npu.status_current rd`  | 无                           | 返回当前任务状态                         |
| ` rd`              | 无                           | 清除终态和配置有效位，允许下一任务               |

方案 B 定义为单在途任务模型。驱动通过任务锁独占 `SETCFG → START → COMPLETE/ERROR` 序列。START 前必须完成所有配置项写入；START 对配置进行原子快照。任务运行期间，配置写入和再次 START 返回 BUSY。任务进入 DONE/ERROR 后，硬件保留状态和错误信息，并通过中断通知 CPU；CPU 可通过 `nx.npu.status_current rd` 查询当前任务，不需要 Job ID。任务终态不需要 ACK。任务完成或失败后即可重新配置并提交下一任务；新任务被接受时，当前任务状态更新。设备消费的是锁存值，后续软件写入不能改变活动任务。

地址高低字必须在 START 前完整写入。对于 64 位 DMA 地址，低字和高字写入顺序应固定；START 只在地址对有效且完整时接受任务。

### 6.4 执行与调度语义

CPU 对每个算子或 Tile 配置并启动一次任务。NPU 在任务内部执行 IFM/Weight/Bias 搬运、计算和 OFM 写回。CPU 可以在 START 返回后执行独立工作；在当前单在途任务模型下，CPU 不能向同一 NPU 提交下一个算子，直至当前任务完成或失败。

多 Tile Conv2D 由 CPU 逐 Tile 更新全局输出坐标和 Tile 尺寸并启动。Tile 全部成功后，完整输出才可供后续算子消费。Conv2D+ReLU 融合通过 MODE/Flags 选择，只需一次 START。

方案 B 的单算子内部仍可实现 DMA/计算双缓冲；但跨算子 Tile Pipeline 主要依赖 CPU 逐项发起时，容易受到控制交互和任务间空隙限制。若要支持多个在途任务，需要扩展配置 Bank、任务队列、Job ID 和完成记录，避免后续配置覆盖在途任务。

### 6.5 方案 B 的优缺点

| 项目 | 评价 |
|---|---|
| CPU 控制开销 | 随算子数和 Tile 数增加 |
| 硬件复杂度 | 中等；需要配置寄存器、快照、任务状态和 DMA/计算控制 |
| 软件职责 | Driver/Runtime 管理寄存器序列、Tile 和算子依赖 |
| 并行能力 | 单任务内部可流水；算子间调度由 CPU 主导 |
| ABI 扩展性 | 配置索引可扩展，但字段复用和配置残留需要严格管理 |
| 调试可见性 | 配置寄存器易于读取和逐项调试 |

## 7. 方案 C：MMIO + Register Configuration

### 7.1 总体结构

方案 C 使用普通 CPU Load/Store 访问 MMIO，不定义 `nx.npu.*` NICE 指令；寄存器偏移属于 SoC 设备 ABI。

方案 C 使用传统设备寄存器接口。CPU 通过 Load/Store 访问 NPU 的 MMIO 地址空间，配置算子参数、DMA 地址和控制位，写 START 启动任务，读取状态寄存器或响应中断。

```text
CPU / Driver
   |
   | CPU Load / Store
   v
SoC Interconnect / MMIO
   |
   v
NPU Register Block
   |
   | Snapshot / Validate / START
   v
NPU Task Engine
   |
   +---- DMA
   +---- Compute
   +---- DMA Writeback
   |
   v
STATUS / IRQ -> CPU
```

该方案与 NACC v1.0.8 的设备寄存器编程模型接近。NACC 文档给出了模式寄存器、形状寄存器、DMA 地址和长度、SRAM/分块参数、量化参数、中断使能和状态寄存器等组织方式。

### 7.2 寄存器组织

MMIO 方案可采用与方案 B 相同的逻辑寄存器布局，但每个配置索引映射为实际 MMIO 偏移。例如：

| MMIO 偏移 | 内容 |
|---|---|
| `0x000` | `CTRL/MODE`，包含算子模式、融合位和 START |
| `0x004–0x020` | IFM、Weight、Bias、OFM 地址低/高字 |
| `0x024–0x058` | Shape、Kernel、Stride、Padding、Tile 参数 |
| `0x05C` | `STATUS`：IDLE/RUNNING/DONE/ERROR |
| `0x060` | `INT_ENABLE` |
| `0x064` | `INT_STATUS`，按定义的 W1C/W0C 语义清除 |
| `0x068+` | 错误码、故障地址、版本和能力寄存器 |

上述偏移仅为本项目的组织示例，不是 NACC 的实际寄存器地址，也不是最终 RTL 地址映射。最终 MMIO 地址空间必须由 SoC Address Map 和 RTL Register Spec 冻结。

### 7.3 软件执行流程

1. Driver 获取设备锁，确保当前任务配置不被其他线程修改；
2. 准备输入、Weight、Bias 和输出缓冲区，完成 DMA 映射与 Cache 维护；
3. 写入地址、Shape、算子和量化参数；
4. 执行必要的内存屏障；
5. 写 START；
6. 通过 STATUS 轮询或等待 IRQ；
7. 检查错误状态和 DMA 写回完成；
8. 对输出执行必要的 Cache Invalidate；
9. 清除中断/状态并释放设备锁。

MMIO 写入是否 posted、写后是否需要读回、寄存器是否允许在 RUNNING 时修改、START 是否自动锁存配置，必须在接口规范中明确。

### 7.4 方案 C 的优缺点

| 项目 | 评价 |
|---|---|
| CPU 控制开销 | 与方案 B 接近；配置项通过普通 Load/Store 写入 |
| 硬件复杂度 | 较低至中等；不需要 NICE 自定义译码和响应路径 |
| 软件职责 | 传统 Driver 管理 MMIO、DMA、IRQ 和状态 |
| 并行能力 | 取决于 NPU 任务引擎，与 MMIO 本身无直接关系 |
| 工具链依赖 | 低；不需要编译器识别自定义指令 |
| 可移植性 | 设备模型较通用，但寄存器 ABI 仍需维护 |
| 系统集成 | 需要 MMIO 地址窗口、中断和总线访问权限 |

MMIO 并不意味着数据必须由 CPU 搬运。大块 Tensor 仍由 NPU DMA 直接访问系统内存。MMIO 只替代控制面的 NICE 指令，不替代 DMA 数据通路。

## 8. 三种方案比较

| 比较维度 | 方案 A：NICE + Descriptor | 方案 B：NICE + Register | 方案 C：MMIO + Register |
|---|---|---|---|
| CPU-NPU 控制接口 | NICE | NICE | MMIO Load/Store |
| 参数组织 | 内存 Descriptor | NICE 写配置索引 | MMIO 寄存器 |
| 任务提交 | NICE CONFIG + OPERATION | NICE START | MMIO START |
| 主要调度者 | NPU | CPU | CPU |
| DMA 发起 | NPU 任务引擎 | NPU 任务引擎 | NPU 任务引擎 |
| Tile 规划 | 主要由编译器/运行时生成，NPU 执行 | CPU/运行时 | CPU/运行时 |
| CPU 控制交互 | 每个任务通过 CONFIG 和算子执行指令提交 | 每任务/Tile 多条 NICE 指令 | 每任务/Tile 多次 MMIO 写 |
| 硬件复杂度 | 高 | 中 | 中 |
| 编译器/汇编支持 | 需要 NICE 指令支持 | 需要 NICE 指令支持 | 不需要自定义 ISA |
| 设备驱动 | Descriptor、DMA 映射、队列和完成管理 | NICE 配置与任务状态管理 | MMIO、DMA、IRQ 和状态管理 |
| 扩展到异步任务 | 适合 | 需增加队列和配置 Bank | 需增加队列和配置 Bank |
| 主要风险 | Descriptor ABI、Parser 和 Scheduler 复杂 | CPU 交互开销、配置快照和寄存器状态管理 | MMIO 顺序、访问延迟和寄存器兼容 |

### 8.1 三种方案的本质区别

方案 A 将任务描述和调度责任更多放在 NPU 一侧。CPU 生成任务描述并提交，NPU 自主推进执行。方案 B 将任务参数逐项写入 NPU 配置状态，CPU 决定何时启动每个算子或 Tile，但 NPU 仍自主完成任务内部 DMA 和计算。方案 C 与方案 B 的执行模型接近，区别是控制指令由 NICE 改为 MMIO Load/Store。

因此，方案 B 与方案 C 的调度职责可以相同，主要差异在 CPU 访问设备的接口方式；方案 A 与两者的主要差异则在任务描述方式和调度责任分配。

## 9. NICE 指令编码与接口约束

### 9.1 编码基础

NICE 使用 RISC-V 自定义指令空间。项目候选编码曾使用 `custom-0 (0x0B)`，但最终 major opcode、`funct3`、`funct7` 和寄存器有效位必须根据目标 Nuclei 核的 NICE Default/User Redefined Decoding、FPU/MAC/Pair 配置核对。

NICE 指令的 `funct3` 位表示 `xd/xs1/xs2`。例如 `funct3=110b` 表示目的寄存器和 rs1 有效、rs2 无效；`funct3=111b` 表示三个字段均有效。不能在未核对目标核译码规则前仅根据指令助记符确定这些位。

### 9.2 NICE 指令命名与候选编码

所有自定义 NPU 指令统一使用 `nx.npu.*` 助记符命名空间。该命名空间是汇编层的架构命名约定；最终机器编码仍由 NICE R-type 字段和目标核译码配置决定。

| 指令 | 方案 | opcode | funct7 候选值 | funct3 (`xd/xs1/xs2`) | 有效操作数 |
|---|---|---:|---:|---:|---|
| `nx.npu.config` | A | `0x0B` | `0x03` | `111` | `rd`, `rs1`, `rs2` |
| `nx.npu.conv2d` | A | `0x0B` | `0x04` | `100` | `rd` |
| `nx.npu.relu` | A | `0x0B` | `0x05` | `100` | `rd` |
| `nx.npu.status` | A | `0x0B` | 待分配 | `110` | `rd`, `rs1` |
| `nx.npu.wait` | A | `0x0B` | 待分配 | `110` | `rd`, `rs1` |
| `nx.npu.setcfg` | B | `0x0B` | `0x06` | `111` | `rd`, `rs1`, `rs2` |
| `nx.npu.start` | B | `0x0B` | `0x07` | `100` | `rd` |
| `nx.npu.status_current` | B | `0x0B` | `0x08` | `100` | `rd` |

方案 A 的 `nx.npu.status` 通过 Job ID 查询指定任务；方案 B 的 `nx.npu.status_current` 查询唯一在途任务。两者采用不同助记符和操作数 ABI，因此不能共用机器编码。方案 B 的 中断状态清除 仅用于其单在途任务配置寄存器模型。

NICE R-type 字段布局：

```text
31          25 24    20 19    15 14  12 11     7 6       0
+-------------+--------+--------+------+--------+---------+
|   funct7    |  rs2   |  rs1   |funct3|   rd   | opcode  |
+-------------+--------+--------+------+--------+---------+
```

`funct3` 三位依次为 `xd/xs1/xs2`：
- `111`：写回 `rd`，读取 `rs1` 和 `rs2`；
- `110`：写回 `rd`，读取 `rs1`，不读取 `rs2`；
- `100`：写回 `rd`，不读取 `rs1` 和 `rs2`。

方案 A 汇编示例：

```asm
nx.npu.config a0, a1, a2  # a1=Descriptor System DMA Address, a2=Descriptor size
li t0, NPU_CFG_VALID
bne a0, t0, config_error
nx.npu.conv2d a1          # a1 receives Job ID; 0 means rejected
beqz a1, submit_error
nx.npu.status a0, a1      # a1=Job ID
nx.npu.wait a0, a1        # wait for specified Job
```

以上为项目候选编码。最终编码须核对目标核 NICE Default/User Redefined Decoding、`custom-0` 可用性、`funct7` 保留位、MAC/FPU/Pair 配置和特权使能。汇编器、反汇编器、CPU decode RTL 与 NPU 请求接口必须采用同一份编码表。待分配项不得在 RTL 或工具链中自行推断。

### 9.3 NICE 请求/响应语义

NICE 请求通过 valid/ready 握手。多周期任务的请求被接受后，协处理单元在后续通过多周期响应返回结果或错误。阻塞/非阻塞行为取决于目标核配置。

项目接口需要区分两类响应：

- 控制指令响应：表示配置、提交、查询或回收操作自身成功/失败；
- NPU 任务终态：表示实际 DMA、计算和写回成功或失败。

对于方案 A，算子执行指令返回非零 Job ID 表示任务已被接受，不表示算子已经完成；对于方案 B，START 返回 OK 表示当前任务已被接受。后续 STATUS 才能读取 DONE/ERROR。若采用同步 NICE 指令直到算子完成才返回，则它是另一种执行契约，不能与异步提交语义混用。

### 9.3.1 完成与错误中断

方案 A 和方案 B 均不定义 NPU ACK 指令。Job 或当前任务进入 DONE/ERROR 后，硬件更新任务状态及诊断信息，并置位相应完成/错误中断，通知 CPU。CPU 通过 `nx.npu.status`（方案 A）或 `nx.npu.status_current`（方案 B）读取任务状态；错误详情通过设备诊断状态接口读取。

中断 pending 位的清除属于 SoC 中断控制机制，不等同于确认 NPU 任务，也不应成为 NPU 接受下一任务的前置条件。具体采用中断控制器 claim/complete、W1C pending 位或其他 SoC 既有机制，由平台中断架构确定。任务终态的保留和覆盖规则由各方案的任务队列模型定义，不需要软件发送 ACK 指令。

### 9.4 返回值与错误码

不同指令的 `rd` 返回值属于各自定义的编码域，不应跨指令直接比较。

**方案 A：**

| 指令 | 返回值 | 符号 | 含义 |
|---|---:|---|---|
| `nx.npu.config` | 0 | `NPU_CFG_INVALID` | Descriptor 读取失败、格式或参数非法 |
| `nx.npu.config` | 1 | `NPU_CFG_VALID` | Context 校验并锁存成功 |
| `nx.npu.config` | 2 | `NPU_CFG_BUSY` | 待执行配置槽已占用 |
| `nx.npu.conv2d` / `nx.npu.relu` | 0 | `NPU_JOBID_INVALID` | 任务未被接受 |
| `nx.npu.conv2d` / `nx.npu.relu` | 非零 | Job ID | 任务已被接受；该值用于后续 STATUS/WAIT |

**方案 B：**

| 指令 | 返回值 | 符号 | 含义 |
|---|---:|---|---|
| `nx.npu.setcfg` | 0 | `NPU_RC_OK` | 配置项写入成功 |
| `nx.npu.setcfg` | 1 | `NPU_RC_BUSY` | 设备正在执行或终态尚未 中断状态清除 |
| `nx.npu.setcfg` | 2 | `NPU_RC_BAD_CFG` | 配置索引或配置值非法 |
| `nx.npu.start` | 0 | `NPU_RC_REJECTED` | 任务未被接受 |
| `nx.npu.start` | 1 | `NPU_RC_ACCEPTED` | 任务已被接受 |
| `nx.npu.status_current` | 0–3 | `IDLE/RUNNING/DONE/ERROR` | 当前任务状态 |

异步执行期间发生的 Descriptor、DMA、地址、依赖或计算错误属于 Job Error，不应与指令本身的提交拒绝码混用。错误详情通过诊断状态和故障地址接口读取；具体错误码表由 RTL/Driver ABI 联合定义。

## 10. 参考资料与依据边界

1. **Arm Ethos-U65 NPU Technical Reference Manual**，Issue 06，文档号 `102023_0000_06_en`。重点依据第 3 章、§4.2–4.3、§4.6–4.9。用于命令流、SET/OP、DMA、WAIT、BLOCKDEP、Stripe/Block 和 SHRAM 机制分析。
2. **Arm Ethos-U65 `logical/` RTL**。重点对照命令 Parser、命令 DMA、TSU Stripe 配置 Bank、BLOCKDEP、SHRAM 检查及 DMA 地址生成逻辑。RTL 观察用于解释该实现，不代表所有 NPU 必须采用相同微架构。
3. **Nuclei Neural-network accelerators**，v1.0.8。重点依据 §5–9。用于 NACC 寄存器编程、DMA、SRAM、分块、完成中断和错误状态分析。
4. **Nuclei Instruction Co-unit Extension（NICE）**。重点依据 §4–11。用于自定义指令格式、请求/响应、阻塞/非阻塞、多周期访存、ICB 和异常行为分析。

