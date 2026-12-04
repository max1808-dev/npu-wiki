# Ethos-U65 RTL 深入分析：Pipeline Architecture

> **核心问题**：这份 RTL 到底有几条流水线？每条流水线负责什么？数据怎样在流水线中推进？为什么要这样划分？  
> **源码基线**：`logical(3).tar`，`ETHOSU65-ML006-r0p0-00eac0`，配置 `NUM_MACS=512`。  
> **分析范围**：MAC、DMA、Shared Buffer、TSU/命令调度、AO，以及它们之间的 valid/ready、FIFO 和多级 pipe 结构。  
> **分析方法**：静态 RTL 追踪；未执行仿真，不声称已验证精确周期时序或实际吞吐。  
> **证据标记**：`[RTL]` 源码直接支持；`[推断]` 根据结构解释设计意图；`[示例]` 说明性场景；`[待验证]` 需要波形、配置或进一步源码才能确认。

## Change History

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-03 | 基于 `logical(3).tar` 建立全芯片数据流水线专题，区分逻辑功能流水线、内部 pipeline stage 和并行 DMA 通道 |

## 1. 先回答：NPU RTL 到底有几条流水线？

**不能严谨地用一个数字回答“整个 NPU 有 N 条流水线”。** 原因是 RTL 中的 pipeline 不是一种单一对象：

1. **端到端功能数据路径**：例如 IFM 从外部 AXI 内存进入 IFM SRAM，再进入 MAC，最终经 AO 和 OFM DMA 写回。
2. **模块内部的寄存器流水级**：例如 DMA 的 AXI input pipe、M2M multi-pipe-stage、MAC 内部的 FIFO 和数据寄存器。
3. **并行工作的独立引擎/通道**：IFM DMA、Weight 读取路径、OFM DMA、M2M DMA 可以在资源允许时并行推进。
4. **计算流水线**：MAC 的 AI（输入/权重组织）、DPU array（乘法计算）、Adder array（部分和归约/累加）共同形成计算数据路径。
5. **后处理流水线**：AO 的 SBR、Scale、Activation、SB Writer 构成 MAC 结果后处理路径。

因此，本篇采用两个统计口径：

- **按端到端功能数据路径统计**：可以清晰识别出 5 条主要路径：IFM 输入、Weight 输入、MAC 计算、AO 后处理、OFM 输出；另有 M2M 数据搬运路径。它们不是 6 条完全独立、互不共享资源的物理流水线。
- **按 RTL 内部 pipeline stage/FIFO 统计**：没有一个固定总数。FIFO 深度、寄存器切片、`ethosu65_multi_pipe_stage`、各模块内部寄存器都可能构成局部流水级；不同 CFG 也会改变结构。

**最重要的结论：U65 不是一条“取数→计算→写回”的单一流水线，而是由数据输入、计算、后处理和输出多个子系统组成的可重叠执行架构。** TSU/Command Control 负责按 Block/Stripe 依赖推进工作，不是另一条承载 Tensor 数据的计算流水线。

## 2. 本文采用的 Pipeline 定义

### 2.1 什么才算一条流水线？

本篇把一条功能流水线定义为：有明确的数据生产者、数据消费者、数据暂存/传递机制，以及使数据能够分阶段推进的控制关系。

例如：

`External Memory → AXI Read → IFM unpack → IFM SB Writer → IFM Buffer`

这是一条 IFM 数据输入路径。它内部可能包含多个 FIFO、寄存器切片和状态机，但不应把每个 FIFO 都算成一条独立功能流水线。

### 2.2 FIFO 不等于 Pipeline

FIFO 主要解决数据暂存和生产/消费速率不匹配：

- 写端在数据可用时写入；
- 读端在下游 ready 时取出；
- FIFO 深度决定可以暂存多少条数据；
- FIFO 本身不一定执行数据变换。

Pipeline stage 则强调数据经过寄存器级/处理级后向下游推进。一个 pipeline 可以包含 FIFO；一个 FIFO 也可以作为 pipeline 的缓冲边界，但两者概念不同。

### 2.3 并行引擎不等于完全独立

IFM DMA、Weight 供给、MAC、AO 和 OFM DMA 具有不同的控制与数据通路，但它们可能共享：

- AXI 端口/读写仲裁；
- Shared Buffer banks；
- SRAM 端口；
- Block/Stripe 调度资源；
- 下游 Buffer 容量。

所以“可并行”不等于“任何时候都能无冲突并行”。

## 3. 全局架构：主要数据流水路径

```mermaid
flowchart LR
    EXT["External Memory / AXI"]
    IFM["IFM DMA pipeline"]
    WGT["Weight DMA / Weight supply"]
    SB["Shared Buffer banks"]
    MAC["MAC compute pipeline"]
    AB["Accumulator Buffer"]
    AO["AO post-processing pipeline"]
    OB["Output Buffer"]
    OFM["OFM DMA pipeline"]
    M2M["M2M DMA pipeline"]
    TSU["TSU / command dependency control"]

    EXT -->|"IFM bytes / tensor data"| IFM
    IFM -->|"unpacked IFM data writes"| SB
    EXT -->|"Weight data / compressed stream"| WGT
    WGT -->|"Weight data available to MAC input path"| MAC
    SB -->|"IFM blocks read by MAC"| MAC
    MAC -->|"partial sums / completed accumulations"| AB
    AB -->|"accumulator values read by AO"| AO
    AO -->|"final OFM values"| OB
    OB -->|"OFM data read requests"| OFM
    OFM -->|"AXI write data"| EXT
    EXT -->|"M2M source data"| M2M
    M2M -->|"M2M destination writes"| SB
    TSU -.->|"Block / Stripe commands and dependencies"| IFM
    TSU -.->|"Block / Stripe commands and dependencies"| MAC
    TSU -.->|"Block / Stripe commands and dependencies"| AO
    TSU -.->|"Block / Stripe commands and dependencies"| OFM
```

### 3.1 节点说明

| 节点 | 实际含义 | 输入 | 输出/作用 |
|---|---|---|---|
| External Memory / AXI | NPU 外部存储器访问接口 | CPU/系统写入的 IFM、Weight 等；NPU 写回请求 | 向 NPU 提供读数据，接收 OFM/M2M 写数据 |
| IFM DMA pipeline | IFM 专用读入和格式处理路径 | AXI 返回的 IFM 数据 | unpack/格式整理后写入 Shared Buffer |
| Weight DMA / Weight supply | Weight 数据读取、解包/供给路径 | AXI Weight 数据流 | 将 Weight 供给 MAC 的 AI 输入组织逻辑 |
| Shared Buffer banks | IFM/Weight 等数据的片上共享存储资源 | IFM DMA/M2M 写入 | 向 MAC 等消费者提供数据 |
| MAC compute pipeline | AI、DPU array、Adder array 构成的计算路径 | IFM、Weight、Operation 控制 | 生成并累加乘积结果 |
| Accumulator Buffer | 保存 MAC 累加结果的片上缓冲区 | MAC Adder Array 写入 | 向 AO 提供累加结果 |
| AO post-processing pipeline | Scale、Activation 和输出组织路径 | AB 中的累加结果及 OFM 参数 | 生成最终 OFM 数值并写入 OB |
| Output Buffer | 暂存最终 OFM 数据 | AO SB Writer 写入 | 供 OFM DMA 读取 |
| OFM DMA pipeline | OFM 输出读取、打包和 AXI 写回路径 | OB 中的 OFM 数据 | 通过 AXI 写入外部内存 |
| M2M DMA pipeline | Memory-to-Memory 搬运路径 | 外部内存源数据或内部数据源 | 将数据写入目标存储位置 |
| TSU / command dependency control | Block/Stripe 调度和依赖控制 | 命令、Block/Stripe 状态、依赖计数 | 控制各引擎何时启动/推进，不承载 Tensor payload |

### 3.2 每条边的方向说明

1. `External Memory → IFM DMA`：AXI Read 返回 IFM tensor bytes；IFM DMA 接收数据并进行后续解包。
2. `IFM DMA → Shared Buffer banks`：IFM DMA 将解包/重排后的 IFM 数据写入指定 SB bank/地址。
3. `External Memory → Weight DMA / Weight supply`：从外部内存读取 Weight 数据或压缩 Weight bitstream，交给 Weight 输入路径。
4. `Weight DMA / Weight supply → MAC`：Weight 输入逻辑向 MAC AI 侧提供已准备好的 Weight 数据；图中省略了 AI 内部 FIFO/Weight buffer 等中间节点。
5. `Shared Buffer banks → MAC`：MAC 按 IFM Block/地址读取 IFM 数据，送入 AI/DPU 计算路径。
6. `MAC → Accumulator Buffer`：Adder Array 将计算得到的部分和/累加结果写入 AB。
7. `Accumulator Buffer → AO`：AO SBR 从 AB 读取对应 OFM 累加结果，送入 Scale 后处理。
8. `AO → Output Buffer`：AO SB Writer 将最终 OFM 数据写入 OB。
9. `Output Buffer → OFM DMA`：OFM DMA 的 OB Reader 发起读取，获得待写回 OFM 数据。
10. `OFM DMA → External Memory`：OFM DMA Pack/Writer 将数据组织成 AXI Write transaction。
11. `External Memory → M2M DMA`：M2M 读取源数据；具体源可来自外部 AXI 地址或其支持的源路径。
12. `M2M DMA → Shared Buffer banks`：M2M 通过内部写请求路径把数据写入目标 SB 资源；目的地址/目标类型由 M2M descriptor/命令配置决定。
13. `TSU → IFM DMA`：TSU/命令控制向 IFM 路径提供 Block/Stripe 工作配置和推进条件。
14. `TSU → MAC`：调度控制向 MAC 提供 Operation/Block 配置和依赖放行条件。
15. `TSU → AO`：调度控制向 AO 提供输出 Block/Stripe 配置和执行条件。
16. `TSU → OFM DMA`：调度控制使 OFM 输出搬运与对应 Block/Stripe 的完成状态关联。

### 3.3 图示边界

- 这是端到端功能关系图，不是逐端口网表；部分模块间存在 FIFO、Arbiter、Reader/Writer 或寄存器切片，图中没有全部展开。
- `Weight DMA / Weight supply → MAC` 表示逻辑供给关系，不代表 Weight 必须先完整搬入某个独立 SRAM 再一次性送入 MAC。
- `M2M DMA → Shared Buffer` 仅表示 M2M 能写入其支持的内部目标；不能据此推导所有 SB bank、所有地址空间都可作为 M2M 目标。
- TSU 的虚线是控制关系，不是 Tensor 数据通路。

## 4. Pipeline 1：IFM 输入流水线

### 4.1 这条流水线解决什么问题？

MAC 计算需要 IFM Block，但 IFM 原始数据位于外部存储器。IFM DMA 不只是把 AXI 数据原样搬到 SRAM，还需要按配置处理数据布局、通道排列、Padding/边界和目标 SB 写入组织。

### 4.2 功能路径

```mermaid
flowchart LR
    MEM["External Memory"]
    AXI["AXI Read response"]
    RPIPE["AXI R input pipe"]
    IFM["DMA IFM reader / job control"]
    UNPACK["IFM unpack / NHWC unpack"]
    SBW["IFM SB Writer"]
    SB["Shared Buffer IFM bank"]

    MEM -->|"read request address"| AXI
    AXI -->|"R data / R valid / R response"| RPIPE
    RPIPE -->|"buffered AXI read beat"| IFM
    IFM -->|"IFM job / coordinate / chunk control"| UNPACK
    UNPACK -->|"reordered / unpacked IFM bytes"| SBW
    SBW -->|"SB write address / data / enable"| SB
```

### 4.3 节点说明

- **External Memory**：保存输入 Tensor 的外部内存。
- **AXI Read response**：AXI 从设备返回的 R channel 数据。
- **AXI R input pipe**：DMA 顶层实例化的 AXI 输入缓冲/流水模块，用于隔离 AXI 返回节奏与内部消费节奏。
- **DMA IFM reader / job control**：管理 IFM DMA job、坐标、chunk/burst 读取和数据供给。
- **IFM unpack / NHWC unpack**：把 AXI beat 中的数据解包成 NPU 内部需要的 IFM 元素/通道布局。
- **IFM SB Writer**：组织 SB 写入请求和目标地址。
- **Shared Buffer IFM bank**：保存后续 MAC 要读取的 IFM 数据。

### 4.4 每条边的方向说明

1. `External Memory → AXI Read response`：外部内存响应 IFM 读取请求，返回 R channel 数据。
2. `AXI Read response → AXI R input pipe`：R channel 的 data/valid/response 进入输入 pipe。
3. `AXI R input pipe → DMA IFM reader / job control`：pipe 将缓冲后的 AXI beat 提供给 IFM 读取逻辑。
4. `DMA IFM reader / job control → IFM unpack`：传递 IFM job 的坐标、chunk 和 unpack 控制；这是控制/元数据，不是 IFM tensor payload。
5. `IFM unpack → IFM SB Writer`：传递已解包/重排的 IFM 元素数据及对应写入组织信息。
6. `IFM SB Writer → Shared Buffer IFM bank`：向指定 SB 地址提交写请求、数据和写使能。

### 4.5 为什么这样设计？

- `[RTL]` IFM 路径拆分了 job/坐标控制、AXI 数据输入、unpack 和 SB 写入。
- `[推断]` 这种分工允许外部 AXI 读数据、格式整理和片上 SRAM 写入在不同缓冲阶段衔接，不要求所有工作由一个状态机在单一节拍内完成。
- `[推断]` Unpack 独立出来，使不同输入格式/布局可以在进入 MAC 前转换为内部消费格式。
- `[待验证]` 真实可重叠程度、每个 stage 的 stall 条件和最大吞吐需要结合 AXI ready/valid、unpack FIFO 和 SB 写端波形确认。

### 4.6 源码定位

- `[RTL]` DMA 顶层 IFM 实例：`ethosu65_dma.sv:958–1003`。
- `[RTL]` AXI R pipe 实例：`ethosu65_dma.sv:392–399`。
- `[RTL]` IFM 相关模块：`ethosu65_dma_ifm.sv`、`ethosu65_dma_ifm_unpack_top.sv`、`ethosu65_dma_ifm_unpack.sv`、`ethosu65_dma_ifm_nhwc_unpack_ctrl.sv`、`ethosu65_dma_ifm_sb_writer.sv`。

## 5. Pipeline 2：Weight 输入/供给流水线

### 5.1 Weight 为什么需要单独分析？

卷积 MAC 每个计算时刻都需要 Weight。Weight 数据与 IFM 的访问方式不同：Weight 可能采用压缩/编码形式，AI 侧需要按照 DPU 计算节奏组织 Weight，并且要处理 Weight 未及时到达时的等待。

### 5.2 逻辑路径

```mermaid
flowchart LR
    MEM["External Memory"]
    DMA["DMA Weight read path"]
    WSTREAM["Weight stream / decode path"]
    AIFIFO["MAC AI Weight FIFO"]
    AI["MAC AI scheduling / operand assembly"]
    DPU["DPU array"]

    MEM -->|"Weight bytes / compressed stream"| DMA
    DMA -->|"Weight stream data"| WSTREAM
    WSTREAM -->|"decoded / formatted Weight units"| AIFIFO
    AIFIFO -->|"Weight data when available"| AI
    AI -->|"per-DPU Weight operands"| DPU
```

### 5.3 节点说明

- **External Memory**：存放 Weight tensor/压缩 Weight 数据。
- **DMA Weight read path**：从外部地址读取 Weight 数据；与 IFM job 的地址/长度组织不同。
- **Weight stream / decode path**：对 Weight stream 进行必要的解码/整理；具体压缩格式与解码方式由 Weight path RTL 决定。
- **MAC AI Weight FIFO**：在 MAC AI 内部暂存 Weight 数据。当前 AI RTL 定义 `AI_FIFO_DEPTH=2`，并有独立的 Weight 供给/等待控制。
- **MAC AI scheduling / operand assembly**：根据 Operation、DPU 数量、Weight 可用情况和计算节拍，组织每个 DPU 要消费的操作数。
- **DPU array**：实际执行乘法/乘加输入计算的 DPU 阵列。

### 5.4 每条边的方向说明

1. `External Memory → DMA Weight read path`：提供 Weight 外部存储地址对应的数据。
2. `DMA Weight read path → Weight stream / decode path`：传递读回的 Weight 数据流。
3. `Weight stream / decode path → MAC AI Weight FIFO`：将解码/整理后的 Weight 数据送入 AI 侧 FIFO。
4. `MAC AI Weight FIFO → MAC AI scheduling / operand assembly`：当 Weight 数据可用时，供 AI 逻辑读取并安排给计算阵列。
5. `MAC AI scheduling / operand assembly → DPU array`：将当前计算所需 Weight 操作数分配到 DPU lanes。

### 5.5 Weight 等待机制

`ethosu65_mac_ai.sv` 中定义多个 FIFO 深度，包括：

| FIFO | RTL 深度 | 作用边界 |
|---|---:|---|
| AI FIFO | 2 | AI 输入/控制数据暂存 |
| AA FIFO | 2 | AI 到 Adder Array 相关信息暂存 |
| DPU FIFO | 6 | DPU 侧数据/控制缓冲 |
| VSC FIFO | 4 | VSC/相关控制数据缓冲 |

这些深度是局部 FIFO 参数，不是“四条流水线”的数量。

AI 逻辑中存在 `i_wait_for_weights` 和 `i_int_wait_for_weights` 条件，用于判断当前计算是否需要等待 Weight。也就是说，Weight FIFO 有数据不只是性能优化；它是 MAC 能否继续消费当前计算工作的条件之一。

### 5.6 为什么这样设计？

- `[RTL]` Weight 输入和 AI operand 组织分离，且 AI 有专门的 Weight FIFO 和 wait 条件。
- `[推断]` 这样可以让 Weight 读取/解码提前于 DPU 消费发生，吸收外部内存延迟与 DPU 消费速率之间的差异。
- `[推断]` 多 DPU 计算需要把 Weight 分配到多个并行计算单元，AI 层负责组织这种供给关系。
- `[待验证]` 当前应继续沿 DMA 顶层的 Weight channel/descriptor 配置和 Weight stream 模块追踪，才能把外部 Weight 请求到 AI FIFO 的每个中间模块、精确数据格式和压缩编码完整闭合；本文不将抽象节点误写成已确认的单一 RTL 模块。

## 6. Pipeline 3：MAC 计算流水线

### 6.1 MAC 内部不是一个乘法器

`ethosu65_mac.sv` 顶层实例化三个关键模块：

1. `ethosu65_mac_ai`：组织 IFM/Weight 输入、数据分发和计算控制；
2. `ethosu65_mac_dpu_array`：多个 DPU 组成的计算阵列；
3. `ethosu65_mac_adder_array`：对 DPU 输出进行归约/累加，并与 Accumulator Buffer 交互。

### 6.2 计算路径

```mermaid
flowchart LR
    IFM["IFM data from SB"]
    WGT["Weight data / stream"]
    AI["AI: input and operand scheduling"]
    DPU["DPU array: multiply datapath"]
    ADD["Adder array: reduction / accumulation"]
    AB["Accumulator Buffer"]

    IFM -->|"IFM elements / block data"| AI
    WGT -->|"Weight elements / decoded stream"| AI
    AI -->|"per-DPU IFM and Weight operands / control"| DPU
    DPU -->|"DPU partial products / arithmetic results"| ADD
    ADD -->|"accumulated OFM values and write control"| AB
    AB -->|"prefetched accumulator values for accumulation"| ADD
```

### 6.3 节点说明

- **IFM data from SB**：从 Shared Buffer 读取的输入特征数据。
- **Weight data/stream**：由 Weight 供给路径送来的权重数据。
- **AI**：输入组织和调度单元；处理 IFM/Weight 可用性、操作模式和 DPU 供给节奏。
- **DPU array**：由多个 DPU 组成的乘法计算阵列；不同 DPU 处理分配给它们的 IFM/Weight 乘法操作。
- **Adder array**：收集 DPU 结果，按计算模式执行归约、部分和累加，并处理与 AB 的读写时序。
- **Accumulator Buffer**：保存中间/最终累加值，供后续计算或 AO 读取。

### 6.4 每条边的方向说明

1. `IFM data from SB → AI`：提供当前 IFM Block 数据；AI 侧负责按计算模式组织。
2. `Weight data/stream → AI`：提供当前可用 Weight；AI 根据 Weight 可用状态安排计算。
3. `AI → DPU array`：将各 DPU 所需 IFM/Weight 操作数及控制信息送入计算阵列。
4. `DPU array → Adder array`：DPU 输出乘积/部分算术结果，供 Adder Array 汇总。
5. `Adder array → Accumulator Buffer`：把更新后的累加结果写入 AB。
6. `Accumulator Buffer → Adder array`：在需要继续累加已有部分和时，Adder Array 发起 AB 读取/预取，并将旧累加值作为后续累加输入。此方向是反馈数据路径，不是 AB 主动向 MAC 推送数据。

### 6.5 三个阶段分别解决什么问题？

**AI：供给和组织。** DPU 阵列有多个并行计算单元，如果 IFM 或 Weight 没准备好，DPU 就无法有效工作。AI 侧负责把数据按 DPU 需要的节奏组织起来，并通过 FIFO/等待条件管理供给。

**DPU array：并行乘法计算。** DPU 执行 IFM 与 Weight 的乘法/相关算术操作。阵列并行度由 CFG 和 MAC 参数决定，不能只凭 `NUM_MACS=512` 推断每个周期的有效输出数量或完整卷积吞吐。

**Adder array：归约与累加。** 卷积输出不是一个乘积，而是多个输入通道/Kernel 位置的乘积累加。Adder Array 负责组合 DPU 结果，并按需要与 AB 中已有累加值合并。

### 6.6 Adder Array 的预取 pipeline

`ethosu65_mac_adder_array.sv` 中存在 `s_acc_prefetch_pipeline[4:0]`，它将 `i_acc_force_prefetch_read` 移入 5-bit pipeline，并在末端形成 `i_sample_prefetch_data`。

这说明 AB 相关的预取/读延迟被显式追踪；不能把 AB 读请求和对应数据视为同一周期即时完成。

### 6.7 为什么这样设计？

- `[RTL]` AI、DPU Array、Adder Array 在 MAC 顶层是分开的模块。
- `[RTL]` AI 内部有 AI/AA/DPU/VSC FIFO 和 Weight wait 条件。
- `[RTL]` Adder Array 有 accumulator prefetch pipeline，并处理 AB 读写请求。
- `[推断]` 分层结构把“供给数据”“并行乘法”“累加归约”分开，使每一部分可根据自己的数据节奏工作；FIFO 和预取状态用于吸收模块之间的延迟差。
- `[待验证]` 真实 MAC 吞吐、DPU 利用率、adder reduction 的逐周期节拍，需要固定 CFG 和 Operation 后仿真统计，不能由模块结构直接给出。

### 6.8 源码定位

- `[RTL]` MAC 顶层三个模块实例：`ethosu65_mac.sv:178–355`。
- `[RTL]` AI FIFO 深度定义：`ethosu65_mac_ai.sv:202–243`。
- `[RTL]` Weight wait 逻辑：`ethosu65_mac_ai.sv:965–970`。
- `[RTL]` AI FIFO 实例：`ethosu65_mac_ai.sv:606`、`1075–1077`、`1130`、`1165`。
- `[RTL]` DPU Array 运算控制：`ethosu65_mac_dpu_array.sv:113–175,230`。
- `[RTL]` Adder Array accumulator prefetch：`ethosu65_mac_adder_array.sv:816–974`。
- `[RTL]` Adder Array AB FIFO：`ethosu65_mac_adder_array.sv:339–341,1622`。

## 7. Pipeline 4：AO 后处理流水线

### 7.1 为什么 MAC 后面还要有 AO？

MAC 产生的通常是累加域结果，不一定是模型最终需要写回的 OFM 编码。AO 需要读取累加值，结合 OFM Channel 的 Bias/Scale/Shift，执行量化后处理、Activation，再将结果写入 OB。

### 7.2 功能路径

```mermaid
flowchart LR
    AB["Accumulator Buffer"]
    SBR["AO SBR"]
    SCALE["Scale controller + scale pipes"]
    CTRL["AO Control"]
    SIG["Internal Sigmoid / Tanh"]
    ACT["Act LUT common processing / optional programmable LUT"]
    SBW["AO SB Writer"]
    OB["Output Buffer"]

    AB -->|"accumulator values read by SBR"| SBR
    SBR -->|"data / valid / control"| SCALE
    SCALE -->|"scaled values"| CTRL
    CTRL -->|"Sigmoid/Tanh selected values"| SIG
    SIG -->|"function results"| ACT
    CTRL -->|"normal or programmable-LUT input"| ACT
    ACT -->|"final OFM values and control"| SBW
    SBW -->|"OB write request / address / data"| OB
```

### 7.3 节点说明

- **AB**：保存 MAC 累加结果。
- **AO SBR**：按 Block/Stripe 配置读取 AB 或其他 AO 输入来源。
- **Scale controller + scale pipes**：选择 OFM 参数，执行 Bias/Scale/Shift 相关定点运算。
- **AO Control**：管理 Activation 选择、Block 节拍和数据控制。
- **Internal Sigmoid/Tanh**：执行内部 LUT 查表和插值。
- **Act LUT common processing**：做 Output Zero Point、Activation Min/Max 等公共处理；Programmable LUT 模式下还访问 Shared Buffer。
- **AO SB Writer**：将最终数据组织为 OB 写请求。
- **OB**：保存最终 OFM 数据供 OFM DMA 读取。

### 7.4 每条边的方向说明

1. `AB → AO SBR`：AO SBR 发起读请求并接收累加值。
2. `AO SBR → Scale`：传递累加数据、valid 和读控制信息。
3. `Scale → AO Control`：传递完成缩放/内部饱和的结果。
4. `AO Control → Sigmoid/Tanh`：仅在对应 Activation 被选择时传递输入数据和控制。
5. `Sigmoid/Tanh → Act LUT`：传递非线性函数结果，继续进行公共输出处理。
6. `AO Control → Act LUT`：普通输出或 Programmable LUT 模式的数据直接进入 Act LUT；该路径与 Sigmoid/Tanh 路径是按 Activation 模式选择的分支。
7. `Act LUT → AO SB Writer`：传递最终 OFM 值及对应控制字段。
8. `AO SB Writer → OB`：向 OB 提交写入请求、地址和数据。

### 7.5 为什么这样设计？

- `[RTL]` AO 将 SBR、Scale、Control、Activation 和 SB Writer 分成独立模块。
- `[推断]` 这样将 MAC 的高吞吐累加路径与量化/激活处理解耦，允许后处理以自己的参数和节拍工作。
- `[推断]` Activation LUT 可能比普通算术路径慢，因此 AO Control 的 throttle 和 FIFO/valid 控制用于保持数据与控制字段对应。
- `[待验证]` AO 与 MAC 是否在特定 Block/Stripe 上达到完全重叠，需要检查 TSU dependency、AB/OB 容量和具体波形。

### 7.6 源码定位

- `[RTL]` AO 顶层实例：`ethosu65_ao.sv:217–426`。
- `[RTL]` Scale 子模块：`ethosu65_ao_scale.sv`。
- `[RTL]` AO Control：`ethosu65_ao_ctrl.sv`。
- `[RTL]` AO SBR/SBW：`ethosu65_ao_sbr.sv`、`ethosu65_ao_sbw.sv`。
- `[RTL]` Activation：`ethosu65_ao_sigmoid.sv`、`ethosu65_ao_act_lut.sv`。

## 8. Pipeline 5：OFM 输出流水线

### 8.1 这条流水线解决什么问题？

AO 将最终 OFM 数据写入片上 OB；OFM DMA 再按外部 OFM Tensor 的布局、地址、宽度和 burst 组织，将数据写回系统内存。

### 8.2 功能路径

```mermaid
flowchart LR
    OB["Output Buffer"]
    READER["OFM SB Reader"]
    PACK["OFM pack / pack buffer"]
    WRITER["OFM external writer"]
    AXI["AXI write channels"]
    MEM["External Memory"]

    OB -->|"OB read request / data"| READER
    READER -->|"OFM elements / control"| PACK
    PACK -->|"packed AXI write beats"| WRITER
    WRITER -->|"AW address / W data / WLAST"| AXI
    AXI -->|"write response B channel"| WRITER
    AXI -->|"write data commit"| MEM
```

### 8.3 节点说明

- **OB**：AO 写入的 OFM 片上输出缓冲区。
- **OFM SB Reader**：发起 OB 读取并接收 OFM 数据。
- **OFM pack / pack buffer**：根据输出精度和外部数据布局，把内部元素组合成 AXI 写数据 beat，并暂存待发送数据。
- **OFM external writer**：产生 AXI 写地址和写数据控制，管理 burst。
- **AXI write channels**：AW、W、B 三个写通道。
- **External Memory**：接收 OFM 写回数据。

### 8.4 每条边的方向说明

1. `OB → OFM SB Reader`：Reader 发出 OB 读请求；OB 返回对应 OFM 数据。
2. `OFM SB Reader → OFM pack`：把读取到的 OFM 元素和控制信息交给 Pack。
3. `OFM pack → OFM external writer`：提供已组合的 AXI 写数据 beat 及对应长度/边界控制。
4. `OFM external writer → AXI write channels`：发送 AW 地址、W 数据和 WLAST 等控制。
5. `AXI write channels → OFM external writer`：B channel 返回写响应，Writer 据此更新事务完成状态；这是反向完成反馈。
6. `AXI write channels → External Memory`：AXI 从设备接收写事务并更新外部内存内容。

### 8.5 为什么这样设计？

- `[RTL]` OFM 路径将 OB 读取、数据 Pack 和外部 Writer 分开。
- `[推断]` Pack 与 Writer 分离可让片上读数据组织和 AXI burst 发送分别处理，减少外部总线节奏对 OB 读取控制的直接耦合。
- `[待验证]` Pack buffer 的真实可吸收突发数量、AXI outstanding 深度和端到端写回吞吐需结合相关 FIFO/状态机参数统计。

### 8.6 源码定位

- `[RTL]` DMA OFM 顶层实例：`ethosu65_dma.sv:1005` 起。
- `[RTL]` OFM 相关模块：`ethosu65_dma_ofm.sv`、`ethosu65_dma_ofm_sb_reader.sv`、`ethosu65_dma_ofm_pack.sv`、`ethosu65_dma_ofm_pack_buf.sv`、`ethosu65_dma_ofm_ext_writer.sv`。
- `[RTL]` AXI B input pipe：`ethosu65_dma.sv:452–459`。

## 9. 独立搬运路径：M2M Pipeline

M2M（Memory-to-Memory）是数据搬运引擎，不是 MAC 计算流水线，也不是 IFM/OFM 的同义词。

### 9.1 主要结构

`ethosu65_dma.sv` 实例化 `ethosu65_dma_m2m`，并在 M2M SB write request 到 SBW arbiter 之间实例化 `ethosu65_multi_pipe_stage`。

```mermaid
flowchart LR
    M2M["M2M engine"]
    ALIGN["M2M aligner / shifter"]
    PIPE["Multi-pipe-stage"]
    ARB["SBW arbiter"]
    SB["Shared Buffer"]
    SRC["M2M source data"]

    SRC -->|"source data stream"| M2M
    M2M -->|"aligned / shifted destination write request"| ALIGN
    ALIGN -->|"SBW address / data / core select"| PIPE
    PIPE -->|"registered write request"| ARB
    ARB -->|"granted SB write"| SB
```

### 9.2 节点说明

- **M2M source data**：M2M 命令指定的源数据。
- **M2M engine**：负责 M2M descriptor、读取/写入进度和传输控制。
- **M2M aligner/shifter**：处理源数据与目标写入粒度之间的对齐/移位。
- **Multi-pipe-stage**：对 M2M SB write request 做多级寄存器流水传递。
- **SBW arbiter**：与其他 Shared Buffer 写入请求竞争写端口。
- **Shared Buffer**：接收获准的 M2M 写入请求。

### 9.3 每条边的方向说明

1. `M2M source data → M2M engine`：提供源数据；源地址与传输信息来自 M2M 命令/descriptor。
2. `M2M engine → M2M aligner/shifter`：提供读回数据和目标写入所需控制。
3. `M2M aligner/shifter → Multi-pipe-stage`：提交已对齐的 SB 写地址、数据和 core select。
4. `Multi-pipe-stage → SBW arbiter`：把寄存器流水后的写请求送到对应 core 的 SBW 仲裁入口。
5. `SBW arbiter → Shared Buffer`：只有仲裁获准后，才向 SB 提交实际写入。

### 9.4 这条 pipe 有多少级？

`ethosu65_dma.sv` 中 `ethosu65_multi_pipe_stage` 的参数决定 stage 数量；应以该实例 `.STAGES(...)` 的实际参数为准，不能只根据模块名猜测。当前可确认该模块位于 M2M SBW 请求和 arbiter 之间；本篇不将它的每一级都计为一条新的功能流水线。

### 9.5 源码定位

- `[RTL]` M2M 实例：`ethosu65_dma.sv:869` 起。
- `[RTL]` M2M SBW request pipeline：`ethosu65_dma.sv:919–954`。
- `[RTL]` M2M aligner/shifter：`ethosu65_dma_m2m_aligner.sv`、`ethosu65_dma_m2m_shifter.sv`。
- `[待验证]` `ethosu65_multi_pipe_stage` 的具体级数与每级 backpressure 行为，应继续读取该通用模块定义及当前实例参数，不能从模块名推测。

## 10. TSU：不是 Tensor 数据流水线，而是全局推进控制

### 10.1 TSU 做什么？

TSU（Tensor Scheduling Unit）处理 Block/Stripe 调度与依赖。它决定某个 Block/Stripe 何时具备执行条件，以及执行中的不同 Operation 之间如何等待/放行。

它传递的主要是命令、配置、依赖状态和调度控制，而不是 IFM/Weight/OFM 的 Tensor payload。

### 10.2 为什么 TSU 不应算作第七条数据流水线？

- 它没有像 IFM DMA 或 MAC 那样承担主要 Tensor 数据搬运/计算。
- 它的输出影响数据引擎何时工作，而不是代替这些引擎处理数据。
- P/Q/D 等依赖关系控制 Block/Stripe 的可执行条件，属于调度/控制网络。

### 10.3 它如何影响流水线重叠？

`[推断]` 当生产者 Block 尚未产生消费者需要的数据时，TSU 依赖关系阻止消费者过早读取；当依赖满足，消费者可推进。它是跨流水线协调机制。

但必须区分：

- **依赖满足**：控制层允许某项工作开始/继续；
- **数据可用**：对应 SRAM/Buffer 中确实有数据且读接口可接受；
- **引擎空闲**：执行单元能够接收新工作。

这三个条件不是同一件事。

### 10.4 源码定位

- `[RTL]` TSU 顶层：`ethosu65_cc_tsu.sv`。
- `[RTL]` Stripe/Block register banks：`ethosu65_cc_tsu_reg_bank_stripe.sv`、`ethosu65_cc_tsu_reg_bank_block.sv`。
- `[RTL]` traversal/dispatch：`ethosu65_cc_tsu_traversal.sv`、`ethosu65_cc_tsu_blk_dispatch.sv`。

## 11. 多条流水线如何重叠工作？

### 11.1 理想化 Block 级重叠示例

以下是**逻辑示例，不是 RTL 周期级时序**。假设有连续 Block A、B、C，数据依赖允许后续阶段开始：

```mermaid
flowchart TD
    A["Block A: IFM/Weight preparation"] -->|"A operands ready"| B["Block A: MAC compute"]
    B -->|"A accumulator available"| C["Block A: AO post-process"]
    C -->|"A OFM ready in OB"| D["Block A: OFM writeback"]
    E["Block B: IFM/Weight preparation"] -->|"B operands ready"| F["Block B: MAC compute"]
    F -->|"B accumulator available"| G["Block B: AO post-process"]
    G -->|"B OFM ready in OB"| H["Block B: OFM writeback"]
```

这种图只能说明不同 Block 的不同阶段可能重叠，不表示 U65 一定按 A 完成全部流程后再执行 B，也不表示每个阶段只占一个周期。

### 11.2 一个时间重叠表

| 时间窗口（示意） | 输入准备 | MAC | AO | OFM 写回 |
|---|---|---|---|---|
| T0 | Block A | 空闲/前序工作 | 空闲 | 空闲 |
| T1 | Block B | Block A | 空闲 | 空闲 |
| T2 | Block C | Block B 或 A 的后续工作 | Block A | 空闲 |
| T3 | Block D | Block C | Block B | Block A |
| T4 | Block E | Block D | Block C | Block B |

**[推断]** 这种重叠是多引擎 + 中间 Buffer + 依赖调度共同支持的目标。实际能否达到，取决于 Block dependency、Buffer 空间、AXI/SB 仲裁、Weight 到达和 AO/OFM 反压。

### 11.3 为什么不能直接宣称“每一级每周期都能处理一个 Block”？

因为：
- Block 的大小不一定相同；
- MAC 计算周期由卷积维度、DPU 并行度和数据供给决定；
- IFM/Weight 可能遇到 AXI 等待；
- AO 可能遇到多节拍 Scale 或 LUT throttle；
- OFM 可能遇到 OB/AXI backpressure；
- TSU 依赖可能阻止后续 Block 提前启动。

所以，功能路径有流水化结构，不等于固定一拍一 Block。

## 12. 为什么 U65 采用这种多流水线结构？

### 12.1 将不同性质的工作分开

- DMA 负责外部数据读取/写回和格式组织；
- MAC AI 负责数据供给与 DPU 操作数组织；
- DPU array 负责并行乘法；
- Adder array 负责归约与累加；
- AO 负责量化和 Activation；
- TSU 负责 Block/Stripe 依赖和推进。

这些工作对数据宽度、延迟、吞吐和控制条件的要求不同。拆分后可以分别设计缓冲和握手。

### 12.2 用 Buffer 解耦生产者和消费者

IFM/Weight 的读取速度未必等于 DPU 的消费速度；MAC 产生累加结果的节奏未必等于 AO 的后处理节奏；AO 输出也未必等于 AXI 写回速度。

中间的 SB、AB、OB、FIFO 和 pipe register 用来暂存数据，使上下游不必在同一个时钟周期完成整个端到端动作。

### 12.3 让慢速外部访问与快速内部计算解耦

外部 AXI 访问具有响应延迟、burst 和仲裁；内部 MAC 计算则按 DPU/adder 节奏推进。输入/输出 pipe、FIFO 和 Buffer 把二者隔开，减少外部访问延迟直接传播到每个内部计算节拍的机会。

### 12.4 让控制依赖和数据传输分离

TSU 负责“何时允许执行”，DMA/MAC/AO 负责“实际处理什么数据”。这样可以在不把所有数据路径塞入一个中央状态机的情况下管理 Block/Stripe 依赖。

### 12.5 代价

多流水线并非没有成本：

- 更多 FIFO、Buffer 和寄存器；
- 更复杂的 valid/ready/backpressure；
- 多引擎之间的资源仲裁；
- 数据与控制 metadata 必须保持对齐；
- reset/flush/error/abort 处理更复杂；
- 调试时必须跨模块追踪同一个 Block/Stripe 的状态。

## 13. 读 RTL 时如何识别一条 Pipeline？

不要只搜索名字里带 `pipe` 的模块。建议按以下步骤：

1. 找数据源：谁产生 payload？
2. 找数据目的地：谁最终消费 payload？
3. 追踪中间变换：unpack、pack、align、shift、multiply、accumulate 等。
4. 找缓存边界：FIFO、RAM、register bank。
5. 找推进条件：valid/ready、enable、grant、response valid。
6. 找反压：下游 not-ready 如何阻止上游覆盖/丢数据？
7. 找控制关联：数据对应哪个 Block/Stripe/Operation？
8. 区分局部 stage 和端到端功能路径。
9. 固定 CFG，确认 generate 分支和参数值。
10. 若要统计周期级级数，必须从寄存器边界和 handshake 延迟逐级数，不能从模块数量推断。

## 14. “流水线数量”统计结果

| 统计口径 | 可以识别的数量/对象 | 是否能给出整个 NPU 唯一总数 |
|---|---|---|
| 主要功能数据路径 | 5 条：IFM 输入、Weight 供给、MAC 计算、AO 后处理、OFM 输出 | 否；M2M 是额外搬运路径，且路径之间共享资源 |
| 额外数据搬运引擎 | 至少单独识别 M2M 路径 | 否；它与 IFM/OFM 路径有交叉资源 |
| 主要计算子阶段 | MAC 内 3 个主要模块阶段：AI、DPU Array、Adder Array | 这是 MAC 的模块划分，不是全芯片 pipeline stage 总数 |
| AO 子阶段 | SBR、Scale、Control/Activation、SB Writer 等功能模块 | 不是固定周期级数；部分 Activation 为分支路径 |
| DMA 内部寄存器 pipe | AXI R/B input pipe、M2M multi-pipe-stage 等 | 数量取决于模块实例、参数和 CFG |
| FIFO | AI/AA/DPU/VSC FIFO、DMA FIFO、LUT FIFO 等 | FIFO 个数不是 pipeline 条数 |

**因此，如果问题是“架构上有几条主要数据流水路径”，可以回答：5 条主要功能路径 + 1 条 M2M 搬运路径，另有 TSU 调度控制网络。**

**如果问题是“RTL 一共有多少级流水寄存器”，当前不能给一个可信的单一数字。** 必须先定义是否把 FIFO、RAM latency、AXI register slice、每个 arithmetic register stage 都纳入统计，再固定 CFG 对所有相关模块逐级统计。

## 15. 需要继续验证的事项

1. **[待验证] Weight 供给全链路**：从 DMA Weight descriptor/AXI 读取一直追到 MAC AI Weight FIFO，列出每个实际模块和数据格式。
2. **[待验证] IFM pipeline stage 数**：按寄存器边界统计 AXI R pipe、IFM unpack FIFO、SB writer 请求级。
3. **[待验证] MAC 周期级 pipeline**：固定 Operation 和 CFG，追踪 AI→DPU→Adder 的 valid/ready/enable。
4. **[待验证] AB prefetch latency**：验证 `s_acc_prefetch_pipeline[4:0]` 每一位对应的实际周期和 RAM 读延迟。
5. **[待验证] AO pipeline latency**：分别测普通 Activation、Sigmoid/Tanh、Programmable LUT 路径的延迟和吞吐。
6. **[待验证] OFM AXI write pipeline**：统计 OB read、pack buffer、AW/W/B 的 outstanding 和 backpressure。
7. **[待验证] 跨 Block overlap**：使用真实 TSU/Block dependency 和 buffer 状态波形，确认哪些 Block 阶段能够同时活动。
8. **[待验证] 全芯片 pipeline stage census**：定义统一统计规则后，对每个 sequential boundary 建表，才可回答精确总级数。

## 16. 总结

U65 的数据通路不是一条串行流水线，而是由多条功能路径组成：

- IFM 输入路径：外部 IFM 读取、解包、写入 Shared Buffer；
- Weight 供给路径：外部 Weight 读取、流式整理、送入 MAC AI；
- MAC 计算路径：AI 组织操作数、DPU 并行计算、Adder Array 归约/累加；
- AO 后处理路径：读取 AB、Scale、Activation、写入 OB；
- OFM 输出路径：读取 OB、Pack、AXI 写回；
- M2M 搬运路径：执行额外的 Memory-to-Memory 数据传输。

TSU/Command Control 不应计为 Tensor 数据流水线，它负责 Block/Stripe 依赖和推进。

**最准确的回答是：按主要功能数据路径口径，识别 5 条主路径，另有 M2M 搬运路径；按物理寄存器流水级口径，没有脱离统计定义和 CFG 的固定总数。** 设计上采用多路径、多 Buffer 和独立控制，是为了让外部数据搬运、内部计算、量化后处理和结果写回可以在依赖与资源允许时重叠推进，而不是让所有工作锁定在一条长串行路径上。
