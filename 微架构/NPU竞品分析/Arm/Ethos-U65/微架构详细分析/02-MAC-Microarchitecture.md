# 02 — MAC Microarchitecture

> **分析对象**：Ethos-U65 MAC 微架构及其直接相关的数据通路  
> **源码基线**：本次提供的 `logical(3).tar`，源码文件标识 `ETHOSU65-ML006-r0p0-00eac0`  
> **分析方法**：静态 RTL 阅读。未执行 elaboration、仿真、综合或真实任务性能测量。  
> **证据标记**：`[RTL]` 源码直接支持；`[推断]` 根据 RTL 结构推导；`[示例]` 为解释机制而设定；`[待验证]` 需要配置、波形或进一步追踪。

---

## 1. 分析范围与阅读主线

本文分析 MAC 如何把一个 Block 配置转换为 IFM 访问、权重选择、DPU 乘加和累加器读写，并说明这些计算如何依赖 Shared Buffer（SB）、Weight Decoder（WD）、AO 和 DMA 的相邻接口。

重点回答：

1. MAC 内部由哪些模块组成，模块之间传递什么？
2. MAC AI 如何遍历输出空间、Kernel 和输入通道，并生成 IFM SRAM 地址？
3. uBlock、DPU Set、DPU、乘法 Lane 分别是什么关系？
4. 一个 DPU 如何执行乘法、局部归约和累加？
5. 为什么还需要 Adder Array 和 Shared Buffer 中的 Accumulator Buffer？
6. Weight Decoder 如何向 DPU 提供权重，双缓冲如何握手？
7. IFM Unpack、SB、AO 和 OFM Pack 如何与 MAC 衔接？
8. 静态 RTL 能确认哪些性能机制，哪些必须通过仿真验证？

本文不把示意图当成周期时序。凡是没有波形支持的执行步骤，均只描述数据依赖或逻辑遍历顺序。

## 2. MAC 微架构总览

### 2.1 数据与控制总图

```mermaid
flowchart TB
  CFG["TSU Block / Stripe configuration"]
  CTRL["MAC CTRL"]
  AI["MAC AI / UTRAV"]
  SB["Shared Buffer"]
  WD["Weight Decoder"]
  DPUA["DPU Array"]
  ADD["Adder / Accumulator Array"]
  AO["AO"]

  CFG -->|"Block / Stripe configuration"| CTRL
  CTRL -->|"AI traversal and address control"| AI
  CTRL -->|"DPU control / operation mode"| DPUA
  CTRL -->|"Accumulator format / Block control"| ADD
  AI -->|"IFM SB read requests: address + valid"| SB
  SB -->|"IFM read responses: 4 × 64-bit data path"| AI
  AI -->|"activation vectors + valid"| DPUA
  WD -->|"decoded Weight phases + valid"| DPUA
  DPUA -->|"local accumulated results + valid"| ADD
  ADD -->|"accumulator SB read/write requests and data"| SB
  SB -->|"previous partial-sum read responses"| ADD
  ADD -->|"final accumulator available indication"| AO
  AO -->|"accumulator read requests"| SB
  SB -->|"accumulator read responses"| AO
```

图为 MAC 及其直接相邻模块的逻辑数据关系。为便于阅读，图中省略了模块内部 FIFO、寄存器级、Bank 仲裁/端口映射和部分控制反馈；`ADD → AO` 表示累加结果可供 AO 消费的控制/有效关系，不应据此认为完整累加数据必然通过一条直连数据总线送到 AO。

### 2.2 节点说明

| 节点 | 实际含义 | 输入 | 输出/保存内容 |
|---|---|---|---|
| TSU Block / Stripe configuration | 上游任务调度单元生成的配置上下文 | 命令解析和任务遍历结果 | Stripe/Block 参数，例如尺寸、精度、Kernel、地址及输出控制 |
| MAC CTRL | MAC 配置分发控制 | TSU 配置、各下游阶段完成反馈 | 向 AI、DPU 和 Adder/Accumulator 阶段提供对应配置 |
| MAC AI / UTRAV | MAC 的输入寻址和遍历控制 | Block/Stripe 参数、SB/WD/Accumulator 可用状态 | IFM 地址请求、激活数据组织、遍历控制元数据 |
| Shared Buffer | Core 内部 Banked SRAM | IFM DMA 写入、Adder 写入、AO 写入 | 保存 IFM、部分和/累加值和输出等逻辑数据 |
| Weight Decoder | 权重流解码与缓冲模块 | DMA 送入的压缩 Weight bitstream、格式控制 | 解码后的 Weight phase 数据 |
| DPU Array | 多个 DPU 组成的乘加阵列 | AI 提供的 activation、WD 提供的 Weight、运算控制 | 每个 DPU 的局部累加结果 |
| Adder / Accumulator Array | 二级归约与 SB 累加状态管理 | DPU 局部结果、SB 中的旧 partial sum | 更新后的累加值、累加可用/完成控制 |
| AO | 输出后处理模块 | 从 SB 读取的累加值、Bias/Scale/Shift 参数 | 量化/激活后的输出数据，写入 SB |

### 2.3 边/方向说明

| 方向 | 传递内容 | 驱动方与接收方用途 | 关系类型 |
|---|---|---|---|
| TSU → MAC CTRL | Block/Stripe 配置 | TSU 提供任务参数，MAC CTRL 保存并分发 | 配置 |
| MAC CTRL → AI | 遍历、地址生成相关配置 | AI 使用尺寸、精度、Kernel、Padding 等参数生成 IFM 访问 | 控制 |
| MAC CTRL → DPU Array | 运算模式及 DPU 控制 | DPU Array 选择权重、有效 Lane、累加/Pool 相关行为 | 控制 |
| MAC CTRL → Adder Array | Accumulator 格式、Block 和输出控制 | Adder Array 决定 SB 累加读写与输出可用条件 | 控制 |
| AI → SB | IFM 读地址、读有效请求 | AI 发起读取；SB 按地址和端口约束返回数据 | 数据请求 |
| SB → AI | IFM 读返回数据 | AI 对齐并组织返回的激活数据，随后进行零点修正 | 数据 |
| AI → DPU Array | Activation vector、valid | DPU Array 将激活向量分配给各 Set | 数据 |
| WD → DPU Array | 解码后的 Weight phase、valid | DPU Array 按当前 phase 选择对应权重 | 数据 |
| DPU Array → Adder Array | DPU 局部累加值、valid | Adder Array 收集各 DPU 的结果并进行二级处理 | 数据/有效握手 |
| Adder Array → SB | 累加值写请求、地址和数据 | 将本轮累加结果保存到 SB 的 accumulator 区域 | 数据写入 |
| SB → Adder Array | 旧 partial sum 读返回 | 后续 Kernel 或输入通道轮次读取已有部分和 | 数据 |
| Adder Array → AO | 最终累加数据可消费的有效/完成指示 | AO 据此推进相应输出数据读取/后处理 | 控制/有效关系 |
| AO → SB | 后处理输出写请求、地址和数据 | 将 OFM 或中间输出写入 SB | 数据写入 |
| SB → AO | 累加数据读返回 | AO 通过自身读端口取得待后处理数值 | 数据 |

### 2.4 配置和统计口径

`[RTL]` `ethosu65_mac_ai.sv` 内部有多组控制 FIFO，例如 AI FIFO 深度 2、AA FIFO 深度 2、DPU 控制 FIFO 深度 6、有效 sample count FIFO 深度 4（文件约 201–243 行）。这些 FIFO 保存的是配置/控制元数据，不是 IFM Tensor Buffer。

`[RTL]` `ethosu65_mac_ai.sv` 的遍历推进由 Block 配置有效、wait 和 bubble 等条件共同控制（约 368–372 行）。因此“一个 traversal step”不能直接理解为“同一个周期内完成一次 SRAM 读取并进入乘法器”。

`[RTL]` `ethosu65_pkg.sv` 定义 `NUM_MULT_PER_DPU = 8`、SB Bank 深度 256、逻辑 Bank 深度 128、Bank 宽度 64 bit（约 52–60 行）。这些常量描述计算/存储结构参数，不单独证明实际吞吐率。

---

## 3. MAC CTRL 与 AI：配置怎样进入遍历器

### 3.1 配置分发的意义

MAC 需要让不同流水阶段在正确的时间使用同一个 Block/Stripe 上下文。例如：

- AI 需要 IFM Block 尺寸、输入精度、Stride、Padding、零点和 IB 选择；
- DPU Array 需要 Operation 类型、输入精度、权重 phase 和累加控制；
- Adder Array 需要 accumulator 格式、AB 起始地址、输出 Block 位置和 output enable。

`[RTL]` `mac_ai.sv` 将所选 Stripe/Block 配置拆成上述局部字段，并将配置元数据送入不同 FIFO。`[RTL]` `mac_ctrl.sv` 负责按各阶段的消费/完成状态推进配置读取。不能将这些 FIFO 误认为数据缓存，也不能把配置被送出等同于对应计算已完成。

### 3.2 AI 控制路径

```mermaid
flowchart LR
  BC["Block / Stripe config"]
  FIFO["AI / AA / DPU control FIFOs"]
  TRAV["UTRAV counters and mode"]
  COORD["IFM coordinates and inside-IFM check"]
  ADDR["SB address generation"]
  DUP["Duplicate-address suppression"]
  WAIT["Wait / bubble control"]
  SB["Shared Buffer"]
  ALIGN["Read-return alignment"]
  ZP["IFM zero-point correction"]
  DPU["DPU activation input"]

  BC -->|"sizes / precision / stride / padding"| FIFO
  FIFO -->|"traversal parameters"| TRAV
  TRAV -->|"x/y/z/kernel/phase state"| COORD
  COORD -->|"valid coordinates"| ADDR
  ADDR -->|"4 address requests + valid"| DUP
  DUP -->|"non-duplicate SB requests"| SB
  SB -->|"read response data"| ALIGN
  ALIGN -->|"aligned IFM words"| ZP
  ZP -->|"corrected activation vectors"| DPU
  WAIT -->|"allow / stall / bubble"| TRAV
  WAIT -->|"read suppression control"| ADDR
```

### 3.3 节点说明

- **Block / Stripe config**：提供当前任务的尺寸、精度、Kernel、Stride、Padding、IB 选择等配置。
- **AI / AA / DPU control FIFOs**：分别保存各阶段后续要使用的控制元数据。
- **UTRAV counters and mode**：根据 traversal mode 推进空间、深度、Kernel 和权重 phase 等状态。
- **IFM coordinates and inside-IFM check**：把当前输出位置与 Kernel 位置映射为 IFM 坐标，并检查是否落在有效输入区域。
- **SB address generation**：调用 IFM SB 地址函数生成各路内部 SRAM 地址。
- **Duplicate-address suppression**：避免同一轮多个请求对同一 SB 地址重复发起读取。
- **Wait / bubble control**：根据 IFM Buffer、Weight Buffer、Accumulator Buffer 是否可用来允许推进、暂停或插入 bubble。
- **Shared Buffer**：接收 IFM 读请求并返回相应数据。
- **Read-return alignment**：用延迟寄存器对齐读请求与 SRAM 返回数据。
- **IFM zero-point correction**：按输入精度和零点配置修正量化输入。
- **DPU activation input**：接收整理后的激活向量。

### 3.4 边/方向说明

| 方向 | 内容 | 作用 |
|---|---|---|
| Config → FIFOs | Block/Stripe 参数 | 把上游任务配置分发给不同 MAC 阶段 |
| FIFOs → UTRAV | traversal 参数 | 驱动遍历器设置计数边界和模式 |
| UTRAV → coordinate check | x/y/z、Kernel、phase 等状态 | 形成当前需要访问的输入坐标 |
| coordinate check → address generation | 有效 IFM 坐标 | 只对合法输入位置生成地址；Padding 情况需按控制逻辑处理 |
| address generation → duplicate suppression | 多路地址和有效位 | 交给去重逻辑检查是否重复 |
| duplicate suppression → SB | 保留的地址请求 | 向 SB 发起有效读请求 |
| SB → alignment | 读返回数据 | 返回请求地址对应的 SRAM word |
| alignment → zero-point correction | 对齐后的 IFM word | 让返回数据与对应 traversal/sample 对齐 |
| zero-point correction → DPU | 修正后的 activation 和 valid | 提供乘加输入 |
| wait/bubble → UTRAV | 推进允许、暂停或 bubble 条件 | 控制 traversal 是否前进 |
| wait/bubble → address generation | 读请求抑制条件 | 避免在不允许推进时产生无效访问 |

**图示边界**：该图是逻辑控制/数据路径图，省略了 AI 内部多级 FIFO 和具体寄存器。`SB → alignment → ZP` 的延迟对齐关系由 RTL 的移位寄存器和数据源选择控制实现，不表示一个无延迟的组合通路。

### 3.5 Wait、Bubble 与真实推进条件

`[RTL]` `mac_ai.sv` 定义了对 IB、Weight、Accumulator Buffer 的等待条件，并组合形成 `i_wait`（约 1032–1036 行）。遍历推进使能为：

```systemverilog
i_trav_en = i_block_cfg_valid && (!i_wait || i_bubble);
```

这里的含义是：Block 配置有效且当前允许推进，或者当前逻辑要求插入 bubble 时，UTRAV 才按对应控制更新状态。Bubble 不是“计算了一个零值”的同义词；它是流水控制中的空步/无有效计算步。

`[RTL]` IFM 读请求使能、地址有效和返回数据选择存在延迟对齐（例如 `s_ifm_rd_en_shift` 约 517 行，`i_data_src` 约 549 行）。因此不能把 traversal counter 更新时刻当作 SRAM 返回数据进入 DPU 的时刻。

### 3.6 uBlock 的空间组织

`[RTL]` `ethosu65_mac_utrav.sv` 生成 OFM uBlock 位置和 traversal 状态。`[RTL]` 对普通二维 2×2 空间 uBlock，四个 Set 对应四个输出空间位置；其坐标映射需以 RTL 生成逻辑为准。对特定配置可将其理解为：

```text
Set 0 -> (ox + 0, oy + 0)
Set 1 -> (ox + 1, oy + 0)
Set 2 -> (ox + 0, oy + 1)
Set 3 -> (ox + 1, oy + 1)
```

每个 Set 连接一组 DPU，处理同一个输出空间位置上的一组输出通道。这个映射是空间组织概念，不代表四个 Set 各自有独立的完整 MAC Core。

---

## 4. IFM 地址生成与 Shared Buffer 布局

### 4.1 地址生成输入

IFM 地址由逻辑坐标和 Block/Stripe 布局共同决定，至少涉及：

- 当前 IFM 的 x/y/z 坐标；
- IFM Block 的宽、高和深度；
- 输入精度；
- IB 选择；
- Kernel/Stride/Padding/Resampling 相关遍历状态；
- SB Bank/Row 的布局规则。

`[RTL]` `mac_ai.sv` 调用 `ifm_sb_addr(...)` 生成内部地址（约 402–422 行）。地址不是 CPU 虚拟地址，也不是外部 AXI byte address；它是 SB 内部寻址使用的地址编码。

### 4.2 地址布局的解释原则

`[RTL]` `shared/verilog/ethosu65_shared_pkg.sv` 实现 IFM SB stride 和地址计算函数。该函数根据输入坐标、Block 尺寸、输入深度和 IB 选择计算 Bank/Row 等字段。

不要把以下概念混淆：

| 概念 | 含义 |
|---|---|
| 外部 IFM 地址 | DMA 在系统地址空间中读取 Tensor 数据使用的地址 |
| SB 内部地址 | IFM writer 和 MAC AI 用于访问片上 SB 的地址 |
| Logical Bank | 逻辑布局中的 Bank 编号/区域 |
| Physical Bank | 实际 RAM Bank 实例 |
| IB0 / IB1 | 用于 IFM 缓冲生命周期管理的逻辑选择，不等于两套完全独立的物理 SRAM 阵列 |

`[待验证]` 不同精度、Stride、Resampling、不同 Core 配置下的地址公式必须分别从对应函数分支追踪。不能把某个 INT8/Stride=1 的公式直接套用到所有模式。

### 4.3 地址推演示例

`[示例]` 假设某 IFM Block 的逻辑尺寸为 6×6×32，输入为 INT8，当前读取一个 8-channel group。这个例子只用于说明地址生成器如何将坐标映射为内部 Bank/Row，不声称 DMA 会发出一个恰好对应整个 patch 的外部 burst。

推演时应逐项记录：

1. 输入坐标 `(x,y,z)`；
2. Block 的 width/height/depth；
3. 逻辑线性索引；
4. 逻辑 Bank 选择；
5. IB 选择；
6. 物理 Bank 和 Row；
7. 该地址对应的 64-bit SRAM word 中哪些 Byte lane 有效。

在没有逐项代入本次 RTL 地址函数并执行脚本核算之前，不在正文中给出固定的 Bank 编号表，以免将未经核对的地址结果写成 RTL 事实。

---

## 5. DPU Array：Set、DPU 与乘法 Lane

### 5.1 计算阵列层次

```mermaid
flowchart TB
  A0["Activation vector for Set 0"]
  A1["Activation vector for Set 1"]
  A2["Activation vector for Set 2"]
  A3["Activation vector for Set 3"]
  W0["Weight vector for DPU 0"]
  W1["Weight vector for DPU 1"]
  W7["Weight vector for DPU 7"]
  S0["Set 0: DPU 0..7"]
  S1["Set 1: DPU 0..7"]
  S2["Set 2: DPU 0..7"]
  S3["Set 3: DPU 0..7"]
  O0["8 local results for Set 0"]
  O1["8 local results for Set 1"]
  O2["8 local results for Set 2"]
  O3["8 local results for Set 3"]

  A0 -->|"8 activation lanes"| S0
  A1 -->|"8 activation lanes"| S1
  A2 -->|"8 activation lanes"| S2
  A3 -->|"8 activation lanes"| S3
  W0 -->|"selected phase weight lanes"| S0
  W0 -->|"selected phase weight lanes"| S1
  W0 -->|"selected phase weight lanes"| S2
  W0 -->|"selected phase weight lanes"| S3
  W1 -->|"selected phase weight lanes"| S0
  W1 -->|"selected phase weight lanes"| S1
  W1 -->|"selected phase weight lanes"| S2
  W1 -->|"selected phase weight lanes"| S3
  W7 -->|"selected phase weight lanes"| S0
  W7 -->|"selected phase weight lanes"| S1
  W7 -->|"selected phase weight lanes"| S2
  W7 -->|"selected phase weight lanes"| S3
  S0 -->|"DPU local accumulations"| O0
  S1 -->|"DPU local accumulations"| O1
  S2 -->|"DPU local accumulations"| O2
  S3 -->|"DPU local accumulations"| O3
```

该图只展示阵列组织关系。为避免重复画出所有 DPU，权重输入只示意 DPU 0、1、7；真实阵列的 generate 结构决定全部 DPU 实例和连接。

### 5.2 节点说明

- **Activation vector for Set 0..3**：AI 为四个空间 Set 分别提供的激活向量。
- **Weight vector for DPU 0..7**：WD 输出的权重向量。DPU 编号决定选择哪组输出通道权重。
- **Set 0..3**：每个 Set 内有多个 DPU，处理一个输出空间位置上的多个输出通道。
- **8 local results for Set**：每个 Set 中各 DPU 的局部累加结果，交给 Adder Array。

### 5.3 边/方向说明

- 每个 `Activation vector for Set i → Set i`：传递该空间位置对应的激活 Lane，DPU 使用它与权重逐 Lane 相乘。
- 每个 `Weight vector for DPU j → Set i`：传递当前 phase 中 DPU j 对应的权重 Lane；同一权重通道组可以被多个空间 Set 复用。
- 每个 `Set i → 8 local results`：输出该 Set 内各 DPU 的局部累加结果，供 Adder Array 二级处理。

**图示边界**：此图是数据映射示意，不是物理总线布线图。图中没有画出 valid/ready、phase mux、权重双缓冲切换和 DPU 内部寄存器。

### 5.4 数量关系与统计口径

`[RTL]` `ethosu65_pkg.sv` 定义每个 DPU 有 8 个乘法输入 Lane。DPU Array 的 generate 结构由 `NUM_DPU_SETS(CFG)` 和 `NUM_DPUS_PER_SET(CFG)` 决定（`ethosu65_mac_dpu_array.sv` 约 306–330 行）。

在 256-MAC Core 配置口径下，若配置函数给出 4 个 Set、每 Set 8 个 DPU，则：

\[
4\ \text{Sets} \times 8\ \text{DPU/Set} \times 8\ \text{乘法 Lane/DPU}
=256\ \text{乘法 Lane}
\]

相应局部结果数为：

\[
4\ \text{Sets} \times 8\ \text{DPU/Set}=32\ \text{DPU 局部结果}
\]

**256 个乘法 Lane 不等于每周期 256 个 OFM 元素。** 一个 DPU 会把多个 Lane 的乘积做局部归约和累加；一个输出值还可能跨 Kernel 位置、输入通道分组和多个 Block 累加。

### 5.5 Weight phase 选择

`[RTL]` `mac_dpu_array.sv` 根据当前权重缓冲选择 `dw0` 或 `dw1` 数据和 valid（约 150–167 行），并根据 `switch_weight_block` 切换选择。Weight phase mux 再从 WD 提供的 phase 组中选择当前 DPU 所需权重。

`[待验证]` 不同 Operation、精度、输出深度尾块下，每个 DPU 哪些 Lane 被置为有效，需分别结合 `i_weight_valid` 逻辑和真实配置验证。不能用普通 INT8 Conv2D 的 Lane 映射代表 Pooling、Depthwise 或 16/32-bit 模式。

---

## 6. 单个 DPU：乘法、局部归约与双累加器

### 6.1 DPU 数据路径

```mermaid
flowchart LR
  ACT["Activation lanes"]
  WGT["Weight lanes"]
  VALID["Activation valid AND Weight valid"]
  MUL["Magnitude multipliers"]
  SIGN["Sign restoration / 2's complement"]
  REDUCE["Local adder reduction"]
  ACC0["Accumulator bank 0"]
  ACC1["Accumulator bank 1"]
  SEL["Selected accumulator output"]

  ACT -->|"activation values"| VALID
  WGT -->|"weight values"| VALID
  VALID -->|"paired valid inputs"| MUL
  MUL -->|"magnitude products and sign bits"| SIGN
  SIGN -->|"signed products"| REDUCE
  REDUCE -->|"reduced value"| ACC0
  REDUCE -->|"reduced value"| ACC1
  ACC0 -->|"selected valid/value"| SEL
  ACC1 -->|"selected valid/value"| SEL
```

### 6.2 节点说明

- **Activation lanes**：当前 DPU 所需的激活输入。
- **Weight lanes**：与激活 Lane 配对的权重输入。
- **Activation valid AND Weight valid**：只有两类输入均有效时，DPU 才认为当前输入组有效。
- **Magnitude multipliers**：执行 magnitude 乘法。
- **Sign restoration / 2's complement**：根据符号恢复有符号乘积。
- **Local adder reduction**：将多个 Lane 的乘积归约为 DPU 局部结果。
- **Accumulator bank 0/1**：两套局部累加状态寄存器。
- **Selected accumulator output**：选择当前不处于写入更新状态的一组累加器输出。

### 6.3 边/方向说明

- Activation → valid pairing：提供激活值，参与输入有效条件。
- Weight → valid pairing：提供权重值，参与输入有效条件。
- valid pairing → multipliers：只有激活和权重同时有效时，乘法数据才被采纳。
- multipliers → sign restoration：输出 magnitude 乘积和符号信息。
- sign restoration → local reduction：将 magnitude 与符号恢复为有符号乘积。
- local reduction → Accumulator 0：更新其中一组累加状态。
- local reduction → Accumulator 1：更新另一组累加状态。
- Accumulator 0/1 → selected output：根据累加器选择状态输出有效和值。

### 6.4 乘法器输入有效条件

`[RTL]` `ethosu65_mac_dpu.sv` 定义：

```systemverilog
i_in_valid = weight_valid_i && activation_valid_i;
```

即当前乘加输入必须同时具备有效 Activation 和有效 Weight。不能仅因为某个 DPU 收到 Activation，就认为该周期发生有效乘法。

`[RTL]` DPU 对乘积符号进行恢复，之后进入局部求和/累加逻辑（约 98–150 行及后续累加路径）。本文不把 sign-magnitude 内部表示与软件看到的有符号 INT8 数值混为一谈。

### 6.5 两套局部累加器

`[RTL]` `ethosu65_mac_dpu.sv` 内有两套累加状态及选择逻辑；输出端通过选择信号选择其中一套（约 180–280 行）。

两套累加器的作用是保存局部计算状态并配合遍历控制进行切换。它们不是两个独立的 OFM Tensor Buffer，也不能仅凭双寄存器推断两个完整卷积任务可任意并行。

`[待验证]` 对不同 Operation、accumulator format、clear/shift 组合下两套寄存器的精确切换时刻，需要追踪 `s_acc_sel`、`s_acc_clear`、`s_in_valid` 和 valid 状态机，并用波形验证。

---

## 7. Adder Array：DPU 局部结果如何形成持久 Partial Sum

### 7.1 为什么需要第二级累加

DPU 的局部归约只覆盖当前输入 Lane 组。Conv2D 的一个输出值通常还需要累加：

- 多个 Kernel x/y 位置；
- 多个输入通道组；
- 可能跨多个 Block 的部分结果。

因此需要在 DPU 局部累加之后，维护跨遍历步的输出累加状态。Adder Array 与 SB 中的 accumulator 区域共同承担这项工作。

### 7.2 Adder Array 数据路径

```mermaid
flowchart TB
  DPU["DPU local results"]
  SEL["Set / DPU result selection"]
  OLD["SB previous partial sum"]
  ADD["Second-level add or max"]
  CTRL["Clear / format / address control"]
  SB["Shared Buffer accumulator region"]
  AVAIL["Output / accumulator available control"]
  AO["AO"]

  DPU -->|"local result values + valid"| SEL
  CTRL -->|"select set / operation / format"| SEL
  SB -->|"old partial-sum read response"| OLD
  SEL -->|"current DPU contribution"| ADD
  OLD -->|"previous accumulated value"| ADD
  CTRL -->|"clear / write enable / address"| ADD
  ADD -->|"updated partial-sum write data"| SB
  ADD -->|"final output available indication"| AVAIL
  AVAIL -->|"valid / output enable relationship"| AO
```

### 7.3 节点说明

- **DPU local results**：每个 DPU 输出的局部累加值和有效状态。
- **Set / DPU result selection**：选择当前需要写入二级累加路径的 Set/DPU 结果。
- **SB previous partial sum**：SB 中此前保存的输出部分和。
- **Second-level add or max**：根据 Operation 执行加法归约或 MaxPool 相关比较。
- **Clear / format / address control**：控制 accumulator 是否清零、数据格式、地址及读写时序。
- **Shared Buffer accumulator region**：保存跨 traversal step 的累加状态。
- **Output / accumulator available control**：表示当前累加值是否达到可供后处理消费的条件。
- **AO**：在输出条件满足时读取对应累加数据并执行后处理。

### 7.4 边/方向说明

- DPU → result selection：传递当前局部结果和 valid。
- Control → result selection：选择当前 Set、Operation 和数据格式。
- SB → previous partial sum：返回此前保存的累加值。
- result selection → second-level add/max：传递当前 DPU 贡献值。
- previous partial sum → second-level add/max：传递旧累加值。
- clear/format/address control → second-level path：决定清除、运算模式和目标地址。
- second-level add/max → SB：将更新后的 partial sum 写回 SB。
- second-level path → available control：根据输出使能/完成条件形成可消费状态。
- available control → AO：通知 AO 当前累加数据可读取/后处理；这不是累加数据本身的传输路径。

### 7.5 Clear 与 Output Enable 必须区分

`[RTL]` UTRAV 有局部 DPU 累加 clear 控制；Adder Array 另有对 SB 中旧累加值读写的 clear/抑制控制。二者作用层次不同：

- DPU clear：清除或初始化 DPU 内部局部累加状态；
- SB accumulator clear：决定是否沿用 SB 中之前保存的 partial sum；
- output enable：决定当前 Block 的累加结果是否达到可供 AO 输出的阶段。

不能把这三者统称为“清空累加器”。新累加链开始、继续累加、最终输出是不同的状态条件。

### 7.6 Partial Sum 示例

`[示例]` 假设一个输出通道需要 64 个输入通道，硬件每个 Block 只处理 32 个输入通道：

| 轮次 | 输入通道范围 | SB accumulator 动作 | 结果状态 |
|---|---|---|---|
| 第 1 轮 | 0–31 | 初始化对应地址后写入当前局部结果 | 保存部分和 |
| 第 2 轮 | 32–63 | 读取旧部分和，与新局部结果相加后写回 | 完整累加值 |

```mermaid
flowchart LR
  P0["Cin 0–31 products"] --> D0["DPU local reduction"]
  D0 -->|"first contribution"| A0["Adder Array"]
  A0 -->|"write partial sum"| SB["SB accumulator storage"]
  P1["Cin 32–63 products"] --> D1["DPU local reduction"]
  D1 -->|"second contribution"| A1["Adder Array"]
  SB -->|"read previous partial sum"| A1
  A1 -->|"write final accumulated value"| SB
  SB -->|"AO reads final accumulator"| AO["AO post-processing"]
```

#### 节点说明

- `Cin 0–31 products`、`Cin 32–63 products`：两个输入通道分组各自产生的乘积集合。
- `DPU local reduction`：每组乘积在 DPU 内归约为局部贡献值。
- `Adder Array`：把局部贡献值与可能存在的旧部分和组合。
- `SB accumulator storage`：保存跨轮次的部分和/最终累加值。
- `AO post-processing`：读取完整累加值并进行 Bias/Scale/Activation。

#### 边/方向说明

- 第一组 products → DPU → Adder：产生第一轮累加贡献。
- Adder → SB：保存第一轮 partial sum。
- 第二组 products → DPU → Adder：产生第二轮贡献。
- SB → Adder：读取第一轮保存的旧部分和。
- Adder → SB：写回完整累加值。
- SB → AO：AO 通过自己的 SB 读端口取得最终累加值。

**图示边界**：该图表示数据依赖，不表示精确时钟周期。实际 SB 地址、读写端口、I32/I40/F16 格式及读写延迟由 Adder Array 的配置分支决定。

---

## 8. Weight Decoder：压缩权重如何进入 DPU

### 8.1 权重数据路径

```mermaid
flowchart LR
  DMA["DMA Weight stream"]
  BITBUF["WD bit buffer"]
  CTRL["WD Stripe control"]
  DEC["WD decode core"]
  OUT["Decoded output grouping"]
  BUF0["Weight buffer 0"]
  BUF1["Weight buffer 1"]
  MUX["DPU weight buffer select / phase mux"]
  DPU["DPU Array"]

  DMA -->|"compressed Weight bitstream"| BITBUF
  CTRL -->|"slice / format / decode control"| DEC
  BITBUF -->|"encoded bits"| DEC
  DEC -->|"decoded Weight values"| OUT
  OUT -->|"fill selected buffer"| BUF0
  OUT -->|"fill selected buffer"| BUF1
  BUF0 -->|"phase data + valid"| MUX
  BUF1 -->|"phase data + valid"| MUX
  MUX -->|"selected Weight lanes"| DPU
  DPU -->|"buffer release / ready feedback"| BUF0
  DPU -->|"buffer release / ready feedback"| BUF1
```

### 8.2 节点说明

- **DMA Weight stream**：从外部存储器读取压缩权重数据。
- **WD bit buffer**：缓存输入位流，供解码逻辑按格式读取。
- **WD Stripe control**：提供当前 Stripe/权重切片所需的解码控制。
- **WD decode core**：解析编码结构并恢复权重值。
- **Decoded output grouping**：把解码值组织成 DPU 所需的 phase/DPU 维度。
- **Weight buffer 0/1**：保存两组权重输出数据。
- **DPU weight buffer select / phase mux**：选择当前由哪个缓冲提供权重，并选择对应 phase。
- **DPU Array**：消费权重 Lane。

### 8.3 边/方向说明

- DMA → bit buffer：传递压缩 Weight bitstream；WD 缓存后供解码器消费。
- Stripe control → decode core：传递解码模式、slice 等控制信息。
- bit buffer → decode core：传递编码位流。
- decode core → output grouping：输出解码后的权重值。
- output grouping → buffer 0/1：按当前缓冲选择写入权重数据。
- buffer 0/1 → phase mux：提供相应 phase 的数据和 valid。
- phase mux → DPU：提供当前 DPU 需要的 Weight Lane。
- DPU → buffer 0/1：提供 ready/release 反馈，允许 WD 后续重用已消费缓冲。

### 8.4 双缓冲的作用与限制

`[RTL]` `mac_dpu_array.sv` 维护 `s_dw_sel`，在 `switch_weight_block_i` 时切换当前读取的 Weight buffer（约 150–167 行）；`dw0_ready_o`、`dw1_ready_o` 根据当前选择和切换条件反馈（约 343–344 行）。

`[推断]` 双缓冲使 WD 有机会在 DPU 消费一组权重时准备另一组权重，减少解码供给停顿。但这并不保证始终无等待：AI 仍有 `i_wait_for_weights` 等待条件；若 WD 解码或 DMA 供给落后，traversal 仍可能停顿。

`[待验证]` 完整权重压缩格式、每种 Header/Palette/Unary/Zero-run 编码的位精确解释，以及异常/截断 bitstream 行为，需要继续逐字段追踪 WD RTL 并用独立编码器/解码器测试。不能只根据模块名推导完整格式规范。

---

## 9. Shared Buffer：容量、端口和冲突

### 9.1 物理 Bank 与逻辑 Bank

`[RTL]` `ethosu65_pkg.sv` 定义：

- 物理 Bank depth：256 words；
- 逻辑 Bank depth：128 words；
- 每个 word：64 bit；
- 最大物理 Bank 数：24。

单个物理 Bank 原始容量：

\[
256 \times 64\text{ bit} = 16384\text{ bit} = 2048\text{ byte}=2\text{ KiB}
\]

若当前配置确实实例化 24 个物理 Bank，则原始容量：

\[
24 \times 2\text{ KiB}=48\text{ KiB}
\]

这是 SRAM 原始容量口径，不包含 WD 内部权重缓冲，也不意味着 48 KiB 全部可同时作为 IFM 使用。不同客户端的 Bank 访问资格由静态 mask 约束。

### 9.2 SB 访问关系

```mermaid
flowchart TB
  IFM["IFM DMA writer"]
  AI["MAC AI read clients"]
  ACC["Adder Array accumulator clients"]
  AO["AO read / write clients"]
  DMA["DMA read / write clients"]
  MASK["Client-specific bank masks"]
  RAM["Physical SB Banks"]
  RSP["Per-client read response"]

  IFM -->|"IFM write address / data / enable"| MASK
  AI -->|"IFM read address / enable"| MASK
  ACC -->|"accumulator read/write requests"| MASK
  AO -->|"AO read/write requests"| MASK
  DMA -->|"DMA read/write requests"| MASK
  MASK -->|"bank-selected requests"| RAM
  RAM -->|"read data"| RSP
  RSP -->|"routed read response"| AI
  RSP -->|"routed read response"| ACC
  RSP -->|"routed read response"| AO
  RSP -->|"routed read response"| DMA
```

### 9.3 节点说明

- **IFM DMA writer**：将外部 IFM 数据写入 SB。
- **MAC AI read clients**：发起 IFM 读取请求。
- **Adder Array accumulator clients**：读取旧部分和并写入更新值。
- **AO read/write clients**：读取最终累加数据并写入后处理输出。
- **DMA read/write clients**：读取 OFM 或执行其他 DMA 相关访问。
- **Client-specific bank masks**：限定不同客户端可访问哪些 Bank。
- **Physical SB Banks**：实际 RAM Bank 实例。
- **Per-client read response**：将 RAM 返回数据路由到对应客户端。

### 9.4 边/方向说明

- IFM DMA writer → masks：提交 IFM 写地址、数据和写使能。
- AI → masks：提交 MAC IFM 读地址和读使能。
- Adder Array → masks：提交 accumulator 读写请求。
- AO → masks：提交 AO 读写请求。
- DMA → masks：提交 DMA 读写请求。
- masks → physical banks：根据地址和访问资格选择物理 Bank。
- physical banks → response：返回读数据。
- response → AI/Adder/AO/DMA：将读返回数据送回发起请求的客户端。

### 9.5 Bank 冲突的真实限制

`[RTL]` `ethosu65_sb_ram_ctl.sv` 对同一 Bank 的多路读写请求进行组合选择/合并，RAM wrapper 仍是有限读写端口结构。不能将 SB 理解为任意数量客户端都可对同一个 Bank 同周期访问的通用多端口 SRAM。

`[待验证]` 对具体地址组合是否发生冲突、冲突时上游是否通过调度保证互斥、非法重叠请求在仿真中如何表现，应进一步检查 `ethosu65_sb.sv` 的完整 Bank 选择和各客户端 mask，并针对同 Bank 同地址/不同地址构造 testbench。静态结构不足以声称所有冲突均会自动仲裁或重试。

### 9.6 IB、Accumulator 与 Output 的地址概念

IB、Accumulator Buffer、Output Buffer 是 SB 中按用途划分的逻辑区域/地址安排，不应误认为三套互不相关的物理 SRAM。MAC AI 使用 IFM 地址函数访问 IB；Adder Array 使用 AB 起始地址及 accumulator format 管理部分和；AO 将输出写入相应 SB 区域，再由 DMA 读取。

`[待验证]` 某个模型/编译器是否允许前一算子的输出区域直接作为后一算子的 IFM 输入，需要同时确认地址规划、数据布局、Block dependency 和缓冲区生命周期。SB 内部有读写通路不等于已经证明任意跨算子零拷贝直通。

---

## 10. IFM DMA Unpack：外部 Tensor 数据如何写入 SB

### 10.1 IFM 数据路径

```mermaid
flowchart LR
  EXT["External IFM memory"]
  READER["DMA IFM reader"]
  FIFO["Unpack byte FIFO / control"]
  ASSEMBLY["64-bit word assembly"]
  TOP["IFM unpack top"]
  WRITER["IFM SB writer"]
  SB["Shared Buffer IB region"]

  EXT -->|"external IFM bytes"| READER
  READER -->|"read payload + chunk metadata"| FIFO
  FIFO -->|"ordered bytes"| ASSEMBLY
  ASSEMBLY -->|"assembled words / tail handling"| TOP
  TOP -->|"core / bank / coordinate data"| WRITER
  WRITER -->|"SB address + write data + enable"| SB
```

### 10.2 节点说明

- **External IFM memory**：保存模型输入或中间层 IFM Tensor 的外部存储区域。
- **DMA IFM reader**：按任务地址和长度读取外部 IFM 字节。
- **Unpack byte FIFO / control**：缓存读回字节和对应 chunk 控制元数据。
- **64-bit word assembly**：将字节流组织为内部 64-bit word。
- **IFM unpack top**：按内部配置组织输出数据并分发到相应 Core/Writer。
- **IFM SB writer**：根据内部 IFM 坐标生成 SB 地址并发起写入。
- **Shared Buffer IB region**：保存 MAC 后续读取的 IFM 数据。

### 10.3 边/方向说明

- External memory → IFM reader：返回外部 IFM 字节。
- IFM reader → FIFO：传递读数据及 chunk 长度/控制信息。
- FIFO → word assembly：按序提供字节，组成内部 SRAM word。
- word assembly → unpack top：传递组装后的 word 和尾部处理状态。
- unpack top → SB writer：传递分发后的数据及对应内部坐标/控制。
- SB writer → SB：传递 SB 地址、写数据和写使能。

### 10.4 外部布局与内部布局不能混为一谈

外部 Tensor 可采用 NHWC 或其他布局；内部 SB 使用 64-bit word 和 Bank/Row 地址组织。外部 byte address 与 SB 内部地址不是同一个地址空间。IFM Unpack 负责将外部读返回数据整理成内部写入形式，但具体 layout 转换由 Reader、Unpack Top 和 SB Writer 配合完成，不能简单说成“一个模块完成整个 Tensor transpose”。

`[待验证]` NHWC/NHCWB16、不同 precision、尾部 Channel、Stride/Resampling 的完整逐字节映射，需要用已知输入模式追踪 reader 输出、unpack word 和 SB 写地址。

---

## 11. AO 后处理：累加值如何成为量化输出

### 11.1 AO 数据路径

```mermaid
flowchart LR
  AB["SB accumulator read response"]
  PARAMDMA["Bias / Scale DMA"]
  PARAM["AO OFM parameter"]
  CTRL["AO Scale Control"]
  PIPE["Scale / requantization pipe"]
  ACT["Activation / output formatting"]
  LUT["Activation LUT"]
  SBW["AO SB writer"]
  SB["Shared Buffer output region"]

  PARAMDMA -->|"Bias / Scale / Shift records"| PARAM
  AB -->|"accumulator values"| PIPE
  PARAM -->|"per-output-channel parameters"| CTRL
  CTRL -->|"operation / scale controls"| PIPE
  PIPE -->|"scaled / rounded / shifted values"| ACT
  LUT -->|"lookup values"| ACT
  ACT -->|"formatted output values"| SBW
  SBW -->|"SB write address / data / enable"| SB
```

### 11.2 节点说明

- **SB accumulator read response**：SB 返回 Adder Array 保存的最终累加值。
- **Bias / Scale DMA**：从外部存储器读取输出通道相关参数。
- **AO OFM parameter**：解析 Bias、Scale、Shift 等参数记录。
- **AO Scale Control**：根据 Operation 和精度选择后处理操作数及控制。
- **Scale / requantization pipe**：执行偏置组合、缩放、舍入、移位和饱和等处理。
- **Activation / output formatting**：执行激活及输出格式处理。
- **Activation LUT**：为需要查表的激活提供查表数据。
- **AO SB writer**：产生输出地址、数据和写使能。
- **Shared Buffer output region**：保存后处理后的输出数据。

### 11.3 边/方向说明

- Bias/Scale DMA → OFM parameter：传递输出通道参数记录。
- SB → AO accumulator input：传递累加数据读返回值。
- OFM parameter → Scale Control：传递 Bias/Scale/Shift 等参数。
- Scale Control → Scale pipe：传递 Operation 对应的数值和控制选择。
- Scale pipe → Activation：传递缩放、舍入、移位后的数值。
- LUT → Activation：传递查表结果。
- Activation → SB writer：传递最终输出格式的数据。
- SB writer → SB：传递输出写地址、数据和写使能。

### 11.4 参数和定点处理

`[RTL]` `ao_ofmparam.sv`、`ao_scale_ctrl.sv` 和 `ao_scale_pipe.sv` 分别承担参数解析、操作数/控制选择和数值流水处理。Bias、Scale、Shift 的具体位宽和编码必须以当前配置和 RTL 字段为准。

`[示例]` 假设某个输出通道的累加值为 100，Bias 为 20，数学意义上的缩放系数为 0.25，输出 zero point 为 -3，并使用 ReLU：

```text
accumulator + bias = 100 + 20 = 120
scaled value       = 120 × 0.25 = 30
add output zp      = 30 + (-3) = 27
ReLU lower bound   = -3
final quantized value = 27
```

这是数学解释例子，不定义 RTL 中 Scale 字段的实际编码，也不证明具体 rounding mode 的边界行为。真实定点结果还受 multiplier、shift、rounding、saturation、输出精度和激活配置影响。

---

## 12. OFM DMA Pack：SB 输出如何写回外部内存

### 12.1 OFM 数据路径

```mermaid
flowchart LR
  AO["AO output writer"]
  SB["Shared Buffer output region"]
  READER["DMA OFM SB reader"]
  PACK["OFM pack"]
  BUF["Pack buffer / parallel path"]
  WRITER["External DMA write engine"]
  EXT["External OFM memory"]

  AO -->|"processed OFM write"| SB
  SB -->|"OFM read data"| READER
  READER -->|"data + output coordinates/control"| PACK
  PACK -->|"packed bytes / words"| BUF
  BUF -->|"AXI write payload"| WRITER
  WRITER -->|"external write transactions"| EXT
```

### 12.2 节点说明

- **AO output writer**：把后处理后的输出写入 SB。
- **Shared Buffer output region**：暂存 OFM 输出数据。
- **DMA OFM SB reader**：按输出任务配置读取 SB 中的数据。
- **OFM pack**：将内部 word 数据重新组织为外部 Tensor 写回格式。
- **Pack buffer / parallel path**：缓存或旁路输出数据，取决于格式和并行配置。
- **External DMA write engine**：发起 AXI 写事务。
- **External OFM memory**：保存最终输出 Tensor。

### 12.3 边/方向说明

- AO → SB：写入已完成后处理的 OFM 数据。
- SB → OFM reader：返回内部输出 word。
- OFM reader → pack：提供数据及其输出坐标/控制信息。
- pack → buffer/parallel path：输出打包后的字节/word 数据。
- buffer/parallel path → write engine：提供可写出的 AXI payload。
- write engine → external memory：发起外部写事务，将 OFM 保存到系统内存。

### 12.4 完成事件的含义

`[RTL]` OFM Pack 和外部写回是独立 DMA 路径。AO 完成写 SB、DMA 从 SB 读出数据、AXI 写响应完成，是不同事件。不能把 MAC traversal done、Adder output enable、AO 写入完成和 DMA 外部写回完成混为一个“计算完成”。

`[待验证]` 具体任务的最终完成中断/状态由 CC/TSU 对各阶段完成反馈的组合决定，需要结合完整控制器状态机和仿真波形确认。

---

## 13. Conv2D 数据流示例

### 13.1 示例参数

`[示例]` 使用一个小型量化 Conv2D 解释 MAC 的输入和权重对应关系：

| 参数 | 值 |
|---|---|
| IFM | `[1, 8, 8, 3]`，NHWC |
| Weight | `[3, 3, 3, 4]`，KH × KW × Cin × Cout |
| Bias | `[4]` |
| Stride | 1 |
| Padding | SAME |
| Dilation | 1 |
| OFM | `[1, 8, 8, 4]` |

每个输出元素需要：

\[
3 \times 3 \times 3 = 27
\]

个乘积项（忽略边界 Padding 的无效空间位置）。整个输出 Tensor 有 8×8×4 个元素，逻辑乘法项总数为：

\[
8 \times 8 \times 4 \times 3 \times 3 \times 3 = 6912
\]

这个数字是数学工作量，不是硬件周期数。

### 13.2 单个输出元素的数据依赖

例如 `OFM[2,2,0]`：

- 使用输出通道 0 对应的 3×3×3 权重；
- 使用 IFM 中对应 3×3 空间窗口的 3 个输入通道；
- 对 27 个乘积项求和；
- 最终累加值再进入 AO，结合 Bias、Scale、Shift 和激活配置生成量化输出。

### 13.3 MAC 阵列如何映射该例子

在支持的配置下，四个空间 Set 可同时处理 2×2 个输出空间位置；每个 Set 内的 DPU 组负责一组输出通道。对于 Cout=4 的例子，输出通道数量小于某些配置的 DPU 组容量，因此部分 DPU/Lane 可能不参与有效计算。具体有效 DPU mask 必须以 `i_weight_valid` 和当前 Block 配置为准。

对于 Cin=3，输入深度小于一个典型 8-Lane 深度组。尾部 Lane 的有效性、权重填充和零点修正必须由实际配置与数据编码共同保证，不能假设硬件会自动把任意缺失通道处理为数学零。

### 13.4 事件级数据交接

```mermaid
sequenceDiagram
  participant TSU
  participant DMA as IFM / Weight DMA
  participant SB
  participant WD
  participant AI
  participant DPU
  participant ADD as Adder Array
  participant AO

  TSU->>AI: Block / Stripe configuration
  TSU->>DMA: IFM and Weight transfer requests
  DMA->>SB: IFM bytes unpacked and written
  DMA->>WD: compressed Weight bitstream
  WD->>WD: buffer and decode
  AI->>SB: IFM SB read requests
  SB-->>AI: IFM read responses
  AI->>DPU: activation vectors + valid
  WD-->>DPU: selected Weight phase + valid
  DPU->>ADD: local accumulation values + valid
  ADD->>SB: read old partial sum / write updated sum
  ADD-->>AO: accumulator available indication
  AO->>SB: read final accumulator
  SB-->>AO: accumulator read data
  AO->>SB: write processed OFM
```

#### 参与者说明

- **TSU**：提供 Block/Stripe 配置并请求相应数据任务。
- **IFM/Weight DMA**：读取外部 IFM 和 Weight 数据，分别写入 SB 或送入 WD。
- **SB**：保存 IFM 和 partial sum/最终累加数据。
- **WD**：解码权重并提供 phase 数据。
- **AI**：生成 IFM 读取并组织激活向量。
- **DPU**：执行乘法、局部归约和累加。
- **Adder Array**：管理跨遍历步的 partial sum。
- **AO**：读取最终累加值并生成输出。

#### 消息/方向说明

- TSU → AI：发送当前 Block/Stripe 参数。
- TSU → DMA：发出 IFM/Weight 数据任务请求。
- DMA → SB：写入 IFM unpack 后的数据。
- DMA → WD：送入压缩权重位流。
- WD → WD：内部缓存和解码，不代表外部模块间传输。
- AI → SB：发起 IFM 读请求。
- SB → AI：返回 IFM 数据。
- AI → DPU：传递激活向量及 valid。
- WD → DPU：传递所选 Weight phase 及 valid。
- DPU → Adder：传递局部累加结果。
- Adder → SB：读取旧部分和并写入更新值。
- Adder → AO：提供累加数据可消费指示。
- AO → SB：读取最终累加值并写入后处理输出。

**图示边界**：这是数据依赖和事件级交接图，不是周期级波形。不同路径可能重叠，也可能因 Buffer 不可用、SB 访问冲突或 DMA 延迟而停顿。

---

## 14. 性能分析：结构能力不等于实测吞吐

### 14.1 可以从 RTL 识别的停顿来源

`[RTL]` `mac_ai.sv` 对 IFM Buffer、Weight Buffer 和 Accumulator Buffer 分别有等待条件，并导出 stall/performance event（约 1032–1036、1191–1196 行）。

| 停顿类别 | 含义 | 需要观察的证据 |
|---|---|---|
| Stall by IB | IFM Buffer 数据未就绪或读取条件不满足 | IB ready、IFM read request/response、traversal enable |
| Stall by Weight | WD 尚未提供当前需要的权重 | WD valid、dw0/dw1 ready、weight phase |
| Stall by Accumulator | 累加器读写资源或旧 partial sum 尚不可用 | accumulator buffer ready、SB read/write 请求 |
| Bubble | 当前 traversal 产生无有效计算的步 | bubble 状态、valid pipeline |
| SB conflict / backpressure | Bank/端口约束使请求不能按预期推进 | SB 客户端请求、Bank select、返回数据 |

### 14.2 性能结论的边界

不能仅凭：

- DPU 数量；
- 乘法 Lane 数；
- Weight 双缓冲；
- 多组控制 FIFO；
- Banked SRAM；
- DMA 和 MAC 模块分离；

就声称已经实现某个固定吞吐率或无停顿流水。

这些结构说明硬件具备一定的并行和解耦基础，但真实吞吐取决于任务映射、输入/权重供给率、Bank 冲突、累加数据依赖、valid/ready 回压、AXI 带宽和配置模式。

### 14.3 建议的验证观测点

1. 每次 UTRAV 有效推进时的 x/y/z、Kernel x/y、phase、bubble；
2. AI 的四路 SB 地址、valid、重复地址抑制结果；
3. SB 每个物理 Bank 的读写请求与冲突情况；
4. WD bitstream 输入、解码输出、双缓冲选择、ready/valid；
5. 每个 DPU 的 activation valid、weight valid、乘积和局部累加值；
6. DPU 双累加器的 clear、select、valid；
7. Adder Array 的 AB 地址、旧值、新值、clear 和 output enable；
8. AO 读取的 accumulator、Bias/Scale/Shift、rounding 和 saturation；
9. OFM Pack 输出字节及 AXI 写响应；
10. 各类 stall event 的计数及其与任务总时间的关系。

---

## 15. 尚待验证的问题

以下项目在当前静态分析范围内不作为已确认结论：

1. **所有配置分支的 DPU 数量和 lane mask**：需对最终配置执行 elaboration，并核对 generate 实例树。
2. **uBlock 坐标的所有模式**：需分别验证 INT8、16/32-bit、Depthwise、Pooling、Resampling 和 1D reshape。
3. **IFM SB 地址**：需对每个精度、Stride、IB 选择和边界场景做地址脚本核算，并与 RTL 波形比对。
4. **DPU 两套累加器切换**：需记录 clear、select、valid、shift 在不同 traversal mode 下的关系。
5. **Adder Array AB 地址与数据格式**：需逐项验证 I32、I40、F16 等配置的读写地址、预取和写回行为。
6. **Weight bitstream 规范**：需完成 Header、Palette、Unary、Zero-run、尾部截断和异常流的 bit-exact 逆向。
7. **WD 双缓冲是否无停顿**：需用 valid/ready 波形测量解码与计算的重叠。
8. **SB 同 Bank 冲突行为**：需构造同地址/不同地址并发访问场景，确认上游是否保证互斥及非法访问表现。
9. **IFM Unpack 的完整布局映射**：需覆盖 NHWC/NHCWB16、不同精度、尾部通道和多核分发。
10. **AO 的 bit-exact 结果**：需验证所有 rounding、shift、saturation、zero point 和 activation 边界。
11. **OFM DMA 最终完成语义**：需追踪 DMA 写响应与 TSU/CC 任务退休关系。
12. **实际性能**：需使用确定配置、真实命令流和仿真/硬件计数器测量，不能从静态结构估算出确定周期数。

---

## 16. RTL 源码定位索引

| 分析内容 | 源码路径 |
|---|---|
| MAC 配置常量、DPU Lane、SB 参数 | `logical/ethosu65/verilog/ethosu65_pkg.sv` |
| MAC 配置分发 | `logical/ethosu65_mac/verilog/ethosu65_mac_ctrl.sv` |
| AI FIFO、IFM 请求、地址生成、Wait、零点修正 | `logical/ethosu65_mac/verilog/ethosu65_mac_ai.sv` |
| UTRAV traversal mode、计数器、坐标、phase | `logical/ethosu65_mac/verilog/ethosu65_mac_utrav.sv` |
| DPU Set/Weight phase mux/valid | `logical/ethosu65_mac/verilog/ethosu65_mac_dpu_array.sv` |
| 单 DPU 乘法、符号恢复、局部累加 | `logical/ethosu65_mac/verilog/ethosu65_mac_dpu.sv` |
| 二级累加、AB 读改写、输出控制 | `logical/ethosu65_mac/verilog/ethosu65_mac_adder_array.sv` |
| IFM SB 地址计算 | `logical/shared/verilog/ethosu65_shared_pkg.sv` |
| SB 端口映射和 Bank mask | `logical/ethosu65_sb/verilog/ethosu65_sb.sv` |
| SB RAM 读写控制 | `logical/ethosu65_sb/verilog/ethosu65_sb_ram_ctl.sv` |
| WD 顶层 | `logical/ethosu65_wd/verilog/ethosu65_wd.sv` |
| WD 解码核心 | `logical/ethosu65_wd/verilog/ethosu65_wd_core.sv` |
| WD 双缓冲 | `logical/ethosu65_wd/verilog/ethosu65_wd_buffer_wrapper.sv` |
| IFM DMA Unpack | `logical/ethosu65_dma/verilog/ethosu65_dma_ifm_unpack.sv` |
| IFM SB Writer | `logical/ethosu65_dma/verilog/ethosu65_dma_ifm_sb_writer.sv` |
| AO 参数解析 | `logical/ethosu65_ao/verilog/ethosu65_ao_ofmparam.sv` |
| AO Scale Control / Pipe | `logical/ethosu65_ao/verilog/ethosu65_ao_scale_ctrl.sv`、`ethosu65_ao_scale_pipe.sv` |
| OFM DMA Pack | `logical/ethosu65_dma/verilog/ethosu65_dma_ofm_pack.sv` |

---

## 17. 结论

MAC 微架构的核心不是简单地把多个乘法器并排放置，而是把输入寻址、数据组织、权重解码、乘加计算、跨遍历步累加和输出后处理拆分成多个相互配合的阶段。

1. **AI/UTRAV 决定计算“取哪一块数据”**：根据 Block/Stripe 配置推进坐标和 Kernel/Channel 遍历，生成 IFM SB 地址，并处理 wait、bubble、地址去重和输入零点修正。
2. **DPU Array 决定计算“哪些输入与哪些权重相乘”**：多个空间 Set 共享权重组，每个 DPU 内有多个乘法 Lane，DPU 先形成局部累加结果。
3. **Adder Array 决定“局部结果如何跨遍历步累加”**：通过 SB 中的 accumulator 区域保存和读取 partial sum，形成最终可供 AO 消费的累加值。
4. **WD 决定“压缩权重如何供给计算阵列”**：解码后的 Weight phase 进入双缓冲，再由 DPU Array 选择；双缓冲提供重叠机会，但不保证没有 Weight stall。
5. **SB 是多个阶段共享的片上存储资源**：IFM、partial sum 和输出等数据使用不同逻辑区域/访问端口；物理 Bank 和端口数量限制并发访问。
6. **AO 和 DMA 完成输出闭环**：AO 从 SB 读取累加值并执行后处理，写回 SB；OFM DMA 再读取并写回外部内存。

本文确认的是 RTL 静态结构和数据依赖。精确周期数、每种配置的有效 lane、完整权重编码、无冲突访问保证和实际吞吐率，仍需 elaboration、bit-exact 测试和波形验证。
