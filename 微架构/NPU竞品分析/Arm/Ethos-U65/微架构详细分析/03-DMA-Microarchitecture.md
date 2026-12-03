# 03 — DMA Engine

> **分析对象**：Ethos-U65 DMA Engine  
> **源码基线**：`logical(3).tar`，Release Information：`ETHOSU65-ML006-r0p0-00eac0`  
> **配置口径**：文中涉及 256-MAC/Core、单核/双核的数值，均以 RTL 中对应配置分支为准；示例会单独说明假设。  
> **分析方法**：静态 RTL 阅读。未执行 elaboration、RTL 仿真、综合或实际芯片测量。  
> **证据标记**：`[RTL]` 源码可直接核实；`[推断]` 根据 RTL 结构推导；`[示例]` 为解释机制而设定；`[待验证]` 需要进一步追踪、仿真或波形确认。

---

## 1. DMA Engine 要解决什么问题

DMA Engine 不只是把一段连续内存复制到另一段内存。它负责把上游任务描述转换成实际的外部 AXI 读写请求，并把读回的数据整理成下游模块能消费的格式。

以一次 Conv2D 为例，DMA 参与多个不同的数据流：

- IFM：从外部内存读取输入 Feature Map，将有效数据整理后写入 Shared Buffer 的 Input Buffer（IB）。
- WGT：读取外部压缩 Weight bitstream，将数据交给 Weight Decoder（WD）。
- BAS：读取 Bias、Scale 等输出后处理参数，交给 AO 参数处理路径。
- OFM：从 Shared Buffer 读取 AO 已处理的输出，将其打包并写回外部内存。
- CMD：读取 Command Stream，送给 Command Controller。
- M2M：执行软件显式提交的内存搬运任务，可使用外部读写路径，并包含内部 RAM 写入相关路径。

这几条是**逻辑 DMA 通道**，不是六套独立 AXI 总线。多个逻辑读通道共享两个 AXI 读接口；写通道也共享两个 AXI 写接口。

### 1.1 DMA 通道总表

| 逻辑通道 | 请求来源 | 读取源 | 写入/消费目的 | 搬运内容 |
|---|---|---|---|---|
| CMD | Command Controller | 外部内存 | Command Controller | 命令流字节 |
| IFM | TSU Block command | 外部内存 | Shared Buffer IB | 输入 Tensor 的有效区域 |
| WGT | WD stream job | 外部内存 | WD | 压缩权重位流 |
| BAS | AO/Bias-Scale stream job | 外部内存 | AO 参数消费路径 | Bias、Scale、Shift 等参数记录 |
| OFM | TSU Block command | Shared Buffer 输出区域 | 外部内存 | 已经完成 AO 后处理的输出 Tensor |
| M2M | 显式 M2M command | 外部内存或内部 RAM 路径 | 外部内存或内部 RAM 路径 | 软件指定的数据区域 |

`[RTL]` 单核配置的读 master 数为 5：CMD、IFM、WGT0、BAS0、M2M。双核配置额外启用 WGT1、BAS1，读 master 数为 7。写 master 为 OFM 和 M2M。定义见 `ethosu65_pkg.sv:107–120`，具体实例连接见 `ethosu65_dma.sv:739–1042`。

### 1.2 先区分三类“地址”

| 地址类型 | 含义 | 谁使用 |
|---|---|---|
| 外部 AXI 地址 | 系统物理地址映射中的 DMA 读写地址 | AXI master、系统互连、内存控制器 |
| Region / BASEP 地址配置 | 软件/上游为某个逻辑 region 提供的基地址及 memory type 选择 | FM Block Controller、Stream Reader、M2M |
| Shared Buffer 内部地址 | 片上 Shared Buffer 的 Bank/Row 等内部地址编码 | IFM SB Writer、OFM SB Reader、M2M 内部写入路径 |

外部 AXI 地址不能直接当成 Shared Buffer 地址。CPU 是否能用相同地址观察 DMA 写入的数据，还取决于 SoC 的地址映射和缓存一致性设计；本 RTL 的 DMA 完成信号本身不等于 CPU cache 已经自动失效或刷新。

---

## 2. DMA Engine 总体架构

### 2.1 按功能划分的总图

```mermaid
flowchart TB
  TSU["TSU Block commands"]
  CC["Command Controller"]
  WD["Weight Decoder"]
  AO["AO parameter consumer"]
  IFM["IFM DMA engine"]
  OFM["OFM DMA engine"]
  STREAM["WGT / BAS stream readers"]
  CMD["CMD reader"]
  M2M["M2M engine"]
  RARB["AXI read arbiter"]
  RB["Read Buffer"]
  WARB["AXI write arbiter"]
  AXI["AXI 0 / AXI 1"]
  SB["Shared Buffer"]

  TSU -->|"IFM / OFM Block commands"| IFM
  TSU -->|"IFM / OFM Block commands"| OFM
  CC -->|"CMD read consumption"| CMD
  WD -->|"Weight stream job"| STREAM
  AO -->|"Bias/Scale stream job"| STREAM
  CC -->|"M2M command"| M2M
  IFM -->|"IFM read request"| RARB
  STREAM -->|"WGT / BAS read requests"| RARB
  CMD -->|"CMD read request"| RARB
  M2M -->|"M2M read request"| RARB
  RARB -->|"AR request"| AXI
  AXI -->|"R response"| RB
  RB -->|"channel data"| IFM
  RB -->|"channel data"| STREAM
  RB -->|"channel data"| CMD
  RB -->|"channel data"| M2M
  IFM -->|"IFM SB write request"| SB
  OFM -->|"OFM SB read request"| SB
  OFM -->|"OFM AXI write request and data"| WARB
  M2M -->|"M2M AXI write request and data"| WARB
  WARB -->|"AW / W request"| AXI
  AXI -->|"B response"| WARB
  WARB -->|"OFM write response"| OFM
  WARB -->|"M2M write response"| M2M
```

图中将控制请求和数据通道放在同一张总图中，目的是说明各引擎在系统中的位置；不是完整端口级连线图。图中省略了 DMA 内部的 job FIFO、FM Block Controller、Chunk Calculator、Burst Generator、Read ID/slot 分配、各类 pack/unpack 子模块和写响应 metadata FIFO。`Shared Buffer` 只在 IFM/OFM/M2M 的内部 RAM 路径出现，并不是外部 AXI 的一部分。

### 2.2 节点说明

| 节点 | 实际含义 | 接收什么 | 产生什么/保存什么 |
|---|---|---|---|
| TSU Block commands | 上游任务调度单元产生的 IFM/OFM Block 命令 | Stripe/Block 调度结果 | 启动对应 Block 搬运的命令及坐标/尺寸上下文 |
| Command Controller | 命令流消费者 | CMD DMA 返回的命令字节 | 解析后的控制命令，包括可能触发的其他 DMA job |
| Weight Decoder | 权重解码器 | WGT DMA 提供的压缩 bitstream | 解码后的 Weight 数据 |
| AO parameter consumer | AO 的 Bias/Scale 参数消费路径 | BAS DMA 返回的参数流 | Bias、Scale 等输出处理参数 |
| IFM DMA engine | 输入张量搬运引擎 | IFM Block command、Region/BASEP、AXI 返回数据、IB 状态 | 外部读请求、Unpack 后的 SB 写请求、Block done |
| OFM DMA engine | 输出张量搬运引擎 | OFM Block command、SB 返回数据、AXI B response | SB 读请求、Pack 数据、AXI 写请求、Block complete |
| WGT/BAS stream readers | 权重和参数流读取引擎 | stream job、Stripe 配置、Region/BASEP | 外部读请求及流式返回数据消费 |
| CMD reader | 命令流读取引擎 | CMD job、命令消费者 ready | CMD 外部读请求和命令数据 |
| M2M engine | 显式内存搬运引擎 | M2M command、外部读返回、写响应 | 外部读写请求及内部 RAM 写请求 |
| AXI read arbiter | 两个 AXI 读接口的请求仲裁器 | 各读 master 的请求和 RB 空闲状态 | 被准入的 AR 请求、RID/slot 分配控制 |
| Read Buffer | 按逻辑通道管理的外部读返回缓冲 | AXI R channel 数据及 ID | 每个读通道有序可消费的数据 |
| AXI write arbiter | 两个 AXI 写接口的请求仲裁和响应路由 | OFM/M2M 的 AW、W 数据及 B response | AXI AW/W 输出和来源对应的 B response |
| AXI 0 / AXI 1 | 两个外部 AXI 接口 | 仲裁后的请求 | R/B 响应及外部读写事务 |
| Shared Buffer | 片上共享 SRAM | IFM/M2M 写请求、OFM 读请求 | 保存输入、中间/输出数据 |

### 2.3 每条有向边说明

| 方向 | 传递内容 | 发起方如何使用 | 接收方如何使用 |
|---|---|---|---|
| TSU → IFM | IFM Block command | TSU 指定本次输入数据块 | IFM 引擎据此遍历输入坐标并生成外部读任务 |
| TSU → OFM | OFM Block command | TSU 指定本次输出数据块 | OFM 引擎据此读取 SB 并生成外部写任务 |
| CC → CMD | CMD 消费/请求关系 | Command Controller 需要下一段命令 | CMD DMA 向外部内存发起读取并向 CC 返回数据 |
| WD → STREAM | Weight stream job | WD 指定待读取的权重流任务 | WGT Stream Reader 根据任务读取外部 bitstream |
| AO → STREAM | Bias/Scale stream job | AO 参数路径请求参数流 | BAS Stream Reader 读取并向 AO 参数路径提供数据 |
| CC → M2M | M2M command | 软件/命令流请求显式搬运 | M2M Engine 执行相应读、写和对齐操作 |
| IFM → RARB | IFM read request | IFM 计算外部地址及 Chunk 长度 | Read Arbiter 检查资源后决定是否接受 |
| STREAM → RARB | WGT/BAS read requests | Stream Reader 按 job 地址推进 | Read Arbiter 将其与其他读请求一起仲裁 |
| CMD → RARB | CMD read request | CMD Reader 请求命令流数据 | Read Arbiter 为其分配 AXI 请求与 RB 空间 |
| M2M → RARB | M2M read request | M2M Engine 请求源数据 | Read Arbiter 进行准入和接口选择 |
| RARB → AXI | AXI AR 请求 | 仲裁器选择请求并分配 ID | AXI 接口向系统内存发起读事务 |
| AXI → RB | AXI R response | 内存系统返回数据和 RID/RLAST | RB 按 ID/slot 保存返回数据 |
| RB → IFM | IFM 通道读数据 | IFM Unpack 消费 IFM 数据 | IFM 引擎组织内部写入数据 |
| RB → STREAM | WGT/BAS 通道读数据 | Downsizer 将总线数据适配为消费宽度 | WD 或 AO 参数路径消费 bitstream/参数 |
| RB → CMD | CMD 通道读数据 | CMD Reader 取回命令字节 | Command Controller 解析命令 |
| RB → M2M | M2M 通道读数据 | M2M 对源数据进行对齐/搬运处理 | M2M 写路径接收待写数据 |
| IFM → SB | IFM SB write request | IFM SB Writer 产生内部地址、数据和有效 | SB 写端口将输入数据存入 IB |
| OFM → SB | OFM SB read request | OFM Reader 请求已处理输出 | SB 返回 OFM 数据 |
| OFM → WARB | OFM AXI write request/data | OFM Burst Generator 和 Pack 路径形成写任务 | Write Arbiter 将地址和数据送往 AXI |
| M2M → WARB | M2M AXI write request/data | M2M 写路径形成外部写任务 | Write Arbiter 仲裁并发出 AXI 写事务 |
| WARB → AXI | AXI AW/W 请求 | 仲裁器维持写地址和写数据来源对应 | AXI 接口向系统内存写入 |
| AXI → WARB | AXI B response | 外部内存系统返回写事务响应 | Write Arbiter 根据 ID 恢复来源及事务 metadata |
| WARB → OFM | OFM write response | 仲裁器识别 OFM 写响应 | OFM B-response handler 更新对应 Block 的 pending 计数 |
| WARB → M2M | M2M write response | 仲裁器识别 M2M 写响应 | M2M Engine 更新自身写事务状态 |

### 2.4 DMA 内部模块分工

| 模块 | 实际职责 | 不能误解为 |
|---|---|---|
| `fm_job_ctrl` | 保存一份 Block 配置，并提供给多个独立消费者 | 三份独立 Block 命令 |
| `fm_block_ctrl` | 遍历 Block、tile、坐标，计算外部地址和 Chunk 元数据 | MAC 的 Kernel/输出坐标遍历器 |
| `fm_real_coord_calc` | 将逻辑 Block 坐标换算为 tile 内实际坐标 | 直接产生 AXI burst |
| `fm_chunk_len_calc` | 决定本次连续搬运区间的字节长度 | AXI Burst Generator |
| `fm_coord_update` | 根据当前 Chunk 和边界更新 X/Y/Z | 卷积计算顺序 |
| `fm_burst_gen` | 将 Chunk 拆成 AXI 请求，处理对齐、最大长度和边界 | Tensor 布局转换器 |
| `ifm_nhwc_unpack_ctrl` | 生成 IFM Unpack 所需格式/坐标配置 | 直接搬运整个 Tensor |
| `ifm_unpack_top` / `ifm_unpack` | 将 Read Buffer 返回数据整理为内部写入数据 | 负责外部地址生成 |
| `ifm_sb_writer` | 生成 SB 内部写地址，执行写入并管理 IB 可用性 | 外部 AXI 写 master |
| `sbw_arb` | 对 SB 写客户端请求进行选择 | SB 所有读写端口的统一仲裁器 |
| `axi_read_arbiter` | 对各逻辑读 master 做准入和轮询，管理 ID/slot 分配 | 只按固定优先级选择 IFM |
| `rb` / `rb_ctrl` / `rb_buffer` | 接收 AXI R 数据、按 ID 保存并按请求顺序提供给消费者 | Shared Buffer |
| `ofm_sb_reader` | 从 SB 读取输出数据 | 直接产生外部 AXI 地址 |
| `ofm_pack` / `ofm_pack_buf` | 将 SB 数据整理为外部输出布局和写掩码 | OFM Block 坐标生成器 |
| `ofm_ext_writer` | 缓冲写数据，并在数据足够时允许对应 Burst 发出 | AXI 写仲裁器 |
| `axi_write_arbiter_top` / `axi_write_arbiter` | 选择 AXI 写接口、维护 AW/W 对应关系并路由 B response | OFM 专属写引擎 |
| `ofm_bresp_handler` | 按 Block 追踪 Burst 写响应，生成有序 Block complete | 仅根据 WLAST 宣告完成 |
| `cmd` / `stream_reader` / `downsizer` | 分别读取命令、Weight、Bias/Scale 流，并适配消费宽度 | IFM 三维 Tensor DMA |
| `m2m` / `m2m_aligner` / `m2m_shifter` | 执行显式搬运、步长和源/目的对齐处理 | 自动参与 MAC 计算的 Tensor 引擎 |

---

## 3. AXI 接口参数与 Region 地址选择

### 3.1 AXI 硬件参数

`[RTL]` 主要参数位于 `ethosu65_pkg.sv:24–116`，AXI 信号赋值位于 `ethosu65_dma.sv:437–445, 496–504`。

| 参数 | RTL 值 | 解释 |
|---|---:|---|
| AXI 接口数 | 2 | 两个读接口和两个写接口 |
| AXI 地址宽度 | 40 bit | AR/AW 地址字段宽度 |
| AXI 数据宽度 | 128 bit | 每个 R/W beat 搬运 16 Byte |
| AXI SIZE | `3'b100` | 每个 beat 为 \(2^4=16\) Byte |
| Burst 类型 | `2'b01` | INCR Burst |
| 最大 Burst 字节数 | 256 Byte | 单次 Burst 最多 16 beats |
| FM Burst 配置 | 64 / 128 / 256 Byte | 由 Region 对应 AXI 配置选择 |
| Read outstanding 上限常量 | 64 | RTL 读仲裁器的硬件计数上限，不是全芯片保证同时存在 64 个读请求 |
| Write outstanding 常量 | AXI0: 16；AXI1: 32 | 写仲裁器使用的上限常量 |
| RID/WID 宽度 | 8 bit | 外部 AXI ID 字段宽度 |

单个 AXI 接口的理论单方向数据带宽为：

\[
16\ \text{Byte/beat}\times f_{\text{AXI}}
\]

例如 `[示例]` AXI 时钟为 100 MHz 时，理论上限为 1600 MB/s/方向。这个数值没有扣除协议空拍、反压、仲裁、内存刷新和 SoC 后端共享等因素，不是实测带宽。

### 3.2 Region、BASEP 与 Memory Type

软件/上游任务配置使用逻辑 Region 索引选择一组内存属性。`basep_i[region]` 提供对应 Region 的外部地址基值；`regioncfg_i[region]` 将逻辑 Region 映射为 DMA 使用的 Memory Type/接口选择信息。

`[RTL]` FM Block Controller 先选出对应 Tensor 的 Region base，再叠加该 Tensor 的 tile base 和坐标偏移。Read Arbiter 使用请求中的 Region 字段选择 AXI interface 和 Memory Type。相关代码见：

- `ethosu65_dma_fm_block_ctrl.sv:269–284, 528–548, 602–609`
- `ethosu65_dma_axi_read_arbiter.sv:116–135, 248–260`
- `ethosu65_dma_stream_reader.sv:334–340`

```mermaid
flowchart LR
  RI["Logical Tensor Region"]
  BP["BASEP entry"]
  RC["REGIONCFG entry"]
  OFF["Tensor base + coordinate offset"]
  ADDR["External AXI address"]
  MT["Resolved Region / Memory Type"]
  SEL["AXI0 or AXI1 selection"]

  RI -->|"selects base index"| BP
  RI -->|"selects memory mapping"| RC
  BP -->|"region base address"| OFF
  OFF -->|"base plus computed offset"| ADDR
  RC -->|"resolved region attributes"| MT
  MT -->|"interface select bit"| SEL
  ADDR -->|"address sent with selected request"| SEL
```

#### 节点说明

- **Logical Tensor Region**：任务中 IFM/OFM/Weight 等数据所引用的逻辑 Region 编号。
- **BASEP entry**：该 Region 对应的外部基地址。
- **REGIONCFG entry**：该 Region 对应的 memory type 和 AXI interface 配置。
- **Tensor base + coordinate offset**：Tensor 在 Region 内的基址偏移与当前 Block 坐标计算出的偏移。
- **External AXI address**：最终提交给 AXI AR/AW 的地址。
- **Resolved Region / Memory Type**：DMA 请求中用于选择 memory type 的配置值。
- **AXI0 or AXI1 selection**：根据请求 Region 的接口选择位，将请求送入对应 AXI 仲裁通路。

#### 边/方向说明

- Region → BASEP：用逻辑 Region 编号选择外部基地址表项。
- Region → REGIONCFG：用同一个逻辑 Region 编号选择内存属性表项。
- BASEP → Offset：将外部基地址作为地址加法的起点。
- Offset → AXI address：把 Tensor base 和坐标偏移相加，得到外部地址。
- REGIONCFG → Memory Type：把逻辑 Region 映射为 DMA 的实际 memory type。
- Memory Type → AXI selection：使用 Region 编码中的接口选择位决定 AXI0/AXI1。
- AXI address → AXI selection：地址与 Region/接口选择一起组成被仲裁的请求；此箭头表示请求字段汇合，不表示地址数值决定接口。

**图示边界**：省略了 Region 配置寄存器写入路径。Region 的编码和合法配置由上层寄存器/软件约定；不能把 Region 编号直接解释成 CPU 虚拟地址空间编号。

### 3.3 CPU 地址与 NPU 地址是否相同

DMA 发出的 40-bit AXI 地址属于 SoC 物理互连可见的地址空间。CPU 是否使用相同数值访问该数据，取决于 CPU 的地址映射、MMU、IOMMU（若存在）和 SoC 总线地址转换设计。

- CPU 虚拟地址不必等于 DMA AXI 地址。
- DMA AXI 地址不等于 Shared Buffer 内部 Bank/Row 地址。
- CPU 与 DMA 访问同一外部物理内存时，仍需遵守 SoC 的 cache coherency 或软件 cache maintenance 规则。
- AXI B response 表示写事务收到总线响应，不自动表示 CPU cache 已经观察到新数据。

`[待验证]` 当前归档没有 SoC interconnect、CPU cache、IOMMU 和外部内存控制器的系统级实现，因而不能仅凭 U65 DMA RTL 给出 CPU/NPU 地址一致性保证。

---

## 4. IFM DMA：从 TSU Block 到外部 Chunk

### 4.1 为什么 IFM 配置要分给多个消费者

`[RTL]` IFM/OFM Block job 由 `fm_job_ctrl` 保存。其多读者 FIFO 让多个消费者分别取得同一份 Block 配置：

1. 外部地址/Chunk 生成路径需要坐标、尺寸、stride 和 Region。
2. Unpack 配置路径需要格式、精度、Block 深度和布局信息。
3. SB Writer 配置路径需要内部写入坐标、IB 选择和写入控制。

这三个消费者的握手是独立的。外部地址生成器已经产生最后一个 Chunk，不代表所有数据都已从 AXI 返回，更不代表 Unpack 和 SB 写入已经完成。

### 4.2 IFM 三消费者控制图

```mermaid
flowchart TB
  T["TSU IFM Block command"]
  Q["FM job multi-reader FIFO"]
  EXT["External Block / Chunk generator"]
  UCFG["IFM Unpack configuration"]
  SWCFG["IFM SB Writer configuration"]
  BURST["AXI Burst Generator"]
  RB["IFM Read Buffer channel"]
  UNPACK["IFM Unpack"]
  WRITER["IFM SB Writer"]
  SB["Shared Buffer IB"]
  DONE["IFM Block done / IB state"]

  T -->|"Block command and coordinates"| Q
  Q -->|"reader 0: external address parameters"| EXT
  Q -->|"reader 1: format and unpack parameters"| UCFG
  Q -->|"reader 2: internal write parameters"| SWCFG
  EXT -->|"Chunk address / byte length"| BURST
  BURST -->|"AXI read requests"| RB
  RB -->|"ordered IFM payload bytes"| UNPACK
  UCFG -->|"format / precision / coordinates"| UNPACK
  UNPACK -->|"reordered internal data words"| WRITER
  SWCFG -->|"SB address / IB configuration"| WRITER
  WRITER -->|"SB write address / data / enable"| SB
  WRITER -->|"last internal write / IB valid feedback"| DONE
```

#### 节点说明

- **TSU IFM Block command**：TSU 发出的 IFM Block 任务，包含本次搬运的 Block 位置和尺寸信息。
- **FM job multi-reader FIFO**：保存 Block 配置，并允许三个消费者各自读取。
- **External Block / Chunk generator**：遍历外部 Tensor 坐标，计算连续 Chunk 的地址和长度。
- **IFM Unpack configuration**：将 Block 配置转换成 Unpack 所需的格式/精度/坐标上下文。
- **IFM SB Writer configuration**：提供内部 IB 写入所需的配置。
- **AXI Burst Generator**：把 Chunk 转换为一个或多个 AXI AR 请求。
- **IFM Read Buffer channel**：暂存 IFM AXI R 数据并按请求顺序提供给 Unpack。
- **IFM Unpack**：根据外部布局整理字节/通道数据。
- **IFM SB Writer**：把整理后的数据写到 Shared Buffer 内部地址。
- **Shared Buffer IB**：保存 MAC 后续读取的输入数据。
- **IFM Block done / IB state**：表示 IFM Block 写入进度及 IB 可用状态。

#### 边/方向说明

- TSU → FIFO：提交 IFM Block 命令及本次任务参数。
- FIFO → External generator：提供外部地址遍历所需的配置。
- FIFO → Unpack config：提供格式、精度和 Unpack 坐标参数。
- FIFO → SB Writer config：提供 IB 选择及内部写入参数。
- External generator → Burst Generator：传递一个连续 Chunk 的外部地址和字节长度。
- Burst Generator → RB：通过 AXI AR 请求读取 Chunk 数据，返回数据进入对应 IFM Read Buffer 通道。
- RB → Unpack：按请求顺序提供已返回的 IFM payload。
- Unpack config → Unpack：告诉 Unpack 如何解释和重排 payload。
- Unpack → SB Writer：传递已按内部写入格式组织的数据。
- SB Writer config → SB Writer：提供内部地址/IB 选择和写入控制。
- SB Writer → SB：提交内部地址、数据和写使能。
- SB Writer → Done/IB state：在内部写入达到相应结束条件后更新 Block/IB 状态；不是在最后一个 AR 被接受时提前宣告完成。

**图示边界**：Read Buffer、Unpack 和 SB Writer 之间存在内部 FIFO/valid-ready 握手；图中省略这些流水级。图中的 `Done/IB state` 汇总了状态反馈，不表示一个单独的物理数据总线。

### 4.3 外部地址计算

对 NHWC 布局，地址按 x、y、channel 的 byte stride 计算：

\[
A=R+T+xS_x+yS_y+ze
\]

其中：

- \(R\)：Region base，即 `basep_i[region]`；
- \(T\)：当前 Tensor tile base（例如 base0/base1/base2/base3 之一）；
- \(x,y,z\)：当前 tile 内实际坐标；
- \(S_x,S_y\)：外部 Tensor 的 X/Y byte stride；
- \(e\)：每个元素的字节数。INT8 为 1，INT16 为 2。

`[RTL]` NHWC 地址路径在 `fm_block_ctrl.sv:528–531`，其中 `precision_i` 实际作为字节数的 log2 指数参与移位。

对 NHCWB16（RTL 中对应 BRICK 格式），地址计算使用 16-channel brick 编号：

\[
A=R+T+xS_x+yS_y+\left\lfloor\frac{z}{16}\right\rfloor S_z
\]

这里的公式表示 brick 起始地址路径；brick 内部 16 个 channel 的字节排列由 Unpack/Pack 处理，不能把它误读成每个 channel 都各自发一个外部地址。对应代码见 `fm_block_ctrl.sv:532–535`。

### 4.4 Tile base 的选择

`[RTL]` FM Block Controller 根据当前 `nxt_tile` 选择 base0、base1、base2 或 base3（`fm_block_ctrl.sv:322–329`）。所以 `T` 不是所有情况下都等于 base0。

`fm_real_coord_calc` 还会根据 tile 行列关系调整 Block 局部坐标。对 BRICK/tiled 情况，可能需要多个 tile base；不能仅凭一个线性 base 推导所有 tile 的地址。

### 4.5 Chunk 与 AXI Burst 是两层不同概念

**Chunk** 是 Tensor 地址遍历器识别出的一个连续 byte 区间。**AXI Burst** 是总线层为传输该 Chunk 而生成的一个或多个事务。

例如一个 Chunk 长 300 Byte，若最大 Burst 配置为 256 Byte，Burst Generator 会将其拆成至少两个 Burst。反过来，一个 Chunk 也可能因起始地址非对齐或跨最大 Burst 边界而拆分。

不要把“一个 Chunk”写成“一个 AXI 请求”。

### 4.6 Chunk 长度：NHWC 与 BRICK 的实际分支

`[RTL]` `fm_chunk_len_calc.sv:70–119` 的计算取决于布局、IFM/OFM 路径、tile row、first tile column、Stride 和 Block depth。不能只用一个固定公式描述所有模式。

| 条件 | Chunk 长度逻辑 | 解释 |
|---|---|---|
| IFM + NHWC，`Sx == (block_depth × e)` | `Sx × block_width` | 相邻像素的有效 channel 数据在外部地址上连续，可以把多个 X 位置合并 |
| IFM + NHWC，`Sx != (block_depth × e)` | `block_depth × e` | 当前像素的有效 channel 区域连续，但相邻像素之间存在额外间隔 |
| IFM + BRICK，满足无 tile row 或首 tile column 条件，普通路径 | `(tile_x0 + 1) × 16 × e` | 当前 tile 行内，按 16-channel brick 连续搬运 |
| IFM + BRICK，跨 tile row 的后续路径 | `(block_width - tile_x0) × 16 × e` | 不能越过 tile 边界把不同 tile 的地址当作连续区域 |
| IFM + BRICK，满足 `i_opt_case` 优化条件 | `block_width × round_up(block_depth,16) × e` | X 与 channel brick 的地址关系满足连续性条件时，可合并更大的区间 |

其中 `i_opt_case` 的 IFM BRICK 条件包括：不是 tiled row，并且 `stride_z / (16×e)` 与 Block width 相匹配。源码判断见 `fm_chunk_len_calc.sv:70–82`。

**注意**：上表是对 IFM 主要分支的解释。OFM 的 Chunk 长度还要考虑并行模式、输出通道分组和 OFM 的 Block depth，不能直接套用 IFM 公式。

### 4.7 IFM 坐标更新顺序

`[RTL]` `fm_coord_update.sv:138–159` 中：

- NHWC IFM：先推进 X；X 到边界后推进 Y。
- BRICK IFM：先推进 X；X 到边界后推进 Z（下一个 16-channel group）；Z 到边界后推进 Y。

这只是 DMA 的外部数据搬运遍历顺序，不是 MAC 的 Kernel/Channel 计算顺序。OFM 的更新顺序由另一分支控制：先 X，再 Y，最后 Z（`fm_coord_update.sv:162–173`）。

---

## 5. AXI Burst Generator：从 Chunk 生成 AR/AW

### 5.1 Burst 生成规则

`[RTL]` `fm_burst_gen.sv:107–152, 166–175, 203–280` 显示：

1. 每个 Region 配置最大 Burst 字节数，支持 64、128 或 256 Byte。
2. AXI 数据宽度是 16 Byte，所以 Burst beat 数分别是 4、8 或 16。
3. 首个 AXI 地址向下对齐到 16 Byte 边界。
4. 首 Burst 可用长度受当前起始地址到所选最大 Burst 自然边界的剩余空间限制。
5. 后续 Burst 从上一个 Burst 的末尾继续。
6. `ARLEN/AWLEN` 的含义是 beats 减 1。
7. IFM 读路径可以在地址准备好后发起请求；OFM 写路径要先确认对应写数据已经准备足够，再允许发出 AW 请求。

这里的自然边界是配置的 64/128/256 Byte Burst 边界。该 FM Burst Generator 的拆分策略不会让一个 Burst 跨越它自己的最大 Burst 边界。

### 5.2 非对齐地址推演

`[示例]` 假设：

- Chunk 起始地址：`0x10F8`
- Chunk 有效长度：40 Byte
- 最大 Burst：256 Byte
- AXI beat：16 Byte

第一个 Burst 的 AXI 地址向下对齐到 `0x10F0`。从 `0x10F8` 到 256-Byte 边界 `0x1100` 只剩 8 Byte，因此第一个 Burst 只能覆盖一个 16-Byte beat，其中前 8 Byte 不属于本 Chunk。剩余 32 Byte 从 `0x1100` 开始。

| Burst | AXI 地址 | LEN | 总线传输字节 | 属于 Chunk 的有效字节 |
|---|---:|---:|---:|---:|
| 0 | `0x10F0` | 0 | 16 | 8 |
| 1 | `0x1100` | 1 | 32 | 32 |
| 合计 | — | — | 48 | 40 |

- 第一个 Burst：`ARLEN=0`，即 1 beat。
- 第二个 Burst：`ARLEN=1`，即 2 beats。
- 总线实际读回 48 Byte，其中 8 Byte 是 Chunk 起点之前的对齐数据。
- IFM Unpack 必须根据 Chunk 的原始地址/有效长度丢弃不属于本 Chunk 的字节。
- OFM Pack 则需要用写数据的 byte strobe 禁止无效字节覆盖外部内存。

总线有效率：

\[
\frac{40}{48}=83.3\%
\]

该例只解释 FM Burst Generator 的对齐/拆分机制，不代表任意非对齐 BRICK 配置都合法。

### 5.3 Burst Generator 状态关系

```mermaid
stateDiagram-v2
  [*] --> BURST_IDLE
  BURST_IDLE --> BURST_SEND_REQ: IFM chunk accepted
  BURST_IDLE --> BURST_WAIT_DATA: OFM chunk accepted
  BURST_WAIT_DATA --> BURST_SEND_REQ: OFM data_to_send_ready
  BURST_SEND_REQ --> BURST_WAIT_DATA: OFM has more chunk bytes
  BURST_SEND_REQ --> BURST_SEND_REQ: IFM has more chunk bytes
  BURST_SEND_REQ --> BURST_IDLE: final burst accepted
```

#### 状态节点说明

- **`[*]` 初始伪状态**：表示 Burst Generator 状态机复位后的入口，不是一个实际 RTL 寄存器状态。
- **BURST_IDLE**：等待新的 Chunk。收到 Chunk 后计算首 Burst 地址、长度和边界。
- **BURST_WAIT_DATA**：OFM 写路径等待 `data_to_send_ready_i`，确认 Pack/Ext Writer 已经准备好该 Burst 所需的数据。
- **BURST_SEND_REQ**：向对应 AXI 写/读仲裁路径提供当前 Burst 请求；请求被接受后推进地址和剩余长度。

#### 状态转移/方向说明

- `BURST_IDLE → BURST_SEND_REQ`：IFM Chunk 已准备好，IFM 读路径不需要等待 OFM 写数据 FIFO。
- `BURST_IDLE → BURST_WAIT_DATA`：OFM Chunk 已准备好，但先不发 AW，转而等待写数据准备。
- `BURST_WAIT_DATA → BURST_SEND_REQ`：Ext Writer 确认数据足够，允许当前 OFM Burst 发起写请求。
- `BURST_SEND_REQ → BURST_WAIT_DATA`：OFM 当前 Burst 被接受，但 Chunk 仍有剩余字节，下一 Burst 需要再次确认写数据准备。
- `BURST_SEND_REQ → BURST_SEND_REQ`：IFM 当前 Burst 被接受且 Chunk 仍有剩余字节，继续准备下一读 Burst。
- `BURST_SEND_REQ → BURST_IDLE`：当前 Chunk 的最后一个 Burst 已被接受，Burst Generator 回到空闲等待下一个 Chunk。

**图示边界**：图只抽取 `fm_burst_gen.sv` 的主要状态关系，省略 `BURST_X` 默认非法状态、valid 保持、ready 反压和寄存器更新细节。它不是周期级时序图。

---

## 6. Conv2D 实例：IFM DMA 实际搬运哪些地址

本节沿用原始分析中的参数，目的是把 Tensor 布局、Chunk、Burst 和 RB slot 关系串起来。

### 6.1 示例配置

`[示例]`

| 参数 | 值 |
|---|---|
| IFM Tensor | `16 × 16 × 64`，INT8 |
| Kernel | `3 × 3` |
| Conv stride | 1 |
| Padding | SAME |
| IFM Block | `4 × 4` 输出对应的输入区域 |
| IFM Block depth | 32 channels |
| 输出 Block 起点 | `(4,4)` |
| 对应实际 IFM 起点 | `(3,3)` |
| Region base + Tensor base | `0x10000` |
| 当前输入通道 | `0–31` |
| Tile | 假设单 tile，无 tile 分割 |
| 最大 Burst | 256 Byte |

输出 Block 为 4×4，Kernel 为 3×3，stride=1，所以输入窗口为：

\[
(4-1)\times1+3=6
\]

因此当前 IFM Block 的逻辑空间区域为 6×6，深度为 32：

\[
6\times6\times32=1152\text{ Byte}
\]

这里的 1152 Byte 是当前输入 Block 的有效 Tensor payload，不包括总线对齐额外读取的无效字节。

### 6.2 NHWC 地址

NHWC 的地址公式：

\[
A=0x10000+x\times64+y\times1024+z
\]

其中 INT8 的元素字节数为 1。当前 Block 的 X、Y 范围分别是 3–8，当前 channel 范围是 0–31。

每个像素需要读取 32 Byte，但相邻像素起点间隔 64 Byte，因此相邻像素的有效数据之间有 32 Byte 空隙，不能合并成一个连续 Chunk。每个像素形成一个 32-Byte Chunk。

| IFM y | x=3 | x=4 | x=5 | x=6 | x=7 | x=8 |
|---|---|---|---|---|---|---|
| 3 | `0x10CC0` | `0x10D00` | `0x10D40` | `0x10D80` | `0x10DC0` | `0x10E00` |
| 4 | `0x110C0` | `0x11100` | `0x11140` | `0x11180` | `0x111C0` | `0x11200` |
| 5 | `0x114C0` | `0x11500` | `0x11540` | `0x11580` | `0x115C0` | `0x11600` |
| 6 | `0x118C0` | `0x11900` | `0x11940` | `0x11980` | `0x119C0` | `0x11A00` |
| 7 | `0x11CC0` | `0x11D00` | `0x11D40` | `0x11D80` | `0x11DC0` | `0x11E00` |
| 8 | `0x120C0` | `0x12100` | `0x12140` | `0x12180` | `0x121C0` | `0x12200` |

共 36 个 Chunk，每个 Chunk 32 Byte。每个 Chunk 由两个 16-Byte beat 组成，因此本例总共：

- 有效数据：36 × 32 = 1152 Byte；
- AXI read 请求数：36；
- AXI beats：36 × 2 = 72；
- 每个请求需要一个 64-Byte RB slot。

### 6.3 NHCWB16 / BRICK 地址

本例假设外部数据采用连续 `[H][C/16][W][16]` 的 BRICK 布局：

- `Sx = 16 Byte`
- `Sc = 256 Byte`
- `Sy = 1024 Byte`

每个 y 行、每个 16-channel brick，X 方向 6 个像素连续排列：

\[
6\times16=96\text{ Byte}
\]

当前 channel 0–31 分为两个 brick：brick 0 对应 channel 0–15，brick 1 对应 channel 16–31。由于 `Sc` 不等于当前 Block 宽度 × 16 Byte，两个 brick 不合并为一个 Chunk。

| y | brick 0（channels 0–15） | brick 1（channels 16–31） |
|---|---|---|
| 3 | `0x10C30` | `0x10D30` |
| 4 | `0x11030` | `0x11130` |
| 5 | `0x11430` | `0x11530` |
| 6 | `0x11830` | `0x11930` |
| 7 | `0x11C30` | `0x11D30` |
| 8 | `0x12030` | `0x12130` |

共 12 个 Chunk，每个 Chunk 96 Byte，即 6 个 AXI beats。每个 Chunk 占用 2 个 RB slot。

### 6.4 两种布局的搬运比较

| 指标 | NHWC | NHCWB16 / BRICK |
|---|---:|---:|
| 有效 IFM payload | 1152 Byte | 1152 Byte |
| AXI beats | 72 | 72 |
| AXI AR 请求数 | 36 | 12 |
| 每请求 beats | 2 | 6 |
| 每请求 RB slot | 1 | 2 |
| 当前 Block 总 RB slot 分配量 | 36 slots | 24 slots |

本例中 BRICK 并没有减少 payload 或 AXI beats，但将 AR 请求数从 36 降到 12，减少了请求控制开销；同时每个请求更大，单个请求占用的 RB slot 也更多。

不能由此得出 BRICK 永远更快。若 NHWC 的 channel stride 与 Block depth 匹配，RTL 可以把多个 X 位置合并成一个更长 Chunk；这时 NHWC 也可能减少请求数。布局优劣必须结合 Tensor shape、Block depth、Stride、tile 和 AXI/RB 资源一起判断。

### 6.5 Channel 32–63 的第二轮

若当前任务还需要读取 channel 32–63：

- NHWC：对应像素地址在本轮基础上增加 32 Byte。
- BRICK：对应 brick 地址在本轮基础上增加 512 Byte（两个 16-channel brick 的间隔按 `Sc=256` 计算）。

是否可以跨输出 Block 复用前一轮 IFM 数据，取决于 TSU/Block 调度及 IB 生命周期；本例不假设存在跨 Block 复用。

### 6.6 SAME Padding 的边界 Block

若输出 Block 起点是 `(0,0)`，4×4 输出在 3×3、stride=1 的卷积下，对应逻辑 6×6 输入区域，但左侧和上侧各有一行/列虚拟 Padding。真实外部 IFM 只需读取有效输入区域 5×5：

\[
5\times5\times32=800\text{ Byte}
\]

DMA 不应访问不存在的虚拟 Padding 像素。TSU traversal 负责根据输出坐标、Kernel offset 和 Padding 计算有效 IFM 起点与尺寸；MAC 侧如何提供 Padding 对应的计算值，是 MAC/数据路径专题的问题，不应把虚拟 Padding 当作真实外部 RAM 数据搬运。

---

## 7. AXI Read Arbiter：多个读通道如何共享 AXI

### 7.1 Read Arbiter 的准入条件

`[RTL]` `axi_read_arbiter.sv:112–157` 为两个 AXI 接口分别进行请求选择。一个读请求只有同时满足下列条件，才会进入对应 AXI 的仲裁候选集合：

1. 逻辑读通道请求有效；
2. 该通道的 Read Buffer 有足够空闲 slot；
3. 当前 Memory Type 的 outstanding 数没有达到配置限制；
4. 对应 AXI 接口的 `ARREADY` 有效；
5. 若该通道要切换 Memory Type，则该通道旧 Memory Type 的 outstanding 必须已经排空；
6. 对应 AXI 没有被 disable。

### 7.2 两级仲裁与准入图

```mermaid
flowchart TD
  REQ["Per-channel read requests"]
  CHECK["Per-channel admission checks"]
  RR0["AXI0 round-robin arbiter"]
  RR1["AXI1 round-robin arbiter"]
  IFSEL["Select one AXI arbitration result"]
  ALLOC["Allocate channel RID and RB slots"]
  AR["Issue AXI AR"]
  WAIT["Request waits"]

  REQ -->|"valid / address / length / region"| CHECK
  CHECK -->|"eligible for AXI0"| RR0
  CHECK -->|"eligible for AXI1"| RR1
  RR0 -->|"AXI0 candidate"| IFSEL
  RR1 -->|"AXI1 candidate"| IFSEL
  IFSEL -->|"one accepted request"| ALLOC
  ALLOC -->|"ID and slot allocation complete"| AR
  CHECK -->|"any admission condition fails"| WAIT
```

#### 节点说明

- **Per-channel read requests**：CMD、IFM、WGT、BAS、M2M 等逻辑读通道的请求。
- **Per-channel admission checks**：检查请求有效、RB slot、outstanding、memory type 切换、AXI ready 和 disable 状态。
- **AXI0 round-robin arbiter**：从符合 AXI0 准入条件的通道中轮询选择。
- **AXI1 round-robin arbiter**：从符合 AXI1 准入条件的通道中轮询选择。
- **Select one AXI arbitration result**：在两个 AXI 的候选结果中选择当前可接受的一路；RTL 使用 `s_served_ifs` 在两个接口间推进选择。
- **Allocate channel RID and RB slots**：为被接受的读请求分配通道内 ID 和相应 slot。
- **Issue AXI AR**：输出 AXI ARVALID/AR 请求。
- **Request waits**：由于资源或接口条件不满足，请求继续等待。

#### 边/方向说明

- Requests → Admission checks：提供请求有效、地址、长度和 Region。
- Admission checks → AXI0 RR：只有 Region 选择 AXI0 且所有准入条件满足的请求才进入 AXI0 候选。
- Admission checks → AXI1 RR：只有 Region 选择 AXI1 且所有准入条件满足的请求才进入 AXI1 候选。
- AXI0 RR → IF selection：输出 AXI0 的轮询候选。
- AXI1 RR → IF selection：输出 AXI1 的轮询候选。
- IF selection → Allocation：当前选中的候选被接受后，进入 ID/slot 分配。
- Allocation → AR：提供已分配 ID 的 AXI AR 请求。
- Admission checks → Wait：任何准入条件失败时，不接受请求，逻辑通道保持请求并等待资源。

**图示边界**：图中把每个 AXI 的 round-robin 选择和两个接口间的选择抽象成两个层次。RTL 中的具体选择逻辑见 `axi_read_arbiter.sv:143–195`。没有画出计数器更新和 RLAST 释放 outstanding 的反馈细节。

### 7.3 Memory Type 切换为什么要排空

`[RTL]` 每个逻辑读通道会记录当前使用的 Memory Type。若该通道的新请求 Memory Type 与上次不同，`i_no_outst_ch` 要求该通道的旧 outstanding 数为 0（`axi_read_arbiter.sv:118–130`）。

这意味着同一逻辑通道不能在旧 Memory Type 的读事务仍未结束时，任意切换到另一 Memory Type 发起新请求。

`[推断]` 这种约束有助于简化通道级 outstanding 计数和响应属性追踪；代价是 Memory Type 切换可能引入排空等待。

### 7.4 64 outstanding 的正确解释

`MAX_OUTSTANDING_READ=64` 是 RTL 的计数器上限常量。真正准入还要同时检查 `axi_cfg_i[region].max_outst_rd`，以及 RB slot 是否足够。

所以不能将“64”理解成每个通道固定能有 64 个请求，也不能理解成整个 NPU 一定可以同时发出 64 个 Burst。实际可并发请求数受每个通道的 ID 数量、Burst 长度、RB 空闲 slot、Memory Type 限制和 AXI ready 共同限制。

---

## 8. Read Buffer：如何保存乱序返回的数据

### 8.1 RB 的容量单位

`[RTL]` `dma_pkg.sv:369–371` 定义：

- 一个 RB slot 为 64 Byte；
- AXI beat 为 16 Byte；
- 一个 slot 可容纳 4 个 AXI beat。

各逻辑读通道的 ID/slot 数量来自 `ethosu65_pkg.sv:124–140`。

| 通道 | 单核 slot 数 | 双核 slot 数 | 单核逻辑容量 |
|---|---:|---:|---:|
| CMD | 4 | 4 | 256 Byte |
| IFM | 28 | 52 | 1792 Byte |
| WGT0 | 28 | 28 | 1792 Byte |
| BAS0 | 4 | 4 | 256 Byte |
| M2M | 52 | 52 | 3328 Byte |
| WGT1 | 0 | 28 | 0 Byte |
| BAS1 | 0 | 4 | 0 Byte |
| **合计** | **116** | **172** | **7424 Byte** |

双核逻辑容量：

\[
172\times64=11008\text{ Byte}
\]

这里统计的是 RB 的逻辑 slot 容量，不含 ECC、RAM 实现填充和控制寄存器；RB 与 Shared Buffer 是两套不同的存储资源。

### 8.2 一个 Burst 需要几个 slot

设 AXI Burst 有 \(N\) 个 16-Byte beat，则它需要的 RB slot 数为：

\[
slots=\left\lceil\frac{N}{4}\right\rceil
\]

RTL 使用 `len`（beats−1）计算 slot 数，等价于：

\[
slots=\left\lfloor\frac{len}{4}\right\rfloor+1
\]

| Burst 数据量 | Beats | RB slots |
|---:|---:|---:|
| 16 Byte | 1 | 1 |
| 32 Byte | 2 | 1 |
| 64 Byte | 4 | 1 |
| 96 Byte | 6 | 2 |
| 128 Byte | 8 | 2 |
| 256 Byte | 16 | 4 |

因此，单核 IFM 的 28 个 slot 在完全没有释放的情况下，最多可容纳：

- 7 个 256-Byte Burst；
- 14 个 96-Byte Burst；
- 28 个 32-Byte Burst。

这些是 slot 容量算术上限，不代表系统始终能达到该并发数；还受 outstanding、ID 和 AXI 返回条件限制。

### 8.3 RB 的数据与状态路径

```mermaid
flowchart LR
  AXI["AXI R channel"]
  ID["RID to logical channel / local ID"]
  RAM["RB data RAM"]
  STATUS["Per-ID data count / filled status"]
  READPTR["Per-channel ordered read pointer"]
  CONSUMER["Channel consumer"]
  FREE["Release slots / free slot count"]

  AXI -->|"RDATA / RID / RLAST"| ID
  ID -->|"channel and local ID"| RAM
  AXI -->|"beat arrival / RLAST event"| STATUS
  RAM -->|"stored beat data"| CONSUMER
  STATUS -->|"filled state for local ID"| READPTR
  READPTR -->|"only current ordered ID may be read"| CONSUMER
  CONSUMER -->|"last word consumed"| FREE
  FREE -->|"free slot count"| STATUS
```

#### 节点说明

- **AXI R channel**：外部内存返回的读数据通道，携带 RDATA、RID、RVALID、RLAST 等信息。
- **RID to logical channel / local ID**：根据 AXI RID 解码出逻辑读通道和该通道内部的 ID。
- **RB data RAM**：保存每个逻辑通道各 ID 对应的 16-Byte word。
- **Per-ID data count / filled status**：跟踪一个请求已经接收多少数据，以及最后一个 beat 是否已经返回。
- **Per-channel ordered read pointer**：记录该逻辑通道当前允许消费的请求 ID。
- **Channel consumer**：IFM Unpack、CMD Reader、WGT/BAS Downsizer 或 M2M 等下游消费者。
- **Release slots / free slot count**：在请求数据被消费完后释放该请求占用的 slot。

#### 边/方向说明

- AXI R → RID decode：传递读数据、ID 和最后 beat 标志。
- RID decode → RAM：根据 RID 解码结果确定数据应该写入哪个通道、哪个 ID 的缓冲区域。
- AXI R → status：根据 beat 到达和 RLAST 更新对应 ID 的数据计数/filled 状态。
- RAM → Consumer：在读指针指向的请求可消费时，提供对应数据 word。
- Status → Read pointer：filled 状态告诉顺序读控制器当前队首请求是否已经完整返回。
- Read pointer → Consumer：指定消费者当前能读取的 ID/word；RB 不把后到但未轮到的请求越过队首直接交付。
- Consumer → Free slots：最后一个 word 消费并完成握手后，释放对应请求占用的 slot。
- Free slots → Status：更新空闲 slot 计数，供后续读请求准入判断使用。

**图示边界**：图中把 RID decode、RB RAM、状态控制和顺序读控制分开表示；实际在 `rb.sv`、`rb_ctrl.sv`、`rb_rctrl_top.sv` 和 `rb_ram_ctl.sv` 中分层实现。图不表示 RAM 的精确读延迟。

### 8.4 AXI 返回交错，但消费者按请求顺序读取

`[RTL]` `rb_ctrl.sv:137–182` 中，每个 ID 分别记录数据计数和 `filled`。收到该 ID 的最后一个 beat 后，将其标记为 filled。消费侧的 `rreq_valid_o` 只检查当前读指针 ID 的 filled 状态；当前请求所有 word 被消费后，才释放该 ID 对应 slot 并推进读指针。

`[示例]` 假设同一通道先发出 A、再发出 B：

| 事件 | 请求 A | 请求 B | 消费侧 |
|---|---|---|---|
| T0 | 分配 ID/slot | — | 等待 A |
| T1 | 尚未返回完 | 分配 ID/slot | 等待 A |
| T2 | 尚未返回完 | 已经返回完整 | 仍等待 A |
| T3 | 已返回完整 | 保持 filled | 开始读取 A |
| T4 | A 被消费完并释放 | 保持 filled | 开始读取 B |

这是**事件顺序示例**，不是周期级仿真。

这种设计允许 AXI 不同 ID 的返回交错，同时让下游消费者看到按请求顺序排列的数据。代价是可能出现 head-of-line blocking：如果队首 A 很晚才完成，即使 B 已经完整返回，消费者也不能越过 A 先消费 B。

### 8.5 RB 反压如何传回 AXI 请求端

```mermaid
flowchart RL
  MAC["MAC consumes and releases IB"]
  SBW["IFM SB Writer can accept data"]
  UNPACK["Unpack can accept data"]
  RBREAD["RB consumer can drain data"]
  SLOT["RB free slot count"]
  ARB["Read Arbiter can admit another AR"]

  MAC -->|"IB release / reuse feedback"| SBW
  SBW -->|"writer ready"| UNPACK
  UNPACK -->|"unpack output ready"| RBREAD
  RBREAD -->|"consumed data releases slots"| SLOT
  SLOT -->|"enough free slots for next Burst"| ARB
```

#### 节点说明

- **MAC consumes and releases IB**：MAC 消费完对应 IFM Buffer 后，通过 IB 状态握手允许该 Buffer 被重新写入。
- **IFM SB Writer can accept data**：SB Writer 判断目标 IB/内部写入路径是否可接受数据。
- **Unpack can accept data**：Unpack 输出侧和内部缓冲能够继续接收数据。
- **RB consumer can drain data**：Read Buffer 的数据能够被下游持续取走。
- **RB free slot count**：当前读通道剩余可分配的 64-Byte slot 数。
- **Read Arbiter can admit another AR**：读仲裁器判断新 Burst 所需 slot 是否足够，从而允许新的 AR 请求。

#### 边/方向说明

- MAC → SB Writer：MAC 释放 IB 的状态反馈使 SB Writer 可以重用相应输入缓冲。
- SB Writer → Unpack：SB Writer ready 状态决定 Unpack 是否可以继续输出。
- Unpack → RB consumer：Unpack 能否接收下一段数据决定 RB 消费侧是否能排空。
- RB consumer → Free slot count：消费完成后释放 ID/slot。
- Free slot count → Read Arbiter：空闲 slot 数量决定新的 Burst 是否能够准入。

**图示边界**：此图只画出反压的逻辑依赖链。实际信号跨越 IFM、Unpack、RB 和 Read Arbiter 的 FIFO/valid-ready 结构；不能把它解释为一个组合信号从 MAC 直接连到 ARVALID。

---

## 9. IFM Unpack 与 Shared Buffer 写入

### 9.1 128-bit AXI beat 如何进入 64-bit SB word

外部 AXI 的数据宽度为 128 bit，即每个 beat 携带 16 Byte。Shared Buffer 的物理 Bank word 宽度为 64 bit，即每个 word 携带 8 Byte。

所以一个 AXI beat 在字节数量上相当于两个 64-bit SB word，但不能简单认为 Unpack 只做“128 bit 拆成两个 64 bit”。原因是：

- NHWC 与 BRICK 的外部 channel 排列不同；
- IFM Block 可能只取部分 channel；
- Chunk 起始地址可能不是 16 Byte 对齐；
- Chunk 的最后一个 beat 可能包含不属于当前 Chunk 的无效字节；
- SB Writer 还需要根据内部坐标和 IB 选择生成内部 Bank/Row 地址。

### 9.2 IFM Unpack 数据路径

```mermaid
flowchart LR
  RB["IFM Read Buffer"]
  CTRL["NHWC / BRICK Unpack control"]
  BYTE["Byte selection and alignment"]
  WORD["Internal 64-bit word assembly"]
  DIST["Core / IB / coordinate distribution"]
  WR["IFM SB Writer"]
  SB["Shared Buffer IB"]

  RB -->|"ordered 128-bit read data"| BYTE
  CTRL -->|"format / precision / byte offset / valid length"| BYTE
  BYTE -->|"selected valid bytes"| WORD
  WORD -->|"assembled internal words"| DIST
  DIST -->|"target core / IB / coordinates"| WR
  WR -->|"SB internal address / 64-bit data / write enable"| SB
```

#### 节点说明

- **IFM Read Buffer**：提供已返回的 128-bit AXI read data。
- **NHWC / BRICK Unpack control**：提供外部格式、precision、Chunk 起始偏移和有效长度等配置。
- **Byte selection and alignment**：选择属于当前 Chunk 的有效 byte，并处理总线 beat 对齐。
- **Internal 64-bit word assembly**：将有效字节组织成 SB 写入需要的内部 word。
- **Core / IB / coordinate distribution**：根据 Core、IB 和内部坐标将数据分发到正确写入路径。
- **IFM SB Writer**：产生内部地址和写控制，并更新 IB 生命周期状态。
- **Shared Buffer IB**：保存后续由 MAC AI 读取的 IFM 数据。

#### 边/方向说明

- RB → Byte selection：传递外部 AXI 返回的 128-bit 数据。
- Unpack control → Byte selection：传递布局、精度、对齐偏移和有效长度，告诉 Byte selection 哪些字节属于当前 Chunk。
- Byte selection → Word assembly：传递被选出的有效字节。
- Word assembly → Distribution：输出按内部 word 组织的数据。
- Distribution → SB Writer：传递目标 Core、IB 和坐标等写入上下文。
- SB Writer → SB：提交内部 Bank/Row 地址、64-bit 写数据和写使能。

**图示边界**：图中把 byte selection、word assembly 和多核分发抽象为三个阶段；真实逻辑由 `ifm_unpack_top.sv`、`ifm_unpack.sv`、`ifm_nhwc_unpack_ctrl.sv` 和 `ifm_sb_writer.sv` 共同实现。

### 9.3 IB0 / IB1 的有效性管理

`[RTL]` `ifm_sb_writer.sv` 处理 IB0/IB1 的 AI/AO valid/ready 状态，并依据 `ib_sel` 判断当前目标缓冲是否可以写入。内部写入完成条件与最后一个外部 AR 请求发出条件不同。

因此：

- AXI AR 被接受，只说明外部读请求已发出；
- AXI RLAST 到达，只说明某个 Burst 的外部数据已返回；
- Unpack 完成，只说明数据已经整理到内部写入格式；
- 最后一个 SB word 写入完成，才可能满足 IFM Block 的内部写入完成条件；
- IB valid/ready 还要与 MAC 对该 IB 的消费/释放状态配合。

`sbw_arb` 对多个 SB 写客户端请求进行选择，这与 Shared Buffer Bank 内部读写端口限制不是同一个仲裁层次。

---

## 10. OFM DMA：从 Shared Buffer 写回外部内存

### 10.1 OFM 的数据路径和控制路径

OFM 路径与 IFM 方向相反，但不是简单把 IFM 模块倒过来使用：

1. TSU 提供 OFM Block command。
2. OFM Block Controller 计算输出坐标、外部 Chunk 地址和长度。
3. OFM SB Reader 从 Shared Buffer 读取 AO 已经处理好的输出。
4. OFM Pack 根据 NHWC/BRICK 等布局组织外部写数据和 byte strobe。
5. OFM Ext Writer 将写数据缓存到 FIFO。
6. Burst Generator 在确认 FIFO 中数据足够后，允许对应 AW 请求发出。
7. Write Arbiter 将 AW/W 送到 AXI。
8. B response 返回后，由 OFM B-response Handler 更新 Block 的 pending 状态。
9. 所有 Burst 的 B response 满足完成条件后，才产生有序 Block complete。

### 10.2 OFM 数据路径图

```mermaid
flowchart LR
  SB["Shared Buffer output region"]
  READER["OFM SB Reader"]
  PACK["OFM Pack"]
  FIFO["OFM Ext Writer 16-entry FIFO"]
  WDATA["AXI W data / WSTRB"]
  MEM["External memory"]

  SB -->|"SB read response data"| READER
  READER -->|"output words and coordinate metadata"| PACK
  PACK -->|"packed bytes and byte strobes"| FIFO
  FIFO -->|"W payload / WSTRB"| WDATA
  WDATA -->|"AXI write data beats"| MEM
```

#### 节点说明

- **Shared Buffer output region**：保存 AO 后处理输出的片上区域。
- **OFM SB Reader**：按输出 Block 配置从 SB 读取数据。
- **OFM Pack**：把内部 word 和输出坐标组织成外部 Tensor 布局。
- **OFM Ext Writer 16-entry FIFO**：暂存打包后的写数据和 byte strobe。
- **AXI W data / WSTRB**：AXI 写数据及每个 byte 的有效写掩码。
- **External memory**：接收最终 OFM Tensor 数据的外部存储器。

#### 边/方向说明

- SB → OFM Reader：提供 OFM 数据 word。
- OFM Reader → Pack：传递输出数据和对应坐标/格式上下文。
- Pack → FIFO：传递按外部布局组织的写数据和 byte strobe。
- FIFO → AXI W：在写事务推进时提供 WDATA/WSTRB。
- AXI W → External memory：将有效 byte 写入外部存储器。

**图示边界**：本图只表示数据路径，不画 Burst Generator 的 AW 控制路径，也不画 B response 完成路径；两者在后续章节单独解释。

### 10.3 为什么 OFM 要先缓存数据，再发 AW

`[RTL]` `ofm_ext_writer.sv` 定义 16-entry FIFO。它根据当前 Burst 所需 beat 数、已经缓存的数据量和当前 FIFO 计数，判断是否有足够写数据（`ofm_ext_writer.sv:41, 104–106`）。

`[RTL]` OFM Burst Generator 进入 `BURST_WAIT_DATA` 状态，等待 `data_to_send_ready_i` 后才转入 `BURST_SEND_REQ` 发出写请求（`fm_burst_gen.sv:227–248`）。

这样 AW 不会在数据还没有准备到足以支持当前 Burst 时过早发出。它避免了写地址已经占用总线资源、而写数据供给却尚未准备好的情况。

### 10.4 OFM 地址实例

`[示例]` 假设：

- 输出 Tensor：16×16×32，INT8，NHWC；
- Region base + Tensor base：`0x20000`；
- 输出 Block 起点：`(4,4,0)`；
- Block 尺寸：4×4×16；
- `Sx=32 Byte`，`Sy=512 Byte`。

每个像素的当前输出通道组有 16 Byte，但相邻像素起点相距 32 Byte，因此每个像素是一个独立的 16-Byte Chunk。

| 输出 y | x=4 | x=5 | x=6 | x=7 |
|---|---|---|---|---|
| 4 | `0x20880` | `0x208A0` | `0x208C0` | `0x208E0` |
| 5 | `0x20A80` | `0x20AA0` | `0x20AC0` | `0x20AE0` |
| 6 | `0x20C80` | `0x20CA0` | `0x20CC0` | `0x20CE0` |
| 7 | `0x20E80` | `0x20EA0` | `0x20EC0` | `0x20EE0` |

共 16 个 16-Byte Chunk，总有效输出 256 Byte。若输出采用 BRICK 且同一 brick 的 X 方向连续，则每行可能形成 64-Byte Chunk，4 行对应 4 个 4-beat Burst；具体是否合并仍由 Chunk Calculator 的 tile/stride/format 条件决定。

### 10.5 AW、W、B 的对应关系

AXI 写事务由 AW、W 和 B 三部分组成：

- AW：写地址和 Burst 长度；
- W：写数据、WSTRB 和 WLAST；
- B：外部从设备对写事务返回的响应。

`[RTL]` Write Arbiter 通过 channel FIFO/ID metadata 维持 AW 与 W 数据来源对应关系，并在最后一个 W beat 握手后推进对应数据通道；B response 根据 ID 和 metadata 恢复来源及 Block index。相关代码见 `axi_write_arbiter.sv:359–417`。

**不能把 WLAST 当作写事务完成。** WLAST 只是当前 Burst 最后一个写数据 beat 的标记；写事务仍需等待外部 B response。

### 10.6 OFM Block complete 的真正条件

`[RTL]` `ofm_bresp_handler.sv:59–106` 按 Block index 维护 pending Burst 计数：

1. 每产生一个 Burst，对应 Block 的 pending 计数加一；
2. 每收到一个该 Burst 的 B response，对应 Block 的 pending 计数减一；
3. 只有该 Block 已经知道最后一个 Burst，并且 pending 计数为零，才记录该 Block 完成；
4. 完成记录按 waited response ID 的顺序输出 Block complete。

```mermaid
sequenceDiagram
  participant OFM as OFM DMA
  participant WA as Write Arbiter
  participant AXI as External AXI
  participant TSU

  OFM->>WA: Burst 0 AW/W request
  OFM->>WA: Last Burst AW/W request
  WA->>AXI: Accepted AW/W transactions
  AXI-->>WA: B response for last Burst
  WA-->>OFM: Response metadata: Block index
  Note over OFM: Last Burst seen, but earlier Burst still pending
  AXI-->>WA: B response for Burst 0
  WA-->>OFM: Response metadata: Block index
  OFM-->>TSU: Block complete when pending = 0
```

#### 参与者说明

- **OFM DMA**：产生 Block 的多个写 Burst，并维护 Block 级完成状态。
- **Write Arbiter**：接受写请求，维护 AXI 写事务 metadata，并将 B response 送回正确的逻辑写通道。
- **External AXI**：接收 AW/W 并返回 B response。
- **TSU**：接收 OFM Block complete，推进依赖该输出 Block 完成的后续调度。

#### 消息/方向说明

- OFM → Write Arbiter（Burst 0）：提交第一个 Burst 的 AW/W 请求。
- OFM → Write Arbiter（Last Burst）：提交该 Block 的最后一个 Burst。
- Write Arbiter → AXI：将被接受的 AW/W 事务送到外部接口。
- AXI → Write Arbiter（last Burst B）：外部返回最后一个 Burst 的写响应。
- Write Arbiter → OFM（last Burst metadata）：将 Block index 等事务来源信息交回 OFM。
- AXI → Write Arbiter（Burst 0 B）：外部返回先前 Burst 的写响应。
- Write Arbiter → OFM（Burst 0 metadata）：将对应 Block index 的响应信息交回 OFM。
- OFM → TSU：当最后 Burst 已知且该 Block pending 归零后，发送 Block complete。

**图示边界**：图中故意让最后一个 Burst 的 B response 先于 Burst 0 返回，以说明响应可能交错；这只是说明 metadata 追踪机制的事件示例，不代表真实 AXI 同 ID 乱序，也不是周期仿真。

---

## 11. CMD、WGT、BAS 与 M2M

### 11.1 CMD：命令流读取

`[RTL]` CMD DMA 从外部内存读取 Command Stream，数据经 Read Buffer 的 CMD 通道返回，再由 CMD DMA 根据 `cmd_ready_i` 向 Command Controller 提供命令数据。它不是 IFM Block DMA，不需要执行 Tensor 的 X/Y/Z 坐标遍历。

CMD 读路径见 `ethosu65_dma.sv:739–763`，Read Buffer 连接由 `ethosu65_dma.sv:671–703` 完成。

### 11.2 WGT：压缩权重流读取

WGT Stream Reader 根据 WD 发出的 stream job、Stripe 配置和 Region/BASEP 生成外部读请求。AXI 返回数据进入对应 WGT Read Buffer 通道，再经 Downsizer 适配为 WD 消费的数据宽度。

```mermaid
flowchart LR
  WD["Weight Decoder"]
  JOB["WGT stream job"]
  READER["WGT Stream Reader"]
  ARB["AXI Read Arbiter"]
  RB["WGT Read Buffer"]
  DOWN["WGT Downsizer"]
  BIT["WD bitstream input"]

  WD -->|"stream job request"| JOB
  JOB -->|"job / Stripe context"| READER
  READER -->|"external WGT read request"| ARB
  ARB -->|"AXI AR request"| RB
  RB -->|"128-bit returned data"| DOWN
  DOWN -->|"WD-width bitstream data + valid"| BIT
```

#### 节点说明

- **Weight Decoder**：权重解码模块，决定需要读取的权重流任务。
- **WGT stream job**：描述待读取权重流的任务记录。
- **WGT Stream Reader**：根据 job 和 Region 计算外部读取地址/长度。
- **AXI Read Arbiter**：为 WGT 读请求与其他读通道进行仲裁。
- **WGT Read Buffer**：暂存 AXI 返回的 WGT 数据。
- **WGT Downsizer**：将 Read Buffer 的总线数据宽度转换为 WD 需要的位流宽度。
- **WD bitstream input**：WD 的输入 bitstream 接口。

#### 边/方向说明

- WD → Job：WD 提交需要读取的权重流任务。
- Job → Reader：向 Stream Reader 提供 job 记录及 Stripe 上下文。
- Reader → Arbiter：提交外部 WGT 地址/长度请求。
- Arbiter → RB：AXI 返回的数据根据 WGT 通道 ID 写入对应 RB。
- RB → Downsizer：向 Downsizer 提供 128-bit 返回数据。
- Downsizer → WD bitstream：以 WD 可消费的数据宽度输出 bitstream 和 valid。

**图示边界**：省略了双核时 WGT0/WGT1 两套 Stream Reader、各自的 Read Buffer 通道以及 job handler 分发。双核连接见 `ethosu65_dma.sv:705–720, 766–815`。

### 11.3 BAS：Bias/Scale 参数流读取

BAS 与 WGT 共用 Stream Reader 结构框架，但 stream type 和消费对象不同：

- BAS job 由 AO 参数消费路径请求；
- BAS Stream Reader 根据参数流任务生成外部读请求；
- 返回数据进入 BAS Read Buffer；
- BAS Downsizer 将数据宽度适配到 AO 参数接口；
- AO 参数解析模块再解释 Bias、Scale、Shift 等字段。

不能把 BAS 当成 IFM 的三维 Tensor Block 搬运。它是流式参数读取路径，具体参数记录格式由 AO 参数解析逻辑定义。

### 11.4 M2M：显式内存搬运

`[RTL]` M2M Engine 由 `mem2mem_cmd` 启动，内部管理读、写和对齐相关子任务。它可以请求外部读数据、通过 Read Buffer 接收数据，再经 aligner/shifter 组织写数据；同时也存在向内部 SB 写客户端提交请求的路径。连接见 `ethosu65_dma.sv:869–955`。

`m2m_aligner.sv` 的配置包含 source/destination offset、Region、1D/2D/3D stride mode、size 和 skip 等字段。这里的 offset/stride 用于搬运地址和数据对齐，不是 MAC 的 IFM/OFM 坐标生成。

`[待验证]` 当前静态阅读尚未完整枚举所有 M2M destination 类型及重叠源/目的区域语义。因此不能将 M2M 描述为保证支持任意重叠区域复制的通用 `memmove` 引擎。

---

## 12. 读写并行、资源竞争与错误处理

### 12.1 哪些路径可以交叠

IFM 和 OFM 有各自的逻辑引擎；读和写仲裁路径分开；两个 AXI 接口也可分别处理请求。因此在资源允许时，IFM 读、OFM 写、WGT/BAS/CMD 读和 M2M 任务可能交叠执行。

但“逻辑引擎独立”不等于“物理带宽完全独立”：

- 同一 AXI 读接口上的 CMD/IFM/WGT/BAS/M2M 读请求会竞争；
- 同一 AXI 写接口上的 OFM/M2M 写请求会竞争；
- 两个 AXI 接口的后端可能最终连接到同一个内存控制器或同一片 DRAM；
- IFM/OFM 还可能受到 Shared Buffer Bank、RB slot 和下游消费者 ready 的限制。

### 12.2 常见停顿位置

| 阻塞位置 | 可观察现象 | 可能原因 |
|---|---|---|
| TSU → IFM job | `blk_cmd_ready` 低 | Job FIFO 或下游消费者暂时不能接收配置 |
| Read Arbiter | AR 请求未被接受 | RB slot 不足、outstanding 限制、Memory Type 切换未排空、AXI ARREADY 低或 AXI disabled |
| RB consumer | 下游读数据停顿 | AXI 数据尚未返回，或队首 ID 尚未 filled |
| IFM SB Writer | SB write ready 低 | IB 尚未释放、内部写路径受阻 |
| OFM Burst Generator | `BURST_WAIT_DATA` | OFM Ext Writer FIFO 尚未积累当前 Burst 所需数据 |
| Write Arbiter | AW/W 停顿 | 对应 AXI ready 低、写 outstanding 受限或其他写通道竞争 |
| OFM Block complete | pending 不为零 | 至少一个 Burst 的 B response 尚未返回 |

### 12.3 总线错误

`[RTL]` `activity_handler.sv:438–477` 检测 RRESP/BRESP 错误状态，记录 faulting interface 和 channel；读错误路径还记录 core 信息。First-fault 状态保持到 reset。`cc_reg.sv:1888–1920` 将 DMA bus fault 纳入 unrecoverable fault 和状态寄存器路径。

但当前分析没有逐项完成：

- 每个 DMA 错误源的中断 mask；
- 所有 error status 到 IRQ 的完整组合关系；
- 发生错误后当前 Block、Stripe、任务队列的精确退休/清理规则；
- 错误后的自动恢复或软件恢复条件。

因此不能声称所有 DMA error 都无条件产生同一个 IRQ，也不能假设发生错误后部分结果可以安全继续使用。

---

## 13. 带宽与性能模型

### 13.1 计算需求示例

`[示例]` 采用单核 256-MAC/Core、100 MHz、INT8 的假设。100 MHz 是示例频率，不是 U65 的实测频率。

输出 Block：4×4×16；输入通道 Cin=64；Kernel=3×3。

总 MAC 数：

\[
4\times4\times16\times64\times3\times3=147456\ \text{MAC}
\]

若硬件每周期持续完成 256 MAC，纯计算理想下界为：

\[
147456/256=576\ \text{cycles}
\]

100 MHz 下对应 5.76 μs。这个下界不包括启动、流水填充、权重解码、数据搬运、累加依赖和任何 stall。

### 13.2 外部数据量估算

在该示例中：

| 数据项 | 有效数据量 | 说明 |
|---|---:|---|
| IFM 两轮 | 2304 Byte | 两组各 32 input channels，每组 6×6×32 Byte |
| 原始未压缩 Weight | 9216 Byte | 3×3×64×16 Byte |
| OFM | 256 Byte | 4×4×16 Byte |
| Bias/Scale | 取决于格式 | 还取决于参数编码、复用和读取粒度 |

若只计 IFM 与 OFM：

\[
(2304+256)\times100\text{ MHz}/576
\approx444.4\text{ MB/s}
\]

若假设所有未压缩 Weight 每个 Block 都重新搬运一次：

\[
(2304+9216+256)\times100\text{ MHz}/576
\approx2044.4\text{ MB/s}
\]

第二个数是“每个 Block 都重新读取全部未压缩 Weight”的保守假设，不是 U65 的真实 Weight 流量。实际流量取决于压缩率、Weight 复用、Stripe/Block 调度和 Stream Reader 的读取行为。

### 13.3 总线带宽不能只看理论峰值

一个 128-bit、100 MHz 的 AXI 接口，单方向理论 payload 上限是：

\[
16\text{ Byte}\times100\text{ MHz}=1600\text{ MB/s}
\]

两个 AXI 接口的理论值也不能简单认为 NPU 总带宽一定翻倍：它们可能共享后端互连、内存控制器或 DRAM 通道。

真实 DMA 性能至少要同时统计：

- `bus_bytes = Σ(beats × 16 Byte)`；
- AXI AR/AW 请求数量；
- 每个 Burst 的 beat 数分布；
- 每个读通道的 RB slot 占用峰值和驻留时间；
- AXI R/B 响应延迟；
- 各逻辑通道在仲裁中的等待时间；
- IFM Unpack 和 SB Writer 的消费速率；
- OFM Pack 和 Ext Writer 的数据积累速率；
- IFM/Weight/Accumulator 等下游 backpressure；
- 每个数据流的复用率。

只比较 MAC 峰值和 AXI 理论带宽，无法判断真实瓶颈。

### 13.4 RB slot 与请求长度的影响

以单核 IFM 的 28 slots 为例：

- NHWC 示例中每个 32-Byte 请求占 1 slot；
- BRICK 示例中每个 96-Byte 请求占 2 slots。

因此，在不考虑 slot 释放的瞬间，NHWC 可以容纳 28 个这样的请求，而 BRICK 可以容纳 14 个这样的请求。另一方面 BRICK 请求更长，减少了请求数量。

`[推断]` 对 DMA 来说，较大的 Burst/Chunk 可以减少请求控制开销，但会增加单请求的 slot 占用，并可能延长一个请求的返回/消费时间。最优粒度取决于内存延迟、AXI 仲裁、RB 容量和消费者吞吐。

### 13.5 用 Little 定律建立粗略模型

若某通道平均有 \(N\) 个请求处于 outstanding，每个请求平均传输 \(B\) Byte，平均从发出到被消费者释放的驻留时间为 \(L\) cycles，则可用：

\[
Throughput \approx \frac{N\times B\times f}{L}
\]

作为请求窗口限制下的粗略估计，再与 AXI 理论峰值比较。

这里的 \(L\) 不只是 DRAM latency，还包括 AXI 返回、RB 等待队首、下游消费和 slot 释放的时间。若下游无法及时消费，即使 AXI 很快返回，RB 也会占满，限制后续 AR 准入。

---

## 14. 对自研 NPU DMA 架构的启示

本节是设计启示，不是 U65 RTL 对自研架构的唯一正确答案。

| 设计问题 | U65 RTL 采用的机制 | 可考虑的设计选择及代价 |
|---|---|---|
| DMA 启动粒度 | IFM/OFM 由 Block command 驱动，WGT/BAS 由 stream job 驱动，同时保留 M2M | 逐块显式 DMA 指令易理解但增加软件命令开销；硬件自动遍历降低命令量但增加控制复杂度 |
| Tensor 地址 | Region base + Tensor tile base + 坐标 stride | 只提供物理地址和长度更简单，但会把三维地址遍历负担交给软件 |
| Chunk/Burst 分层 | 先形成连续 Chunk，再拆成 AXI Burst | 合并为一个模块面积可能更小，但不易适配多种 Tensor 布局 |
| 外部 Tensor 布局 | 支持 NHWC 与 BRICK 类布局 | 单一布局降低 Pack/Unpack 复杂度，但可能不适配计算阵列的内部数据组织 |
| 读通道并发 | 多逻辑读 master、轮询仲裁、按通道 RB slot | 单 FIFO 面积更小，但易发生跨流 head-of-line blocking |
| AXI 返回乱序 | RID/slot 跟踪返回，按请求顺序向消费者交付 | 单 outstanding 更简单但隐藏内存延迟能力较弱 |
| IFM 缓冲生命周期 | IB0/IB1 valid/ready 管理 | 软件手动同步逻辑较简单，但软件调度负担和错误风险更高 |
| OFM 写回完成 | Burst pending 计数 + B response + Block 顺序退休 | 只等待 WLAST 不足以证明外部写事务完成 |
| M2M | 独立搬运命令与对齐路径 | 可以减少 CPU 参与，但要明确支持的目标地址空间、重叠复制和错误语义 |

对 NICE + Register Configuration 方案，建议把以下状态明确分开：

1. 配置是否有效；
2. 任务是否被接受；
3. DMA 输入是否准备完成；
4. NPU 计算是否完成；
5. 输出是否已写入外部内存并收到写响应；
6. 是否发生总线错误。

不需要因为内部有 B response tracking 就增加 CPU ACK 指令。硬件内部追踪 AXI 事务完成，与软件确认任务状态是两个不同层次的问题。

---

## 15. 验证计划：静态结构还不能证明什么

以下是建议测试，不是已经执行的测试结果。

| 测试用例 | 需要检查的内容 |
|---|---|
| NHWC 连续 X 与部分 Channel | Chunk 合并条件、地址、有效 payload |
| NHWC 不连续 Channel stride | 每个像素单独 Chunk 的地址和长度 |
| BRICK 单 tile 行 | 16-channel brick 地址与 Chunk 长度 |
| BRICK 跨 tile | base0–base3 选择、tile 坐标和 Chunk 拆分 |
| 非对齐地址 `0x10F8/40B` | Burst 地址、LEN、有效 byte 裁剪 |
| 64/128/256-Byte Burst 边界 | 最大长度、后续地址、4 KiB 邻近边界 |
| Read Buffer 不同 ID 交错返回 | RID 路由、filled、按请求顺序消费 |
| Read Buffer slot 耗尽 | 不重复分配、不覆盖未消费数据、slot 释放后恢复 |
| AXI ARREADY 随机反压 | ARVALID/请求内容保持、无重复接受 |
| AXI RVALID 间隔变化 | 返回数据和 ID 状态更新正确 |
| IFM IB 尚未释放 | SB Writer/Unpack/RB 反压链正确 |
| OFM FIFO 数据不足 | AW 等待数据准备，不提前发出 |
| OFM B response 延迟和交错 | pending 计数、最后 Burst 检测、Block 顺序退休 |
| 双核 WGT/BAS 并发 | WGT0/WGT1、BAS0/BAS1 的 ID 路由和仲裁 |
| SLVERR/DECERR | first fault、状态寄存器和任务错误语义 |
| SAME padding 与 stride | 外部地址只访问有效输入区域，虚拟 Padding 不产生外部读取 |

### 15.1 建议观测信号

- IFM/OFM `blk_cmd_valid/ready`、`blk_done`、`blk_complete`；
- FM Block Controller 的 X/Y/Z、tile、Chunk address、Chunk length；
- Burst Generator 的 state、address、burst length、request valid/ready；
- Read Arbiter 的每通道 request、grant、RB free slot、outstanding count、selected AXI；
- AXI AR/R 的 ID、address、LEN、RVALID/RREADY、RLAST、RRESP；
- RB 的每 ID data count、filled、read pointer、free slot count；
- IFM Unpack 的 byte selection、word assembly、valid/ready；
- IFM SB Writer 的 IB select、SB address/data/write enable、IB valid/ready；
- OFM Pack 的 output data、WSTRB；
- OFM Ext Writer FIFO count、`data_to_send_ready`；
- AXI AW/W/B 的 ID、LEN、WLAST、BRESP；
- OFM B-response Handler 的 pending、last-burst、block-complete record；
- Activity Handler 的 fault interface/channel/core 和 fault status。

---

## 16. RTL 源码定位索引

源码路径均相对于本次 `logical(3).tar` 解压根目录 `logical/`。

| 分析内容 | RTL 文件 | 重点位置/信号 |
|---|---|---|
| AXI 参数、通道数、ID 数量 | `ethosu65/verilog/ethosu65_pkg.sv` | `MAX_OUTSTANDING_READ`、`MAX_OUTSTANDING_WRITE`、AXI 宽度、`AXI_RD_CH_NUM_ID` |
| DMA 顶层实例和接口连接 | `ethosu65_dma/verilog/ethosu65_dma.sv` | `u_read_arb`、`u_rb`、`u_cmd`、`u_wgt`、`u_bas`、`u_m2m`、`u_ifm`、`u_ofm` |
| DMA 通道/slot 参数 | `ethosu65_dma/verilog/ethosu65_dma_pkg.sv` | `RB_SLOT_SZ_BYTES`、`RB_SLOT_SZ_WORDS` |
| IFM/OFM job FIFO | `ethosu65_dma/verilog/ethosu65_dma_fm_job_ctrl.sv` | 多读者 FIFO、配置 ready/valid |
| FM Block 遍历和地址 | `ethosu65_dma/verilog/ethosu65_dma_fm_block_ctrl.sv` | tile base、Region、stride、`i_new_addr_signed` |
| Tile 坐标转换 | `ethosu65_dma/verilog/ethosu65_dma_fm_real_coord_calc.sv` | tile 坐标和 real coordinate |
| Chunk 长度 | `ethosu65_dma/verilog/ethosu65_dma_fm_chunk_len_calc.sv` | NHWC/BRICK、`i_opt_case`、`i_chunk_len` |
| X/Y/Z 更新 | `ethosu65_dma/verilog/ethosu65_dma_fm_coord_update.sv` | reached edge、`i_new_block_coord` |
| Burst 地址和长度 | `ethosu65_dma/verilog/ethosu65_dma_fm_burst_gen.sv` | `get_max_beats_m1`、`get_misalignment`、`BURST_WAIT_DATA` |
| Read Arbiter | `ethosu65_dma/verilog/ethosu65_dma_axi_read_arbiter.sv` | RB slot 准入、Memory Type outstanding、RR grant |
| Read Buffer 顶层 | `ethosu65_dma/verilog/ethosu65_dma_rb.sv` | 每通道 ID、RAM 和 R 路由 |
| RB ID/filled/顺序读 | `ethosu65_dma/verilog/ethosu65_dma_rb_ctrl.sv` | `data_cnt`、`filled`、read pointer、slot release |
| RB RAM/反压 | `ethosu65_dma/verilog/ethosu65_dma_rb_buffer.sv` | RAM latency、read/write 控制 |
| IFM 顶层 | `ethosu65_dma/verilog/ethosu65_dma_ifm.sv` | IFM job、Chunk、Unpack、SB Writer 连接 |
| IFM Unpack 控制 | `ethosu65_dma/verilog/ethosu65_dma_ifm_nhwc_unpack_ctrl.sv` | format/precision/coordinate 控制 |
| IFM Unpack | `ethosu65_dma/verilog/ethosu65_dma_ifm_unpack_top.sv`、`ethosu65_dma_ifm_unpack.sv` | payload byte 选择和内部数据组织 |
| IFM SB Writer | `ethosu65_dma/verilog/ethosu65_dma_ifm_sb_writer.sv` | 内部地址、IB valid/ready、写入完成 |
| SB 写仲裁 | `ethosu65_dma/verilog/ethosu65_dma_sbw_arb.sv` | 多写客户端选择 |
| OFM 顶层 | `ethosu65_dma/verilog/ethosu65_dma_ofm.sv` | SB Reader、Pack、Ext Writer、B response |
| OFM SB Reader | `ethosu65_dma/verilog/ethosu65_dma_ofm_sb_reader.sv` | SB 输出读取 |
| OFM Pack | `ethosu65_dma/verilog/ethosu65_dma_ofm_pack.sv`、`ethosu65_dma_ofm_pack_buf.sv` | 输出布局和 byte strobe |
| OFM Ext Writer | `ethosu65_dma/verilog/ethosu65_dma_ofm_ext_writer.sv` | 16-entry FIFO、数据准备 |
| Write Arbiter | `ethosu65_dma/verilog/ethosu65_dma_axi_write_arbiter_top.sv`、`ethosu65_dma_axi_write_arbiter.sv` | AW/W 对应、B response metadata |
| OFM B response | `ethosu65_dma/verilog/ethosu65_dma_ofm_bresp_handler.sv` | pending、last Burst、Block complete |
| Stream Reader | `ethosu65_dma/verilog/ethosu65_dma_stream_reader.sv` | WGT/BAS 地址、长度、Region |
| Downsizer | `ethosu65_dma/verilog/ethosu65_dma_downsizer.sv` | WGT/BAS 总线数据宽度适配 |
| M2M 顶层 | `ethosu65_dma/verilog/ethosu65_dma_m2m.sv` | read/write/align 子任务 |
| M2M 对齐 | `ethosu65_dma/verilog/ethosu65_dma_m2m_aligner.sv`、`ethosu65_dma_m2m_shifter.sv` | src/dst offset、stride、shift |
| DMA 总线错误 | `ethosu65_dma/verilog/ethosu65_dma_activity_handler.sv` | RRESP/BRESP fault |
| Fault 状态寄存器 | `ethosu65_cc/verilog/ethosu65_cc_reg.sv` | DMA bus fault 状态 |
| TSU Padding/IFM 起点 | `ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv` | IFM 起点裁剪、padding 计算 |

---

## 17. 结论

Ethos-U65 DMA Engine 的核心不是一个统一的 memcpy 模块，而是一组面向不同数据流的搬运引擎，共享 AXI 读写接口，并通过 Read Buffer、Pack/Unpack 和 Shared Buffer 完成数据格式与存储位置之间的转换。

1. **IFM DMA 负责“从外部 Tensor 中取出当前 Block”**：根据 Region、Tensor tile base、坐标和 stride 计算外部地址，先生成 Chunk，再拆成 AXI Burst；返回数据经 Unpack 和 SB Writer 写入 IB。
2. **WGT/BAS/CMD 是不同的流式读取通道**：它们不执行 IFM 那样的三维 Block 坐标遍历；各自由对应消费者提供 job/command，并经 Read Buffer 返回。
3. **Read Arbiter 负责共享 AXI 读资源**：请求要满足 RB slot、outstanding、Memory Type 切换和 AXI ready 等条件，再通过轮询仲裁获得 AR grant。
4. **Read Buffer 负责吸收 AXI 返回和下游速度差**：按 RID 保存数据，允许不同 ID 的响应交错，但每个逻辑通道按请求顺序交付数据；队首未完成会造成 head-of-line blocking。
5. **OFM DMA 负责“把片上输出写回外部 Tensor”**：从 SB 读出 AO 结果，经 Pack 形成外部布局和 WSTRB，Ext Writer 先缓存足够数据，再允许 Burst Generator 发出 AW。
6. **OFM Block complete 需要等待 B response**：W 数据发送完成不等于外部写事务完成；必须追踪每个 Block 的 Burst pending，并在最后 Burst 已知且 pending 归零后完成。
7. **M2M 是独立搬运路径**：不需要经过 MAC 计算，但其完整目标类型、重叠区域语义和异常恢复行为仍需进一步验证。
8. **性能取决于整条数据供给链**：Chunk/Burst 粒度、AXI 仲裁、RB slot、返回延迟、Unpack/Pack、SB 写入/读取和下游 backpressure 都会影响吞吐，不能仅从 AXI 理论带宽或 MAC 峰值推断实际性能。

本文确认的是 RTL 静态结构、地址/Chunk 规则和主要握手依赖。所有性能数字均为明确假设下的模型估算；完整 Pack/Unpack lane 映射、所有配置分支、M2M 目标语义、错误恢复和周期级吞吐仍需通过 elaboration、testbench 和波形验证。
