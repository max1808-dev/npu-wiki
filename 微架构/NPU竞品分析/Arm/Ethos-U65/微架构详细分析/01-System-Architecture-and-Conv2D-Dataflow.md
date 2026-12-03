# 01 — System Architecture and Conv2D Dataflow

> 文档类型：Ethos-U65 RTL 架构与 Conv2D 数据流分析  
> 源码依据：本次提供的 `logical(3).tar`  
> 源码 Release：`ETHOSU65-ML006-r0p0-00eac0`  
> 分析方式：静态 RTL 阅读；未执行 elaboration、仿真或性能测试。  
> 证据标记：`[RTL]` 源码直接支持；`[推断]` 由结构推导；`[示例]` 为解释机制而设定；`[待验证]` 需要配置、波形或进一步源码追踪。

---

## 1. 本文要回答的问题与范围

本文从 RTL 的实际模块连接出发，回答四个问题：

1. NPU 顶层由哪些子系统组成，各自负责什么？
2. Conv2D 的命令、IFM、Weight、Bias/Scale、OFM 分别经过什么路径？
3. 控制器如何把一个算子任务拆成 Stripe、Block，并驱动 DMA、MAC 和 AO？
4. 一个具体 Conv2D 的输入数据、权重、乘加结果和输出数据如何流动？

本文只讨论系统架构与 Conv2D 数据流。不会把编译器、TFLite 图优化或 CPU 自定义指令设计混入 RTL 事实。软件提供的命令和参数仅作为 RTL 的输入背景。

### 1.1 阅读时必须区分的几个概念

| 名称 | 本文中的含义 |
|---|---|
| Operation | 一个高层算子任务，例如 Conv2D。RTL 接收命令并执行，不负责解析通用模型图。 |
| Command stream | 存放在外部存储器中的命令数据，由 DMA 读取并交给 CC 解析。 |
| Stripe | 一组较大范围的算子执行配置。 |
| Block | TSU 根据 Stripe 配置生成、分发和跟踪的执行任务。 |
| uBlock | MAC 内部使用的基本输出计算组织。 |
| DPU | MAC 中执行向量乘法及累加的计算单元。 |
| SB | Shared Buffer，NPU Core 内部由多个 Bank 组成的 SRAM 存储系统。 |
| AO | Arithmetic/Output 处理模块，负责累加数据读取、Bias/Scale/Shift、激活及输出写入。 |
| WD | Weight Decoder，接收权重流并解码成 DPU 可消费的权重数据。 |

这些层次不能互相替代。例如，一个 Block 可能需要多个 IFM Channel 轮次；一个 Block 完成也不必然意味着整个 Operation 的最终输出已经对 CPU 可见。

---

## 2. 源码版本、配置与分析边界

### 2.1 源码版本

`[RTL]` 本次源码文件头标识为 `ETHOSU65-ML006-r0p0-00eac0`。主要 RTL 位于：

- `logical/ethosu65/`
- `logical/ethosu65_cc/`
- `logical/ethosu65_dma/`
- `logical/ethosu65_mac/`
- `logical/ethosu65_wd/`
- `logical/ethosu65_ao/`
- `logical/ethosu65_sb/`
- `logical/shared/`

### 2.2 512 MAC 配置的证据边界

`[RTL]` `logical/config/ethosu65.yaml` 将 `NUM_MACS` 设置为 `512`，并注明可选值为 256 或 512。

`[RTL]` `ethosu65_pkg.sv` 的配置函数以 `NUM_MACS_PER_CORE` 为输入；256-MAC core 分支定义：

- `NUM_DPUS = 32`
- `NUM_MULT_PER_DPU = 8`

因此，**每个 256-MAC Core 的乘法通道口径为 32 × 8 = 256**。

`[待验证]` 本次交付的 `ETHOSU65.sv` 顶层包含未配置占位表达式 `CFG = <UNCONFIGURED>`。所以 YAML 的 512 只能说明目标配置选择，不能据此声称当前顶层 RTL 已完成 2-Core elaboration。本文在讨论每核结构时采用源码明确支持的 256-MAC Core 口径；涉及 512 总量时会标明这是配置目标而非本次已验证的实例树。

### 2.3 统计口径

本文中的 MAC 通道数指 8-bit 乘法输入通道数，不等于独立的完整累加器数量，也不直接等于每周期输出像素数。实际吞吐取决于数据格式、权重解码、输入供给、累加路径、握手停顿和流水线状态。

---

## 3. 顶层系统架构

### 3.1 顶层架构图

下图表达顶层子系统之间的功能连接。它是模块级架构图，不表示单周期传输顺序；图中为便于阅读省略了时钟、复位、测试、部分握手和总线仲裁细节。

```mermaid
flowchart TB
    CPU["CPU / SoC"]
    EXT["External memory<br/>Command / IFM / Weight / OFM"]
    subgraph NPU["ETHOSU65"]
      CC["CC<br/>Command Controller"]
      DMA["DMA subsystem"]
      subgraph CORE["Compute Core"]
        SB["SB<br/>Banked SRAM"]
        WD["WD<br/>Weight Decoder"]
        MAC["MAC<br/>Address generation + DPU + Accumulator"]
        AO["AO<br/>Bias / Scale / Activation / Output"]
      end
      CPM["CPM<br/>Clock / Power / Reset"]
      MBIST["MBIST<br/>Memory test"]
    end
    CPU -->|"APB register access / configuration"| CC
    CC -->|"command and block control"| DMA
    CC -->|"stripe/block configuration and dispatch"| MAC
    CC -->|"block and output control"| AO
    CC -->|"weight operation control"| WD
    EXT -->|"command, IFM, Weight, Bias/Scale reads"| DMA
    DMA -->|"IFM write / M2M write"| SB
    SB -->|"IFM and accumulator reads"| MAC
    DMA -->|"compressed Weight stream"| WD
    WD -->|"decoded Weight vectors"| MAC
    DMA -->|"Bias/Scale/Shift parameter stream"| AO
    MAC -->|"accumulator availability / handshake"| AO
    AO -->|"processed output write"| SB
    SB -->|"OFM read data"| DMA
    DMA -->|"OFM write"| EXT
    CPM -.->|"clock/reset/power control"| CC
    CPM -.->|"clock/reset/power control"| DMA
    CPM -.->|"clock/reset/power control"| CORE
    MBIST -.->|"RAM test access/control"| SB
```

### 3.2 节点说明

| 节点 | 代表什么 | 输入 | 输出/作用 |
|---|---|---|---|
| CPU / SoC | 外部主控系统 | 软件配置、任务提交需求 | 通过 APB 访问 NPU 控制寄存器；处理中断/状态 |
| External memory | NPU 外部存储器 | CPU 或系统写入的数据 | 保存命令流、IFM、Weight、Bias/Scale 参数和最终 OFM |
| CC | Command Controller | APB 配置、DMA 返回的命令数据、各执行单元完成反馈 | 解析命令、生成 Stripe/Block 控制并协调执行 |
| DMA | 数据搬运子系统 | CC 的命令、外存读写请求、SB 数据请求 | 读取命令及各类张量数据；将 OFM 写回外存 |
| SB | Core 内部多 Bank SRAM | DMA 写入的 IFM/M2M 数据、AO 写入的输出/中间数据 | 向 MAC/AO/DMA 提供 SRAM 读数据 |
| WD | 权重解码器 | DMA 输入的压缩 Weight stream、权重格式控制 | 输出 DPU 需要的 Weight 向量 |
| MAC | 乘加计算子系统 | IFM、Weight、Block 配置、累加相关数据 | 产生累加结果并提供累加可用握手 |
| AO | 后处理与输出子系统 | 累加数据、Bias/Scale/Shift 参数、输出配置 | 执行后处理并把结果写回 SB |
| CPM | 时钟/电源/复位管理 | SoC 管理信号及模块请求 | 控制相关模块的时钟、电源和复位 |
| MBIST | 存储器测试逻辑 | 测试控制 | 对 RAM 相关结构进行测试访问 |

### 3.3 边/方向说明

| 方向 | 传递内容 | 发起/驱动方及接收方用途 | 边的性质 |
|---|---|---|---|
| CPU → CC | APB 寄存器访问、配置 | CPU 发起；CC 寄存器保存控制配置 | 配置/控制 |
| CC → DMA | 命令读取和 Block 数据搬运控制 | CC 决定需要哪类搬运；DMA 执行外存/SB 传输 | 控制 |
| CC → MAC | Stripe/Block 参数、配置选择和计算任务 | CC 分发任务；MAC 据此生成 IFM 访问和计算控制 | 控制 |
| CC → AO | Block/输出处理控制 | CC 指示 AO 当前处理的输出任务 | 控制 |
| CC → WD | 权重操作相关控制 | CC/任务分发逻辑使 WD 按当前任务处理权重流；权重数据并不由 CC 传送 | 控制 |
| External memory → DMA | 命令、IFM、Weight、Bias/Scale 数据 | DMA 发起读事务；外存返回读数据 | 数据读取 |
| DMA → SB | IFM 或 M2M 写数据 | DMA 对 IFM 数据解包并写入 SB；SB 保存供后续读取 | 数据写入 |
| SB → MAC | IFM 激活数据、累加相关数据 | MAC 发出 SB 读请求；SB 返回数据供 AI/DPU 或累加路径使用 | 数据读取 |
| DMA → WD | 压缩 Weight bitstream | DMA 读取权重流并送入 WD；WD 缓存、解码 | 数据流 |
| WD → MAC | 解码后的 Weight vector | WD 通过双缓冲输出；MAC/DPU 消费权重 | 数据流 |
| DMA → AO | Bias、Scale、Shift 参数流 | DMA 读取 OFM 参数流；AO 参数模块解析并保存参数 | 数据流 |
| MAC → AO | 累加数据可用状态/握手 | MAC 的累加路径通过 valid/ready 类信号告知 AO 数据可消费；AO 再通过 SB 读通路获取相应累加数据 | 握手/依赖，不应简化为完整数据总线 |
| AO → SB | 后处理后的输出数据 | AO 产生写请求、地址和数据；SB 接收并保存 | 数据写入 |
| SB → DMA | OFM 数据 | DMA OFM reader 发起读取；SB 返回输出数据 | 数据读取 |
| DMA → External memory | OFM 写数据 | DMA 打包输出并发起 AXI 写事务 | 数据写回 |
| CPM → CC/DMA/Core | 时钟、复位、电源控制 | CPM 管理各子系统工作条件 | 管理控制 |
| MBIST → SB | RAM 测试访问/控制 | MBIST 在测试模式下访问 RAM 结构 | 测试控制 |

### 3.4 顶层模块实例依据

`[RTL]` `ETHOSU65.sv` 顶层提供 APB、两组 AXI 主接口、IRQ 和时钟/电源相关接口，并实例化 CC、DMA、Core、CPM、MBIST。`ethosu65_core.sv` 内部封装 MAC、WD、AO、SB。

`[待验证]` 顶层中具体 Core 数量取决于最终 CFG 参数和生成配置；当前上传文件中的占位配置不允许把 512-MAC 目标直接当作已 elaboration 的硬件实例结构。

---

## 4. Core 内部架构：数据计算与存储

### 4.1 Core 数据路径图

```mermaid
flowchart LR
    IFMDMA["DMA IFM path"] -->|"IFM bytes / packed activations"| SB["Shared Buffer"]
    SB -->|"activation read response"| AI["MAC AI<br/>Address + uBlock control"]
    WDMA["DMA Weight path"] -->|"compressed Weight bitstream"| WD["WD<br/>Decode + buffers"]
    WD -->|"decoded Weight vectors"| DPU["DPU array"]
    AI -->|"activation blocks"| DPU
    DPU -->|"per-DPU accumulations"| ADD["Adder / Accumulator array"]
    SB -->|"partial-sum read data"| ADD
    ADD -->|"accumulator availability handshake"| AO["AO"]
    SB -->|"accumulator / intermediate read data"| AO
    PARAMDMA["DMA Bias/Scale path"] -->|"Bias / Scale / Shift"| AO
    AO -->|"processed output data + write address"| SB
    SB -->|"OFM read data"| OFMDMA["DMA OFM path"]
```

### 4.2 节点说明

- **DMA IFM path**：负责从外部存储器读取 IFM Block，并按内部接口格式整理后写入 SB。
- **SB**：Core 内部的 Banked SRAM。它不是单一用途的“IFM Buffer”；不同地址/逻辑区域可保存 IFM、累加中间数据或输出数据，具体映射由配置和访问地址决定。
- **MAC AI**：MAC 的 Activation/Input 侧控制逻辑，负责 IFM 读取请求、地址/块遍历以及向 DPU 组织激活数据。
- **DMA Weight path**：从外部存储器读取压缩权重流。
- **WD**：接收权重 bitstream，完成位流缓存、解码/解包，并通过两套输出缓冲提供权重数据。
- **DPU array**：多个 DPU 组成的乘加阵列，消费 activation block 和 weight vector。
- **Adder / Accumulator array**：收集 DPU 累加结果，执行后级合并、累加读写及输出控制。
- **DMA Bias/Scale path**：读取输出通道相关参数，送往 AO。
- **AO**：读取累加/中间数据，结合 Bias、Scale、Shift 执行定点后处理和激活，并将输出写回 SB。
- **DMA OFM path**：从 SB 读取输出数据、打包并写回外部存储器。

### 4.3 边/方向说明

| 方向 | 内容 | 说明 |
|---|---|---|
| DMA IFM → SB | IFM 数据 | DMA 是写入发起方；SB 保存输入激活数据 |
| SB → MAC AI | IFM 读返回数据 | AI 发出地址/读请求；SB 返回激活数据 |
| MAC AI → DPU | activation block | AI 按内部计算组织向 DPU 提供激活块 |
| DMA Weight → WD | 压缩 Weight bitstream | DMA 送入的是权重流，不是已展开的每个 DPU 权重 |
| WD → DPU | 解码后的 Weight vector | WD 处理位流格式并输出 DPU 可消费的数据 |
| DPU → Adder/Accumulator | 每个 DPU 的累加结果 | DPU 产生局部计算结果，后级进行合并/累加管理 |
| SB → Adder/Accumulator | partial sum 读数据 | 需要继续累加时，从 SB 读取已有部分和 |
| Adder/Accumulator → AO | 累加可用握手 | 主要表示累加数据可供 AO 处理的时序/依赖关系；不能把该箭头理解为已证明的完整数据直连总线 |
| SB → AO | 累加/中间数据 | AO 通过 SB 读端口取得待后处理的数据 |
| DMA Bias/Scale → AO | Bias/Scale/Shift 参数 | 参数流由 AO 的 OFM parameter 路径接收和解析 |
| AO → SB | 后处理结果 | AO 生成 SB 写请求，将结果保存为输出或中间数据 |
| SB → DMA OFM | 输出数据 | DMA OFM reader 读取 SB 中的结果 |

### 4.4 SB 容量与端口：不要混淆物理 Bank 和逻辑 Bank

`[RTL]` `ethosu65_pkg.sv` 给出：

- `SB_BANK_DEPTH = 256`
- `SB_BANK_WIDTH = 64 bit`
- `SB_LOGICAL_BANK_DEPTH = 128`

因此单个物理 Bank 的原始容量为：

\[
256 \times 64\text{ bit} = 16384\text{ bit} = 2048\text{ byte}
\]

`[RTL]` 对 256-MAC Core，配置函数给出 24 个 SB bank。由此得到每核原始 SB 容量：

\[
24 \times 2048 = 49152\text{ byte} = 48\text{ KiB}
\]

`SB_LOGICAL_BANK_DEPTH=128` 是逻辑地址组织参数，不是额外增加物理容量。每个物理 Bank 可以按逻辑地址组织成两个深度为 128 的逻辑区域。

`[RTL]` 该配置还定义 MAC IB 读端口、MAC accumulator 读端口、AO 读端口等多类访问接口。端口数量不等于对同一个 Bank 的无限并发能力；访问仲裁、Bank 冲突和读写时序仍然约束可实现的并行度。

---

## 5. 控制系统：命令如何变成 Block 任务

### 5.1 CC / TSU 控制路径

```mermaid
flowchart TB
    APB["APB interface"] -->|"register writes / reads"| REG["CC registers"]
    CMDMEM["External command stream"] -->|"command words"| CMDDMA["DMA CMD reader"]
    CMDDMA -->|"command data + valid"| PARSER["Command parser"]
    REG -->|"queue / command configuration"| PARSER
    PARSER -->|"decoded command fields"| TSU["TSU"]
    TSU -->|"Stripe configuration"| STRIPE["Stripe configuration banks"]
    TSU -->|"coordinates / dimensions / traversal state"| TRAV["Block traversal"]
    TRAV -->|"generated Block parameters"| BLK["Block configuration banks"]
    BLK -->|"Block command + valid"| DISP["Block dispatcher"]
    DISP -->|"IFM / Weight / OFM task requests"| DMA["DMA execution paths"]
    DISP -->|"compute Block command"| MAC["MAC"]
    DISP -->|"output Block command"| AO["AO"]
    DMA -.->|"done / complete feedback"| DISP
    MAC -.->|"done feedback"| DISP
    AO -.->|"done feedback"| DISP
    DISP -.->|"retirement / completion state"| TSU
    TSU -->|"operation status / interrupt condition"| REG
```

### 5.2 节点说明

| 节点 | 职责 |
|---|---|
| APB interface | 接收 SoC 对 CC 寄存器的访问 |
| CC registers | 保存队列、状态、中断及控制寄存器 |
| External command stream | 外部存储器中的命令数据 |
| DMA CMD reader | 读取命令流并送往 parser |
| Command parser | 识别命令并提取配置字段 |
| TSU | Task Sequencing Unit，负责 Stripe/Block 任务生成、遍历和依赖管理 |
| Stripe configuration banks | 保存 Stripe 级参数 |
| Block traversal | 根据配置推进空间、通道、Kernel 等遍历状态并生成 Block 参数 |
| Block configuration banks | 暂存待分发或在途 Block 的配置 |
| Block dispatcher | 向 DMA、MAC、AO 分发任务并跟踪完成反馈 |
| DMA execution paths | 执行 IFM、Weight、Bias/Scale、OFM 等数据任务 |
| MAC | 执行激活数据寻址、乘加和累加 |
| AO | 执行累加数据后处理及输出写入 |

### 5.3 边/方向说明

| 方向 | 内容与用途 |
|---|---|
| APB → CC registers | CPU/SoC 写入命令队列、配置和控制字段，或读取状态 |
| External command stream → DMA CMD reader | DMA 通过外存读事务取得命令字 |
| DMA CMD reader → parser | 传送命令数据及其有效握手 |
| CC registers → parser | 提供命令队列和相关配置上下文 |
| parser → TSU | 将已解码命令字段交给任务调度单元 |
| TSU → Stripe banks | 写入/选择 Stripe 级配置上下文 |
| TSU → Block traversal | 提供遍历所需参数和启动条件 |
| Block traversal → Block banks | 产生 Block 的坐标、尺寸及控制字段 |
| Block banks → dispatcher | 提供 Block 命令及其有效状态 |
| dispatcher → DMA | 请求对应 Block 的 IFM、Weight、Bias/Scale 或 OFM 数据操作 |
| dispatcher → MAC | 发送计算 Block 配置和启动控制 |
| dispatcher → AO | 发送输出/后处理 Block 控制 |
| DMA → dispatcher | 返回 DMA 任务完成/完成状态，供 dispatcher 推进接口进度 |
| MAC → dispatcher | 返回 MAC 任务完成反馈 |
| AO → dispatcher | 返回 AO 任务完成反馈 |
| dispatcher → TSU | 提供 Block 退休/完成状态，供 TSU 判断后续任务和 Operation 进度 |
| TSU → CC registers | 更新 Operation 状态/中断相关状态 |

### 5.4 Stripe、Block、uBlock 的关系

| 粒度 | 由谁产生/定义 | 作用 |
|---|---|---|
| Operation | 软件/命令序列所表达的算子任务 | 例如一次 Conv2D |
| Stripe | 命令配置和 TSU | 描述较大计算区域及长期参数 |
| Block | TSU traversal 生成 | 作为 DMA、MAC、AO 可分发和跟踪的任务粒度 |
| uBlock | MAC 内部控制逻辑 | 组织 DPU 计算的低层输出片段 |

`[RTL]` TSU 包含两组 Stripe configuration bank 和四组 Block configuration bank 的配置常量/结构。它们是配置上下文的存储组数，不是 2 个或 4 个物理计算 Core。

`[推断]` 多组配置 bank 与独立分发/完成指针有利于让配置、任务分发和执行中的任务重叠。但仅凭 bank 数量不能断言同一周期一定有多个 MAC Block 并行计算。

---

## 6. DMA：五类数据分别搬什么

### 6.1 DMA 数据通路

```mermaid
flowchart LR
    EXT["External memory"] <--> |"AXI read/write transactions"| AXI["AXI interfaces / arbitration"]
    AXI -->|"read data"| RB["Read buffers"]
    RB -->|"command words"| CMD["CMD reader"]
    RB -->|"IFM payload"| IFM["IFM reader / unpack"]
    IFM -->|"IFM data write"| SB["Shared Buffer"]
    RB -->|"compressed Weight stream"| WGT["Weight stream reader"]
    WGT -->|"Weight bitstream"| WD["Weight Decoder"]
    RB -->|"Bias/Scale/Shift stream"| PARAM["Bias/Scale reader"]
    PARAM -->|"OFM parameters"| AO["AO OFM parameter path"]
    SB -->|"OFM data read"| OFM["OFM reader / pack / writer"]
    OFM -->|"AXI write data"| AXI
    RB -->|"M2M source data"| M2M["M2M reader / aligner / writer"]
    M2M -->|"SB write or external write"| SB
```

### 6.2 节点说明

- **External memory**：存放命令流、IFM、压缩权重、Bias/Scale/Shift 和输出张量。
- **AXI interfaces / arbitration**：连接外部存储器，处理读写事务及仲裁。
- **Read buffers**：暂存 AXI 读返回数据，供不同 DMA reader 消费。
- **CMD reader**：把命令字交给 CC command parser。
- **IFM reader / unpack**：根据 IFM Block 参数读取外部 IFM，完成拆包/格式整理，再写入 SB。
- **Weight stream reader**：读取压缩权重流，并通过 Weight 专用通路送入 WD。
- **Bias/Scale reader**：读取 AO 使用的 OFM 参数流。
- **OFM reader / pack / writer**：从 SB 取输出数据、打包并通过 AXI 写回。
- **M2M reader / aligner / writer**：执行 Memory-to-Memory 或外存与 SB 之间的数据复制/对齐操作。

### 6.3 边/方向说明

| 方向 | 搬运内容 | 说明 |
|---|---|---|
| External memory → AXI → Read buffers | AXI 读返回数据 | 外部存储器返回被请求的命令或张量数据 |
| AXI → External memory | OFM 写事务 | DMA 发起写事务，将打包后的输出写到外存 |
| Read buffers → CMD reader | 命令字 | CMD reader 消费控制命令，不是张量数据 |
| Read buffers → IFM reader | IFM payload | IFM reader 按任务参数整理输入激活 |
| IFM reader → SB | IFM 数据 | 写入 Core 内部 SRAM，供 MAC 后续读取 |
| Read buffers → Weight stream reader | 压缩 Weight bitstream | 该数据仍是权重编码流 |
| Weight stream reader → WD | 压缩 Weight bitstream | WD 解码/解包，形成计算阵列所需格式 |
| Read buffers → Bias/Scale reader | Bias/Scale/Shift 数据 | 属于输出通道参数，不是 IFM |
| Bias/Scale reader → AO | OFM 参数 | AO 参数模块按格式提取 Bias、Scale、Shift |
| SB → OFM reader | OFM 输出数据 | DMA 读取 AO 已写入 SB 的结果 |
| OFM reader → AXI | 打包后的 OFM | 通过 AXI 写回外部存储器 |
| Read buffers → M2M | M2M 源数据 | M2M 根据命令读取源端数据 |
| M2M → SB / external write path | 对齐后的复制数据 | 目的地取决于 M2M 命令配置；不能一概说全部写入 SB |

### 6.4 为什么 Weight 不按 IFM 的路径处理？

`[RTL]` IFM 路径最终写入 SB；Weight stream 路径则送入 WD。WD 有 bitstream 输入、解码逻辑和两套权重缓冲输出。

`[推断]` 这是因为 IFM 是按空间/通道访问的激活数据，适合放入可寻址的片上 SRAM；压缩 Weight 则需要先按特定编码格式解码，再以 DPU 需要的向量形式供给计算阵列。两类数据的格式和消费方式不同，因此采用不同的内部路径。

### 6.5 总线参数与带宽结论边界

`[RTL]` `ethosu65_pkg.sv` 定义 AXI 数据宽度 128 bit、地址宽度 40 bit、AXI 接口数 2。

这只能证明接口参数，不能直接推出 NPU 可持续获得 2 × 128 bit × 时钟频率的有效带宽。真实带宽还取决于 SoC interconnect、存储器控制器、突发长度、仲裁、读写竞争、DMA buffer 和请求连续性。

---

## 7. MAC：从 IFM 和 Weight 到累加结果

### 7.1 MAC 内部结构

```mermaid
flowchart TB
    SB["SB read response<br/>IFM activations"] --> AI["MAC AI<br/>IFM request + uBlock organization"]
    CTRL["Block / Stripe configuration"] --> AI
    AI -->|"activation blocks"| DPUA["DPU array"]
    WD["WD decoded Weight buffers"] -->|"Weight vectors / valid-ready"| DPUA
    DPUA -->|"DPU accumulations + valid"| ADDA["Adder / Accumulator array"]
    SB -->|"previous partial-sum read response"| ADDA
    ADDA -->|"SB accumulator read/write requests"| SB
    ADDA -->|"accumulator available valid"| AO["AO"]
```

### 7.2 节点说明

- **SB read response**：SB 对 MAC 发出的 IFM 地址请求返回激活数据。
- **Block / Stripe configuration**：由 CC/TSU 选出的计算参数，控制 MAC 当前处理的区域和遍历任务。
- **MAC AI**：生成/管理 IFM 访问和 uBlock 组织；不是乘法器阵列本身。
- **WD decoded Weight buffers**：提供解码后的权重向量，并通过 valid/ready 握手与 DPU 阵列配合。
- **DPU array**：由多个 DPU 构成，执行 activation 与 weight 的乘加。
- **Adder / Accumulator array**：接收 DPU 累加输出，结合必要的部分和读写，组织后续累加及输出可用状态。
- **AO**：消费累加结果。图中的 ADDA→AO 箭头表示累加结果可用的握手关系；AO 的实际累加数据读取路径还要经过 SB/AO 读端口。

### 7.3 边/方向说明

| 方向 | 内容 | 用途 |
|---|---|---|
| SB → AI | IFM 读返回数据 | AI 将输入激活按当前 uBlock 组织 |
| CTRL → AI | Block/Stripe 配置 | 确定当前计算区域和遍历控制 |
| AI → DPU array | activation block | 为 DPU 提供当前乘加所需激活向量 |
| WD → DPU array | Weight vectors + valid | 为 DPU 提供已解码权重 |
| DPU array → Adder/Accumulator | DPU 累加值及 valid | 后级收集并处理各 DPU 的计算结果 |
| SB → Adder/Accumulator | 之前保存的 partial sum | 当当前计算需要在已有部分和基础上继续累加时读取 |
| Adder/Accumulator → SB | 累加器读写请求/数据路径 | 通过 SB 保存或读取部分和；具体请求和返回需结合 adder-array 与 SB 端口握手 |
| Adder/Accumulator → AO | accumulator available valid | 通知 AO 对应累加数据已具备处理条件；不是独立的完整结果直连数据路径 |

### 7.4 每核 DPU 与乘法通道口径

`[RTL]` 256-MAC Core 的配置函数给出 32 个 DPU；`NUM_MULT_PER_DPU=8`。因此每核有：

\[
32\ \text{DPU} \times 8\ \text{乘法输入通道/DPU}
=256\ \text{8-bit 乘法通道}
\]

`ethosu65_mac_dpu_array.sv` 的 generate 结构按 DPU set 和 set 内 DPU 实例化计算单元。权重输入类型包含多个空间 set 与 DPU 维度；激活输入按 set 组织。

**不要将 256 个乘法通道解释为每周期必然产生 256 个最终 OFM 元素。** 乘法通道是并行计算资源口径；输出吞吐还受 kernel 遍历、输入/权重供给、累加、数据格式和握手停顿影响。

---

## 8. WD：权重位流如何变成 DPU 权重

### 8.1 权重路径

```mermaid
flowchart LR
    DMA["DMA Weight stream"] -->|"compressed bitstream + valid"| BIT["WD bitstream input / bit buffer"]
    CTRL["Weight format / Stripe control"] -->|"decode configuration"| DEC["WD decoder"]
    BIT -->|"buffered encoded bits"| DEC
    DEC -->|"decoded Weight elements"| DB["Weight buffer 0 / 1"]
    DB -->|"dw0 or dw1 valid/data"| DPU["MAC DPU array"]
    DPU -.->|"dw0_ready / dw1_ready"| DB
```

### 8.2 节点说明

- **DMA Weight stream**：提供从外部存储器读取的压缩权重数据。
- **WD bitstream input / bit buffer**：接收并暂存位流，处理按位提取所需的缓存状态。
- **Weight format / Stripe control**：为 WD 提供当前任务使用的权重格式/控制参数。
- **WD decoder**：依据格式将编码权重转换为内部权重元素。
- **Weight buffer 0 / 1**：两套权重缓冲输出，分别通过 `dw0`、`dw1` 接口提供数据。
- **MAC DPU array**：消费解码后的权重向量。

### 8.3 边/方向说明

- **DMA → bit buffer**：传递压缩 Weight bitstream；DMA 驱动数据输入，WD 暂存位流。
- **Control → decoder**：传递解码所需格式和任务控制；decoder 用它解释输入位流。
- **bit buffer → decoder**：传递缓存后的编码位；decoder 消费这些位并生成权重元素。
- **decoder → weight buffers**：写入解码后的权重数据。
- **weight buffers → DPU**：通过 `dw0` 或 `dw1` 的 valid/data 握手提供权重。
- **DPU → weight buffers**：通过 `dw0_ready` / `dw1_ready` 表示接收端是否可以消费对应缓冲数据，是反向流控，不是权重数据回传。

`[推断]` 两套缓冲允许在一组权重被消费时，另一组权重有机会准备后续数据。但是否在特定任务中实现严格重叠、重叠多少周期，必须查看具体 valid/ready 波形，不能仅凭“双缓冲”命名断言。

---

## 9. AO：累加数据如何变成 OFM

### 9.1 AO 数据路径

```mermaid
flowchart TB
    PARAM["DMA OFM parameter stream"] -->|"Bias / Scale / Shift"| OFMP["AO OFM parameter"]
    SB["SB read response"] -->|"accumulator / intermediate data"| SBR["AO SB reader"]
    AVAIL["MAC accumulator valid handshake"] -->|"data available indication"| SBR
    OFMP -->|"per-channel parameters"| SCALE["Scale / post-processing"]
    SBR -->|"read data"| SCALE
    SCALE -->|"scaled / shifted values"| ACT["Activation / output control"]
    ACT -->|"processed output values"| SBW["AO SB writer"]
    SBW -->|"SB write request + address + data"| SBOUT["Shared Buffer"]
```

### 9.2 节点说明

- **DMA OFM parameter stream**：从外部存储器读取的输出通道参数流。
- **AO OFM parameter**：解析参数流，形成 Bias、Scale、Shift 等参数信号。
- **SB read response**：SB 返回的累加值或中间数据。
- **AO SB reader**：向 SB 发起读请求并组织返回数据。
- **MAC accumulator valid handshake**：MAC 通知 AO 累加数据已可用的握手信号。
- **Scale / post-processing**：执行定点缩放、移位等后处理。
- **Activation / output control**：处理激活选择、输出格式和相关控制。
- **AO SB writer**：生成输出写请求、地址和数据。
- **Shared Buffer**：接收 AO 写入的输出/中间结果。

### 9.3 边/方向说明

| 方向 | 内容 | 说明 |
|---|---|---|
| DMA parameter → OFMP | Bias/Scale/Shift 流 | DMA 传输输出参数，OFMP 模块解析 |
| SB → SBR | 累加/中间数据读返回 | AO 发出读请求，SB 返回对应数据 |
| MAC handshake → SBR/control | 累加数据可用指示 | 说明可以推进 AO 对应累加数据的消费；不等同于数据总线 |
| OFMP → Scale | 输出通道参数 | 提供 Bias/Scale/Shift 等参数 |
| SBR → Scale | 累加/中间数值 | 进入后处理数值路径 |
| Scale → Activation | 缩放、移位后的数值 | 交给激活/输出控制路径 |
| Activation → SBW | 处理后的输出值 | 交给输出写入逻辑 |
| SBW → SB | 写请求、地址、数据 | 将 OFM 或中间结果保存到 SB |

`[RTL]` AO 的 OFM 参数信号包含 `bias[7:0][39:0]`、`scale[7:0][31:0]`、`shift[7:0][5:0]` 等字段。因此 AO 参数不应被简化成“只有 Bias”。

`[待验证]` 不同算子模式下 ReLU、Sigmoid/LUT、clamp 等具体选择路径，应结合控制字段和相应子模块的完整逻辑逐项追踪；不能仅凭模块实例存在就认定每次 Conv2D 都使用所有激活路径。

---

## 10. Conv2D 案例：从输入张量到输出张量

本节使用一个小型量化 Conv2D 作为数据流解释例子。它不是从某次仿真抓取的真实任务配置。

### 10.1 示例输入和参数

`[示例]`

| 项目 | 值 |
|---|---|
| IFM | `[1, 8, 8, 3]`，NHWC |
| Weight | `[3, 3, 3, 4]`，KH × KW × Cin × Cout |
| Bias | `[4]` |
| Stride | 1 |
| Padding | SAME |
| Dilation | 1 |
| OFM | `[1, 8, 8, 4]` |

输出形状为 8 × 8 × 4，共 256 个 int8 输出元素（假设输出量化类型为 int8）。

每个输出位置、每个输出通道的理论乘法数：

\[
3 \times 3 \times 3 = 27
\]

整个输出张量的理论乘法次数：

\[
8 \times 8 \times 4 \times 27 = 6912
\]

此统计不扣除 Padding 位置，也不包含 Bias、量化缩放、激活等附加运算。

### 10.2 一个输出元素实际依赖哪些数据？

例如输出元素 `OFM[2,2,0]`：

\[
OFM[2,2,0] =
Bias[0] +
\sum_{ky=0}^{2}\sum_{kx=0}^{2}\sum_{ci=0}^{2}
IFM[2+ky-1,\ 2+kx-1,\ ci]
\times Weight[ky,kx,ci,0]
\]

它需要：

- IFM 中以输出坐标 `(2,2)` 为中心对应的 3×3 空间窗口；
- 每个空间位置的 3 个输入通道；
- 输出通道 0 对应的 3×3×3 权重；
- 输出通道 0 的 Bias；
- 后续的 Scale、Shift 和激活配置。

这说明一个输出值不是只由一个 IFM 元素和一个 Weight 元素决定，而是对 Kernel 空间、输入通道做乘加归约后得到。

### 10.3 uBlock 的输出组织

`[RTL]` 256-MAC Core 的 MAC package/控制参数定义 uBlock 的空间尺寸为 2×2，深度为 8。对本例 Cout=4，一个逻辑 uBlock 可覆盖 2×2 个输出空间位置和最多 8 个输出通道槽位，其中只有 4 个通道槽位承载有效结果。

```text
OFM: 8 × 8 × 4

空间方向：
8 × 8 输出平面
┌────┬────┬────┬────┐
│ U0 │ U1 │ U2 │ U3 │
├────┼────┼────┼────┤
│ U4 │ U5 │ U6 │ U7 │
├────┼────┼────┼────┤
│ U8 │ U9 │U10 │U11 │
├────┼────┼────┼────┤
│U12 │U13 │U14 │U15 │
└────┴────┴────┴────┘

每个 U 是 2 × 2 空间位置；
每个空间位置最多组织 8 个输出通道；
本例 Cout=4，因此每个空间位置只有 4 个有效输出通道。
```

对一个内部 2×2 空间 uBlock，3×3 Kernel、Cin=3、Cout=4：

\[
2 \times 2 \times 4 \times 3 \times 3 \times 3 = 432
\]

这是该 uBlock 的理论有效乘法数，不是周期数，也不是一次 SRAM/AXI 事务的字节数。

### 10.4 2×2 输出位置需要多大的 IFM patch？

对于内部位置，2×2 输出区域、3×3 Kernel、Stride=1 所覆盖的 IFM 空间范围是：

\[
(2+3-1)\times(2+3-1)=4\times4
\]

Cin=3 时，逻辑数据需求为：

\[
4\times4\times3=48\text{ 个 int8 元素}
\]

这 48 个元素是该输出 uBlock 的逻辑输入 patch 数据需求。它不代表 DMA 必须发出一个恰好 48 Byte 的 AXI burst；真实读取会受地址对齐、SB 布局、DMA burst 生成和数据复用影响。

对于边界 uBlock，SAME Padding 会使部分坐标落在 IFM 有效范围外。不能把这些坐标当作外存合法地址读取；边界处理由相关遍历、Padding 和数据控制逻辑完成。

---

## 11. Conv2D 任务的逻辑执行阶段

下面按数据依赖解释任务阶段。该图不是严格时间线；DMA 预取、MAC 计算、AO 后处理可能在资源和依赖允许时重叠。

```mermaid
sequenceDiagram
    participant CPU
    participant CC as CC / TSU
    participant DMA
    participant MEM as External memory
    participant SB
    participant WD
    participant MAC
    participant AO

    CPU->>CC: 配置寄存器 / 提交命令队列
    CC->>DMA: 请求读取 Command stream
    DMA->>MEM: AXI Read command words
    MEM-->>DMA: Command data
    DMA-->>CC: Command data + valid
    CC->>CC: 解析配置并生成 Stripe / Block

    par IFM path
        CC->>DMA: IFM Block 请求
        DMA->>MEM: 读取 IFM 数据
        MEM-->>DMA: IFM payload
        DMA->>SB: IFM unpack 后写入 SB
    and Weight path
        CC->>DMA: Weight stream 请求
        DMA->>MEM: 读取压缩 Weight
        MEM-->>DMA: Weight bitstream
        DMA->>WD: 输入 Weight bitstream
        WD->>WD: 缓存 / 解码 / 缓冲
    and Bias / Scale path
        CC->>DMA: OFM 参数请求
        DMA->>MEM: 读取 Bias / Scale / Shift
        MEM-->>DMA: 参数数据
        DMA->>AO: OFM 参数流
    end

    CC->>MAC: Block 配置 / 任务分发
    MAC->>SB: IFM / partial sum 读请求
    SB-->>MAC: 激活 / partial sum 数据
    WD-->>MAC: 解码后的 Weight vectors
    MAC->>MAC: DPU multiply-accumulate / accumulator
    MAC-->>AO: accumulator available handshake
    AO->>SB: 读取累加数据
    SB-->>AO: 累加数据
    AO->>AO: Bias + Scale + Shift + Activation
    AO->>SB: 写入处理后的 OFM
    CC->>DMA: OFM Block 写回请求
    DMA->>SB: 读取 OFM
    SB-->>DMA: OFM 数据
    DMA->>MEM: AXI Write OFM
    MEM-->>DMA: Write response
    DMA-->>CC: OFM 完成反馈
    CC-->>CPU: 状态 / 中断
```

### 11.1 参与者说明

- **CPU**：通过 APB 配置 NPU，并提交命令队列。
- **CC/TSU**：读取命令、生成 Stripe/Block、分发执行任务、收集完成反馈。
- **DMA**：分别搬运命令、IFM、Weight、Bias/Scale/Shift 和 OFM。
- **External memory**：保存命令和张量数据。
- **SB**：保存 IFM、累加/中间数据和输出数据。
- **WD**：将压缩 Weight bitstream 解码为 DPU 可消费的权重向量。
- **MAC**：完成 IFM/Weight 乘加和累加。
- **AO**：读取累加数据，执行后处理并写入 SB。

### 11.2 消息/方向说明

| 方向 | 消息 | 含义 |
|---|---|---|
| CPU → CC | 配置寄存器/命令队列 | 软件设置 NPU 的任务入口和控制状态 |
| CC → DMA | Command stream 请求 | 让 DMA 读取命令数据 |
| DMA → MEM | AXI Read command | 发起命令数据读事务 |
| MEM → DMA | Command data | 返回命令字 |
| DMA → CC | Command data + valid | 将命令内容交给 parser |
| CC → CC | 解析/遍历 | 内部控制动作，不是外部总线传输 |
| CC → DMA | IFM Block 请求 | 要求 DMA 读取当前 IFM Block |
| DMA → MEM | IFM 读请求 | 读取对应外部 IFM 地址 |
| MEM → DMA | IFM payload | 返回 IFM 数据 |
| DMA → SB | IFM 写入 | 将输入激活放入 SB |
| CC → DMA | Weight 请求 | 启动对应权重流读取 |
| DMA → MEM | Weight 读请求 | 读取压缩权重数据 |
| MEM → DMA | Weight bitstream | 返回编码权重位流 |
| DMA → WD | Weight bitstream | 将位流送入 WD |
| WD → WD | 缓存/解码 | 内部处理，不是模块间外部传输 |
| CC → DMA | OFM 参数请求 | 启动 Bias/Scale/Shift 参数读取 |
| DMA → MEM | 参数读请求 | 读取参数数据 |
| MEM → DMA | 参数数据 | 返回参数流 |
| DMA → AO | OFM 参数流 | 将参数送入 AO OFMP |
| CC → MAC | Block 配置 | 启动对应计算任务 |
| MAC → SB | 读请求 | 请求 IFM 或 partial sum |
| SB → MAC | 读返回数据 | 提供激活或部分和 |
| WD → MAC | Weight vectors | 提供已解码权重 |
| MAC → MAC | 乘加/累加 | 内部计算动作 |
| MAC → AO | accumulator available handshake | 告知 AO 累加数据可消费 |
| AO → SB | 累加数据读请求 | AO 获取后处理输入 |
| SB → AO | 累加数据 | 返回累加/中间值 |
| AO → AO | Bias/Scale/Shift/Activation | 内部后处理动作 |
| AO → SB | OFM 写入 | 保存处理后的输出 |
| CC → DMA | OFM 写回请求 | 请求 DMA 取回输出 |
| DMA → SB | OFM 读请求 | 读取输出数据 |
| SB → DMA | OFM 数据 | 返回输出数据 |
| DMA → MEM | AXI Write OFM | 将输出写回外存 |
| MEM → DMA | Write response | 外存写响应 |
| DMA → CC | OFM 完成反馈 | 通知控制器该输出写回事务完成 |
| CC → CPU | 状态/中断 | 向软件报告状态或中断条件 |

**重要边界：** 图中的 `par` 只表示这些数据通路在架构上可独立推进，不证明它们一定在某次任务中同周期开始或结束。真实重叠由任务依赖、buffer 状态、valid/ready 和共享资源仲裁决定。

---

## 12. 任务切割、部分和与数据复用

### 12.1 为什么需要 IFM Channel 分轮？

一个 Conv2D 输出值需要对所有输入通道求和。当输入通道数超过当前 Block 的处理深度时，计算可分为多个 IFM Channel 轮次。第一轮产生部分和，后续轮次在已有部分和基础上继续累加，最终才得到完整输出值。

`[RTL]` TSU traversal 中存在 `ifm_z_div8`、OFM 深度块、Kernel 子块等遍历状态。具体步长受精度/权重格式路径影响，不应把某一个步长视为所有配置下的固定值。

### 12.2 Partial Sum 的逻辑示例

`[示例]` 假设一个 OFM Channel Block 需要 64 个输入通道，但每次只处理 32 个：

| 轮次 | 输入通道 | 累加器动作 | 轮次结束时的含义 |
|---|---|---|---|
| 第 1 轮 | Cin 0–31 | 初始化/清除对应累加状态后累加 | 得到部分和 |
| 第 2 轮 | Cin 32–63 | 读取并继续累加已有部分和 | 得到完整通道累加值 |

```mermaid
flowchart LR
    I0["IFM Cin 0–31"] --> M0["MAC pass 0"]
    W0["Weight Cin 0–31"] --> M0
    M0 -->|"partial sum"| PS["Accumulator / partial-sum storage"]
    I1["IFM Cin 32–63"] --> M1["MAC pass 1"]
    W1["Weight Cin 32–63"] --> M1
    PS -->|"previous partial sum"| M1
    M1 -->|"final accumulated value"| AO["AO post-processing"]
    AO -->|"Bias / Scale / Activation result"| OUT["OFM"]
```

#### 节点说明

- `IFM Cin 0–31`、`IFM Cin 32–63`：两轮计算各自使用的输入通道切片。
- `Weight Cin 0–31`、`Weight Cin 32–63`：与输入通道切片对应的权重切片。
- `MAC pass 0`：执行第一轮乘加，产生部分和。
- `Accumulator / partial-sum storage`：保存第一轮结果，供后续轮次继续累加。
- `MAC pass 1`：读取前一轮部分和并累加第二轮结果。
- `AO post-processing`：对完整累加值执行 Bias/Scale/Activation 等处理。
- `OFM`：最终输出数据。

#### 边/方向说明

- IFM/Weight 第一轮 → MAC pass 0：提供第一组输入和权重。
- MAC pass 0 → partial-sum storage：保存第一轮部分和。
- IFM/Weight 第二轮 → MAC pass 1：提供剩余通道数据。
- partial-sum storage → MAC pass 1：提供已有部分和。
- MAC pass 1 → AO：提供最终累加数据可消费条件及相应累加存储/读取路径。
- AO → OFM：输出后处理结果。

图中的“partial sum”是逻辑数据依赖；实际数据访问要结合 MAC adder array、SB accumulator 端口和 AO SBR 路径，不能把箭头理解成一个未核实的独立直连总线。

### 12.3 IFM 复用

当多个输出通道 Block 使用同一 IFM 空间区域时，IFM 数据在逻辑上可以被复用，避免为每个输出通道组都重新从外存读取相同输入区域。

`[RTL]` TSU traversal 中存在 IFM reuse、buffer release/selection 和 skip DMA IFM 相关控制信号。它们说明硬件具有根据任务条件跳过某些重复 IFM 读取的机制。

`[推断]` 这种机制可以减少外部 IFM 读流量，但是否触发取决于算子模式、IFM 深度、Block 顺序、缓冲区保留条件和配置；不能把“存在 reuse 控制”写成“所有 Conv2D 都只读取一次 IFM”。

---

## 13. 并行执行与性能解释边界

### 13.1 架构上可分离推进的工作

| 工作 | 可能重叠的对象 | 需要满足的条件 | 可能限制 |
|---|---|---|---|
| 下一 Block 的 IFM 读取 | 当前 Block 的 MAC 计算 | SB 地址空间和 buffer 生命周期不冲突 | AXI 读仲裁、SB Bank 冲突 |
| 下一组 Weight 读取/解码 | 当前组 Weight 被 DPU 消费 | WD 双缓冲状态允许切换 | bitstream 供给和解码吞吐 |
| AO 当前 Block 后处理 | MAC 后续 Block 计算 | 累加数据交接和 Block dependency 满足 | SB 端口、AO 流水、回压 |
| 前一 Block OFM 写回 | 后续 Block 计算 | 输出数据在 DMA 读取完成前未被覆盖 | AXI 写响应、SB 资源 |
| 多 Core 任务 | 各 Core 的计算 | 最终配置启用多个 Core 且任务分配合理 | DMA/AXI 共享带宽、负载不均 |

### 13.2 不能从 RTL 静态结构直接得出的结论

仅凭模块数量、DPU 数量或双缓冲结构，不能直接给出：

- 实际每周期 MAC 数；
- 实际 Conv2D latency；
- 实际 AXI 带宽或 SRAM 有效带宽；
- 所有 DMA、MAC、AO 工作是否能同时运行；
- 一次任务的准确 Block 发射周期；
- 某个算子的真实 MAC utilization。

这些结论需要 elaborated 配置、真实命令流和仿真波形/性能计数器支持。

---

## 14. 架构设计取舍：从 RTL 能确认什么

| 架构机制 | RTL 证据 | 可以得出的解释 | 不能越界得出的结论 |
|---|---|---|---|
| 命令流与张量流分离 | CMD reader 与 IFM/Weight/参数/OFM 路径分别存在 | 控制命令和数据使用不同读取路径 | 不能据此断言所有路径永不争用 AXI |
| IFM 写入 SB | IFM reader/unpack/SB writer 路径 | MAC 可从片上 SB 访问输入激活 | 不能假设所有 IFM 都完整驻留在 SB |
| Weight 直送 WD | Weight stream 到 WD 的接口 | 压缩权重在 WD 侧解码后供 DPU 使用 | 不能假设权重完全不经过任何 DMA buffer |
| Banked SB | 多 Bank RAM 和多类读写端口 | 多类数据可使用片上存储资源 | 不能假设任意 Bank/端口组合都无冲突 |
| DPU array | 多个 DPU 实例及 8 路乘法输入结构 | 提供并行乘加能力 | 不能把乘法通道数等同输出像素/周期 |
| AO 独立后处理 | Bias/Scale/Shift、Scale、Activation、SB writer 子模块 | 后处理与乘加功能在模块结构上分离 | 不能推断每种激活都在每个算子上执行 |
| 多组 Stripe/Block 配置 | TSU 配置 bank 与 dispatch 逻辑 | 支持多个任务上下文和任务推进 | 不能仅凭 bank 数断言并行执行数量 |
| IFM reuse 控制 | traversal 中 reuse/skip DMA 控制 | 在满足条件时可减少重复 IFM 读取 | 不能断言所有 Conv2D 均触发复用 |

---

## 15. 尚待验证的问题

以下问题不能仅凭本次静态阅读写成确定结论：

1. **512 配置 elaboration**：需要配置生成后的顶层实例树，确认 Core 数量及每核实际参数。
2. **完整 Conv2D 命令映射**：需要把命令编码字段逐项映射到 CC parser、TSU、DMA、MAC、AO 配置。
3. **一次真实 Conv2D 的周期行为**：需要使用 testbench 的真实 command stream 采集 valid/ready、Block dispatch、SB 地址和 AXI 时序。
4. **DPU 的精确数据映射**：需要结合 `mac_ai`、`mac_dpu_array`、`mac_dpu` 的完整信号追踪，确认每拍 activation、weight 对应的空间位置、输入通道和输出通道。
5. **Adder/Accumulator 到 AO 的数据交接**：需要进一步追踪 accumulator 存储、SB 地址和 AO SBR 请求，确认每种模式下数据的保存/读取顺序。
6. **Weight 双缓冲切换时机**：需要观察 `dw0_valid/ready`、`dw1_valid/ready` 及 buffer select 的波形。
7. **Bias/Scale 参数复用粒度**：需要确认参数按 Stripe、Block、输出深度组还是其他粒度重新读取。
8. **IFM reuse 触发条件**：需要针对普通 Conv2D、不同 IFM Depth、OFM Channel Block 和 Subkernel 配置做对照仿真。
9. **Bank conflict 和性能**：需要追踪 SB bank select、读写仲裁和实际请求冲突，才能建立有效带宽模型。
10. **跨算子片上直通**：需要确认前一算子 AO 写入的 SB 地址能否被后一算子 MAC 作为 IFM 直接读取，以及 TSU dependency 是否允许这种数据生命周期。跨算子任务调度本身不等于已实现 producer-consumer bypass。

---

## 16. RTL 源码定位索引

| 分析对象 | RTL 路径 |
|---|---|
| 顶层集成、APB、AXI、子系统实例 | `logical/ethosu65/verilog/ETHOSU65.sv` |
| Core 内部 MAC/WD/AO/SB 实例 | `logical/ethosu65/verilog/ethosu65_core.sv` |
| Core 数量、DPU、MAC、SB、AXI 常量/配置函数 | `logical/ethosu65/verilog/ethosu65_pkg.sv` |
| CC 顶层控制 | `logical/ethosu65_cc/verilog/ethosu65_cc.sv` |
| TSU 总体调度 | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu.sv` |
| Stripe/Block traversal | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv` |
| Block dispatch 与完成跟踪 | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_blk_dispatch.sv` |
| DMA 顶层 | `logical/ethosu65_dma/verilog/ethosu65_dma.sv` |
| IFM/OFM/Weight/M2M 子路径 | `logical/ethosu65_dma/verilog/ethosu65_dma_*.sv` |
| MAC 顶层 | `logical/ethosu65_mac/verilog/ethosu65_mac.sv` |
| MAC 输入地址和 uBlock 控制 | `logical/ethosu65_mac/verilog/ethosu65_mac_ai.sv` |
| DPU 阵列 | `logical/ethosu65_mac/verilog/ethosu65_mac_dpu_array.sv` |
| DPU 单元 | `logical/ethosu65_mac/verilog/ethosu65_mac_dpu.sv` |
| Adder/Accumulator array | `logical/ethosu65_mac/verilog/ethosu65_mac_adder_array.sv` |
| WD 顶层及权重缓冲连接 | `logical/ethosu65_wd/verilog/ethosu65_wd.sv` |
| WD 解码和 buffer 子模块 | `logical/ethosu65_wd/verilog/ethosu65_wd_*.sv` |
| AO 顶层 | `logical/ethosu65_ao/verilog/ethosu65_ao.sv` |
| AO OFM 参数解析 | `logical/ethosu65_ao/verilog/ethosu65_ao_ofmparam.sv` |
| AO Scale/Activation/Writer | `logical/ethosu65_ao/verilog/ethosu65_ao_*.sv` |
| SB 顶层和 RAM 控制 | `logical/ethosu65_sb/verilog/ethosu65_sb.sv`、`ethosu65_sb_ram_ctl.sv` |
| 512-MAC 目标配置 | `logical/config/ethosu65.yaml` |

---

## 17. 结论

Ethos-U65 的 Conv2D 数据流不是“CPU 把所有数据逐项送给乘法器”的简单结构。RTL 展示的是由 CC/TSU 组织任务、DMA 分别搬运不同类别数据、SB 保存可寻址激活/中间数据、WD 解码压缩权重、MAC 执行乘加累加、AO 完成后处理并写回 SB，最后 DMA 将 OFM 写回外部存储器的协同架构。

理解该架构时，最重要的五点是：

1. **命令流与张量数据流分离**：CC/TSU 负责控制任务，DMA 负责不同类别的数据搬运。
2. **IFM 与 Weight 的路径不同**：IFM 进入 SB，压缩 Weight 进入 WD 解码后供 DPU 使用。
3. **MAC 不是单一乘法器阵列**：它包含 IFM 地址/遍历控制、DPU 和 Adder/Accumulator 等部分。
4. **AO 不只是 Bias 加法器**：它有独立 OFM 参数输入、累加数据读取、缩放/移位、激活和输出写入路径。
5. **架构支持任务级解耦，但性能必须测量**：模块分离、配置 bank 和双缓冲说明存在重叠执行的结构基础；实际重叠程度、周期数和带宽需要仿真验证。

本文的架构描述以当前上传 RTL 为依据；所有示例均用于解释数据依赖，不代表某个真实编译器生成的固定任务或已测得的硬件时序。
