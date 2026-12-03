# Ethos-U65 RTL 深入分析（六）：Cross-Operation Dataflow

> **分析对象**：Ethos-U65 RTL 普通命令流中的跨算子（Cross-Operation）数据路径、Stripe 调度、Block Dependency、写回完成反馈及 M2M 数据通路。  
> **源码基线**：`logical(3).tar`，`logical/config/ethosu65.yaml` 标注版本 `ETHOSU65-ML006-r0p0-00eac0`，配置 `NUM_MACS: 512`。本分析依据归档中的静态 RTL；未执行 elaboration、仿真或波形验证。  
> **证据标记**：`[RTL]` 表示可由当前源码直接核实；`[推断]` 表示根据 RTL 结构推导；`[示例]` 表示为解释机制设定的场景；`[待验证]` 表示静态源码尚不足以确认的行为。  
> **范围限制**：本篇聚焦普通算子命令流及已追踪的 OFM、IFM、M2M、TSU 路径。不把调度重叠等同于数据直通，也不把示意时序当作真实周期结果。

## Change History

| Version | Date | Change |
|---|---|---|
| 1.0 | 2026-12-03 | 初始跨算子数据流分析 |
| 2.0 | 2026-12-03 | 按 Wiki 规范重新组织；以 `logical(3).tar` 重新核对关键 RTL；补充证据等级、端到端路径、P/Q/D 精确定义、图示逐节点及逐方向解释、自审修订 |

## 1. 本篇要回答的问题

一个 NPU 模型通常由多个算子组成。例如：

```text
Input → Conv2D → MaxPool → Conv2D → Output
```

前一个算子（Producer，生产者）的输出张量，会成为后一个算子（Consumer，消费者）的输入张量。这里有三个彼此独立的问题：

1. **数据放在哪里？** Producer 生成的 OFM（Output Feature Map）是否必须写到 NPU Shared Buffer 之外，再由 Consumer 重新读取？
2. **什么时候允许执行？** Producer 的全部输出是否必须完成，Consumer 才能开始？还是可以按 Block 建立依赖并交叠调度？
3. **什么事件代表完成？** MAC 算完、AO 生成输出、OB 被 DMA 取走、AXI 写响应返回，分别代表不同阶段，不能混为一个 `done`。

本篇的核心结论：

- **[RTL] 跨 Stripe 的 Block 级调度由 TSU 的 Block Dependency 控制。** 它依据前一个 Stripe 尚未完成写回的输出 Block 数量，以及当前 Stripe 的 IFM 遍历计数，决定是否允许 dispatch 当前 Block。
- **[RTL] 已追踪的普通 OFM→IFM 路径经过外部 AXI 地址空间。** AO 将结果写入固定 OB 区域，OFM DMA 从 OB 读取并经 AXI 写出；Consumer 的 IFM DMA 再经 AXI 读入，并写入 IB。
- **[RTL] M2M 的目的端可选择 AXI RAM 或 Shared Buffer RAM，但 M2M 源端描述符没有与目的端相同的 RAM 选择字段；其读路径由 AXI stream reader 发起。** 因此不能把 M2M 描述为 SB→SB 的通用内部复制引擎。
- **[推断] Block Dependency 的主要收益是允许部分写回、外部读入和任务准备与前一 Stripe 的剩余工作重叠；它本身不消除中间张量的外部写入和重新读取。**
- **[待验证]** 实际可隐藏多少延迟、能否达到特定吞吐率，必须结合完整配置、AXI 环境、valid/ready 波形和性能事件测量。

## 2. 先区分四种不同优化

| 机制 | 做了什么 | 是否自动消除中间张量的外部写/读 |
|---|---|---|
| 算子融合（Operator Fusion） | 将可融合的后处理操作并入 Producer 的输出处理，例如把 ReLU 放进 AO 激活路径 | 对被融合掉的独立算子边界，可以消除对应中间张量 |
| 跨算子流水 / Block Dependency | Producer 尚有 Block 在途时，允许 Consumer 的部分 Block 在依赖条件满足后开始 dispatch | **不保证**；普通 OFM→IFM 仍可经 AXI 写回和重读 |
| 片上直通 / On-chip Bypass | Producer 输出留在片上可访问的存储中，Consumer 直接从该存储读取 | 可以消除中间张量的 AXI 往返，前提是无需 spill |
| In-place | Producer 输出与 Consumer 输入使用同一外部地址范围 | 不消除搬运；还必须避免覆盖尚未读取的旧输入 |

这里的“外部”是相对于 NPU Shared Buffer（SB）而言。它可能是 SoC 内部共享 SRAM，也可能是其他系统存储，并不必然指片外 DRAM。

不要把这些优化混成一个概念。例如，Block Dependency 可以让 Consumer 较早启动，但 Consumer 的 IFM 仍可能通过 AXI 从 Producer 的 OFM 地址读取；这只是时间上的交叠，不是数据路径上的片上直通。

## 3. 普通算子的 Producer→Consumer 数据路径

### 3.1 数据路径图

下图描述已追踪的普通 OFM→IFM 路径。图中 `External memory` 表示 NPU Shared Buffer 之外、由 AXI 地址访问的存储区域。该图是模块级数据路径抽象，不表示所有模块之间只有一条物理连线。

```mermaid
flowchart LR
    MACA["Producer MAC"] -->|"partial sum / final accumulator result"| AB["AB accumulator storage"]
    AB -->|"accumulator data and valid"| AO["AO: bias / scale / activation"]
    AO -->|"quantized OFM word"| OB["OB: fixed output buffer"]
    OB -->|"OB read request and returned word"| OFMR["OFM SB Reader"]
    OFMR -->|"SB read data"| PACK["OFM Pack"]
    PACK -->|"packed OFM write data"| AXIW["AXI write channel"]
    AXIW -->|"AW address + W data"| MEM["External memory: intermediate tensor"]
    MEM -->|"AXI read response data"| AXIR["AXI read channel"]
    AXIR -->|"read data"| RB["DMA read buffer"]
    RB -->|"buffered input data"| UNPACK["IFM Unpack"]
    UNPACK -->|"formatted IFM word and SB write request"| IB["IB: input buffer"]
    IB -->|"IFM values for MAC consumption"| MACB["Consumer MAC / Pool"]
```

### 3.2 节点说明

| 节点 | 代表什么 | 输入 | 输出 / 保存内容 | 职责 |
|---|---|---|---|---|
| Producer MAC | 前一个算子的 MAC 计算路径 | IB 输入、解码权重及控制配置 | 部分和或最终累加结果 | 完成卷积等算子的乘加计算 |
| AB | Accumulator Buffer，累加缓冲区 | MAC 的累加读写请求 | Partial Sum / accumulator word | 保存尚未完成量化和输出处理的累加值 |
| AO | Arithmetic/Output 处理路径 | AB 累加值、Bias/Scale、激活配置 | 量化后的 OFM 数据 | 执行偏置、缩放、移位、激活等输出处理 |
| OB | Output Buffer，输出缓冲区 | AO 输出写请求 | OFM word；在两个 half 之间切换 | 暂存 AO 产生的数据，解耦 AO 与 OFM DMA 的消费速度 |
| OFM SB Reader | OFM DMA 内的 SB 读取端 | OB 可用状态、读取地址和长度 | 从 OB 读出的数据 | 将 OB 中的 OFM 数据送入 Pack 路径 |
| OFM Pack | OFM 数据打包单元 | SB 读数据及输出格式配置 | 按外部张量布局组织的数据 | 将内部数据组织转换为 AXI 写数据格式 |
| AXI write channel | AXI 写地址/写数据通道 | 写地址、打包后的 OFM 数据 | 写事务及后续 B 响应 | 将 Producer 的 OFM 写入配置的外部地址 |
| External memory | NPU Shared Buffer 之外的 AXI 可访问存储 | AXI 写事务 | 中间张量字节 | 保存 Producer 输出，供 Consumer 后续读取 |
| AXI read channel | AXI 读地址/读数据通道 | Consumer IFM 读请求 | AXI 返回数据 | 从中间张量地址取回 Consumer 所需数据 |
| DMA read buffer | 对应 AXI 读通道的 Read Buffer | AXI R 数据 | 暂存的读数据 | 缓冲总线返回数据与后续 Unpack 消费之间的速率差 |
| IFM Unpack | IFM 解包/格式转换路径 | Read Buffer 数据及 IFM 布局配置 | 按内部 IFM 存储格式组织的数据 | 将外部 IFM 数据变换为可写入 IB 的格式 |
| IB | Input Buffer，输入缓冲区 | IFM DMA 的 SB 写请求 | MAC 可读取的 IFM word | 为 Consumer 的 MAC/Pooling 数据通路提供输入 |
| Consumer MAC / Pool | 后一个算子的计算路径 | IB 中的 IFM、相应权重或 Pool 配置 | Consumer 的累加结果或输出结果 | 执行后一个算子 |

### 3.3 边 / 方向说明

| 有向边 | 传递内容 | 发起方与接收方如何使用 | 关系类型 |
|---|---|---|---|
| Producer MAC → AB | Partial Sum 或最终累加结果 | MAC 发起累加写入；AB 保存后续还要继续累加或交给 AO 的值 | 数据 |
| AB → AO | 累加数据及有效/读取控制 | AO 请求读取 AB；AO 使用该值执行 Bias/Scale/Activation 等输出处理 | 数据与握手 |
| AO → OB | 量化后的 OFM word | AO 的输出写端口将数据写到 OB 固定区域 | 数据 |
| OB → OFM SB Reader | OB 读取请求、OB 中返回的数据 | OFM Reader 在 OB 数据可用时发起读取，并消费返回 word | 数据与握手 |
| OFM SB Reader → OFM Pack | SB 读取数据 | Pack 按 OFM 输出格式组织数据 | 数据 |
| OFM Pack → AXI write channel | 打包后的 OFM 写数据 | OFM DMA 产生 AXI W 数据，并配合写地址通道完成事务 | 数据 |
| AXI write channel → External memory | AW 地址与 W 数据 | AXI 从设备按地址接收写事务，将 Producer OFM 存入中间张量地址 | 外部存储写入 |
| External memory → AXI read channel | AXI R 返回数据 | Consumer 的 IFM 读事务从同一中间张量地址取回数据 | 外部存储读取 |
| AXI read channel → DMA read buffer | R 数据及其有效信息 | Read Buffer 接收并暂存 AXI 返回的数据 | 数据与握手 |
| DMA read buffer → IFM Unpack | 缓冲后的数据 | Unpack 消费 Read Buffer 数据，并按内部布局重组 | 数据 |
| IFM Unpack → IB | 内部格式的 IFM word、SB 写地址/请求 | IFM DMA 申请 SB 写入；IB 保存 Consumer 需要读取的 IFM | 数据与握手 |
| IB → Consumer MAC / Pool | IFM word | Consumer 的计算单元读取 IFM，执行卷积或池化 | 数据 |

### 3.4 图示边界

- `[RTL]` 图中的路径由 AO 输出写接口、OB 读取接口、OFM DMA、AXI 写/读接口、IFM DMA 与 SB 写接口组成；不是 AO 直接连到 Consumer IB。
- `[RTL]` 图中没有画出每个 AXI arbiter、Read Buffer 实例、Unpack 子模块、SB write arbiter、ID/response tracking FIFO 等中间细节。
- `[推断]` 这些缓冲和流水级允许不同任务处在不同处理阶段，但不代表 Producer MAC 与 Consumer MAC 在同一单核计算阵列上同时执行。
- `[待验证]` 实际每次张量搬运会拆成多少 AXI burst、产生多少总线 beat、是否与其他 DMA 通道争用，必须由具体地址、对齐、配置和波形确定。

### 3.5 源码依据

- `[RTL]` `logical/ethosu65/verilog/ethosu65_pkg.sv:347–353`：定义 OB 固定逻辑起点和 IB 固定逻辑起点。
- `[RTL]` `logical/ethosu65/verilog/ethosu65_pkg.sv:416–424,464–470`：定义 MAC IB 端口资格及 AO 写端口资格；物理 Bank 0 不属于 MAC IB 读端口资格，AO 写端口 mask 只允许 Bank 0。
- `[RTL]` `logical/ethosu65_ao/verilog/ethosu65_ao.sv:410–426,430–445`：AO 的 OB 写请求和 OB valid/ready 接口；`433–435` 将 AO 输出地址加上 `SB_OB_BASE_ADDR`。
- `[RTL]` `logical/ethosu65_dma/verilog/ethosu65_dma_ofm_sb_reader.sv:169–188,312–334`：OFM Reader 计算 OB half 的基地址、偏移和数据可用条件。
- `[RTL]` `logical/ethosu65_dma/verilog/ethosu65_dma.sv:1005–1042`：OFM DMA 接收 OB valid/ready，并连接 SB reader 请求与 AXI 写通道。
- `[RTL]` `logical/ethosu65_dma/verilog/ethosu65_dma.sv:978–1003`：IFM DMA 的 AXI 读接口和 SB 写仲裁连接。
- `[RTL]` `logical/ethosu65_sb/verilog/ethosu65_sb.sv:119–128,166–177,319–327`：SB 对不同读写端口应用 Bank mask。

## 4. 为什么普通 OFM→IFM 路径不是片上直通

### 4.1 关键存储端口限制

`[RTL]` 在当前配置对应的 package 定义中：

- `SB_OB_LOGICAL_BANK_OFFSET = 0`，OB 的逻辑起点是 logical bank 0。
- `SB_IB_LOGICAL_BANK_OFFSET = 2`，IB 的逻辑起点是 logical bank 2。
- `SB_VALID_MAC_IB_PORTS` 将物理 Bank 0 的 MAC IB 读资格清零。
- `SB_VALID_AO_WR_PORTS` 只将物理 Bank 0 的 AO 写资格置位。
- `ethosu65_sb.sv` 将这些资格 mask 应用到实际 SRAM 请求的 valid/address/data。

因此，Producer AO 写出的 OB 区域，并不是 Consumer MAC 可以通过普通 IB 读端口直接读取的区域。

### 4.2 端口资格示意

```mermaid
flowchart LR
    AO["AO output write port"] -->|"write request; Bank 0 permitted"| B0["Physical Bank 0 / OB"]
    B0 -->|"OB read request and data"| OFMR["OFM SB Reader"]
    OFMR -->|"OFM stream"| AXI["AXI write path"]
    AXI -->|"external write / later external read"| EXT["External memory"]
    EXT -->|"IFM read response"| IFM["IFM DMA / Unpack"]
    IFM -->|"SB write request"| IB["IB region"]
    IB -->|"MAC IFM read request"| MAC["MAC IFM read ports"]
    B0 -.->|"direct OB-to-MAC read is blocked by MAC IB mask"| MAC
```

#### 节点说明

- **AO output write port**：AO 的 SB 写端口，产生 OFM word、目标地址和写有效请求。
- **Physical Bank 0 / OB**：固定分配给 OB 的物理 Bank 区域，接收 AO 输出。
- **OFM SB Reader**：从 OB 两个 half 中按地址读取输出数据。
- **AXI write path**：接收 Pack 后的 OFM，发起外部写事务。
- **External memory**：保存中间张量的外部 AXI 地址空间。
- **IFM DMA / Unpack**：通过 AXI 读取中间张量，并转换成 IB 写入格式。
- **IB region**：供 MAC IFM 读端口读取的输入缓冲区域。
- **MAC IFM read ports**：读取 IB 数据并送入计算阵列。

#### 边 / 方向说明

1. `AO output write port → Physical Bank 0 / OB`：AO 写端口发出 OFM 写请求；Bank 0 是其允许写入的目标区域。
2. `Physical Bank 0 / OB → OFM SB Reader`：OFM Reader 发起 OB 读取，OB 返回 OFM word；这是输出 DMA 的数据源。
3. `OFM SB Reader → AXI write path`：Reader 将 OB 数据交给 OFM Pack/写通道；图中省略了 Pack 的细节。
4. `AXI write path → External memory`：AXI 写地址和数据把 Producer OFM 保存到外部地址。
5. `External memory → IFM DMA / Unpack`：Consumer 的 IFM AXI 读事务取回中间张量数据。
6. `IFM DMA / Unpack → IB region`：IFM DMA 将内部格式数据写入 IB。
7. `IB region → MAC IFM read ports`：MAC IFM 端口读取 IB 中的数据，作为 Consumer 的输入。
8. `MAC IFM read ports ⇢ Physical Bank 0 / OB`（虚线反向检查）：这条虚线不是一条可用数据通路，而是说明 MAC IFM 读端口资格 mask 排除了 Bank 0；它表达“不能从 OB 直接读”，不表示 MAC 会向 OB 发起请求。

#### 图示边界与结论

- 图中的实线是已追踪的数据方向；虚线是端口资格限制的说明，不是 RTL 数据连线。
- `[RTL]` AO 写资格与 MAC IB 读资格是不同的端口 mask。仅把 Producer 的 OFM_BASE 配置成与 Consumer 的 IFM_BASE 相同，只是让两个操作引用同一个外部地址，不会改变 SB 物理 Bank 的端口资格。
- `[RTL]` 不能由“OB 和 IB 都位于 Shared Buffer”推导出它们之间存在任意直接读写能力。
- `[待验证]` 本文没有穷举 debug、MBIST、测试模式或特殊配置下的所有非普通访问路径；结论限定于已追踪的普通计算数据路径。

## 5. M2M 能否承担 SB→SB 内部复制？

M2M（Memory-to-Memory）是一条独立的数据搬运引擎，可用于在外部地址空间与目标存储区域之间执行搬运。需要区分源端和目的端描述符，不能只看到目的端可以选择 SB，就认为源端也可以从 SB 读取。

### 5.1 M2M 数据通路

```mermaid
flowchart LR
    CMD["M2M command"] -->|"src/dst region, offsets, length, stride"| READER["M2M AXI stream reader"]
    READER -->|"AXI AR request"| AXI_R["AXI read channel"]
    AXI_R -->|"R data"| ALIGN["M2M aligner"]
    ALIGN -->|"aligned data"| WRITER["M2M stream writer"]
    WRITER -->|"AXI AW/W when dst is AXI"| AXI_W["AXI write channel"]
    WRITER -->|"SB write request when dst is SB"| SB_ARB["SB write arbiter"]
    SB_ARB -->|"write request / data"| SB["Shared Buffer"]
```

#### 节点说明

- **M2M command**：由命令接口提供的搬运描述符，包含源/目的 region、偏移、长度及可选 stride 参数。
- **M2M AXI stream reader**：M2M 读端，依据 `src_offset` 和源 region 生成 AXI 读请求。
- **AXI read channel**：向外部地址空间发起读事务并返回数据。
- **M2M aligner**：处理 AXI 返回数据与目标写入所需的对齐关系。
- **M2M stream writer**：根据目的 region 选择 AXI 写或 SB 写。
- **AXI write channel**：当目的区域选择 AXI RAM 时，接收 M2M 的写地址和写数据。
- **SB write arbiter**：当目的区域选择 SB RAM 时，仲裁 M2M 的 SB 写请求与其他写入客户端。
- **Shared Buffer**：接收 M2M 送来的数据，供后续 NPU 模块使用。

#### 边 / 方向说明

1. `M2M command → M2M AXI stream reader`：搬运命令将源地址、源 region、长度和 stride 信息交给读端。
2. `M2M AXI stream reader → AXI read channel`：读端发出 AXI AR 请求，指定要从外部地址空间读取的数据范围。
3. `AXI read channel → M2M aligner`：AXI R 数据进入 M2M 数据通路，供 aligner 整理。
4. `M2M aligner → M2M stream writer`：对齐后的数据交给写端。
5. `M2M stream writer → AXI write channel`：目的端为 AXI RAM 时，写端发起 AW/W 写事务。
6. `M2M stream writer → SB write arbiter`：目的端为 SB RAM 时，写端产生 SB 写请求、地址和数据。
7. `SB write arbiter → Shared Buffer`：仲裁器选择 M2M 写请求并送入 SB 写端口。

#### 图示边界与 RTL 证据

- `[RTL]` `ethosu65_cc_tsu_pkg.sv:65–76`：`m2m_dst_region_t` 含 `ram` 字段，可取 `AXI_RAM` 或 `SB_RAM`；`m2m_src_region_t` 没有对应的 `ram` 字段。
- `[RTL]` `ethosu65_dma_m2m.sv:176–198`：M2M 读端实例化 `ethosu65_dma_stream_reader`，参数类型为 `m2m_src_region_t`，输出 AXI AR 请求。
- `[RTL]` `ethosu65_dma_m2m.sv:202–237`：M2M 写端接收对齐后的读数据，并同时暴露 AXI AW/W 与 SB write request 接口。
- `[RTL]` `ethosu65_dma_stream_reader.sv:151–154,327–340`：M2M source offset 生成 stream base，source region 索引 region configuration 并产生 AXI request。
- `[RTL]` `ethosu65_dma_stream_writer.sv:162–173,240–244`：目的端 `ram` 字段决定写端选择 AXI 写请求还是 SB 写请求。
- `[RTL]` `ethosu65_dma.sv:869–912`：M2M 的 AXI 读/写接口和 SB 写请求被连接到 DMA 顶层及 SB write arbiter。

**结论：** `[RTL]` 当前追踪到的 M2M 路径是“AXI 读取 → 对齐 → AXI 写出或 SB 写入”。它可用于把外部数据搬到 SB，但不能从这些接口推导出 SB→SB 的任意内部复制，也没有证据表明它能直接读取 AO 的 OB。M2M 的 SB 目的能力不等于 SB 源读取能力。

## 6. Command Parser、Stripe Context 与算子发射

### 6.1 为什么能有两个在途 Operation？

`[RTL]` `ethosu65_cc_cmd_parser.sv:790–811` 规定 `i_fifo_op_valid` 只有在 `i_active_op < 2` 时才允许新的 OP 发射。`i_active_op` 由 qread handler 的命令入队和 TSU 完成事件更新（`870–885`）。

这说明命令解析器允许最多两个 Operation 处于 active accounting 状态。它不意味着有两套独立 MAC。单个计算 core 的 MAC、AO 和相关 DMA/SB 资源仍然需要按各自的 ready/done 状态调度。

### 6.2 TSU 状态流程

```mermaid
flowchart TD
    IDLE["OP_IDLE"] -->|"OP command accepted; stripe bank available"| START["OP_START_NEW_STRIPE"]
    START -->|"start condition and target stripe has no outstanding blocks"| SETUP["OP_SETUP_NEW_BLOCK"]
    SETUP -->|"block configuration ready handshake"| DISPATCH["OP_DISPATCH_BLOCK"]
    DISPATCH -->|"P/Q/D dependency condition true"| UPDATE["OP_TRAVERSE_UPDATE"]
    UPDATE -->|"more blocks remain"| SETUP
    UPDATE -->|"last block in stripe"| STRIPEDONE["OP_STRIPE_DONE"]
    STRIPEDONE -->|"op-ready pulse; return to idle"| IDLE
```

#### 节点说明

- **OP_IDLE**：TSU 等待新的 OP 请求；有请求且 Stripe 写入 bank 可用时进入启动状态。
- **OP_START_NEW_STRIPE**：准备启用当前 Stripe 配置；还要满足 Stripe 资源/重配置条件，以及目标 Stripe bank 没有尚未完成的输出 Block。
- **OP_SETUP_NEW_BLOCK**：根据当前遍历坐标生成 Block 配置，并等待下游 Block 配置握手。
- **OP_DISPATCH_BLOCK**：等待 Block Dependency 条件；满足后发出当前 Block dispatch。
- **OP_TRAVERSE_UPDATE**：推进 TSU 遍历坐标，判断是否还有后续 Block。
- **OP_STRIPE_DONE**：标记当前 Stripe 的 Block 生成/dispatch 遍历结束，并向上游给出 TSU op-ready 事件。

#### 边 / 方向说明

1. `OP_IDLE → OP_START_NEW_STRIPE`：OP 请求有效且 Stripe 配置写入条件满足后，TSU 接受新的 Stripe 处理。
2. `OP_START_NEW_STRIPE → OP_SETUP_NEW_BLOCK`：Stripe 启动条件成立，且目标 Stripe bank 的 outstanding output-block counter 为零，TSU 开始生成首个 Block。
3. `OP_SETUP_NEW_BLOCK → OP_DISPATCH_BLOCK`：下游对 Block 配置返回 ready，TSU 才进入 dispatch 等待状态。
4. `OP_DISPATCH_BLOCK → OP_TRAVERSE_UPDATE`：当前 `i_blockdep` 条件为真，TSU 发出 Block dispatch 并准备推进遍历。
5. `OP_TRAVERSE_UPDATE → OP_SETUP_NEW_BLOCK`：当前 Block 不是 Stripe 最后一个 Block，TSU 推进遍历并准备下一 Block。
6. `OP_TRAVERSE_UPDATE → OP_STRIPE_DONE`：当前 Block 是 Stripe 最后一个 Block，TSU 结束本 Stripe 的 Block 生成过程。
7. `OP_STRIPE_DONE → OP_IDLE`：TSU 拉起 `i_tsu_op_ready`，随后回到空闲状态。

#### 图示边界

- `[RTL]` 该状态机来自 `ethosu65_cc_tsu.sv:185–253`。
- 图中没有画出 Stripe 配置复制、遍历器内部坐标寄存器、Block Dispatcher 各接口的独立指针，也没有画出 OFM 写回完成路径。
- **重要区别**：`OP_STRIPE_DONE` / `tsu_op_ready` 表示 TSU 已完成该 Stripe 的 Block 生成/dispatch 遍历；它不等价于所有 OFM 已经完成 AXI 写回。写回完成由独立的 `dma_ofm_blk_complete_i` 和完成跟踪路径参与管理。

### 6.3 两个 Stripe bank 不等于两个计算引擎

- `[RTL]` TSU 有两个 Stripe 配置 bank，并维护每个 Stripe 的 outstanding output-block counter。
- `[RTL]` Parser 的 `i_active_op < 2` 限制 Operation active accounting 数量。
- `[推断]` 双 Stripe 上下文让前一个 Stripe 尚有写回任务在途时，后一个 Stripe 的配置和 Block 生成有机会推进；但 MAC/AO 等共享计算资源是否立即执行后一个任务，还取决于各自接口队列、资源可用性和握手。
- `[待验证]` 要确认具体两个算子的计算任务在时间轴上的交叠程度，需要跟踪 dispatcher 的各接口指针、MAC ready/done、AO、DMA、AXI 和 SB backpressure。

## 7. Block Dependency：P、Q、D 的精确定义

本节是跨算子调度的核心。

### 7.1 RTL 条件

`[RTL]` `ethosu65_cc_tsu.sv:139–145,182–183` 定义：

- `P = s_outst_blk_cnt[i_prev_stripe]`：前一个 Stripe 已经 dispatch、且 `output_enable=1` 的输出 Block 数量，减去已经收到 OFM Block complete 反馈的数量。它表示前一 Stripe 仍未完成写回反馈的输出 Block 计数。
- `Q = s_ifm_blk_cnt`：当前 Stripe 的 IFM 遍历计数器。它不是“IFM DMA 已经读完的 Block 数”，也不直接等于 Consumer OFM Block 数。
- `D = current_stripe.blockdep`：当前 Stripe 的 Block Dependency 配置值；RTL 的 `MAX_BLOCKDEP` 为 3。

TSU 允许 dispatch 当前 Block 的条件：

```text
P == 0  OR  (P + Q) <= D
```

请注意 `P==0` 是独立的放行条件：只要前一个 Stripe 已经没有 outstanding output Block，Consumer 后续 Block 不再受 `P+Q<=D` 这一阈值限制。

### 7.2 P 如何变化？

`[RTL]` `ethosu65_cc_tsu.sv:277–295`：

- 当 `i_blk_dispatch && i_dispatch_output_enable` 为真，当前 Stripe 的 outstanding counter 加一。
- 当 `dma_ofm_blk_complete_i` 为真，对应 `s_complete_stripe` 的 outstanding counter 减一。
- 只产生 partial sum、`output_enable=0` 的 Block 不增加 P。

因此 P 不是“MAC 尚未计算完成的 Block 数”，也不是“AXI outstanding burst 数”。它是 TSU 以输出 Block 为粒度维护的未完成 OFM feedback 计数。

### 7.3 Q 如何变化？

`[RTL]` `ethosu65_cc_tsu.sv:297–300`：

- 新 Stripe 写入时，Q 清零。
- 当 Block dispatch 且 `i_ifm_blk_cnt_inc` 为真时，Q 加一。
- 当 Q 达到当前 `blockdep` 时停止继续增加，即 Q 在该阈值处饱和。

`[RTL]` `ethosu65_cc_tsu_traversal.sv:264–308`：

- 对 Conv、Reduce Sum、Depthwise、MaxPool、AvgPool：在 Subkernel X/Y 遍历达到相应末端时设置 `i_ifm_blk_cnt_inc`；IFM Z 还有后续深度段时继续推进相应遍历。
- 对 Elementwise 类操作：`i_ifm_blk_cnt_inc` 由 Elementwise 的 `output_enable` 对应节点控制。
- 因此 Q 的增长点由算子类型和遍历状态决定，并不等于每一个 dispatcher Block 命令，也不等于每一次 IFM DMA 请求。

### 7.4 D 的含义

D 不是“固定等待 D 个 Producer Block 后就开始”，也不是“Consumer 可以提前运行 D 个 Block”的独立计数器。它是 RTL 比较式中的阈值，用来限制前一个 Stripe 未完成输出 Block 数 P 与当前 Stripe IFM 遍历进度 Q 的组合值。

| D | Q=0 时允许的 P | Q=1 时允许的 P | Q=2 时允许的 P | Q=3 时允许的 P |
|---:|---|---|---|---|
| 0 | 仅 P=0 | Q 不会继续增长 | — | — |
| 1 | P=0 或 1 | 仅 P=0 | — | — |
| 2 | P=0、1、2 | P=0、1 | 仅 P=0 | — |
| 3 | P=0、1、2、3 | P=0、1、2 | P=0、1 | 仅 P=0 |

当 P=0 时，由 `P==0` 分支直接放行，不再受 Q 限制。表中“允许”只说明 TSU 的依赖比较式成立；Block Dispatcher 的队列、IB ready、MAC/AO ready 等条件仍可能阻止实际执行。

### 7.5 P/Q/D 逻辑示例

`[示例]` 假设 Producer A 的所有输出 Block 都已 dispatch，当前尚有 P=3 个输出 Block 没有完成反馈；Consumer B 的 D=2，且本例每次 B dispatch 都使 Q 增加 1。

| 事件 | P | Q | 比较结果 | B 是否可通过 Dependency |
|---|---:|---:|---|---|
| B 首次尝试 | 3 | 0 | 3+0>2 | 否 |
| A 收到一个 OFM complete | 2 | 0 | 2+0≤2 | 是，可 dispatch B0 |
| B0 dispatch 后 | 2 | 1 | 2+1>2 | 下一 Block 暂停 |
| A 再完成一个输出 Block | 1 | 1 | 1+1≤2 | 是，可 dispatch B1 |
| B1 dispatch 后 | 1 | 2 | 1+2>2 | 下一 Block 暂停 |
| A 最后一个输出完成 | 0 | 2 | P==0 | 是，后续不再受前一 Stripe outstanding 限制 |

该表是逻辑事件顺序，不是时钟周期表。实际 B Block 还必须满足配置、队列、IB 和计算资源握手。

### 7.6 依赖关系时序图

```mermaid
sequenceDiagram
    participant A as Producer OFM completion
    participant T as TSU P/Q/D checker
    participant B as Consumer Block dispatch
    Note over T: 初始 P=3, Q=0, D=2
    A->>T: 一个 OFM Block complete，P 变为 2
    T->>B: P+Q=2，允许 dispatch B0
    B->>T: B0 dispatch 后 Q 增加为 1
    Note over T: P=2, Q=1，下一 Block 被阻止
    A->>T: 第二个 OFM Block complete，P 变为 1
    T->>B: P+Q=2，允许 dispatch B1
    B->>T: B1 dispatch 后 Q 增加为 2
    Note over T: P=1, Q=2，下一 Block 被阻止
    A->>T: 最后一个 OFM Block complete，P 变为 0
    T->>B: P=0，后续 Block 可通过依赖检查
```

#### 参与者说明

- **Producer OFM completion**：代表 Producer OFM Block 的完成反馈来源；它不表示 MAC 刚算完，而是 OFM DMA 完成路径给 TSU 的反馈。
- **TSU P/Q/D checker**：保存 P 和 Q，并比较当前 Stripe 的 D，产生是否允许 Block dispatch 的条件。
- **Consumer Block dispatch**：代表 Consumer 当前 Block 的发射动作；dispatch 后在满足对应遍历条件时更新 Q。

#### 消息方向说明

1. `Producer OFM completion → TSU P/Q/D checker`：OFM Block 完成反馈到达 TSU，使对应 Producer Stripe 的 P 减一。
2. `TSU P/Q/D checker → Consumer Block dispatch`：P/Q/D 条件成立后，TSU 允许当前 Consumer Block dispatch。
3. `Consumer Block dispatch → TSU P/Q/D checker`：Consumer Block dispatch 以及 `i_ifm_blk_cnt_inc` 条件共同决定 Q 是否增加。
4. 后续重复的 `Producer OFM completion → TSU`：每次完成反馈继续减少 P，可能使下一 Consumer Block 满足阈值。
5. 后续重复的 `TSU → Consumer Block dispatch`：依赖条件成立时继续放行 Consumer Block。

#### 图示边界

- 图中的参与者和消息表示逻辑事件，不表示独立的物理计算引擎。
- P 的实际减计数由 `dma_ofm_blk_complete_i` 触发；Q 的实际加计数由 TSU dispatch 与 traversal 条件共同决定。
- 图中没有展开 OFM B response FIFO、pending completion FIFO、dispatcher 的 ready/valid 及 IB 数据可用条件。

### 7.7 源码依据

- `[RTL]` P/Q/D 比较：`logical/ethosu65_cc/verilog/ethosu65_cc_tsu.sv:139–145,182–183`。
- `[RTL]` P 加减计数：`ethosu65_cc_tsu.sv:277–295`。
- `[RTL]` Q 清零/饱和计数：`ethosu65_cc_tsu.sv:297–300`。
- `[RTL]` Conv/Pool 与 Elementwise 的 Q 计数触发：`ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv:264–308`。
- `[RTL]` `MAX_BLOCKDEP=3`：`ethosu65_cc_tsu.sv:139–145`。

## 8. 为什么还有 Shared RAM 重配置检查？

Block Dependency 解决的是跨 Stripe 输出完成进度的约束；它不能替代 Shared Buffer 地址区域的生命周期检查。

`[RTL]` `ethosu65_cc_tsu.sv:255`：

```systemverilog
i_start_new_stripe =
    (i_stripe_cnt != 2) ||
    (prev_stripe.ab_start >= curr_stripe.ifm_ib_end);
```

当两个 Stripe context 都处于活动管理状态时，TSU 还要检查前一个 Stripe 的 `ab_start` 与当前 Stripe 的 `ifm_ib_end` 边界关系。只有满足比较条件，才允许启动新的 Stripe 配置。

`[示例]` 假设两个字段使用相同的逻辑地址单位：

- `prev.ab_start = 24`，`curr.ifm_ib_end = 20`：`24 >= 20`，比较条件成立。
- `prev.ab_start = 24`，`curr.ifm_ib_end = 28`：`24 >= 28` 不成立，需要等待或改变配置时机。

这两个数只用于说明比较方向，不是完整合法的 SRAM 分配示例。实际还要检查 Bank mask、AB 格式、IB 地址范围、LUT 占用和各端口约束。

`[RTL]` `cc_perf_event_o.cc_block_disp_stalled_by_block_dep` 与 `cc_stripe_disp_stalled_by_shram_reconf` 是两个不同性能事件（`ethosu65_cc_tsu.sv:542–555` 附近的性能事件连接）；分析性能时不能把依赖等待和 Shared RAM 重配置等待混成同一个 stall 原因。

## 9. 不同完成事件的区别

跨算子调度容易出错的地方，是把所有完成事件都叫作“算子完成”。当前 RTL 至少区分以下阶段：

| 事件 | 含义 | 不能等同于 |
|---|---|---|
| TSU op-ready / Stripe generation finished | TSU 已经完成该 Stripe 的 Block 生成与 dispatch 遍历 | 所有 OFM 都已写回外部存储 |
| MAC interface done | 当前 Block 的 MAC 接口任务完成 | OFM DMA 写响应已返回 |
| OB release / OB ready handshake | OFM DMA 已按 OB half 的协议消费数据，允许相应 OB half 复用 | 整个 Stripe 的所有输出完成 |
| `blk_done` | Block Dispatcher 的各接口完成条件满足，且 pending completion FIFO 可以接收记录 | AXI B response 一定已全部完成 |
| `stripe_done` | 最后一个 Block 的内部接口退休条件满足 | 最终写回一定完成 |
| OFM `blk_complete` | OFM 完成跟踪与内部 Block 退休记录匹配后产生的完成事件 | CPU cache 自动失效 |
| `stripe_complete` / `op_done` accounting | 最后一个 Block 的完成记录匹配并推进 Stripe/Operation 完成管理 | 任意系统的 CPU/NPU 一致性维护已经完成 |

### 9.1 内部 Block 退休与 OFM 完成如何匹配？

`[RTL]` `ethosu65_cc_tsu_blk_dispatch.sv:256–300`：

- Block Dispatcher 在各接口均完成时产生内部 `blk_done`。
- 若该 Block 的 `output_enable` 为真，则通过 pending completion FIFO 保存需要等待 OFM completion 的记录。
- `dma_ofm_blk_complete_i` 可以先于内部退休到达；RTL 通过 `s_num_complete` 计数暂存先到的完成事件。
- 当内部 Block 退休记录与 OFM completion 可匹配时，产生 `i_blk_complete`；最后一个 Block 的对应记录完成时，产生 `i_stripe_complete`。

`[RTL]` `ethosu65_dma_ofm_bresp_handler.sv:81–105,126` 跟踪 OFM 写响应；`ethosu65_dma_ofm.sv:275–288` 汇总 OFM 完成输出。TSU 使用这些完成事件更新 P 和 Stripe completion accounting。

### 9.2 完成路径图

```mermaid
flowchart LR
    IFACE["Block interfaces: IFM / WD / MAC / AO / OFM"] -->|"all interface done"| RETIRE["Block retirement"]
    RETIRE -->|"output_enable block record"| PCFIFO["Pending completion FIFO"]
    AXIB["AXI B response"] -->|"write response with block ID"| BRESP["OFM B-response handler"]
    BRESP -->|"OFM block complete event"| MATCH["Completion matching"]
    PCFIFO -->|"retired output-block record"| MATCH
    MATCH -->|"matched block completion"| PUPDATE["TSU outstanding counter update"]
    MATCH -->|"last block completion"| STRIPE["Stripe complete accounting"]
```

#### 节点说明

- **Block interfaces: IFM / WD / MAC / AO / OFM**：Dispatcher 为一个 Block 管理的各接口任务；并非每种算子都使用所有接口。
- **Block retirement**：各接口均完成后的内部 Block 退休事件。
- **Pending completion FIFO**：保存需要等待 OFM 完成反馈的输出 Block 记录。
- **AXI B response**：AXI 写事务的 B 通道响应，携带写响应 ID 信息。
- **OFM B-response handler**：跟踪 OFM 写响应，并产生 OFM Block 完成事件。
- **Completion matching**：匹配内部退休记录和外部 OFM completion；也处理先到的完成事件。
- **TSU outstanding counter update**：用完成反馈减少对应 Stripe 的 P。
- **Stripe complete accounting**：当最后一个 Block 的完成记录匹配时推进 Stripe completion 状态。

#### 边 / 方向说明

1. `Block interfaces → Block retirement`：IFM、WD、MAC、AO、OFM 等适用接口完成后，Dispatcher 判断该 Block 是否可以内部退休。
2. `Block retirement → Pending completion FIFO`：若退休 Block 的 `output_enable` 有效，则把该输出 Block 的完成跟踪信息送入 FIFO。
3. `AXI B response → OFM B-response handler`：AXI 写从设备返回 B response，handler 根据响应 ID 跟踪对应写事务。
4. `OFM B-response handler → Completion matching`：OFM DMA 发出 Block completion 反馈。
5. `Pending completion FIFO → Completion matching`：提供已内部退休的输出 Block 记录。
6. `Completion matching → TSU outstanding counter update`：匹配成功后产生 `dma_ofm_blk_complete_i`，TSU 对对应 Stripe 的 P 减一。
7. `Completion matching → Stripe complete accounting`：如果匹配的是 Stripe 最后一个输出 Block，则推进 Stripe complete 记录。

#### 图示边界与一致性限制

- 图中把 `blk_done`、pending FIFO、OFM response handler 和 TSU 计数拆成逻辑节点；真实 RTL 还有 FIFO valid/ready、ID 和计数器细节。
- `[RTL]` AXI B response 是 NPU OFM 写事务完成跟踪的一部分。
- `[待验证]` AXI B response 并不自动证明 CPU cache 已失效，也不能替代平台级 memory ordering、cache maintenance 或 barrier。CPU/NPU 对同一物理地址的可见性必须结合 SoC 一致性架构确认。

## 10. Conv2D + MaxPool：一个 Block 依赖一个 Producer Block 的示例

### 10.1 几何关系

`[示例]` 设：

- Producer A：输入输出均为 `8×8×8`，执行 `3×3 SAME, stride=1` Conv2D。
- A 的 OFM 按 `4×4` 空间 Block 切分，形成 A0、A1、A2、A3 四个 Block。
- Consumer B：执行 `2×2, stride=2, VALID` MaxPool，输出 `4×4×8`。
- B 的 OFM 按 `2×2` Block 切分，形成 B0、B1、B2、B3 四个 Block。
- 通道一次处理完，不在本例中继续拆分 Cout/Cin。

```text
Producer A: 8×8 OFM                 Consumer B: 4×4 OFM

       x=0..3   x=4..7                    x=0..1 x=2..3
     +---------+---------+              +-------+-------+
y0..3|   A0    |   A1    |       →      |  B0   |  B1   |
     +---------+---------+              +-------+-------+
y4..7|   A2    |   A3    |              |  B2   |  B3   |
     +---------+---------+              +-------+-------+
```

### 10.2 逐个计算 Consumer 所需区域

2×2 MaxPool、stride 2 时，一个 `2×2` 输出区域需要 Producer OFM 中对应的 `4×4` 输入区域：

| Consumer Block | 需要读取的 Producer OFM 区域 | 所属 Producer Block |
|---|---|---|
| B0 | y=0..3, x=0..3, 全部 8 通道 | A0 |
| B1 | y=0..3, x=4..7, 全部 8 通道 | A1 |
| B2 | y=4..7, x=0..3, 全部 8 通道 | A2 |
| B3 | y=4..7, x=4..7, 全部 8 通道 | A3 |

在这个切分方式下，每个 Consumer Block 只依赖一个 Producer Block 的数据区域。

### 10.3 数据地址与实际搬运

`[示例]` 假设中间张量使用紧密 NHWC 排列，基址为 M，数据类型为 INT8，张量尺寸为 `8×8×8`：

```text
address(y, x, c) = M + (y * 8 + x) * 8 + c
```

每个 Producer 4×4 Block 的有效数据量：

```text
4 * 4 * 8 channels * 1 byte = 128 bytes
```

A0 的四行在完整张量中的起始偏移分别是：

```text
row 0: 0 bytes
row 1: 64 bytes
row 2: 128 bytes
row 3: 192 bytes
```

每行连续 4 个像素、每像素 8 个 INT8 channel，共 32 bytes。四行之间的间隔来自完整张量的行跨度 `8×8=64 bytes`，不是因为 A0 的行数据本身有 64 bytes。

A0 的数据经过 AO→OB→OFM Pack→AXI 写到 M 对应地址；B0 再通过 AXI 读出对应地址，经过 IFM Unpack 写入 IB。MaxPool 对每个 channel 独立比较 `2×2` 窗口，产生 `2×2×8=32 bytes` 的有效输出。

### 10.4 Block Dependency 的含义

`[示例]` 假设 A 的四个输出 Block 都已 dispatch，且完成反馈按序到达。若 B 使用 `D=3`，当 `P=3,Q=0` 时，`P+Q=3`，B0 可以通过依赖检查；之后随着 A 的完成反馈到达，P 继续减小，B 后续 Block 可以按 Q/D 条件逐步放行。

这只说明几何依赖与 P/Q/D 条件在该例中可以相容。D 的实际选择仍必须根据 TSU 遍历、producer 完成顺序、所有资源约束和地址范围验证，不能把 D=3 当成通用 MaxPool 配置。

## 11. Conv2D + Conv2D：Halo 扩大依赖范围的示例

### 11.1 为什么 MaxPool 的依赖关系不能直接套到 Conv2D？

`[示例]` 保持 A 的输出为 `8×8×8`，仍按 `4×4` Block 切分；B 改为 `3×3 SAME, stride=1` Conv2D，B 的输出也按 `4×4` Block 切分。

B0 的输出坐标为 `y=0..3, x=0..3`。3×3 SAME 卷积在左上边界的 padding 裁剪后，所需有效 A 输出区域为：

```text
y = 0..4
x = 0..4
```

该 `5×5` 区域跨越四个 Producer Block：

```text
A output 8×8, B0 input patch (valid region 5×5)

              x=0..3         x=4..7
          +---------------+---------------+
y=0..3    | A0: 全部区域   | A1: x=4 的列  |
          |               |               |
          +---------------+---------------+
y=4..7    | A2: y=4 的行   | A3: (4,4)角点 |
          +---------------+---------------+
```

B0 需要 A0 的 `4×4` 区域、A1 的一列、A2 的一行，以及 A3 的一个角点。A3 虽然只贡献一个像素位置（乘上 8 个 channel），但它仍然是 B0 输入数据依赖的一部分。

B1、B2、B3 在这个 `8×8` 小张量和 `4×4` producer tile 的划分下，也会跨越相应边界；本例中每个 B tile 都涉及四个 A tile 的部分数据。

### 11.2 对 Block Dependency 的影响

- 对 MaxPool 示例，B0 只需要 A0 的输出区域。
- 对当前 Conv2D 示例，B0 还需要 A1、A2、A3 的边缘/角点数据。
- 因此，不能把 MaxPool 的 `D=3` 直接照搬到这个 Conv2D 例子。
- `[推断]` 若没有跨空间 Halo 的片上保留/转发机制，保守做法是等待 B0 所需的所有 Producer Block 写回完成，再启动对应 Consumer 读取。
- `[待验证]` 本文未通过仿真验证某一具体 `D` 是否为唯一合法最小值；还需要结合实际 TSU 的 Block 顺序、P/Q 更新点、AXI 写完成顺序、Consumer IFM 读取范围和所有尾块条件。

### 11.3 有效数据量比较

`[示例]` 假设四个 B 输出 Block 都需要 `5×5×8` 的有效输入 patch，且没有跨空间 Halo 复用：

```text
每个 B Block 的 IFM patch = 5 * 5 * 8 = 200 bytes
四个 B Block 的有效 IFM 需求 = 4 * 200 = 800 bytes
A 写出的中间张量 = 8 * 8 * 8 = 512 bytes
```

总中间有效流量为 `512 + 800 = 1312 bytes`。其中 B 的 IFM 读取量超过中间张量大小，是因为相邻 Consumer patch 对 Halo 区域重复读取。这个数字是逻辑有效数据量，不等于实际 AXI 总线 beat；AXI 对齐、burst 分割、缓存及其他搬运策略会改变实际总线流量。

## 12. 编译器如何选择安全的 Block Dependency

### 12.1 RTL 与编译器职责边界

- `[RTL]` TSU 在线只维护 P、Q，并比较 `P==0 || P+Q<=D`；它不会遍历完整模型计算 Producer/Consumer 的张量地址相交关系。
- `[推断]` `D` 应由软件/编译器根据 Producer Block 的输出顺序、Consumer Block 的输入需求和硬件遍历规则计算。
- `[待验证]` 本次没有取得实际 Vela 编译器源码及其生成的 command stream，不能把下述算法说成 Vela 的真实实现。

### 12.2 可用于自研编译器的保守分析步骤

1. 按 Producer 实际输出 Block 顺序，计算每个 Block 写入的张量坐标或字节范围。
2. 按 Consumer 的硬件遍历顺序，计算每个 Consumer Block 所需的 IFM 坐标或字节范围。
3. 建立每个 Consumer Block 到 Producer Block 的依赖集合，找出其最后一个必需 Producer Block 的完成序号。
4. 将真实 Q 增长节点纳入模型；不能简单把每个 Consumer OFM Block 都视为 Q 加一。
5. 对 D=0、1、2、3 分别模拟 TSU 的放行条件，检查所有可能被放行的 Consumer Block 是否已具备完整输入数据。
6. 再独立检查 IB/AB 区域重叠、Stripe bank 可用性、Bank mask、DMA 队列、AXI 写后读可见性和别名覆盖风险。
7. 若不能证明某个非零 D 安全，则使用更保守的同步方案，并通过仿真验证。

### 12.3 简化教学模型

下面的代码只表达一种简化条件：Producer 所有 Block 都已 dispatch、Producer completion 按序发生、每个 Consumer 任务 dispatch 后 Q 增加一次。它不是 Vela 源码，也不是所有算子和 TSU 遍历模式的完整模型。

```python
def safe_depth(n, last_needed, d):
    """
    教学模型：
      n           Producer Block 总数
      last_needed 每个 Consumer Block 所需的最后一个 Producer 完成序号（1-based）
      d           TSU blockdep 候选值

    假设 Producer 已全部 dispatch，完成按序返回，
    每个 Consumer dispatch 后 Q 加一并在 d 处饱和。
    """
    q = 0
    for last in last_needed:
        for p in range(n + 1):
            allowed = (p == 0) or (p + q <= d)
            if allowed:
                completed = n - p
                if completed < last:
                    return False
        q = min(d, q + 1)
    return True


pool_deps = [1, 2, 3, 4]
conv_deps = [4, 4, 4, 4]

for name, deps in [("pool", pool_deps), ("conv", conv_deps)]:
    print(name, [d for d in range(4) if safe_depth(4, deps, d)])
```

在这些简化假设下，MaxPool 示例的依赖序号是 `[1,2,3,4]`，Conv2D Halo 示例是 `[4,4,4,4]`。模型用于展示几何依赖如何影响候选 D，不覆盖 Producer 未全部 dispatch、非顺序完成、Q 的算子特定更新、跨通道分组、多个 Stripe 交错及所有资源反压。不能将模型输出直接作为实际硬件配置。

## 13. Command Stream 与同步指令

下面是说明配置顺序的伪命令流，不是可直接执行的二进制命令，也没有列出完整 SET 字段：

```text
SET A.IFM, A.WEIGHT, A.OFM = Intermediate
SET A.block_size, A.IB_END, A.AB_START
OP CONV

SET B.IFM = Intermediate, B.OFM = Output
SET B.block_size, B.IB_END, B.AB_START
SET BLOCKDEP = validated_value
OP POOL

KERNEL_WAIT 0   # 仅当软件需要等待活动算子全部结束时使用
```

- `[RTL]` `ethosu65_cc_tsu_reg_bank_stripe.sv` 中的 `SET_BLOCKDEP` 将依赖值写入 Stripe 配置；本次引用的源码位置为该模块中 blockdep 配置写入逻辑。
- `[RTL]` `ethosu65_cc_cmd_parser.sv:790–811` 限制 active operation 数量；`870–885` 的 qread handler 用 TSU 完成事件更新活动 Operation accounting。
- `[RTL]` `KERNEL_WAIT` 在 `ethosu65_cc_cmd_parser.sv:459–460,729–735` 中记录等待阈值，并在 `i_active_op <= s_kernel_wait_ops` 时结束等待；`CMD_WAIT_FOR_M2M_COMPLETE` 在 `721–728` 比较 M2M 命令队列计数与对应阈值。两者等待对象不同，不能把 M2M 队列等待当成等待所有 Conv/Pool 计算完成。
- `[推断]` 若 Block Dependency 已允许 Consumer 逐 Block 推进，软件不需要在每个 Producer Block 后插入 CPU 级等待；但仍要正确配置依赖和内存生命周期。
- `[待验证]` 应从当前归档的 command parser 与 SET 解码路径进一步确认实际固件使用的命令编码、等待语义和异常行为；本节不提供可执行 command stream。

## 14. 性能：隐藏延迟不等于减少搬运量

### 14.1 三种执行方式的差异

| 方式 | 可能获得的收益 | 仍然存在的限制 |
|---|---|---|
| 串行执行 | 依赖关系简单，易于验证 | Consumer 可能等待 Producer 全部写回后才开始准备 |
| Block Dependency | 允许部分 Consumer Block 提前 dispatch；可能重叠部分写回、读入和任务准备 | Producer/Consumer 共用 MAC；AXI、IB、AB、OB、配置 bank 仍可能成为瓶颈 |
| 内部驻留/片上直通 | 若布局和生命周期兼容，可减少中间张量的 AXI 写回与重读 | 需要额外存储/端口/路由/格式管理；容量不足时仍需 spill |

### 14.2 理想化时间示例

`[示例]` 假设 Producer 的最后计算在 `t=40` 结束，最后一次外部写回在 `t=48` 完成；Consumer 某个 IFM 读操作耗时 4 个抽象时间单位，每个计算 Block 耗时 6，最后输出排空耗时 2。如果 Consumer 的某个输入块可以在 `t=18` 预取，则读入等待有机会与 Producer 剩余工作重叠。

但是，单核 MAC 是共享资源：Consumer 的 IFM 预取可以与 Producer 的计算交叠，不代表 Consumer MAC 也能在 Producer MAC 占用期间并行计算。实际总时间取决于各接口是否独立、FIFO 深度、AXI 反压、IB/AB/OB 状态和任务调度顺序。

### 14.3 性能分析应记录什么？

- 每个 Stripe 的 Block dispatch 时间与数量。
- 每个输出 Block 的 OFM B response 完成时间。
- P、Q、D 的逐事件变化。
- IFM DMA 的 AR 请求、R 数据返回、Unpack 和 IB 写入时间。
- MAC/AO 的 busy、ready、valid、done。
- IB/AB/OB 的占用、释放和 backpressure。
- AXI AR/AW/W/B 通道等待与 outstanding 数量。
- `cc_block_disp_stalled_by_block_dep` 和 `cc_stripe_disp_stalled_by_shram_reconf` 等 stall 事件。

不能把两个算子的理论 MAC cycles 简单取最大值，作为单核 NPU 的实际总周期。

## 15. 对自研 NPU 片上直通的设计启示

本节是自研 NPU 设计建议，不是 Ethos-U65 已实现的功能。

### 15.1 建议的数据通路抽象

```mermaid
flowchart LR
    MAC["MAC result"] -->|"partial sum / final accumulator"| AB["Accumulator storage"]
    AB -->|"accumulator read data"| AO["Output processing"]
    AO -->|"quantized tile"| ROUTE["Output destination selector"]
    ROUTE -->|"external destination"| EXT["External OFM DMA"]
    ROUTE -->|"local destination"| LOCAL["Local tensor buffer"]
    LOCAL -->|"tile data and layout metadata"| MAP["Consumer input mapping"]
    MAP -->|"consumer IFM tile"| MACNEXT["Next operator MAC"]
    SCORE["Tile ownership / dependency tracker"] -->|"destination permission"| ROUTE
    SCORE -->|"valid tile / release condition"| MAP
```

#### 节点说明

- **MAC result**：Producer 计算得到的部分和或最终累加结果。
- **Accumulator storage**：保存 MAC 的累加状态。
- **Output processing**：执行 Bias、Scale、Activation、量化和输出格式处理。
- **Output destination selector**：根据任务上下文选择输出到外部 OFM DMA 或本地 Tensor Buffer。
- **External OFM DMA**：传统路径，将 OFM 写到 NPU Shared Buffer 之外的 AXI 地址。
- **Local tensor buffer**：保存 Producer tile，供 Consumer 直接读取。
- **Consumer input mapping**：将本地 tile 地址/布局转换为 Consumer 的 IFM 访问方式。
- **Next operator MAC**：消费 Producer 输出 tile 的下一个算子计算单元。
- **Tile ownership / dependency tracker**：跟踪 tile 是否有效、由谁持有、何时可读、何时可释放，以及依赖是否满足。

#### 边 / 方向说明

1. `MAC result → Accumulator storage`：Producer MAC 写入部分和或最终累加结果。
2. `Accumulator storage → Output processing`：输出处理单元读取累加值并执行量化/激活等处理。
3. `Output processing → Output destination selector`：AO 类输出处理将最终 tile 交给目的地选择逻辑。
4. `Output destination selector → External OFM DMA`：选择外部目的地时，沿现有 DMA/AXI 路径写回。
5. `Output destination selector → Local tensor buffer`：选择片上目的地时，将 tile 保存在本地 buffer。
6. `Local tensor buffer → Consumer input mapping`：Consumer 输入映射单元读取本地 tile，并解释布局/地址元数据。
7. `Consumer input mapping → Next operator MAC`：将 Consumer 需要的 IFM tile 送到下一个算子的计算数据通路。
8. `Tile ownership / dependency tracker → Output destination selector`：提供目的地可用、buffer 空间和 tile 所有权许可，避免写入仍被占用的区域。
9. `Tile ownership / dependency tracker → Consumer input mapping`：提供 tile valid、依赖满足和 release 条件，防止 Consumer 读取未完成数据或提前释放数据。

#### 图示边界

- 这是架构建议图，不是 Ethos-U65 RTL 的连接图。
- 若要求真正零 AXI 往返，Producer 输出布局必须能被 Consumer 直接读取；若布局不兼容，就需要本地 repack/copy，虽仍可避免 AXI 往返，但不再是零片上搬运。
- 多消费者场景需要引用计数或等价的 ownership 管理；Halo、Broadcast、异步执行和 spill/fallback 都会延长 tile 生命周期。
- 若保留专用 OB/IB，可增加内部 copy/repack engine；若希望零 copy，则需要共享可寻址 Tensor Region 和兼容的读写端口。
- 内部直通完成事件必须独立于 AXI B response 定义，不能把本地 buffer release 冒充外部写事务完成。

### 15.2 设计时必须明确的接口

| 设计项 | 需要明确的内容 |
|---|---|
| 地址空间 | 区分 CPU physical/virtual address、NPU local offset、外部 AXI 地址；说明谁能访问 |
| 数据布局 | NHWC、blocked layout、Bank interleave、元素位宽、对齐及量化参数 |
| 输入来源 | Consumer IFM 来自外部 AXI、Local Tensor Buffer，还是常量/广播数据 |
| 输出目的地 | Producer OFM 写外部内存还是本地 buffer；是否允许双写 |
| Tile 生命周期 | producer 写完成、consumer 可读、consumer 释放、多消费者引用计数 |
| 依赖管理 | tile 粒度依赖、Halo 范围、跨通道分组、stride/dilation 和尾块 |
| 反压 | buffer full、consumer not-ready、DMA stall 时如何停止 producer |
| Spill / fallback | 本地容量不足或布局不兼容时如何回退到外部内存 |
| 完成与错误 | 区分配置有效、任务执行完成、tile 可释放和执行失败；失败可通过中断通知 CPU，不需要为每个内部 partial task 引入 CPU ACK |

## 16. 验证计划

以下项目尚未由本次静态分析验证。建议在 RTL 仿真中记录 TSU、Dispatcher、DMA、AXI 和 SB 波形。

| 用例 | 关键观测点 | 期望检查 |
|---|---|---|
| `blockdep=0` | P、Q、dispatch | P 非零时，Consumer Block 不通过依赖检查 |
| `blockdep=1/2/3` | P+Q 与放行条件 | 与 RTL 比较式及 Q 饱和行为一致 |
| Partial Sum Block | `output_enable`、P | `output_enable=0` 的 Block 不增加 P |
| Conv/Pool Q 更新 | `i_ifm_blk_cnt_inc`、Subkernel X/Y、IFM Z | Q 在对应遍历节点增长 |
| Elementwise Q 更新 | `i_output_enable_elew` | Q 依 Elementwise 对应输出节点更新 |
| OFM B response 延迟 | AXI B、B-response handler、P | 写响应未完成时不提前减少 P |
| 内部退休先于 B response | pending completion FIFO、`s_num_complete` | 先到的内部记录可等待外部完成反馈 |
| B response 先于内部退休 | `s_num_complete`、FIFO | 先到的完成事件正确暂存并匹配 |
| 两个 Stripe bank | `i_stripe_cnt`、`i_start_new_stripe` | 目标 Stripe outstanding counter 与 AB/IB 边界条件正确 |
| Conv + MaxPool | Producer/Consumer tile 地址范围 | Consumer 只在所需 Producer 区域已可读时 dispatch |
| Conv + Conv Halo | IFM patch、Producer Block 完成顺序 | 不读取尚未写出的 Halo 边缘/角点 |
| M2M AXI→SB | M2M AR/R、aligner、SB write request | 外部读数据可写入 SB |
| M2M SB→SB 尝试 | source descriptor、AXI reader | 验证当前接口不提供 SB source read |
| 同地址 In-place | 读写地址、Consumer read completion | 不覆盖尚未消费的旧输入 |
| CPU/NPU memory visibility | AXI B/R、CPU cache/barrier | 按平台一致性模型验证写后读可见性 |

建议波形至少记录：

```text
TSU:
  state, i_blockdep, s_outst_blk_cnt[], s_ifm_blk_cnt,
  i_blk_dispatch, i_ifm_blk_cnt_inc, i_dispatch_output_enable,
  i_start_new_stripe, i_stripe_done, i_stripe_complete

Dispatcher:
  blk_cmd_valid, per-interface valid/ready/done,
  i_blk_done, i_blk_complete, pending completion FIFO state

DMA / AXI:
  IFM AR/R, OFM AW/W/B, M2M AR/R/AW/W/B,
  OFM blk_complete, Read Buffer valid/ready

Storage:
  AO OB write request, OB0/OB1 valid/ready,
  SB bank/address/read/write mask, IB/AB/OB ownership
```

## 17. RTL 源码定位

路径均相对于 `logical/`，行号对应本次核对的 `logical(3).tar`。

| RTL 文件 | 行号 / 符号 | 本文用途 |
|---|---|---|
| `ethosu65/verilog/ethosu65_pkg.sv` | 347–353 | OB/IB 固定逻辑 Bank offset |
| 同上 | 416–424 | MAC IB 端口资格 mask |
| 同上 | 464–470 | AO 写端口及 LUT 读端口资格 |
| `ethosu65_sb/verilog/ethosu65_sb.sv` | 119–128,166–177,319–327 | SB 端口 mask 和实际 SRAM 请求 |
| `ethosu65_ao/verilog/ethosu65_ao.sv` | 410–426,430–445 | AO 写 OB 请求及 valid/ready |
| `ethosu65_dma/verilog/ethosu65_dma_ofm_sb_reader.sv` | 169–188,312–334 | OB half 选择、读地址、数据可用 |
| `ethosu65_dma/verilog/ethosu65_dma_ofm.sv` | 108–120,218–288 | OFM DMA、OB 接口、完成/idle 路径 |
| `ethosu65_dma/verilog/ethosu65_dma_ofm_bresp_handler.sv` | 36–105,126 | OFM B response tracking |
| `ethosu65_dma/verilog/ethosu65_dma.sv` | 869–912 | M2M 实例及 SB write arbiter 连接 |
| 同上 | 978–1003 | IFM DMA 到 SB write arbiter 的连接 |
| 同上 | 1005–1042 | OFM DMA、OB 和 AXI 写接口 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_pkg.sv` | 45–88 | M2M source/destination descriptor |
| `ethosu65_dma/verilog/ethosu65_dma_m2m.sv` | 176–198 | M2M AXI source reader |
| 同上 | 202–237 | M2M writer 的 AXI/SB 目的接口 |
| `ethosu65_dma/verilog/ethosu65_dma_stream_reader.sv` | 151–154,327–340 | M2M 源地址、region 和 AXI 请求 |
| `ethosu65_dma/verilog/ethosu65_dma_stream_writer.sv` | 162–173,240–244 | 目的 RAM 类型选择 AXI 或 SB 写路径 |
| `ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv` | 459–460,721–735,790–811,870–895 | KERNEL_WAIT、M2M 队列等待、OP 发射限制和 active operation accounting |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 190,279 | SET_BLOCKDEP 命令识别及 Stripe 配置写入 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu.sv` | 139–145,182–183 | P/Q/D 依赖比较 |
| 同上 | 185–253 | TSU Stripe/Block 状态机 |
| 同上 | 255–256 | 新 Stripe 启动条件 |
| 同上 | 277–300 | P/Q 计数器更新 |
| 同上 | 301–302,542–555 | Stripe completion 与性能事件 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv` | 264–308 | Conv/Pool/Elementwise 的 Q 增长节点 |
| `ethosu65_cc/verilog/ethosu65_cc_tsu_blk_dispatch.sv` | 162–194 | 各算子接口任务的初始完成条件 |
| 同上 | 245–253,256–300 | Block retire、pending completion、OFM completion 匹配 |

## 18. 结论与分析边界

### 18.1 已由当前 RTL 支持的结论

1. `[RTL]` 普通算子的跨 Stripe 调度具有 Block Dependency 机制；TSU 使用前一 Stripe 的 outstanding output-block count（P）、当前 Stripe 的 IFM traversal count（Q）和当前 Stripe 的 blockdep（D）进行放行判断。
2. `[RTL]` P 由带 `output_enable` 的 Block dispatch 增加，由 OFM Block completion feedback 减少；Q 按算子类型和 traversal 条件增长，并在 D 处饱和。
3. `[RTL]` TSU 的 Stripe generation/dispatch 结束事件与 OFM 写回完成事件分离；内部 Block retire 和 OFM completion 由 pending completion 路径匹配。
4. `[RTL]` 已追踪的普通 Producer OFM 路径从 AO 写入 OB，OFM DMA 读取 OB 后经 AXI 写回；Consumer IFM DMA 再经 AXI 读入并写 IB。
5. `[RTL]` AO 写 Bank 资格与 MAC IFM 读 Bank 资格不同；当前普通路径没有 AO/OB 到 MAC IB 的直接读通路证据。
6. `[RTL]` M2M 读端使用 AXI stream reader；目的端可以选择 AXI 或 SB 写入。当前 M2M 源描述符没有目的描述符中的 `ram` 选择字段。

### 18.2 不能由当前静态分析直接推出的结论

- `[待验证]` Block Dependency 对实际端到端延迟的改善幅度。
- `[待验证]` 任意 Conv/Pool/Elementwise 组合下 D 的最优值或唯一合法值。
- `[待验证]` 所有特殊测试、debug、MBIST 路径是否存在非普通数据访问方式。
- `[待验证]` AXI B response 到 CPU 可见性的系统级保证。
- `[待验证]` 实际 Vela 如何计算 `blockdep`，以及具体 command stream 是否采用本篇示例中的参数。
- `[待验证]` 真实 AXI burst 数、总线 beat、带宽利用率和周期级吞吐。

### 18.3 最终结论

**Ethos-U65 的跨算子优化需要分成两个维度理解：**

- **调度维度**：通过双 Stripe context、Block Dependency 和完成反馈，允许 Consumer 在 Producer 尚有输出 Block 在途时，满足条件的部分 Block 提前 dispatch。
- **数据路径维度**：在本次追踪的普通 OFM→IFM 路径中，Producer 输出仍通过 OB→OFM DMA→AXI 外部地址空间，再由 IFM DMA→IB 进入 Consumer。Block Dependency 并没有把这条路径改造成片上直通。

因此，**跨算子流水不等于跨算子片上直通**。若自研 NPU 希望消除中间张量的 AXI 往返，需要额外设计本地 Tensor Buffer 或可共享的 Tensor Region、Consumer 输入映射、tile ownership/dependency、反压、spill/fallback 和独立完成语义；不能仅靠增加一个 Block Dependency 字段实现。

本文依据 `logical(3).tar` 静态 RTL 重建。未执行 RTL 仿真、未取得实际 Vela 源码或生成的 command stream，也未宣称任何性能数字为实测结果。前五篇 Wiki 未修改。
