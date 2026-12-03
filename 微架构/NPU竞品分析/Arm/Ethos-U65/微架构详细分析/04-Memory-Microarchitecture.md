# Ethos-U65 RTL 深入分析（四）：Memory Architecture

> 内部研究资料｜依据本次可核对的 `logical(3).tar`，Release Information 为 `ETHOSU65-ML006-r0p0-00eac0`。静态 RTL 分析，未进行 elaboration、波形仿真或编译器配置合法性验证。

## Change History

| 版本 | 变更 |
|---|---|
| Rebuilt | 按项目 Wiki 规范重构：核对源码基线与路径；澄清 IB 发布握手、IB/AB/OB 生命周期、Bank OR 合并、AB 地址适用条件；补全图中每个节点及每条有向边的解释；区分 RTL 事实、推断、示例和待验证项。 |

## 1. 分析目标与前置文档

本篇关注存储资源如何分配、寻址、占用、复用和释放，而不是重复 DMA 和 MAC 的计算原理。

- [总体架构与 TSU](01-System-Architecture-and-Conv2D-Dataflow-rebuilt.md)
- [MAC 微架构](02-MAC-Microarchitecture-rebuilt.md)
- [DMA Engine](03-DMA-Engine-rebuilt.md)

标记约定：`[RTL]` 表示可直接从源码核实；`[推断]` 表示根据 RTL 结构推导的设计动机或效果；`[示例]` 表示人为选定的配置和计算；`[待验证]` 表示当前静态源码不足以确认。本文没有执行 elaboration、仿真、综合或编译器合法性检查。

## 2. 完整存储体系

```mermaid
flowchart TB
  EXT["外部系统存储：Command / IFM / Weight / Bias / OFM"]
  RB["DMA Read Buffer"]
  CMD["Command Parser / Stripe & Block 配置"]
  IFW["IFM Unpack / SB Writer"]
  WD["WD Bit Buffer / Decoder"]
  BS["AO Bias / Scale 参数路径"]
  M2M["M2M / SB 写入路径"]
  subgraph CORE["单个 Compute Core"]
    subgraph SBUF["Shared Buffer：24 × 256 × 64 bit"]
      IB["IB0 / IB1"]
      AB["AB0 / AB1"]
      OB["OB0 / OB1"]
      LUT["Activation LUT 区域"]
    end
    WBUF["WD0 / WD1 解码权重寄存器组"]
    AI["MAC AI"]
    DPU["DPU 局部累加寄存器"]
    ADD["Adder Array"]
    AO["AO Scale / Activation"]
  end
  PACK["OFM Reader / Pack / Write FIFO"]

  EXT -->|"AXI 读返回：命令、IFM、Weight、Bias 数据"| RB
  RB -->|"命令字节流"| CMD
  RB -->|"IFM payload"| IFW
  RB -->|"压缩 Weight bitstream"| WD
  RB -->|"Bias / Scale 参数流"| BS
  RB -->|"M2M 源数据"| M2M
  IFW -->|"整理后的 IFM word 写入"| IB
  WD -->|"解码后的 Weight 数据"| WBUF
  IB -->|"IFM 数据供给"| AI
  AI -->|"操作数/乘积数据路径"| DPU
  WBUF -->|"Weight 操作数"| DPU
  DPU -->|"局部归约结果"| ADD
  ADD -->|"累加结果写入/读改写"| AB
  AB -->|"Partial Sum 读取"| ADD
  AB -->|"最终累加结果"| AO
  IB -->|"Elementwise 等 AO 输入"| AO
  BS -->|"Bias / Scale 参数"| AO
  LUT -->|"Activation 查表数据"| AO
  AO -->|"后处理输出写入"| OB
  OB -->|"输出数据读取"| PACK
  PACK -->|"AXI 写数据"| EXT
  M2M -->|"内部 SB 写请求"| SBUF
```

| 存储资源 | 保存内容 | 生命周期 | 管理者 |
|---|---|---|---|
| 系统存储 | 模型参数、张量、命令流 | 图或模型级 | 软件/编译器 |
| DMA RB | 在途 AXI 读响应 | Burst/Slot 级 | DMA |
| IB | 输入 Block，含内部排列 | 一次或多次 MAC/AO 消费 | TSU、DMA writer、MAC/AO |
| AB | 尚未量化的累加结果 | 一个完整输出 Block 的所有 partial 任务 | MAC、AO |
| OB | 已完成后处理的输出数据 | 一个输出分段直到 DMA reader 消费 | AO、DMA reader |
| WD buffer | 已解码权重 | 权重计算分段 | WD、MAC AI |
| LUT | 激活查找表 | 使用对应激活配置的任务 | 软件装载、AO读取 |
| DPU 局部寄存器 | 局部乘积归约结果 | MAC 内部计算阶段 | DPU |
| Stripe/Block bank | 任务配置而非张量数据 | 配置接受至退休 | TSU |

DMA RB 及 WD 不包含在 48 KiB SB 容量中。外部内存与内部 SB 不是同一个地址空间；外部地址是 byte address，SB 客户端使用 64-bit word address。

**图中节点说明**

- `EXT`：SoC 外部系统存储，保存命令流、IFM、Weight、Bias/Scale 和 OFM 张量。
- `RB`：DMA Read Buffer，暂存 AXI 读返回数据；它不属于 Shared Buffer。
- `CMD`：命令解析及 Stripe/Block 配置路径，消费命令流并形成执行配置。
- `IFW`：IFM Unpack 与 SB Writer，整理外部 IFM 数据并写入 IB。
- `WD`：Weight Decoder 及其 bit buffer，消费压缩权重流并生成解码权重。
- `BS`：Bias/Scale 参数读取和供给路径。
- `M2M`：独立内存搬运路径，可涉及外部数据及内部 SB 写请求。
- `SBUF`：当前 Core 的 Shared Buffer，包含 IB、AB、OB 和 LUT 对应存储区域。
- `IB0/IB1`：输入缓冲逻辑半区，保存 MAC/AO 使用的输入数据。
- `AB0/AB1`：累加结果缓冲，保存 partial sum 或最终累加值。
- `OB0/OB1`：输出缓冲逻辑半区，暂存 AO 打包后的输出。
- `LUT`：AO 激活函数查表数据所在的 SB 区域。
- `WBUF`：WD 解码后权重寄存器组；不是 Shared Buffer SRAM。
- `AI`：MAC 输入侧，读取 IFM 并组织计算阵列输入。
- `DPU`：乘法/局部归约计算单元及其局部累加寄存器。
- `ADD`：Adder Array，将局部结果与 AB 中已有累加值组合。
- `AO`：输出处理路径，执行缩放、激活等后处理。
- `PACK`：OFM SB Reader、Pack 和写 FIFO，组织外部输出格式并发起写回。

**图中每条有向边说明**

- `EXT → RB`：外部存储通过 AXI R 通道返回命令、IFM、Weight、Bias 等读数据；RB 按 DMA 通道和请求 ID 暂存。
- `RB → CMD`：提供命令字节，Command Parser 将其解析为控制配置。
- `RB → IFW`：提供 IFM payload，IFM 路径按布局/精度整理后写入 IB。
- `RB → WD`：提供压缩 Weight bitstream，WD 对其解码。
- `RB → BS`：提供 Bias/Scale 参数流，供 AO 参数路径解释和使用。
- `RB → M2M`：提供 M2M 读任务的源数据，M2M 对齐后可送往写路径。
- `IFW → IB`：写入整理后的 IFM word；接收端 IB 保存供计算读取的数据。
- `WD → WBUF`：将解码权重装入专用权重寄存器组，供 MAC AI/DPU 使用。
- `IB → AI`：向 MAC AI 提供当前 Block 的输入数据。
- `AI → DPU`：将组织后的输入操作数送入乘法/局部归约数据通路。
- `WBUF → DPU`：向计算单元提供权重操作数；图中简化了权重广播和 DPU lane 分配。
- `DPU → ADD`：传递局部乘积归约结果，供 Adder Array 处理。
- `ADD → AB`：将累加结果写入 AB；具体读改写/端口分配依赖精度和 MAC 配置。
- `AB → ADD`：取回已有 Partial Sum，供后续输入通道或子任务继续累加。
- `AB → AO`：提供完成累加的输出值，进入缩放和激活处理。
- `IB → AO`：在 elementwise 等需要输入数据的操作中提供 AO 输入；不是普通 Conv2D 的必经数据边。
- `BS → AO`：提供 Bias、Scale、Shift 等后处理参数。
- `LUT → AO`：提供激活查表数据。
- `AO → OB`：将后处理输出按输出精度打包并写入 OB。
- `OB → PACK`：DMA Reader 从已发布的 OB 半区读取输出 word。
- `PACK → EXT`：经 Pack/写 FIFO 和 AXI W 通道写回外部系统存储。
- `M2M → SBUF`：表示 M2M 的内部 SB 写请求路径；不是 M2M 所有任务都必然写入 SB。

**图示边界**：这是跨模块的逻辑数据路径图，不是完整 RTL 实例连接图。图中省略了 TSU/Command Controller 对各任务的控制握手、AXI 仲裁、SB 端口仲裁、valid/ready 反馈和各模块内部 FIFO。`ADD ↔ AB` 在图中拆成两个方向，分别表示读出旧累加值和写入更新值。

## 3. Shared Buffer 物理组织

`[RTL]`：`ethosu65/verilog/ethosu65_pkg.sv:54–58,242–274,316–353`。

单核 256-MAC 配置：24 个物理 Bank，每 Bank 256 × 64 bit = 2 KiB。48 个逻辑 Bank，每个 128 × 64 bit = 1 KiB。总计 48 KiB；双核总计 96 KiB，但不能把两个 Core 的 SB 当作一个统一地址空间。

| 项目 | 数值 |
|---|---:|
| 物理 Bank | 24 |
| 物理 row | 256 |
| 逻辑 Bank | 48 |
| 逻辑 row | 128 |
| word address 位宽 | 13 |
| 有效 word address | 0–6143 |
| MAC IFM 读端口 | 4 |
| MAC AB 读/写端口 | 各 5 |
| AO 通用读端口 | 5 |
| AO LUT 读端口 | 1 |
| DMA 读/写端口 | 各 1 |
| AO 写端口 | 1 |

按 256-MAC/Core 配置，读客户端端口数为 4 个 MAC IFM + 5 个 MAC AB + 5 个 AO 通用读 + 1 个 AO LUT 读 + 1 个 DMA 读 = 16；写客户端端口数为 5 个 MAC AB + 1 个 AO 写 + 1 个 DMA 写 = 7。它们通过 Bank mask 汇入物理 Bank；每个物理 Bank 的 generic RAM model 是 1R1W，而不是 16R7W。

### 3.1 地址转换

```text
word_addr = logical_bank * 128 + logical_row
physical_bank = word_addr >> 8
physical_row  = word_addr & 255
logical_bank  = word_addr >> 7
logical_row   = word_addr & 127
```

| 物理 Bank | 逻辑 Bank | word 地址区间 | byte 等效区间（非 CPU 地址） |
|---:|---|---|---|
| 0 | 0,1 | 0–255 | 0x0000–0x07ff |
| 1 | 2,3 | 256–511 | 0x0800–0x0fff |
| 16 | 32,33 | 4096–4351 | 0x8000–0x87ff |
| 17 | 34,35 | 4352–4607 | 0x8800–0x8fff |
| 23 | 46,47 | 5888–6143 | 0xb800–0xbfff |

13 位地址字段可以编码 8192 个数值，但单核 256-MAC 配置只有 24 × 256 = 6144 个有效物理 word（0–6143）。超出该范围的编码不能解释为额外可用 SRAM。

## 4. SRAM Memory Map 与配置边界

### 4.1 哪些区域固定，哪些可配置？

```mermaid
flowchart LR
  OB["Physical Bank 0：OB 固定区域"]
  IBBASE["Logical Bank 2：IB 固定起点"]
  IB["IB 可用区域：由 IFM Block footprint 决定"]
  END["IFM_IB_END：Stripe 边界配置"]
  GAP["未分配/可规划区域"]
  ABSTART["AB_START：AB 起点配置"]
  AB["AB 可用区域：受格式和端口 mask 限制"]
  LUT["Physical Bank 23：AO LUT 读端口目标"]
  OB -->|"Bank 0 作为 OB 区域"| IBBASE
  IBBASE -->|"逻辑 IB 起点之后规划输入区"| IB
  IB -->|"IB footprint 的规划边界"| END
  END -->|"边界之间可能存在未使用空间"| GAP
  GAP -->|"软件选择 AB 起点"| ABSTART
  ABSTART -->|"按累加格式生成 AB 地址"| AB
  AB -->|"规划时避开实际 LUT 占用/端口限制"| LUT
```

图为使用 LUT 时的典型规划关系，不是固定比例分区；Bank 23 的实际占用取决于激活配置及软件规划。MAC IFM 读资格只覆盖物理 Bank 1–16，不能因为 IB_END 设置较大就突破端口 mask。

| 配置/常量 | 含义 | 单位 |
|---|---|---|
| `SB_OB_BASE_ADDR=0` | OB 起点 | word |
| `SB_OB_LENGTH=128` | 每半 OB 长度 | word |
| `SB_IB_LOGICAL_BANK_OFFSET=2` | 第一输入起点 | logical bank |
| `ifm_ib_end` | 软件声明的 IB 边界，参与跨 Stripe 判定 | logical bank |
| `ifm2_ib_start` | 第二输入起点 | logical bank |
| `ab_start` | AB 起点 | logical bank，MAC 路径取高位除 2 |
| `acc_format` | F16/I32/I40 累加布局 | 枚举 |

`[RTL]`：`ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv:254,274,285` 将命令参数存入 Stripe 配置；`ethosu65_cc/verilog/ethosu65_cc_cmd_parser_pkg.sv:113,137` 定义 IFM_IB_END=0x10d、AB_START=0x12d 的命令编码。这里是命令编码，不是 CPU MMIO 字节偏移。

**图中节点说明**：`OB` 是固定在物理 Bank 0 的输出区；`IBBASE` 是逻辑 Bank 2 的输入区起点；`IB` 是根据输入 Block 的地址映射占用的逻辑 Bank 范围；`END` 是 Stripe 配置中的 IFM_IB_END 边界值；`GAP` 表示规划后可能空闲的区域；`ABSTART` 是软件配置的累加区起点；`AB` 是按累加格式和端口访问规则生成地址的区域；`LUT` 表示 AO LUT 读端口被固定映射到的物理 Bank 23。

**图中每条有向边说明**：`OB → IBBASE` 仅表达存储规划中 OB 与 IB 起点的位置关系，不表示数据由 OB 流向 IB；`IBBASE → IB` 表示 IB 从固定逻辑起点开始按 Block footprint 占用；`IB → END` 表示软件用 IFM_IB_END 描述输入区边界；`END → GAP` 表示边界之后可能存在未使用空间；`GAP → ABSTART` 表示软件可在规划空间内选择 AB 起点；`ABSTART → AB` 表示 AB 的实际地址由该起点及格式相关地址计算产生；`AB → LUT` 表示 AB 规划必须考虑 LUT 读取目标及 bank 资格，箭头不是 AB 数据写入 LUT。

**图示边界**：本图表示一种典型的地址规划关系，不是所有合法配置都必须形成连续的 OB/IB/GAP/AB/LUT 分区。特别是 Bank 23 被 LUT 读端口选中，不等于该 Bank 在任何时候都被整个 LUT 永久占满。

### 4.2 为什么 IFM 只配结束，AB 只配开始？

IB 的开始位置固定为 logical bank 2，DMA writer 和 MAC 使用内部坐标映射，不需要每个任务再提供 IB_BASE。AB 的开始位置由软件决定，后续地址由输出 Block 坐标与累加格式生成。IFM_IB_END 在已追踪的 TSU 路径用于新旧 Stripe 的边界判断，并不是每次 SRAM 请求的 bounds-check 寄存器。

`[推断]`：这种设计用较少的配置字段表达可变分区；软件负责容量与布局合法性，硬件负责实际寻址和生命周期。不能由此推断 AB 从起点开始可以无限使用全部剩余 Bank，必须满足端口 mask、格式布局及 LUT 保留要求。

## 5. Bank 访问矩阵与冲突机制

`[RTL]`：`ethosu65/verilog/ethosu65_pkg.sv:416–474`。以下 Bank 编号均为物理 Bank。

| Client | 可访问 Bank |
|---|---|
| MAC IFM（4 路） | 1–16 |
| MAC AB R/W port 0 | 7, 8, 11, 12, 13, 14, 15, 16, 19, 20 |
| MAC AB R/W port 1 | 9, 10, 13, 14, 15, 16, 17, 18, 21, 22 |
| MAC AB R/W port 2 | 11, 12, 17, 18, 19, 20 |
| MAC AB R/W port 3 | 13, 14, 19, 20, 21, 22 |
| MAC AB R/W port 4 | 21, 22 |
| AO read port 0 | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20 |
| AO read port 1 | 9, 10, 13, 14, 15, 16, 17, 18, 21, 22 |
| AO read port 2 | 11, 12, 17, 18, 19, 20 |
| AO read port 3 | 13, 14, 19, 20, 21, 22 |
| AO read port 4 | 21, 22 |
| AO write | 0 |
| AO LUT read | 23 |

### 5.1 Bank Controller 不是动态仲裁器

`sb_ram_ctl.sv:70–105` 对命中 Bank 的有效读地址按位 OR；写地址和写数据也按位 OR。举例：同一 Bank 同周期两个读请求分别访问 row 3、row 5，则合并地址为 7，而不是先读 3 再读 5。两个客户端读同一地址则可以得到同一数据（仍需端口路由合法）。不同数据的同时写入同一 Bank 更危险。

因此：

- 不同 Bank 的访问可并行；同一 Bank 不同地址的两个读或两个写不能靠此控制器自动仲裁。
- 同 Bank 一读一写由 1R1W 结构支持；同地址读写语义仍需验证具体 RAM 模型和工艺宏。
- `ethosu65_dma/verilog/ethosu65_dma_sbw_arb.sv` 对 DMA 写客户端另有仲裁，不代表 SB 本身存在全局冲突仲裁。
- 不合法的 Bank mask 会屏蔽该路径；不能把它当成带异常报告的通用访问权限检查。

`[推断]`：用静态布局、固定 swizzle 和上游资源握手替代复杂交叉开关/仲裁，以面积和时序换取软件配置约束。

## 6. IB：地址交错与容量计算

`shared/verilog/ethosu65_shared_pkg.sv:192–283` 提供 DMA writer 和 MAC 共用的 IFM 寻址函数。对 INT8、2×2 uBlock、stride=1：

```python
SY = (W + 1)//2
SZ = SY*((H + 1)//2)
L = x//2 + y//2*SY + c//8*SZ
T = x%2 + 2*((y%2) ^ ((x//2)%2))
logical_bank = 2*(T + 4*(L//128)) + ib_start + ib_sel
word_addr = logical_bank*128 + L%128
```

INT16 时 channel group 为 4，INT32 为 2；stride=2 时 bank type 还需要使用 RTL 中的 stride 修正逻辑。不能直接套用 INT8 公式。

### 6.1 示例：6×6×32 IFM Block

SY=3，SZ=9，每个空间类型的 L 取值 0–35，单个 IB 使用 4 个逻辑 Bank，每个占 36 words。有效数据 6×6×32=1152 B，实际布局覆盖的 Bank 预留空间为 4 KiB/半缓冲，两半为 8 KiB。每个半缓冲的有效占用率为 28.125%。这是按完整 Bank 组预留的推演，不是编译器实际分配结果。

| 空间位置 | IB0 physical bank/row | IB1 physical bank/row |
|---|---|---|
| (0,0,c=0) | 1/0 | 1/128 |
| (1,0,c=0) | 2/0 | 2/128 |
| (0,1,c=0) | 3/0 | 3/128 |
| (1,1,c=0) | 4/0 | 4/128 |
| (0,0,c=8) | 1/9 | 1/137 |

```mermaid
flowchart LR
 subgraph P[物理 Bank 1–4，每 Bank 2 KiB]
  R0[Rows 0–127：IB0]
  R1[Rows 128–255：IB1]
 end
 DMA[DMA Writer] -->|"写入 IB1 对应 row 区间"| R1
 R0 -->|"读取 IB0 对应 row 区间"| MAC[MAC AI]
```

**节点说明**：`P` 表示物理 Bank 1–4 的范围；`R0` 是每个 Bank 的 row 0–127，作为 IB0 的一组 row 区间；`R1` 是 row 128–255，作为 IB1 的另一组 row 区间；`DMA` 是 IFM DMA 的 SB Writer；`MAC` 是 MAC AI 的 IFM 读取端。

**边/方向说明**：`DMA → R1` 表示 DMA Writer 将当前输入数据写到 IB1 所在的 row 区间；`R0 → MAC` 表示 MAC AI 从 IB0 所在 row 区间读取输入。这里没有画 `MAC → R0` 或 `R1 → DMA`，因为数据读写方向分别由实际客户端发起。

**图示边界**：示意图只画出一个 IB0/IB1 的物理 row 分割概念；真实地址还包含 logical bank、physical bank、row、uBlock swizzle 和 precision/stride 影响。

IB Ping-Pong 并不是两套物理 SRAM。DMA 可写 IB1，同时 MAC 读 IB0，因为两者使用不同 row，且物理 Bank 支持独立读写。

### 6.2 容量估算程序

对普通 INT8 2×2 布局，可用如下公式估算覆盖范围（不含特殊格式、IFM2、硬件维度约束）：

```python
from math import ceil

def ib_footprint(h, w, c, bits=8):
    assert bits in (8, 16, 32)
    words_per_spatial_bank = ceil(h/2)*ceil(w/2)*ceil(c/(64//bits))
    groups = ceil(words_per_spatial_bank/128)
    return dict(payload=h*w*c*bits//8,
                groups=groups,
                logical_banks_both=8*groups,
                reserved_bytes=8192*groups,
                ib_end=2+8*groups)
```

例如 12×12×32 INT8：每空间 Bank 144 words，需要两个 Bank group，双缓冲覆盖 16 KiB，而有效输入仅 4608 B/半缓冲。这里 IB_END 按排他边界规划；实际命令合法性仍需编译器验证。

## 7. IB 生命周期与复用

`[RTL]`：`ethosu65_dma/verilog/ethosu65_dma_ifm_sb_writer.sv:403–537,629–637,741–743`，`ethosu65_mac/verilog/ethosu65_mac_ai.sv:918–936`，`ethosu65_cc/verilog/ethosu65_cc_tsu_traversal.sv:365–404`。

```mermaid
stateDiagram-v2
  [*] --> Available
  Available --> Filling: sb_cfg_valid 且目标 IB available，IFM writer 接受任务
  Filling --> Published: 最后一个 SB word 写入，sb_cfg_ready / ib_release 握手完成
  Published --> Consuming: MAC AI 或 AO 看到对应 IB valid 并开始消费
  Consuming --> Available: 最终 consumer ready，valid 清除
  Consuming --> Published: 仍有后续 consumer/复用任务，数据继续保留
```

| 信号 | 精确职责 |
|---|---|
| `ib_sel` | 当前输入半缓冲编号 |
| `ib_release` | Block 配置握手时允许发布对应 IB 的 AI/AO valid；双输入 elementwise 的第一输入配置不会提前发布，第二输入配置才满足发布条件 |
| `ib_mac_release` | MAC 遍历结束时是否允许归还该 IB |
| `ib0/1_ai_valid` | 对 MAC 输入有效 |
| `ib0/1_ao_valid` | 对 AO 输入有效 |
| `ib0/1_*_ready` | consumer 消费结束反馈 |
| `i_ib_available` | 对应半缓冲的 AI/AO valid 均已清除，DMA writer 才可开始下一次填充 |

注意两个 release 字段语义不同，不能都翻译成“释放 SRAM”。DMA writer 还跟踪 AI/AO active，禁止两个消费路径以不安全方式交叠。MAC 在选定 IB 无 valid 时等待，零尺寸 IFM 有特殊处理。

**生命周期图节点说明**：`[*]` 是状态图初始伪状态；`Available` 表示对应 IB 的 AI/AO valid 均清零，可被 DMA 重新填充；`Filling` 表示 IFM Writer 正在向该 IB 写入 word；`Published` 表示 Writer 已满足最后 word/config 握手条件并将 valid 发布给消费端；`Consuming` 表示 MAC AI 或 AO 通过 valid/ready 协议使用该 IB。

**生命周期图边/方向说明**：`[*] → Available` 表示复位后的概念初态；`Available → Filling` 表示目标 IB 空闲且 Writer 接受该 Block 配置；`Filling → Published` 表示最后一个 SB word 写入条件满足，`sb_cfg_ready_o` 与 `sb_cfg_valid_i` 握手，并且 `ib_release` 允许发布相应 AI/AO valid；`Published → Consuming` 表示消费者观察到 valid 后开始使用；`Consuming → Available` 表示最终 consumer ready 清除该半缓冲 valid；`Consuming → Published` 表示还有另一 consumer 或复用关系尚未结束，数据必须继续保持有效。

**图示边界**：这是将多组 valid/ready 位抽象成的生命周期状态图，不是 RTL 中存在的单一 FSM。RTL 的 valid 分阶段寄存、AI/AO active 互斥和多 consumer ready 逻辑应以 `ethosu65_dma/verilog/ethosu65_dma_ifm_sb_writer.sv:391–537` 为准。

### 7.1 单 IB 复用与双 IB 复用

设 D 为整个 IFM depth，S 为当前 IFM depth 切割步长。TSU 内部先将深度和步长转换为相应的 8-channel 计数单位，再由 RTL 比较 `ifm_depth_m1 >> 4` 或 `ifm_depth_m1 >> 3` 与 `i_ifm_z_div8_stp_m1`。因此不能脱离配置宽度和 m1 编码，把比较直接写成未取整的 D 与 S。

| 条件（普通 Conv，无 kernel 分解） | 结果 |
|---|---|
| 输入深度不超过一个切分段（由 `i_ib_reuse_one_buffer` 的 m1 比较判定） | 单 IB 复用：跨 OFM channel group 保留同一半 IB；`ib_sel` 不在每个 group 都切换 |
| 输入深度超过一个、但不超过两个切分段（由 `i_ib_reuse` 判定） | 双 IB 复用：两个半缓冲分别保存不同 depth 分段，后续任务可跳过重复 IFM DMA |
| 输入深度超过两个切分段 | 该组跨 OFM channel group 的 IFM 复用条件不成立 |

`skip_dma_ifm_o = i_ib_reuse && !i_ofm_z_is_first`。`ib_mac_release` 在复用情况下延迟到最后 OFM channel group。`ib_sel` 在单缓冲复用情况下也不在每次任务都切换。

示例 D=64、S=32、Cout=32、OFM Block depth=16：同一个空间区域需要四个 partial task；前两个任务填充 IB0/IB1，后两个任务复用。实际端口有效与退役时序由 handshake 决定。

## 8. AB：累加器存储、物理 Bank 交错与释放

AB 不保存最终 INT8，而保存 I32/I40 或其他格式的中间结果。对于一个 4×4×16 输出区域，逻辑累加量为 256 个元素：I32=1024 B，I40=1280 B。双缓冲的有效数据量分别为 2048/2560 B，实际 Bank 预留可能远大于有效字节数。

`[RTL]`：`ethosu65_mac/verilog/ethosu65_mac_adder_array.sv:590–740,1620–1685`。256-MAC 路径先计算：

```text
L = x + y*block_width + floor(z/8)*block_width*block_height
G = floor(L/256)
row = L mod 256
base_bank = G*4*factor + floor(ab_start/2) + acc_buf_sel
factor = 1 (F16) or 2 (I32/I40)
```

对 256-MAC 配置，I32/F16 的 Adder Array 地址分支与 I40 分支并不相同；AO reader 也按格式生成独立请求地址（`ao_sbr_ab.sv:431–536`）。因此上式只能作为 256-MAC 路径的地址构成概览，不能视为所有精度、所有 MAC 配置通用的最终 Bank 地址公式。不能用一个紧密连续的 byte array 代替 AB 的真实物理布局。

### 8.1 可计算的 I32 示例

选取示意 `AB_START=34`，按 `ethosu65_ao/verilog/ethosu65_ao_sbr_ab.sv` 的地址计算，`ab_start/2` 参与物理 Bank 起点计算。以下只展示将四个连续累加 Bank 分组映射到物理 Bank 的算术结果，不代表端口 mask 或编译器布局验证已经通过：

| Buffer | Bank 序列 | Row |
|---|---|---|
| AB0 | 17,19,21,23 | 0 |
| AB1 | 18,20,22,24 | 0 |

**这个例子只用于揭示 Bank 编号越界风险**：24 个物理 Bank 的编号为 0–23，因此 Bank 24 不存在；同时，实际每个读端口还受 `SB_VALID_MAC_ACC_PORTS` mask 限制。将 AB_START 改为 24 后得到的 Bank 序列仍必须逐端口检查 mask，不能据此宣称配置合法。LUT 使用 Bank 23 作为读目标，AB 的可用范围还需结合实际 LUT 内容和调度验证。

### 8.2 两级累加与 AB 双缓冲

```mermaid
flowchart LR
 DPU[DPU 局部累加] --> ADD[Adder Array]
 ADD -->|"写入当前 selector 选中的 partial sum"| A0[AB0: Partial Sum]
 A0 -->|"读取已有 partial sum 回到 Adder Array"| ADD
 ADD -->|"写入当前 selector 选中的 partial sum"| A1[AB1: Partial Sum]
 A1 -->|"读取已有 partial sum 回到 Adder Array"| ADD
 A0 --> AO[AO 后处理]
 A1 --> AO
```

跨 Cin 与 subkernel 的 partial task 不切换 AB，只有 `output_enable` 对应的最终计算任务完成才切换。MAC AI 在 `i_trav_done && i_output_enable` 时切换 selector 并设置等待标志；Adder Array 在实际 block done 时发布对应 acc valid。AO 读完返回 `acc*_ready`（`ethosu65_ao/verilog/ethosu65_ao.sv:437–441`），MAC 才允许复用该 AB。AI 发完地址不等于结果已写完。

**图中节点说明**：`DPU` 是局部乘积/归约数据产生端；`ADD` 是 Adder Array；`AB0`、`AB1` 是两组累加缓冲逻辑目标；`AO` 是读取完成累加值并进行后处理的模块。

**图中每条有向边说明**：`DPU → ADD` 传递局部归约结果；`ADD → AB0` 和 `ADD → AB1` 分别表示 Adder Array 根据当前累加缓冲选择写入对应 AB；`AB0 → ADD` 和 `AB1 → ADD` 分别表示后续累加任务从相应 AB 读出旧 partial sum；`AB0 → AO` 和 `AB1 → AO` 分别表示完成累加的缓冲内容被 AO 读取。

**图示边界**：`ADD ↔ AB0/AB1` 是读、写两个方向的逻辑关系，不表示同一时刻必然同时读写同一 Bank。实际请求端口、Bank selector、valid 和 ready 由累加格式与调度决定。

AB 的两份 buffer 位于交错物理 Bank，不同于 IB 在同一物理 Bank 的两个 row 区域。这样可以减少 MAC 对下一组 AB 的读改写与 AO 读取上一组 AB 之间的端口竞争。此动机为推断。

## 9. OB：固定输出缓冲与流式写回

`[RTL]`：`ethosu65_ao/verilog/ethosu65_ao_sbw.sv:91–105,164–177,239–249,281–290`；`ethosu65_dma/verilog/ethosu65_dma_ofm_sb_reader.sv:312–337`。

OB 固定在物理 Bank 0；两个逻辑 half 各 128 words=1024 B。AO 将 INT8/16/32 输出打包成 64-bit word；地址顺序随精度改变。当半缓冲达到 128 个 64-bit word 的边界，或当前输出段以 `last` 提前结束时，相应 OB full/valid 被置位；AO 的写地址切换到另一半。DMA Reader 只有在目标半缓冲 valid 且自身能接受读请求时才发起 SB 读取；当该半缓冲最后一个 word 被 Reader 读出，`ob*_ready` 反馈清除 full，AO 才能复用该半缓冲。

```mermaid
sequenceDiagram
 participant AO
 participant O as OB0 / OB1
 participant D as DMA Reader / FIFO
 participant M as External Memory
 AO->>O: 填充 OB0
 AO->>O: OB0 full / valid
 O->>D: reader 消费 OB0
 AO->>O: 填充 OB1
 D-->>AO: OB0 ready / 归还
 D->>M: AXI AW/W
 M-->>D: B response
```

关键区别：OB 释放表示该半缓冲的最后一个 word 已经被 DMA Reader 从 SB 取出，不表示数据已经写到外部内存。外部 AXI B response 由 DMA 写路径另行跟踪；不能将 OB ready 当成 CPU 可读 OFM 的完成通知。大于 1 KiB 的输出 Block 可以分段流式通过 OB，而不必全部保存在 OB 内。

**时序图参与者说明**：`AO` 生成后处理输出；`OB0/OB1` 表示两个逻辑输出半缓冲；`DMA Reader/FIFO` 从 OB 读取并缓存输出数据；`External Memory` 接收最终 AXI 写事务。

**时序图消息/方向说明**：`AO → OB` 的“填充 OB0/OB1”表示 AO 写入相应半缓冲；`AO → OB` 的“full/valid”表示 AO 写端达到半缓冲结束条件并发布 valid；`OB → DMA Reader/FIFO` 表示 Reader 读取该半缓冲的输出 word；`DMA Reader/FIFO → AO` 的 ready 反馈表示该半缓冲的最后一个 word 已被读取，可以清除 full 并复用；`DMA Reader/FIFO → External Memory` 表示数据经 AXI AW/W 写出；`External Memory → DMA Reader/FIFO` 的 B response 表示外部从设备返回写响应。

**图示边界**：图中 `AO` 对 `OB` 的填充与 `DMA Reader` 对另一半 OB 的读取可以重叠，但图没有声明固定周期；OB ready 与 AXI B response 是两个不同的完成事件。

## 10. Weight Buffer、LUT 与其他独立存储

`wd_buffer.sv:42–84`：每组 WD 有 8 个寄存器 Bank，每 Bank 4×UBLK_DEPTH=32 个 9-bit weight 元素。单组物理逻辑位数 8×32×9=2304 bit（288 B 等效）；两组 576 B 等效，不含控制和解码位流缓冲。普通 INT8 卷积使用八个 Bank 的填充序列；Depthwise 最后 Bank index=0，其他精度路径为 3。`wd_buffer_wrapper.sv:64–114` 根据 filled pulse 翻转生产 selector。该存储是 RTL 寄存器数组，不能直接称为 SRAM macro。

`[推断]`：权重解码后的高并行读带宽不适合挤占共享 SB 的访问资源，因此采用专用寄存器缓冲及广播。

`ao_act_lut.sv:164–174` 固定 LUT 读目标为最后物理 Bank（23）。INT8 下 byte offset 由 LUT selector 与 8-bit 输入索引组成，一个表可对应 256 B，8 个 selector 共覆盖 2 KiB。其他精度存在不同地址选择和插值逻辑。LUT 读端口的 bank mask 固定指向物理 Bank 23，但 LUT 实际索引范围和 AB 是否可能与该 Bank 的其他 row 共存，必须结合 AO LUT 地址和 AB 地址同时检查；本文没有证明两者可安全共享。

DMA RB 的单核 7.25 KiB 与 OFM Write FIFO 另见 [DMA Wiki](03-DMA-Engine-rebuilt.md)。这些存储解决 AXI 在途事务与反压，不能替代 IB/AB/OB。

## 11. 跨 Stripe 的存储重配置与生命周期

`ethosu65_cc/verilog/ethosu65_cc_tsu.sv:255`：

```systemverilog
assign i_start_new_stripe = i_stripe_cnt != (STRIPE_IDX_W+1)'(2) ||
    i_stripe_cfg_vals[i_prev_stripe].ab_start >=
    i_stripe_cfg_vals[i_curr_stripe].ifm_ib_end;
```

两个 Stripe 同时存在时，旧 Stripe 的 AB 起点不得低于新 Stripe 的 IB 边界，否则新 Stripe 启动受阻。例：旧 AB_START=30，新 IB_END=26，满足该比较；若新 IB_END=34，则不满足。这里只说明这一比较条件，不代表其他依赖全部满足，也不是完整的所有 Buffer 重叠检查。

**图中节点说明**：`N` 是新 Stripe 配置输入；`C` 是 RTL 中旧 AB 起点与新 IFM_IB_END 的比较；`W` 是边界条件不满足时的等待；`D` 是其他 Block dependency/资源条件检查的抽象节点；`I` 是 TSU 分发任务；`M` 是 MAC 配置切换安全条件；`S` 是等待 MAC pipeline 的状态；`R` 是后续执行阶段。

**图中每条有向边说明**：`N → C` 将新旧 Stripe 的边界字段送入比较；`C → W` 表示 `ab_start >= ifm_ib_end` 条件不成立时等待；`W → C` 表示等待后重新检查边界；`C → D` 表示边界条件满足后还要检查其他依赖；`D → D` 表示依赖未满足时继续等待/重试；`D → I` 表示依赖满足后允许分发；`I → M` 表示分发后仍需满足 MAC 配置切换约束；`M → S` 表示 pipeline 条件不安全时停顿；`S → M` 表示等待后重试安全条件；`M → R` 表示 MAC 配置切换条件满足，允许执行。

**图示边界**：只有 `C` 对应的边界比较有本节引用的直接 RTL 依据；`D` 和 `M` 是把其他依赖与 MAC stall 抽象到图中的概念节点，不是 `ethosu65_cc_tsu.sv` 内同一段代码实现的单一状态机。MAC stall 的配置字段见 `ethosu65_mac/verilog/ethosu65_mac_ai.sv:360–368`。

`ethosu65_mac/verilog/ethosu65_mac_ai.sv:360–368` 另有配置改变时的 stall：ab_start、operation、ifm precision、resampling、acc format、avg pool same pad 发生改变且 stall counter 非零时阻止新 block valid。硬件不是每次改寄存器就立即让后续请求使用新格式。

```mermaid
flowchart TD
  N["新 Stripe 配置"] -->|"读取新旧 Stripe 的 AB_START / IFM_IB_END"| C{"旧 AB 与新 IB 边界允许？"}
  C -->|"No：边界比较不满足"| W["等待旧 Stripe 资源释放"]
  W -->|"重新检查启动条件"| C
  C -->|"Yes：边界比较满足"| D{"Block dependency 与其他资源允许？"}
  D -->|"No：依赖未满足"| D
  D -->|"Yes：可分发 Block"| I["分发任务"]
  I -->|"请求 MAC 使用新配置"| M{"MAC 配置切换是否安全？"}
  M -->|"No：pipeline 尚未排空"| S["等待 MAC pipeline"]
  S -->|"pipeline 条件变化后重试"| M
  M -->|"Yes：配置切换条件满足"| R["执行"]
```

## 12. 完整 Conv2D 示例：存储生命周期

示例：IFM 16×16×64，OFM 16×16×32，3×3 SAME，stride1，INT8，OFM Block 4×4×16，IFM depth step32，I32 accum。选内部输出区域 x=4..7,y=4..7，对应输入 x=3..8,y=3..8。以下仅是逻辑工作量与事件依赖，不宣称此完整配置经过编译器验证。

| Task | Cout | Cin | IB | AB | 输出 | 
|---|---|---|---|---|---|
| B0 | 0–15 | 0–31 | IB0 首次填充 | AB0 初始化并累加 | 无 |
| B1 | 0–15 | 32–63 | IB1 首次填充 | AB0 继续累加 | AO 可消费 AB0 |
| B2 | 16–31 | 0–31 | IB0 复用、最终归还 | AB1 初始化并累加 | 无 |
| B3 | 16–31 | 32–63 | IB1 复用、最终归还 | AB1 继续累加 | AO 可消费 AB1 |

```mermaid
sequenceDiagram
 participant D as DMA IFM
 participant I as IB0 / IB1
 participant M as MAC
 participant A as AB0 / AB1
 participant O as AO
 participant W as OB / OFM DMA
 D->>I: 填 IB0: Cin 0–31
 I->>M: B0
 D->>I: 填 IB1: Cin 32–63
 M->>A: AB0 partial
 I->>M: B1
 M->>A: AB0 final valid
 A->>O: Cout 0–15
 I->>M: B2 复用 IB0
 M-->>D: 归还 IB0
 M->>A: AB1 partial
 O->>W: OFM 256 B
 O-->>A: 归还 AB0
 I->>M: B3 复用 IB1
 M-->>D: 归还 IB1
 M->>A: AB1 final valid
 A->>O: Cout 16–31
 O->>W: OFM 256 B
 O-->>A: 归还 AB1
```

| 数据 | 有效数据量（内部区域） | 实际生命周期 |
|---|---:|---|
| IFM 每半 | 1152 B | 两个不同 Cout group 消费 |
| IFM 两半 | 2304 B | 保留至 B2/B3 分别消费完 |
| Weight 每 partial task | 3×3×32×16=4608 B 未压缩 | 分多次 WD 填充/消费 |
| AB 每组 | 1024 B | B0+B1 或 B2+B3 |
| Bias/Scale | 每 Cout 参数 | AO 使用，格式需另核实 |
| OFM 每组 | 256 B | OB 分段至 DMA reader |

不复用 IFM 时四个 partial task 逻辑输入量为 4608 B；复用时为 2304 B，节省 50%。但不意味着总外部读带宽减半，因为 Weight、Bias 和 command 仍有访问，且真实 AXI 对齐、边界处理与压缩率未计入。

**时序图参与者说明**：`DMA IFM` 负责把输入数据写入 IB；`IB0/IB1` 保存两个 IFM depth 分段；`MAC` 执行四个 partial task；`AB0/AB1` 保存对应输出通道组的累加结果；`AO` 读取最终 AB 并做后处理；`OB/OFM DMA` 暂存并写回输出。

**时序图消息/方向说明**：`DMA IFM → IB` 的两次填充分别把 Cin 0–31、32–63 写入 IB0/IB1；`IB → MAC` 的 B0/B1/B2/B3 表示 MAC 使用相应输入分段；`MAC → AB` 的 partial/final 消息表示计算结果累加到当前 AB 并在最终任务后发布有效；`AB → AO` 表示 AO 读取最终累加结果；`AO → OB/OFM DMA` 表示后处理结果进入 OB 并由 DMA 读取；`MAC → DMA IFM` 的归还反馈表示 MAC 对对应 IB 的最终 consumer ready，DMA 才可复用；`AO → AB` 的归还反馈表示 AO 已读完该 AB，MAC 才可复用。

**图示边界**：该图是逻辑任务依赖示意，不是周期级流水图。原图中 B1 的 AO 读取、B2/B3 的 IB 复用以及 AB0/AB1 的切换依赖特定复用条件和 handshake；示例表格是工作量分组假设，不代表所有 compiler command stream 都会采用该顺序。实际可否并行应以 TSU、MAC 和 DMA 握手波形确认。

### 12.1 如果下一空间 Block 可以预取？

B2 完成最终 IB0 消费后，DMA 可以尝试向 IB0 写下一个空间区域输入，而 B3 仍在读取 IB1。若 AB0 尚被 AO 使用，下一次需占用 AB0 的 MAC 仍须等待。这表明 IB、AB、OB 的释放点分别控制不同流水阶段，不能用统一的 global busy 表达所有资源状态。

## 13. 是否支持 In-place 与跨算子片上直通？

当前已确认：AO 写入路径固定物理 Bank 0；MAC IFM 读 mask 排除 Bank 0；普通输入起点固定 logical bank 2。因此**正常 OB→下一 Conv2D 的 IB 不能仅通过让两个地址相等来实现零搬运**。若存在其他专用转移/旁路，需要另行追踪 M2M、debug 路径及命令调度；本文没有证明所有可能路径均不存在。

同一外部地址的 in-place 算子属于另一问题：需要保证旧输入所有消费者完成后才能覆盖。IB/AB/OB 局部握手并不能自动证明外部张量别名安全。编译器必须根据整个图的 live range、Block dependency 与实际访问范围做判断。跨算子直通将在第六专题单独验证。

## 14. 非法配置与自研 NPU 的设计考虑

| 风险 | U65 当前追踪证据 | 自研建议（非 U65 事实） |
|---|---|---|
| IB/AB overlap | 有跨 Stripe 单向边界比较 | 配置提交时做完整区间/布局验证 |
| Bank 越界 | 固定地址位宽、实际 Bank 数有限 | 明确非法地址错误与中断 |
| Bank mask 不匹配 | 静态端口资格 | 软件 checker + RTL assertion |
| 同 Bank 多读/多写 | OR 合并而非动态串行化 | 证明互斥或增加仲裁 |
| 覆盖未消费数据 | IB/AB/OB 独立 valid/ready | 每 buffer 显式 owner 与生命周期 |
| LUT 覆盖 | 固定 Bank 读取 | 激活启用时检查 LUT 活跃范围 |
| 配置变化过早 | TSU 及 MAC stall | 快照配置、分离任务上下文 |
| 任务错误/复位 | 本篇未完整验证 | 定义资源回收与错误中断语义 |

建议软件 configuration validation 不仅检查容量，还检查实际每个坐标映射到的 Bank/row、每个端口的 mask、双缓冲、数据类型及跨任务依赖。不能仅靠 `IB_END <= AB_START` 证明全部正确。对自研接口，可在 CONFIG 返回配置是否合法；运行期失败通过中断上报，无需为每个资源释放增加 CPU ACK 指令。

## 15. 性能与验证计划

单核 MAC IFM 4×64-bit 端口理论每拍 32 B；AB 5×64-bit 读及写各 40 B/拍；AO 通用读 40 B/拍，OB 写 8 B/拍；DMA SB 写 8 B/拍。实际吞吐取决于访问资格、调度与数据有效性，不能把所有峰值直接相加当作持续带宽。

| Test | 输入/条件 | 检查点 |
|---|---|---|
| IB swizzle | 6×6×32，四空间位置 | 地址唯一、Bank 分布、DMA 与 MAC 一致 |
| IB 双缓冲 | 同 Bank 不同 row 读写 | 无覆盖，正确反压 |
| IB 跨 Cout 复用 | D=S、D=2S、D>2S | DMA skip、最终 release |
| IFM2 | 两个非标量输入 | 第一输入完成不提前发布整个任务 |
| AB 多轮累加 | Cin 两分段及 kernel 分解 | 首次清除，后续累加，最终 valid |
| AB 压力 | AO 长时间阻塞 | 不覆盖仍有效 AB |
| OB 压力 | DMA reader 停顿 | 两半满后正确反压 |
| OB 大块 | 输出 >1024 B | 半缓冲轮转、无丢字节 |
| Bank 冲突 | 不同地址同时访问同 Bank | 验证约束/断言，不假设自动仲裁 |
| Stripe 重配置 | 新 IB_END 超过旧 AB_START | stall 并恢复 |
| LUT | 激活 LUT 与 AB 相邻 | 实际范围无覆盖 |
| 非法配置 | 越界、奇数 AB_START、mask 不匹配 | 记录实际行为，不预设硬件报错 |

建议首先建立地址枚举 checker，再进行 RTL 仿真：对于每个合法的 Block 配置，枚举 writer/reader 地址，检查数据一致性、有效范围、端口资格和同周期 Bank 冲突。周期模型须使用实际 handshake 事件与波形校准。

## 15.1 关键数值与推导的适用范围

为避免把示例容量误读为硬件固定分区，需明确以下口径：

1. **48 KiB Shared Buffer**：只适用于单核 256-MAC/Core 的 24 Bank × 256 row × 64 bit 配置；双核 96 KiB 是两个 Core 的资源总和，不意味着一个 Core 可寻址另一个 Core 的 SRAM。
2. **IB 半区预留字节数**：按公式估算时，`reserved_bytes` 是为逻辑 Bank 组预留的物理容量，不是实际 payload，也不代表编译器一定采用该分配。
3. **AB 的 I32/I40 字节量**：按元素位宽计算的逻辑 payload，不包含 bank interleave、对齐和端口访问造成的额外物理预留。
4. **OB 1 KiB/half**：由 `SB_OB_LENGTH=128` 个 64-bit word 得出；U8/U16/U32 输出的有效元素数不同，不能将 1 KiB 等同于固定数量的 Tensor 元素。
5. **端口数**：16 个读客户端端口和 7 个写客户端端口是 Shared Buffer wrapper 的客户端请求端口数；不是每个物理 Bank 同时拥有 16R/7W。每个 Bank 的 RAM 模型为 1R1W，且客户端能否访问某 Bank 受静态 mask 约束。
6. **Bank 冲突**：同 Bank 多个读地址或写地址在 `sb_ram_ctl` 中按位 OR 汇合；结果不是优先级仲裁，也不是请求排队。对同 Bank 同地址多读、同 Bank 一读一写及宏模型读写同址行为，必须区分逻辑控制与工艺 RAM 的具体语义。

## 15.2 图示与 RTL 证据的边界

本文的图分为三类：

- **模块/数据路径图**：用于说明跨模块的数据来源、目的地和处理顺序；不代表所有信号直接连线。
- **生命周期/状态图**：把多组 valid/ready 寄存器抽象成读者容易理解的资源状态；不代表 RTL 存在同名 FSM。
- **任务时序图**：表示事件依赖和资源交还；不代表精确周期数或真实 command stream 排程。

所有图中如出现双向读写关系，均拆成两条独立方向解释；反馈边说明由哪个消费者发起、对应哪个 valid/ready 或完成条件。

## 16. 源码定位索引

以下路径相对于本次 `logical(3).tar` 解压根目录 `logical/`；行号对应本次归档的静态源码。

| 文件 | 行号 | 证据 |
|---|---|---|
| `ethosu65/verilog/ethosu65_pkg.sv` | 54–58,242–274,316–474 | 容量、端口、固定区域、mask |
| `shared/verilog/ethosu65_shared_pkg.sv` | 192–283 | IB stride 与地址 swizzle |
| `ethosu65_sb/verilog/ethosu65_sb.sv` | 131–182,235–274,319–341 | 端口映射与返回路径 |
| `ethosu65_sb/verilog/ethosu65_sb_ram_ctl.sv` | 70–105 | OR 合并、Bank 访问 |
| `models/rams/generic/ethosu65_sb_ram.sv` | 36–55 | 1R1W model |
| `cc_tsu_reg_bank_stripe.sv` | 254,274,285 | 存储配置 |
| `cc_tsu_traversal.sv` | 365–404 | IB 复用及 selector |
| `cc_tsu.sv` | 255,555 | Stripe 重配置等待 |
| `ethosu65_dma/verilog/ethosu65_dma_ifm_sb_writer.sv` | 403–537,629–637,741–743 | IB 生产和占用管理 |
| `ethosu65_mac/verilog/ethosu65_mac_ai.sv` | 360–368,918–936,977–1012 | IB 释放、AB 切换与等待 |
| `ethosu65_mac/verilog/ethosu65_mac_adder_array.sv` | 590–740,1620–1685 | AB 地址与 valid |
| `ethosu65_ao/verilog/ethosu65_ao_sbr_ab.sv` | 404–536 | AB 消费地址 |
| `ethosu65_ao/verilog/ethosu65_ao.sv` | 437–441 | IB/AB 消费反馈 |
| `ethosu65_ao/verilog/ethosu65_ao_sbw.sv` | 164–177,239–249,281–290 | OB 写入、满状态、精度布局 |
| `ethosu65_dma/verilog/ethosu65_dma_ofm_sb_reader.sv` | 312–337 | OB 消费和归还 |
| `ethosu65_wd/verilog/ethosu65_wd_buffer.sv` | 42–84 | 解码权重存储组织 |
| `ethosu65_wd/verilog/ethosu65_wd_buffer_wrapper.sv` | 64–114 | WD 双缓冲 |
| `ethosu65_ao/verilog/ethosu65_ao_act_lut.sv` | 164–174 | LUT 固定 Bank 与地址 |
| `ethosu65_dma/verilog/ethosu65_dma_sbw_arb.sv` | 74–104 | DMA 写仲裁输出 |

## 17. 结论

U65 存储设计的核心不是简单增加 SRAM 容量，而是通过固定 OB、可配置 IB/AB 分区、不同的双缓冲物理布局、静态 Bank 资格及消费者释放协议，实现 DMA、MAC、AO 的并行。容量规划必须以实际 Bank 覆盖和端口约束为基础，不能只计算张量字节数。

`[待验证]`：编译器真实 AB_START/IB_END 分配规则、所有累加格式的完整地址枚举、同地址 1R1W 宏行为、非法配置的完整异常路径、跨算子内部直通和实测周期。上述示例没有宣称为可直接运行的 command stream。原前三篇 Wiki 未修改；本篇依据本地 RTL 归档和原始分析稿重构，未进行外部查询或上传。
