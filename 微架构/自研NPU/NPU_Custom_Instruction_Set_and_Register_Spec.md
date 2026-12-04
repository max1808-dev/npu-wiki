# NX NPU 自定义指令集与寄存器定义

> 本文依据《NPU RTL 分析项目：技术 Wiki 编写规范 v1.3》编写。设计决策以当前项目已经确认的 NICE + Register Configuration 方案 B 为基准；Arm Ethos-U65 RTL 作为寄存器组织和算子配置语义的参考，不代表新 NPU 必须复制其内部微架构。

## 文档信息

| 项目 | 内容 |
|---|---|
| 文档名称 | NX NPU Custom Instruction Set and Register Specification |
| 文档版本 | v0.1 |
| 文档状态 | 设计提案 / 待硬件接口评审 |
| 保密级别 | 内部保密 |
| 分析对象 | 基于 Nuclei NICE 接口的自定义 NPU 指令集、配置寄存器和执行状态接口 |
| 主要参考 RTL | Arm Ethos-U65 `ETHOSU65-ML006-r0p0-00eac0`，本次附件 `logical(4).tar` |
| 接口规范 | Nuclei NICE Extension；Nuclei NACC 文档仅作辅助参考 |
| 分析日期 | 2026-12-04 |
| 关联文档 | 01 System Architecture；02 MAC Microarchitecture；03 DMA Engine；04 Memory Architecture；05 Tiling and Data Reuse；06 Cross-Operation Dataflow；10 Quantization and Activation；Wiki 编写规范 v1.3 |

## 变更历史

| 版本 | 日期 | 修改内容 |
|---|---|---|
| v0.1 | 2026-12-04 | 建立 NX NPU 自定义指令集、NICE 编码约定、Arm 风格配置寄存器映射、任务提交和中断状态模型；标记尚待新 NPU RTL 确认的项目 |

## 1. 本文要解决的问题

本文定义 CPU 如何通过 Nuclei NICE 接口控制自研 NPU，以及 NPU 对软件公开哪些配置寄存器和执行状态。

需要回答以下问题：

1. CPU 使用哪些自定义指令配置 NPU、启动算子和读取状态？
2. 如何将 NICE 的 `rd/rs1/rs2` 操作数映射到 NPU 的内部配置寄存器？
3. 如何保留 Arm Ethos-U65 的 IFM、OFM、Kernel、Weight、Scale、Accumulator、DMA 等寄存器组织？
4. Conv2D、DepthwiseConv2D、Pool、Elementwise 和显式 DMA 如何启动？
5. 配置有效性、任务接受、任务完成和执行失败分别通过什么机制反馈？
6. 如何避免把系统物理地址、Region-relative offset 和 NPU 内部 SRAM 地址混为一谈？
7. 如何在不增加 ACK 指令的情况下处理执行完成和错误？

**核心设计结论：**采用 `nx.npu.config` 写入配置寄存器，采用独立的算子指令启动执行。配置指令立即返回配置有效/无效；算子指令立即返回任务是否被接受；实际执行完成或失败通过 NPU 中断和状态寄存器通知 CPU。指令集不定义 ACK 指令。

## 2. 分析范围与边界

### 2.1 本文包含

- NICE 指令编码及请求/响应约定。
- `nx.npu.config`、`nx.npu.read`、算子执行指令、状态读取和 DMA 提交指令。
- Arm U65 风格的配置寄存器命名、分组、字段和地址组织。
- NPU 任务上下文、执行状态、中断和错误反馈。
- Conv2D 配置和执行示例。

### 2.2 本文不包含

- 新 NPU 的 MAC 数量、DPU 数量、SRAM 容量、DMA 带宽等尚未在新 NPU RTL 中冻结的硬件参数。
- 新 NPU 的具体 SRAM Bank/Row 地址公式。
- TFLite/Vela 图编译器的完整实现。
- RISC-V GNU/LLVM 汇编器、反汇编器和编译器后端的实现细节。
- SoC 的完整物理地址图、IOMMU 和 Cache Coherency 协议。

### 2.3 证据与标记约定

| 标记 | 含义 |
|---|---|
| `[Spec]` | Nuclei NICE 或相关接口规范明确规定的内容 |
| `[RTL]` | 可由当前 Arm U65 参考 RTL 直接核实；不是新 NPU 已实现的证明 |
| `[设计决策]` | 本项目已经确定的指令或接口设计约束 |
| `[设计建议]` | 为形成完整架构而提出、仍需硬件评审确认的方案 |
| `[推断]` | 根据参考 RTL 结构推导的设计含义 |
| `[示例]` | 为说明配置和执行而构造的例子 |
| `[待验证]` | 需要新 NPU RTL、Nuclei Core 配置、仿真或 SoC 集成验证的事项 |

**重要边界：**当前附件中的 `logical(4).tar` 是 Arm Ethos-U65 参考 RTL，不是新 NPU RTL。因此，文中标记为 `[RTL]` 的内容仅证明参考设计的组织方式和字段语义；本规范中的 NX 指令、状态寄存器和中断行为属于新 NPU 的设计定义或建议。

## 3. 背景与关键概念

### 3.1 NICE 是 CPU 的自定义指令协处理接口

`[Spec]` NICE（Nuclei Instruction Co-unit Extension）允许 CPU 将自定义指令发送给外部协处理单元。CPU 通过 NICE 请求通道发送完整指令编码以及 `rs1/rs2/rs3` 的寄存器值；NICE Core 通过单周期或多周期响应通道返回结果。

本设计使用 NICE 的整数操作数通路，不使用 FPU 寄存器、MAC 专用 `rs3` 或 64-bit pair 特性。这样可以减少对具体 Nuclei Core 可选配置的依赖。

NICE 请求通过 `nice_req_valid && nice_req_ready` 完成接受握手。请求有效期间，指令和操作数必须保持稳定，直到握手成功。

本设计使用的 NICE 信号如下：

| 信号 | 方向（相对 NICE Co-unit） | NX NPU 用途 |
|---|---|---|
| `nice_req_valid` / `nice_req_ready` | Request / handshake | 接收 CPU 发出的自定义指令 |
| `nice_req_instr` | Input to NPU | 完整 32-bit 指令编码 |
| `nice_req_rs1` / `nice_req_rs2` | Input to NPU | Register ID、配置值或 Pool/Elementwise mode |
| `nice_req_mmode` | Input to NPU | 当前 CPU 指令执行特权级；用于访问权限检查 |
| `nice_rsp_1cyc_type` | Output from NPU | 指示返回 One-Cycle Response |
| `nice_rsp_1cyc_dat` | Output from NPU | 返回配置结果、任务接受结果或寄存器数据 |
| `nice_rsp_1cyc_err` | Output from NPU | 仅用于非法/不支持指令等架构级错误；普通配置无效不使用该信号 |
| `nice_rsp_multicyc_*` | Output/handshake | v0.1 不使用；长时间任务不占用 NICE 多周期响应 |
| `nice_icb_cmd_*` / `nice_icb_rsp_*` | NICE memory channel | v0.1 不使用于 Tensor/Weight/Scale DMA；数据搬运由 NPU DMA Master 发起 |
| `nice_mem_holdup` | NICE memory hold | v0.1 不使用，因为 NPU 大块 DMA 不经 CPU LSU |

`nice_req_rs3` 和 pair-register 信号也不使用；本指令集只使用整数 GPR 的 `rs1/rs2`。

### 3.2 NICE 与 NACC 不是同一层接口

NICE 是 CPU 指令级协处理接口；NACC 文档描述的是一个 NPU 外设/加速器寄存器和总线接口模型。本文采用 NICE 作为 CPU 发起自定义操作的接口，不直接照搬 NACC 的 MMIO 寄存器布局。

NICE 的 `nice_icb_cmd_*` 是 NICE Core 通过 CPU LSU 访问 CPU 地址空间的内存通道。本设计的 IFM、Weight、Bias/Scale 和 OFM 大块数据搬运由 NPU 自己的 DMA Master 完成，不通过 NICE LSU 通道逐字搬运。

### 3.3 Register Configuration 方案 B

`[设计决策]` 采用两阶段模型：

1. **配置阶段：**CPU 使用 `nx.npu.config` 将寄存器 ID 和 32-bit 配置值写入 NPU 配置寄存器组。
2. **执行阶段：**CPU 使用 `nx.npu.conv2d`、`nx.npu.pool` 等算子指令，要求 NPU 校验当前配置并启动任务。

配置指令和执行指令分离。一个算子任务需要的张量地址、形状、Stride、Padding、精度、Accumulator、Activation 和量化参数，都由配置寄存器提供；算子指令只选择要执行的操作类型及必要的少量操作模式参数。

### 3.4 三类地址必须严格区分

| 地址类型 | 含义 | 示例 | 谁使用 |
|---|---|---|---|
| 系统物理/总线地址 | SoC DMA Master 实际访问的地址空间地址 | `0x80000000` | NPU DMA、SoC Interconnect、内存控制器 |
| Region-relative offset | 相对某个 Region Base Pointer 的偏移 | `0x00010000` | IFM/OFM/Weight/Scale DMA 地址生成逻辑 |
| NPU 内部 SRAM 地址 | NPU 内部 IB/AB/OB 等存储区域的 Bank/Row 或逻辑地址 | `AB_START`、`IFM_IB_END` | MAC、AO、DMA 内部 SRAM 端口 |

`[RTL]` Arm U65 参考 RTL 中，`BASEP0..BASEP7` 保存 Region Base Pointer；`IFM_REGION`、`OFM_REGION`、`WEIGHT_REGION`、`SCALE_REGION` 选择相应 Region；`IFM_BASE*`、`OFM_BASE*`、`WEIGHT_BASE` 和 `SCALE_BASE` 保存相对偏移。不能把这些 offset 直接当成完整系统物理地址。

### 3.5 `M1` 字段的含义

Arm 风格的 `*_M1` 表示“实际数量减一”编码：

\[
N = M1 + 1
\]

例如 `OFM_WIDTH_M1=7` 表示 OFM 宽度为 8。`OFM_BLK_WIDTH_M1` 等 Block 字段还涉及 uBlock 粒度，不能简单理解为像素宽度；具体解释见 Tiling 相关寄存器说明。

## 4. 整体架构 / 总体流程

### 4.1 总体说明

CPU 通过 NICE 发出配置和执行指令。NPU 指令控制单元解析指令后访问配置寄存器组。执行指令到达时，配置校验器检查当前任务上下文；校验通过后，将配置快照交给任务控制/调度单元。任务控制单元再驱动 DMA、MAC、Accumulator 和 AO 等模块。任务完成或失败由 NPU 状态寄存器记录，并通过独立的 NPU IRQ 输出通知 CPU。

```mermaid
flowchart TD
    CPU["RISC-V CPU"]
    NICE["NICE request / response"]
    DEC["NX NPU instruction decoder"]
    CFG["Configuration register bank"]
    VAL["Configuration validator"]
    DESC["Task context snapshot"]
    EXEC["NPU task controller"]
    PIPE["DMA / MAC / Accumulator / AO"]
    STAT["Status / interrupt registers"]
    IRQ["NPU IRQ to PLIC"]

    CPU -->|"nx.npu.* instruction"| NICE
    NICE -->|"instruction + GPR operands"| DEC
    DEC -->|"register ID + value"| CFG
    DEC -->|"status/register read request"| STAT
    CFG -->|"current task parameters"| VAL
    VAL -->|"validated configuration"| DESC
    DESC -->|"task descriptor"| EXEC
    EXEC -->|"DMA and compute control"| PIPE
    PIPE -->|"done / execution error"| STAT
    STAT -->|"interrupt pending"| IRQ
    IRQ -->|"interrupt notification"| CPU
    STAT -->|"status read result"| NICE
```

**节点说明**

| 节点 | 实际对象 | 职责 | 输入 | 输出 / 状态 |
|---|---|---|---|---|
| CPU | RISC-V 主处理器 | 执行驱动程序和模型运行时，发出 NX NPU 指令 | 软件生成的寄存器配置和算子调用 | NICE 指令请求、状态读取和中断处理 |
| NICE | Nuclei 指令协处理接口 | 在 CPU 与 NPU 指令单元之间传递指令和 GPR 操作数 | 指令编码、`rs1`、`rs2` | 请求握手和指令响应 |
| NX NPU instruction decoder | 新 NPU 指令译码器 | 识别 `nx.npu.config`、算子执行指令和状态读取指令 | NICE 指令编码 | 配置写、状态读或任务提交请求 |
| Configuration register bank | NPU 配置寄存器组 | 保存 IFM、OFM、Weight、Scale、Kernel、DMA 等任务参数 | Register ID 和 32-bit 配置值 | 当前待提交任务上下文 |
| Configuration validator | 配置校验器 | 检查寄存器值、必需参数、地址范围和算子约束 | 当前配置上下文和算子类型 | 有效/无效及错误原因 |
| Task context snapshot | 任务上下文快照 | 在任务提交时保存本次执行所需的完整配置，避免执行中配置变化影响当前任务 | 已校验的配置寄存器 | 供执行控制器消费的任务描述符 |
| NPU task controller | NPU 任务控制器 | 调度 DMA、MAC、Accumulator 和 AO 等阶段 | 任务描述符、模块完成/错误反馈 | 各模块启动、停止和控制信号 |
| DMA / MAC / Accumulator / AO | NPU 执行数据通路 | 搬运 Tensor/Weight/Scale，执行计算、累加、量化和激活 | 外部数据、内部 SRAM 数据及配置 | OFM 数据、完成事件或执行错误 |
| Status / interrupt registers | 状态和中断寄存器 | 保存 Busy、Done、Error、IRQ Pending 和错误原因 | 执行模块事件、Decoder 的状态读取请求 | CPU 可读取的状态和中断原因 |
| NPU IRQ to PLIC | NPU 中断输出 | 将完成/错误事件通知 CPU 中断控制器 | 中断使能和挂起状态 | CPU 中断请求 |

**边 / 方向说明**

| 方向 | 传递内容 | 发起方 / 驱动方 | 接收方如何使用 | 关系类型 |
|---|---|---|---|---|
| CPU → NICE | `nx.npu.*` 指令 | CPU 执行自定义指令 | NICE 接口开始一次请求 | 指令请求 |
| NICE → Decoder | 指令字、`rs1`、`rs2` | CPU/NICE 请求通道 | Decoder 根据 opcode/funct7 识别操作并读取操作数 | 指令和操作数 |
| Decoder → Config Bank | Register ID、32-bit value | `nx.npu.config` 指令 | 更新对应配置寄存器 | 配置写入 |
| Decoder → Status | 状态/寄存器读取请求 | `nx.npu.status` 或 `nx.npu.read` 指令 | 选择对应状态或寄存器值并送回 NICE 响应路径 | 读请求 |
| Config Bank → Validator | 当前任务配置字段 | 执行指令触发校验 | 检查配置完整性和字段合法性 | 配置输入 |
| Validator → Descriptor | 校验通过的配置快照 | Validator | 保存本次任务的独立参数 | 任务上下文 |
| Descriptor → Task Controller | 完整任务描述符 | 提交逻辑 | 启动相应算子执行流程 | 任务提交 |
| Task Controller → Datapath | DMA/MAC/AO 控制命令 | Task Controller | 执行数据搬运、乘加、累加和输出处理 | 控制 |
| Datapath → Status | 完成事件、DMA 错误或计算错误 | 执行模块 | 更新状态和错误原因 | 完成/错误反馈 |
| Status → IRQ | 中断挂起状态 | 中断逻辑 | 在对应中断使能时拉起 NPU IRQ | 中断请求 |
| IRQ → CPU | NPU 中断请求 | NPU 中断输出 | CPU 进入 ISR，读取状态和错误原因 | 异步通知 |
| Status → NICE | 状态寄存器读取结果（经 Decoder/NICE 响应路径返回） | 状态寄存器读出逻辑 | NICE 将数据写回 `rd` | 读响应 |

**图示边界与限制**

- 该图表示逻辑架构，不表示每个模块之间只有一条物理连线。
- 图中省略了 DMA AXI/ICB Master、Shared Buffer、Weight Decoder、DPU Array、Adder Array、AO 和输出 DMA 的内部连接。
- `NPU IRQ` 是独立的 SoC 中断输出，不是 NICE 的多周期响应信号。
- 任务上下文快照是本规范建议的隔离机制；新 NPU RTL 是否采用寄存器复制、FIFO descriptor 或其他等价实现，待 RTL 设计确认。

## 5. 自定义指令集定义

### 5.1 指令编码约定

`[Spec]` Nuclei NICE 使用 RISC-V 32-bit 指令格式。指令字段如下：

```text
 31             25 24      20 19      15 14 13 12 11       7 6          0
+----------------+----------+----------+--+--+--+-----------+------------+
|     funct7     |   rs2    |   rs1    |xd|xs1|xs2|    rd     |   opcode   |
+----------------+----------+----------+--+--+--+-----------+------------+
```

| 字段 | 位 | 本设计用途 |
|---|---:|---|
| `opcode` | `[6:0]` | 使用 RISC-V `custom-0`：`0001011` |
| `rd` | `[11:7]` | 指令结果写回的 GPR |
| `xs2` | `[12]` | 是否读取 `rs2` |
| `xs1` | `[13]` | 是否读取 `rs1` |
| `xd` | `[14]` | 是否写回 `rd` |
| `rs1` | `[19:15]` | 第一个源 GPR |
| `rs2` | `[24:20]` | 第二个源 GPR |
| `funct7` | `[31:25]` | 指令子操作编码 |

**编码约束：**

1. `[设计建议]` 使用 `custom-0`，不占用标准 RISC-V opcode。
2. `[Spec]` NICE 默认译码中 `funct7[6]`、`funct7[5]`、`funct7[4]` 分别与 MAC/FPU/Pair 类型相关。本设计将这三位固定为 `000`，只使用 `funct7[3:0]` 作为 NX NPU 指令编号。
3. 不使用 `custom-3`，避免与 Nuclei DSP 扩展可能使用的指令空间冲突。
4. 本设计不依赖 `NICE_64BITS` pair 特性；所有配置值按 32-bit 传输，64-bit/40-bit 寄存器拆分为多个 32-bit Register ID。
5. 本表是指令架构编码提案；最终 opcode/funct7 分配必须与目标 Nuclei Core 的 NICE 配置和已有自定义指令空间做冲突检查。

### 5.2 指令总表

| 指令 | `funct7[3:0]` | `xd` | `xs1` | `xs2` | 操作数约定 | 功能 |
|---|---:|---:|---:|---:|---|---|
| `nx.npu.config rd, rs1, rs2` | `0x0` | 1 | 1 | 1 | `rs1`=Register ID；`rs2`=32-bit value | 写 NPU 配置寄存器，返回配置是否有效 |
| `nx.npu.read rd, rs1` | `0x1` | 1 | 1 | 0 | `rs1`=Register ID | 读取一个 NPU 寄存器 |
| `nx.npu.conv2d rd` | `0x2` | 1 | 0 | 0 | 无 | 提交 Conv2D 任务 |
| `nx.npu.depthwise rd` | `0x3` | 1 | 0 | 0 | 无 | 提交 DepthwiseConv2D 任务 |
| `nx.npu.pool rd, rs1` | `0x4` | 1 | 1 | 0 | `rs1`=Pool mode | 提交 Pool/Reduce 任务 |
| `nx.npu.elementwise rd, rs1` | `0x5` | 1 | 1 | 0 | `rs1`=Elementwise mode | 提交 Elementwise 任务 |
| `nx.npu.dma rd` | `0x6` | 1 | 0 | 0 | 无 | 提交显式 M2M DMA 任务 |
| `nx.npu.status rd` | `0x7` | 1 | 0 | 0 | 无 | 读取 NPU 全局状态 |
| Reserved | `0x8–0xF` | — | — | — | — | 保留，不得由软件使用 |

所有指令均使用 `custom-0` opcode，`funct7[6:4]=000`。`xd/xs1/xs2` 必须与上表一致。

### 5.2.1 Arm U65 命令到 NX 指令的映射

Arm U65 的 `NPU_SET_*` 是命令流中的寄存器配置命令，`NPU_OP_*` 是命令流中的操作/控制命令。NX 不把每一个 `NPU_SET_*` 都设计成独立的 RISC-V 指令，而是将配置命令统一映射为 Register ID，由 `nx.npu.config` 写入。

| Arm U65 参考命令 | NX 映射 | 处理原则 |
|---|---|---|
| `NPU_SET_IFM_*` | `nx.npu.config` + IFM Register ID | 保留 IFM 参数分组和字段语义 |
| `NPU_SET_OFM_*` | `nx.npu.config` + OFM Register ID | 保留 OFM Shape/Precision/Region/Stride |
| `NPU_SET_KERNEL_*` | `nx.npu.config` + Kernel Register ID | 保留 Kernel、Stride、Dilation、Weight Order 配置 |
| `NPU_SET_ACC_FORMAT` / `NPU_SET_AB_START` | `nx.npu.config` + Accumulator Register ID | 保留 Accumulator 格式和内部 Buffer 起点 |
| `NPU_SET_ACTIVATION_*` | `nx.npu.config` + Activation Register ID | 保留 Activation Function 和 Clip Range |
| `NPU_SET_WEIGHT_*` / `NPU_SET_SCALE_*` | `nx.npu.config` + Weight/Scale Register ID | 保留参数流地址、长度和 Region |
| `NPU_OP_CONV` | `nx.npu.conv2d` | 独立算子提交指令 |
| `NPU_OP_DEPTHWISE` | `nx.npu.depthwise` | 独立算子提交指令 |
| `NPU_OP_POOL` | `nx.npu.pool rd, rs1` | Pool mode 通过 `rs1` 指定 |
| `NPU_OP_ELEMENTWISE` | `nx.npu.elementwise rd, rs1` | Elementwise mode 通过 `rs1` 指定 |
| `NPU_OP_DMA_START` | `nx.npu.dma` | 启动显式 M2M DMA |
| `NPU_OP_DMA_WAIT` | 不定义直接对应指令 | 采用状态寄存器和 IRQ 异步通知，不阻塞等待 |
| `NPU_OP_IRQ` | 不定义直接对应指令 | 任务完成/失败由 NPU 事件自动产生 IRQ |
| `NPU_OP_STOP` | v0.1 不定义 | 若新 NPU 需要可取消任务，后续单独定义安全停止语义 |
| `NPU_OP_KERNEL_WAIT` | v0.1 不定义 | 若任务调度器需要显式 Kernel Barrier，再定义同步机制 |
| `NPU_OP_PMU_MASK` | 暂不映射 | 性能计数器控制作为后续 PMU 扩展 |

这样既保留 Arm 的寄存器分组和参数含义，又避免把几十个寄存器配置字段膨胀成几十条独立指令。

### 5.3 `nx.npu.config` — 配置 NPU 寄存器

**汇编格式**

```asm
nx.npu.config rd, rs1, rs2
```

**操作数定义**

| 操作数 | 含义 |
|---|---|
| `rs1[15:0]` | 16-bit NPU Register ID；`rs1[XLEN-1:16]` 必须为 0 |
| `rs2[31:0]` | 写入目标寄存器的 32-bit value；RV64 下 `rs2[XLEN-1:32]` 必须为 0 |
| `rd` | 返回配置写入结果 |

**执行语义**

1. Decoder 读取 `rs1` 中的 Register ID。
2. Decoder 读取 `rs2` 中的 32-bit value。
3. NPU 检查 Register ID 是否存在、是否可写，以及 value 是否满足该寄存器的局部编码约束。
4. 若合法，将 value 写入配置寄存器组；若非法，不更新目标寄存器。
5. 通过 NICE 单周期响应返回配置结果。

**返回值 `NPU_CFG_RESULT`**

| 位 | 名称 | 含义 |
|---|---|---|
| `[0]` | `CFG_VALID` | 1：写入成功；0：写入被拒绝 |
| `[7:1]` | `ERROR_CODE` | 0：无错误；其他值见错误码表 |
| `[31:8]` | Reserved | 写 0，读回 0 |

`NPU_CFG_RESULT` 的 32-bit 结果在 RV64 下零扩展到 XLEN；`rd=x0` 时软件可以丢弃结果，但硬件仍必须完成配置校验。

**局部校验与完整校验的区别**

- `nx.npu.config` 只负责单个寄存器的局部合法性检查，例如 Register ID、枚举值、保留位、地址高位和字段范围。
- 完整任务是否具备执行条件，由 `nx.npu.conv2d`、`nx.npu.pool` 等执行指令触发全局配置校验。
- 配置写入失败通过 `rd.CFG_VALID=0` 返回，不使用 `nice_rsp_1cyc_err` 将普通配置错误转化为 Illegal Instruction Exception。

### 5.4 `nx.npu.read` — 读取 NPU 寄存器

**汇编格式**

```asm
nx.npu.read rd, rs1
```

`rs1[15:0]` 为 Register ID，`rs1[XLEN-1:16]` 必须为 0。成功时 `rd` 返回 32-bit 寄存器值并零扩展到 XLEN。读取不存在或不可读的 Register ID 时，建议返回 `0xFFFFFFFF` 并设置 `NPU_EXEC_STATUS.BAD_REG_ACCESS`；该错误不应被误报为 NPU 计算任务失败。

`nx.npu.status rd` 是常用状态读取快捷指令，其返回值等价于读取 Arm 风格的 `NPU_STATUS`（Register ID `0x0004`）；详细执行阶段可通过 `nx.npu.read` 读取 `NPU_EXEC_STATUS`（`0x0C00`）。

### 5.5 算子执行指令

执行指令读取当前配置寄存器组中的任务上下文。执行指令到达后，NPU 必须先检查任务上下文；校验成功且执行资源可用时，复制配置快照并接受任务。

#### 5.5.1 `nx.npu.conv2d`

```asm
nx.npu.conv2d rd
```

启动普通 Conv2D。IFM、OFM、Kernel、Weight、Scale/Bias、Accumulator、Activation、Tiling 和 Region 参数均来自配置寄存器。

#### 5.5.2 `nx.npu.depthwise`

```asm
nx.npu.depthwise rd
```

启动 DepthwiseConv2D。IFM/OFM、Kernel、Stride、Padding、Precision、Quantization 等参数来自配置寄存器；Weight 的组织和消费方式由新 NPU RTL 定义。

#### 5.5.3 `nx.npu.pool`

```asm
nx.npu.pool rd, rs1
```

`rs1[1:0]` 定义 Pool mode：

| `rs1[1:0]` | 模式 | Arm U65 参考语义 |
|---:|---|---|
| `0` | MAX | `OP_POOL_MAX` |
| `1` | AVG | `OP_POOL_AVG` |
| `2` | REDUCE_SUM | `OP_REDUCE_SUM` |
| `3` | Reserved | 不支持 |

其余 `rs1` 位必须为 0。Kernel、Stride、Padding、IFM/OFM Shape 和数据精度由配置寄存器提供。U65 对未识别 Pool mode 的参考行为会回退到 MAX；NX 建议将 Reserved mode 直接判为非法并返回 `BAD_ENUM`，避免静默改变算子语义。

#### 5.5.4 `nx.npu.elementwise`

```asm
nx.npu.elementwise rd, rs1
```

`rs1[3:0]` 定义 Elementwise mode：

| `rs1[3:0]` | 模式 | Arm U65 参考语义 |
|---:|---|---|
| `0` | MUL | Elementwise multiply |
| `1` | ADD | Elementwise add |
| `2` | SUB | Elementwise subtract |
| `3` | MIN | Elementwise minimum |
| `4` | MAX | Elementwise maximum |
| `5` | PRELU | Parametric ReLU |
| `6` | ABS | Absolute value |
| `7` | CLZ | Count leading zeros |
| `8` | SHR | Shift right |
| `9` | SHL | Shift left |
| `10–15` | Reserved | 不支持 |

其余 `rs1` 位必须为 0。第二输入张量、Broadcast、Scalar、Zero Point 和量化参数通过 IFM2/OPA/OPB 配置寄存器提供。U65 对未识别 Elementwise mode 的参考行为会回退到 MUL；NX 建议将 Reserved mode 直接判为非法并返回 `BAD_ENUM`。

#### 5.5.5 `nx.npu.dma`

```asm
nx.npu.dma rd
```

启动显式 Memory-to-Memory（M2M）搬运。源 Region、目的 Region、源/目的 Offset、Length、Size 和 Skip 参数来自 DMA0 配置寄存器。U65 参考命令流还具有 `DMA_START` / `DMA_WAIT` 两类命令；NX 设计不定义 `nx.npu.dma_wait`，DMA 完成通过状态寄存器和 IRQ 反馈。

普通 Conv2D 所需的 IFM、Weight、Bias/Scale 和 OFM 搬运由 NPU 算子执行流程自动协调；`nx.npu.dma` 不替代这些专用数据通道，仅用于软件显式请求的 M2M 搬运。

### 5.6 执行指令返回值 `NPU_SUBMIT_RESULT`

算子执行指令和 `nx.npu.dma` 均通过 NICE 单周期响应返回“任务是否被接受”，而不是等待整个 NPU 计算完成。

| 位 | 名称 | 含义 |
|---|---|---|
| `[0]` | `ACCEPTED` | 1：任务已接受；0：任务未接受 |
| `[7:1]` | `REJECT_REASON` | 0：无错误；其他值表示配置无效、忙、资源不足等 |
| `[31:8]` | Reserved | 写 0，读回 0 |

**重要语义：**`ACCEPTED=1` 只代表 NPU 已接受任务并保存任务上下文，不代表 MAC 已经完成，也不代表 OFM 已经写回系统内存。`NPU_SUBMIT_RESULT` 在 RV64 下零扩展到 XLEN。

### 5.7 NICE 响应方式

| 指令类型 | NICE 响应 | 原因 |
|---|---|---|
| `nx.npu.config` | One-Cycle Response with data | 需要立即返回配置有效/无效 |
| `nx.npu.read` / `nx.npu.status` | One-Cycle Response with data | 寄存器读取 |
| `nx.npu.conv2d` 等算子指令 | One-Cycle Response with data | 立即返回任务接受/拒绝结果，NPU 计算在后台运行 |
| `nx.npu.dma` | One-Cycle Response with data | 立即返回 DMA 任务接受/拒绝结果 |
| 长时间 NPU 计算完成 | 不通过 NICE Multi-Cycle Response 返回 | 通过独立 NPU IRQ 和状态寄存器通知 |

`[Spec]` NICE 的 One-Cycle Response Error 会触发 Illegal Instruction Exception；NICE 文档中的 Multi-Cycle Response Error 场景会阻止结果写回，并在相应内存访问错误场景下触发 Load Access Fault（Exception Code 5，`mdcause=3`）。因此，普通配置无效和 NPU 异步执行错误不应滥用 NICE response error。异步任务失败应通过 NPU 中断上报。

## 6. NPU 配置寄存器定义

### 6.1 通用寄存器访问规则

1. 所有配置寄存器均按 32-bit word 访问。
2. `nx.npu.config` 的 `rs1[15:0]` 是 Register ID，`rs2[31:0]` 是寄存器值。
3. 本规范建议复用 Arm U65 TSU APB Register Map 中的偏移值作为 Register ID，以保留寄存器分组和命名习惯。U65 命令流中的 `CMD0` / `CMD1` 命令 ID 分属不同编码空间，不适合作为 NX 统一寄存器索引；APB offset 可提供唯一、稳定的 16-bit ID。
4. **Register ID 不是 CPU 的 MMIO 地址，也不是系统物理地址。** CPU 不能通过普通 `sw` 把 Register ID 当作地址访问；必须使用 `nx.npu.config` / `nx.npu.read`。
5. 40-bit 地址、Stride、Skip 等字段拆分为 LO/HI 两个 32-bit Register ID。高寄存器只有低 8 bit 有效时，其余位必须写 0。
6. 16-bit 或更窄的字段写入 32-bit 寄存器时，未使用的高位必须写 0。
7. Reserved bit 必须写 0；非法枚举值或越界值必须被拒绝。
8. `nx.npu.config` 修改的是待提交配置上下文；算子指令接受任务时，硬件必须形成独立的任务上下文快照，避免后续配置写影响已提交任务。
9. `[设计建议]` 可写配置寄存器复位值默认为 0；`NPU_INT_ENABLE` 和 `NPU_INT_STATUS` 复位为 0；NPU 复位后处于 Idle/Ready，完整任务配置标记为无效，必须重新配置并通过校验后才能提交任务。ID/Version 等只读常量由 RTL 实现定义。

### 6.2 Register ID 地址空间

| 地址范围 | 用途 | 说明 |
|---|---|---|
| `0x0000–0x000C` | 基础 ID / Status / Control / Reset | 保留 Arm U65 Base Register 的地址位置；其中未采用的控制字段标记为 Reserved |
| `0x0010–0x0038` | Queue / Protection / Vendor Control | Arm U65 命令队列相关寄存器；NICE 方案不使用命令流队列，未映射字段保留 |
| `0x003C` | Region Configuration | 每个 Region 使用 2-bit 配置 |
| `0x0040–0x004C` | AXI Limit | 可选的 AXI outstanding / burst / memory type 配置 |
| `0x0080–0x00BC` | Base Pointer | `BASEP0..BASEP7`，每个 64-bit |
| `0x0800–0x08CC` | IFM / OFM / Kernel / Accumulator / Activation / M2M 配置 | 沿用 Arm U65 TSU 配置寄存器分组 |
| `0x0900–0x093C` | IFM2 配置 | 第二输入张量、Broadcast 和 Scalar |
| `0x0A00–0x0AE4` | IFM / OFM / Weight / Scale / DMA0 地址与 Stride | 40-bit 地址拆分为 LO/HI |
| `0x0B00–0x0B58` | IFM2 地址、Weight1、Scale1 | 双输入/多 Core 参考字段；是否实现由新 NPU 资源决定 |
| `0x0C00–0x0C1C` | NX NPU 扩展状态/中断寄存器 | 新增的 NPU 状态、错误和 IRQ 定义 |

以上 Register ID 采用参考 U65 的 APB byte offset 数值作为 ID 编号；它们在 NX ISA 中只是 16-bit 索引，不代表 NX NPU 必须实现相同 APB 总线。

### 6.3 全局状态与中断寄存器

以下定义优先保留 Arm U65 Base Register 的地址位置和状态组织方式；与命令流队列相关、但在 NICE 方案中不再需要的字段保留不用。扩展状态和中断详情放在 `0x0C00` 区域。

| Register ID | 寄存器 | 访问 | 有效位 | 功能 |
|---:|---|---|---|---|
| `0x0000` | `NPU_ID` | RO | `[31:0]` | 产品/架构/版本标识，沿用 Arm Base ID 位置 |
| `0x0004` | `NPU_STATUS` | RO | `[31:0]` | Arm 风格的全局状态摘要 |
| `0x0008` | `NPU_CONTROL` | Reserved | — | U65 Base CMD 的部分控制语义不在 v0.1 映射；任务启动由算子指令完成 |
| `0x000C` | `NPU_RESET` | Reserved / 待定义 | — | 软复位语义需结合新 NPU reset domain 定义 |
| `0x0C00` | `NPU_EXEC_STATUS` | RO | `[15:0]` | 当前执行阶段和配置状态 |
| `0x0C04` | `NPU_INT_ENABLE` | RW | `[5:0]` | 中断使能掩码 |
| `0x0C08` | `NPU_INT_STATUS` | RW1C | `[5:0]` | Sticky interrupt status；写 1 清除对应位 |
| `0x0C0C` | `NPU_ERROR_CODE` | RO | `[7:0]` | 最近一次任务错误码 |
| `0x0C10` | `NPU_ERROR_INFO` | RO | `[31:0]` | 错误附加信息，例如错误通道或错误阶段 |
| `0x0C14` | `NPU_ERROR_ADDR_LO` | RO | `[31:0]` | 最近一次 DMA 错误地址低 32 bit |
| `0x0C18` | `NPU_ERROR_ADDR_HI` | RO | `[7:0]` | 最近一次 DMA 错误地址高 8 bit（按 U65 40-bit 地址模型；新 NPU 地址宽度冻结后确认） |
| `0x0C1C` | `NPU_VERSION` | RO | `[31:0]` | NX NPU ISA/RTL 版本标识 |

`NPU_ID` 建议沿用 U65 `id_t` 的 32-bit 字段组织：`[31:28] arch_major_rev`、`[27:20] arch_minor_rev`、`[19:16] arch_patch_rev`、`[15:12] product_major`、`[11:8] version_major`、`[7:4] version_minor`、`[3:0] version_status`。具体 NX 产品编号由项目版本管理定义。

`NPU_STATUS` 的字段位置参考 U65 `status_word_t`，对不再适用的命令流状态位做语义替换；不是 bit-for-bit 的 U65 软件兼容承诺。U65 `BASE_CMD` 中的 IRQ clear 由 `NPU_INT_STATUS` 的 W1C 语义替代；启动任务由 `nx.npu.conv2d` 等指令替代；Stop/Power/Clock 控制不在 v0.1 指令集内定义。`IRQ_RAISED`、`OP_DONE` 和 `OP_ERROR` 建议分别反映当前 IRQ Pending、`NPU_INT_STATUS.OP_DONE` 和 `NPU_INT_STATUS.OP_ERROR`；相应 Sticky 位清除后，摘要位同步清除。`NPU_STATUS.STATE` 在复位后为 0；`NPU_EXEC_STATUS.READY` 在复位完成且无任务占用时为 1。

#### 6.3.1 `NPU_STATUS`

| Bit | 字段 | 含义 |
|---:|---|---|
| 0 | `STATE` | 1：至少一个任务处于执行/输出排空阶段；0：空闲 |
| 1 | `IRQ_RAISED` | 有中断事件处于挂起状态 |
| 2 | `BUS_STATUS` | 最近一次或当前存在 DMA 总线错误 |
| 3 | `RESET_STATUS` | NPU reset 状态摘要 |
| 4 | `OP_ERROR` | 最近任务发生执行错误；替代 U65 command parse error 的用途 |
| 5 | `OP_DONE` | 最近任务成功完成；替代 U65 command end reached 的用途 |
| 6 | `PMU_IRQ_RAISED` | 性能监控中断挂起 |
| 7 | `WD_FAULT` | Weight Decoder 错误 |
| 8 | `ECC_FAULT` | NPU 内部 SRAM/数据路径 ECC 错误 |
| 9 | `FAULTING_INTERFACE` | 错误发生的接口类型 |
| `[11:10]` | Reserved | 读 0 |
| `[15:12]` | `FAULTING_CHANNEL` | 出错 DMA/数据通道编号 |
| `[31:16]` | `IRQ_HISTORY_MASK` | 已发生的中断事件历史掩码 |

#### 6.3.2 `NPU_EXEC_STATUS`

| Bit | 字段 | 含义 |
|---:|---|---|
| 0 | `READY` | NPU 可以接受新的算子任务 |
| 1 | `DMA_BUSY` | 显式 M2M DMA 正在执行 |
| 2 | `COMPUTE_BUSY` | MAC/Pool/Elementwise 等计算阶段正在执行 |
| 3 | `OUTPUT_DRAINING` | 计算已结束，但 AO/OFM 输出或写响应尚未完成 |
| 4 | `CFG_VALID` | 当前待提交配置上下文通过最近一次完整校验 |
| 5 | `BAD_REG_ACCESS` | 最近发生非法 Register ID 或非法读写访问 |
| `[15:8]` | `ACTIVE_OP` | 当前任务类型编码：`0` Idle；`1` Conv2D；`2` Depthwise；`3` Pool；`4` Elementwise；`5` M2M DMA；`6–255` Reserved |
| `[31:16]` | Reserved | 读 0；若后续实现任务队列，可定义 Pending Count |

#### 6.3.3 `NPU_INT_STATUS` / `NPU_INT_ENABLE`

| Bit | 中断事件 | 说明 |
|---:|---|---|
| 0 | `OP_DONE` | 一个算子任务完整完成 |
| 1 | `OP_ERROR` | 算子执行失败或内部执行错误 |
| 2 | `DMA_READ_ERROR` | NPU DMA 读事务失败 |
| 3 | `DMA_WRITE_ERROR` | NPU DMA 写事务失败 |
| 4 | `ECC_ERROR` | NPU 内部 SRAM/数据路径检测到不可纠正 ECC 错误 |
| 5 | `INTERNAL_ERROR` | 内部状态机、资源或其他不可恢复错误 |
| `[31:6]` | Reserved | 读 0，写入忽略 |

- `NPU_INT_ENABLE` 对应位为 1 时，该事件允许驱动 NPU IRQ。
- `NPU_INT_STATUS` 是 Sticky 状态；事件发生后置 1，直到软件写 1 清除。
- 如果多个事件同时发生，应保留全部挂起位，不能只记录最后一个事件。
- `OP_DONE` 和 `OP_ERROR` 表示任务终态；一次任务不应同时报告成功和失败。
- `NPU_ERROR_CODE/INFO/ADDR` 保存最近一次错误详情；若允许多个任务并行，需扩展为 completion/error queue 或每任务状态记录。

**不定义 ACK 指令。** ISR 读取中断状态和错误详情后，通过 `nx.npu.config` 向 `NPU_INT_STATUS` 写入 W1C 掩码即可清除中断挂起位。该操作是清除 Sticky 状态，不是任务 ACK，也不参与 NPU 任务执行握手。

### 6.4 Base Pointer 与 Region 配置

#### 6.4.1 Base Pointer

`[RTL]` U65 参考 RTL 定义 8 个 64-bit Base Pointer。每个 Base Pointer 由两个 32-bit 寄存器组成：

| Register ID | 寄存器 | 地址组成 |
|---:|---|---|
| `0x0080` | `BASEP0_LO` | `BASEP0[31:0]` |
| `0x0084` | `BASEP0_HI` | `BASEP0[63:32]` |
| `0x0088` | `BASEP1_LO` | `BASEP1[31:0]` |
| `0x008C` | `BASEP1_HI` | `BASEP1[63:32]` |
| `0x0090` | `BASEP2_LO` | `BASEP2[31:0]` |
| `0x0094` | `BASEP2_HI` | `BASEP2[63:32]` |
| `0x0098` | `BASEP3_LO` | `BASEP3[31:0]` |
| `0x009C` | `BASEP3_HI` | `BASEP3[63:32]` |
| `0x00A0` | `BASEP4_LO` | `BASEP4[31:0]` |
| `0x00A4` | `BASEP4_HI` | `BASEP4[63:32]` |
| `0x00A8` | `BASEP5_LO` | `BASEP5[31:0]` |
| `0x00AC` | `BASEP5_HI` | `BASEP5[63:32]` |
| `0x00B0` | `BASEP6_LO` | `BASEP6[31:0]` |
| `0x00B4` | `BASEP6_HI` | `BASEP6[63:32]` |
| `0x00B8` | `BASEP7_LO` | `BASEP7[31:0]` |
| `0x00BC` | `BASEP7_HI` | `BASEP7[63:32]` |

U65 参考 RTL 的 AXI 地址宽度为 40 bit，因此其 Base Pointer 的高位有效范围受实际 AXI 地址宽度约束。新 NPU 应根据自身 DMA 地址宽度定义高位有效范围，不能直接假设 64-bit 全部有效。

#### 6.4.2 Region Configuration

| Register ID | 寄存器 | 字段 |
|---:|---|---|
| `0x003C` | `REGIONCFG` | `REGION0[1:0]`、`REGION1[3:2]`、...、`REGION7[15:14]` |

`[RTL]` U65 的每个 Region 使用 2 bit 选择 AXI outstanding counter/接口资源。它不是 Base Pointer 索引；Region 编号用于选择 Base Pointer，而 RegionCFG 用于选择对应的总线资源配置。

**Region 地址解析：**

```text
system_address = BASEP[region_id] + region_relative_offset
```

该公式表达 Region Base Pointer 和偏移的逻辑关系。具体是否还需要加入额外地址变换、对齐或 memory attribute，取决于新 NPU DMA RTL 和 SoC 地址映射。

#### 6.4.3 AXI Limit（可选）

| Register ID | 寄存器 | 参考字段 |
|---:|---|---|
| `0x0040` | `AXI_LIMIT0` | `max_outstanding_write_m1[31:24]`、`max_outstanding_read_m1[23:16]`、`memtype[7:4]`、`max_beats[1:0]` |
| `0x0044` | `AXI_LIMIT1` | 同上 |
| `0x0048` | `AXI_LIMIT2` | 同上 |
| `0x004C` | `AXI_LIMIT3` | 同上 |

该组寄存器属于总线事务限制/属性配置，不是算子计算参数。如果新 NPU 的 AXI Master 不支持多组 outstanding 限制或不同 memory type，可保留 Register ID 但不实现对应字段；必须在硬件接口规范中明确读写行为。

### 6.5 IFM 配置寄存器

以下 Register ID 沿用 U65 `TSU_IFM_*` 地址。寄存器容器为 32 bit；有效字段宽度由参考 RTL 的 `stripe_config_t` 和写入逻辑确定。

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x0800` | `IFM_PAD_TOP` | 7 bit | 输入上方 Padding |
| `0x0804` | `IFM_PAD_LEFT` | 7 bit | 输入左侧 Padding |
| `0x0808` | `IFM_PAD_RIGHT` | 8 bit | 输入右侧 Padding |
| `0x080C` | `IFM_PAD_BOTTOM` | 8 bit | 输入下方 Padding |
| `0x0810` | `IFM_DEPTH_M1` | 16 bit | IFM Channel 数减一 |
| `0x0814` | `IFM_PRECISION` | `[15:0]` | 输入数据精度、符号、格式、Scale Mode 和 Rounding Mode |
| `0x081C` | `IFM_UPSCALE` | 2 bit | U65 参考语义为 Resampling Mode，不应简单解释为任意倍数放大 |
| `0x0824` | `IFM_ZERO_POINT` | 16 bit | 输入量化 Zero Point |
| `0x0828` | `IFM_WIDTH0_M1` | 16 bit | IFM Tile 相关宽度参数减一 |
| `0x082C` | `IFM_HEIGHT0_M1` | 16 bit | IFM Tile 第一高度参数减一 |
| `0x0830` | `IFM_HEIGHT1_M1` | 16 bit | IFM Tile 第二高度参数减一 |
| `0x0834` | `IFM_IB_END` | 内部地址字段宽度 | IFM 在 Shared Buffer 中的规划边界 |
| `0x083C` | `IFM_REGION` | 3 bit | 选择 IFM 使用的 Region/Base Pointer |

**IFM_PRECISION 位定义（U65 参考编码）：**

| Bit | 字段 | 参考编码/含义 |
|---:|---|---|
| `[0]` | `precision_sign` | 0：unsigned；1：signed |
| `[3:2]` | `precision_bits` | `00`：W8_I8；`01`：W8_I16；`10`：W8_I32；`11`：Reserved |
| `[7:6]` | `format` | `00`：NHWC；`01`：BRICK；其他 Reserved |
| `[9:8]` | `scale_mode` | `00`：16-bit；`01`：OPA；`10`：OPB |
| `[15:14]` | `rounding_mode` | `00`：TFL；`10`：Natural；其他 Reserved |
| 其他位 | Reserved | 写 0 |

`IFM_UPSCALE` 在 U65 RTL 中映射到 `resampling_t`：`00` NONE、`01` NEAREST、`10` TRANSPOSE。新 NPU 是否保留这三种模式，需结合新数据通路确认。

### 6.6 OFM 配置寄存器

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x0844` | `OFM_WIDTH_M1` | 16 bit | 输出 Feature Map 宽度减一 |
| `0x0848` | `OFM_HEIGHT_M1` | 16 bit | 输出 Feature Map 高度减一 |
| `0x084C` | `OFM_DEPTH_M1` | 16 bit | 输出 Channel 数减一 |
| `0x0850` | `OFM_PRECISION` | `[15:0]` | 输出精度、符号、格式、Global Scale 和 Rounding |
| `0x0854` | `OFM_BLK_WIDTH_M1` | 6 bit 编码 | OFM Block 宽度，以 uBlock 数量编码 |
| `0x0858` | `OFM_BLK_HEIGHT_M1` | 5 bit 编码 | OFM Block 高度，以 uBlock 数量编码 |
| `0x085C` | `OFM_BLK_DEPTH_M1` | 5 bit 编码 | OFM Block 深度，以 uBlock 数量编码 |
| `0x0860` | `OFM_ZERO_POINT` | 16 bit | 输出量化 Zero Point |
| `0x0868` | `OFM_WIDTH0_M1` | 16 bit | OFM Tile 相关宽度参数减一 |
| `0x086C` | `OFM_HEIGHT0_M1` | 16 bit | OFM Tile 第一高度参数减一 |
| `0x0870` | `OFM_HEIGHT1_M1` | 16 bit | OFM Tile 第二高度参数减一 |
| `0x087C` | `OFM_REGION` | 3 bit | 选择 OFM 使用的 Region/Base Pointer |

**OFM_PRECISION 位定义（U65 参考编码）：**

| Bit | 字段 | 参考编码/含义 |
|---:|---|---|
| `[0]` | `precision_sign` | 0：unsigned；1：signed |
| `[2:1]` | `precision_bits` | `00`：8-bit；`01`：16-bit；`10`：32-bit；`11`：Reserved |
| `[7:6]` | `format` | `00`：NHWC；`01`：BRICK |
| `[8]` | `scale_global` | 选择全局 Scale 模式 |
| `[15:14]` | `rounding_mode` | `00`：TFL；`01`：Toward Zero；`10`：Natural |
| 其他位 | Reserved | 写 0 |

**Block Size 注意事项：**`OFM_BLK_WIDTH_M1`、`OFM_BLK_HEIGHT_M1` 和 `OFM_BLK_DEPTH_M1` 的值按 uBlock 粒度编码。U65 RTL 会根据配置和 uBlock 最小粒度做位移/裁剪；新 NPU 必须根据自己的 MAC/阵列组织重新定义合法范围，不能仅复制寄存器位宽就宣称语义完全相同。

### 6.7 Kernel、Accumulator 和 Activation 配置寄存器

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x0880` | `KERNEL_WIDTH_M1` | 16 bit | Kernel 宽度减一 |
| `0x0884` | `KERNEL_HEIGHT_M1` | 16 bit | Kernel 高度减一 |
| `0x0888` | `KERNEL_STRIDE` | `[9:0]` | X/Y Stride、Weight Order、Dilation 和 Kernel Split 配置 |
| `0x088C` | `PARALLEL_MODE` | bit 0 | U65 参考并行模式开关 |
| `0x0890` | `ACC_FORMAT` | 2 bit | Accumulator 格式 |
| `0x0894` | `ACTIVATION` | `[15:12]`、`[4:0]` | Activation Function 和 Clip Range |
| `0x0898` | `ACTIVATION_MIN` | 16 bit | Activation 输出下限 |
| `0x089C` | `ACTIVATION_MAX` | 16 bit | Activation 输出上限 |
| `0x08A0` | `WEIGHT_REGION` | 3 bit | Weight Region/Base Pointer 选择 |
| `0x08A4` | `SCALE_REGION` | 3 bit | Bias/Scale Region/Base Pointer 选择 |
| `0x08B4` | `AB_START` | 内部地址字段宽度 | Accumulator Buffer 起始位置 |
| `0x08BC` | `BLOCKDEP` | 2 bit | 跨 Stripe 的 Block Dependency 配置 |

**KERNEL_STRIDE 位定义（U65 参考 RTL）：**

| Bit | 字段 | 含义 |
|---:|---|---|
| `[0]` | `kernel_x_stride_m1[0]` | X Stride 低位 |
| `[1]` | `kernel_y_stride_m1[0]` | Y Stride 低位 |
| `[2]` | `kernel_weight_order` | 0：Weight Depth Order；1：Weight Kernel Order |
| `[3]` | `kernel_x_dilation` | X 方向 Dilation 控制 |
| `[4]` | `kernel_y_dilation` | Y 方向 Dilation 控制 |
| `[5]` | `kernel_split_size` | 0：8×8 decomposition；1：4×4 decomposition |
| `[6]` | `kernel_x_stride_m1[1]` | X Stride 高位 |
| `[9]` | `kernel_y_stride_m1[1]` | Y Stride 高位 |
| 其他位 | Reserved | 写 0 |

**ACC_FORMAT 编码（U65 参考 RTL）：**

| 值 | 格式 | 含义 |
|---:|---|---|
| `0` | I32 | 32-bit Integer Accumulator |
| `1` | I40 | 40-bit Integer Accumulator |
| `2` | F16 | 16-bit Floating-point Accumulator |
| `3` | Reserved | 不支持 |

Accumulator 格式不是只由输入数据位宽决定。它还必须满足乘积位宽、输入 Channel 累加次数、Bias/Partial Sum 范围和目标溢出策略。新 NPU 应根据自身 MAC 累加器实现重新确认 I32/I40/F16 是否全部支持。

**ACTIVATION 编码（U65 参考 RTL）：**

| 字段 | 位 | 说明 |
|---|---:|---|
| Activation Function | `[4:0]` | `0` NONE；`3` TANH；`4` SIGMOID；`16–23` Programmable LUT 选择 |
| Clip Range | `[15:12]` | `0` OFM Precision；`2` Force UINT8；`3` Force INT8；`5` Force INT16 |
| 其他位 | Reserved | 写 0 |

`ACTIVATION_MIN/MAX` 是 AO 输出处理使用的限幅参数，不应与输入 Padding 或 Zero Point 混淆。

### 6.8 IFM2 配置寄存器

IFM2 用于 Elementwise 等需要第二输入张量或 Broadcast/Scalar 输入的操作。

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x0900` | `IFM2_BROADCAST` | `[2:0]`、bit 6、bit 7 | Broadcast Mode、Operand Swap、Scalar Mode |
| `0x0904` | `IFM2_SCALAR` | 16 bit | Scalar 输入值 |
| `0x0914` | `IFM2_PRECISION` | `[7:6]` | **U65 参考 RTL 实际写入 `ifm2_format`**，不是独立的 IFM2 bit-width precision 字段 |
| `0x0924` | `IFM2_ZERO_POINT` | 16 bit | 第二输入 Zero Point |
| `0x0928` | `IFM2_WIDTH0_M1` | 16 bit | 第二输入 Tile 宽度减一 |
| `0x092C` | `IFM2_HEIGHT0_M1` | 16 bit | 第二输入 Tile 第一高度减一 |
| `0x0930` | `IFM2_HEIGHT1_M1` | 16 bit | 第二输入 Tile 第二高度减一 |
| `0x0934` | `IFM2_IB_START` | 内部地址字段宽度 | 第二输入在内部 Buffer 的起始位置 |
| `0x093C` | `IFM2_REGION` | 3 bit | 第二输入 Region/Base Pointer 选择 |

`IFM2_BROADCAST` 的 U65 参考 RTL 字段：`[2:0]` 为 Broadcast 类型，bit 6 为 Operand Swap，bit 7 为 Scalar 模式。新 NPU 应明确自己的 Broadcast 支持范围；不得把参考 RTL 中未启用的模式自动当作新 NPU 已支持功能。

### 6.9 IFM 地址与 Stride 寄存器

IFM 地址寄存器沿用 U65 40-bit offset 组织。每个地址由 LO/HI 两个 32-bit Register ID 组成；实际有效宽度以新 NPU DMA 地址宽度为准。

| Register ID | 寄存器 | 含义 |
|---:|---|---|
| `0x0A00` / `0x0A04` | `IFM_BASE0_LO/HI` | IFM Base 0 offset |
| `0x0A08` / `0x0A0C` | `IFM_BASE1_LO/HI` | IFM Base 1 offset |
| `0x0A10` / `0x0A14` | `IFM_BASE2_LO/HI` | IFM Base 2 offset |
| `0x0A18` / `0x0A1C` | `IFM_BASE3_LO/HI` | IFM Base 3 offset |
| `0x0A20` / `0x0A24` | `IFM_STRIDE_X_LO/HI` | X 方向 byte stride |
| `0x0A28` / `0x0A2C` | `IFM_STRIDE_Y_LO/HI` | Y 方向 byte stride |
| `0x0A30` / `0x0A34` | `IFM_STRIDE_C_LO/HI` | Channel 方向 byte stride |

### 6.10 OFM 地址与 Stride 寄存器

| Register ID | 寄存器 | 含义 |
|---:|---|---|
| `0x0A40` / `0x0A44` | `OFM_BASE0_LO/HI` | OFM Base 0 offset |
| `0x0A48` / `0x0A4C` | `OFM_BASE1_LO/HI` | OFM Base 1 offset |
| `0x0A50` / `0x0A54` | `OFM_BASE2_LO/HI` | OFM Base 2 offset |
| `0x0A58` / `0x0A5C` | `OFM_BASE3_LO/HI` | OFM Base 3 offset |
| `0x0A60` / `0x0A64` | `OFM_STRIDE_X_LO/HI` | X 方向 byte stride |
| `0x0A68` / `0x0A6C` | `OFM_STRIDE_Y_LO/HI` | Y 方向 byte stride |
| `0x0A70` / `0x0A74` | `OFM_STRIDE_C_LO/HI` | Channel 方向 byte stride |

对于 NHWC 布局，常见的逻辑关系是 `stride_c = element_size`、`stride_x = channels × element_size`、`stride_y = width × channels × element_size`。实际值必须按编译器输出的张量布局和硬件地址生成规则计算。

### 6.11 Weight、Scale 和量化参数寄存器

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x0A80` / `0x0A84` | `WEIGHT_BASE_LO/HI` | 40-bit offset | Weight bitstream 的 Region-relative 起始偏移 |
| `0x0A88` | `WEIGHT_LENGTH` | 32 bit | Weight 数据流长度，单位由 DMA/Decoder 接口定义 |
| `0x0A90` / `0x0A94` | `SCALE_BASE_LO/HI` | 40-bit offset | Bias/Scale 参数流的 Region-relative 起始偏移 |
| `0x0A98` | `SCALE_LENGTH` | 20 bit | Bias/Scale 参数流长度 |
| `0x0AA0` | `OFM_SCALE` | 32 bit | 输出 Scale 参数 |
| `0x0AA4` | `OFM_SCALE_SHIFT` | 6 bit | 输出 Scale Shift |
| `0x0AA8` | `OPA_SCALE` | 32 bit | Operand A Scale 参数 |
| `0x0AAC` | `OPA_SCALE_SHIFT` | 6 bit | Operand A Shift |
| `0x0AB0` | `OPB_SCALE` | 16 bit | Operand B Scale 参数 |

`[RTL]` U65 AO 使用 Bias、Scale 和 Shift 参数执行输出量化；Bias/Scale 参数也可通过 BAS DMA 流提供。`WEIGHT_LENGTH` 指向权重流长度，不应在压缩 Weight 模式下直接等同于 `Kernel × Cin × Cout` 的原始元素字节数。

### 6.12 显式 M2M DMA0 配置寄存器

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---:|---|
| `0x08C0` | `DMA0_SRC_REGION` | Region/Mode 字段 | M2M 源 Region 选择 |
| `0x08C4` | `DMA0_DST_REGION` | Region/Mode/RAM 字段 | M2M 目的 Region 或内部 RAM 选择 |
| `0x08C8` | `DMA0_SIZE0` | 16 bit | Strided M2M 的第一维 Size |
| `0x08CC` | `DMA0_SIZE1` | 16 bit | Strided M2M 的第二维 Size |
| `0x0AC0` / `0x0AC4` | `DMA0_SRC_LO/HI` | 40-bit offset | M2M 源地址偏移 |
| `0x0AC8` / `0x0ACC` | `DMA0_DST_LO/HI` | 40-bit offset | M2M 目的地址偏移 |
| `0x0AD0` / `0x0AD4` | `DMA0_LEN_LO/HI` | 40 bit | M2M 总长度 |
| `0x0AD8` / `0x0ADC` | `DMA0_SKIP0_LO/HI` | 40 bit | 第一维跳过字节数/步进参数 |
| `0x0AE0` / `0x0AE4` | `DMA0_SKIP1_LO/HI` | 40 bit | 第二维跳过字节数/步进参数 |

`nx.npu.dma` 提交上述描述符。U65 参考 RTL 的 Region 字段布局如下：

| 寄存器 | Bit | 字段 | 含义 |
|---|---:|---|---|
| `DMA0_SRC_REGION` | `[10:9]` | `stride_mode` | 0：1D；1：2D；2：3D；3：Reserved |
| `DMA0_SRC_REGION` | `[2:0]` | `region_or_core` | 源 Region/Base Pointer 或 Core 索引，具体由 M2M 模式决定 |
| `DMA0_SRC_REGION` | `[8:3]` | Reserved | 写 0 |
| `DMA0_DST_REGION` | `[10:9]` | `stride_mode` | 目的端 Stride Mode |
| `DMA0_DST_REGION` | `[8]` | `ram` | 0：AXI RAM；1：Shared Buffer RAM |
| `DMA0_DST_REGION` | `[2:0]` | `region_or_core` | 目的 Region 或 Core 选择，具体由 `ram` 和实现配置决定 |
| `DMA0_DST_REGION` | `[7:3]` | Reserved | 写 0 |

源地址按源 Region 选择 Base Pointer 并加上源 Offset。目的端若 `ram=AXI_RAM`，则按目的 Region 选择 Base Pointer 并加上目的 Offset；若 `ram=SB_RAM`，目的 Offset 是 NPU 内部 Shared Buffer 地址，`region_or_core` 用于选择对应 Core/内部目标，不经过系统 Base Pointer。M2M 的具体 stride mode、对齐和可访问 RAM 类型必须由新 DMA RTL 明确。

### 6.13 IFM2 地址、Weight1 和 Scale1 寄存器

| Register ID | 寄存器 | 含义 |
|---:|---|---|
| `0x0B00` / `0x0B04` | `IFM2_BASE0_LO/HI` | IFM2 Base 0 offset |
| `0x0B08` / `0x0B0C` | `IFM2_BASE1_LO/HI` | IFM2 Base 1 offset |
| `0x0B10` / `0x0B14` | `IFM2_BASE2_LO/HI` | IFM2 Base 2 offset |
| `0x0B18` / `0x0B1C` | `IFM2_BASE3_LO/HI` | IFM2 Base 3 offset |
| `0x0B20` / `0x0B24` | `IFM2_STRIDE_X_LO/HI` | IFM2 X byte stride |
| `0x0B28` / `0x0B2C` | `IFM2_STRIDE_Y_LO/HI` | IFM2 Y byte stride |
| `0x0B30` / `0x0B34` | `IFM2_STRIDE_C_LO/HI` | IFM2 Channel byte stride |
| `0x0B40` / `0x0B44` | `WEIGHT1_BASE_LO/HI` | 第二 Weight 流 Base offset |
| `0x0B48` | `WEIGHT1_LENGTH` | 第二 Weight 流长度 |
| `0x0B50` / `0x0B54` | `SCALE1_BASE_LO/HI` | 第二 Scale 流 Base offset |
| `0x0B58` | `SCALE1_LENGTH` | 第二 Scale 流长度 |

`WEIGHT1` / `SCALE1` 是 U65 双 Core 参考配置中的字段。新 NPU 若为单计算 Core，可以将这些 ID 保留为 Reserved；若未来支持多 Core 或独立 Weight/Scale 通道，再定义其生效条件。

## 7. 配置寄存器如何驱动微架构

### 7.1 Conv2D 配置到数据通路的映射

| 数据通路阶段 | 关键寄存器 | 配置内容 | 硬件使用方式 |
|---|---|---|---|
| IFM DMA | `IFM_BASE*`、`IFM_STRIDE_*`、`IFM_REGION` | IFM 外部地址和布局 | 生成 IFM Block/Chunk 的外部读取地址，将 IFM 数据写入 IB |
| IFM Unpack / IB Writer | `IFM_PRECISION`、`IFM_WIDTH/HEIGHT*`、`IFM_PAD_*`、`IFM_ZERO_POINT` | 输入精度、尺寸、Padding 和 Zero Point | 解包、格式整理、Padding 处理和量化输入修正 |
| Weight DMA / Decoder | `WEIGHT_BASE`、`WEIGHT_LENGTH`、`WEIGHT_REGION` | Weight 流地址、长度和 Region | 读取压缩 Weight bitstream，解码后供 DPU 消费 |
| MAC AI / UTRAV | `OFM_*`、`KERNEL_*`、`IFM_DEPTH_M1`、Block Size | 输出空间、Kernel 和 Channel 遍历范围 | 生成 IFM 访问坐标和 uBlock 遍历控制 |
| DPU Array | `IFM_PRECISION`、`KERNEL_STRIDE`、Operation | 操作数精度和计算模式 | 选择有效 Lane、Weight Phase 和乘加模式 |
| Adder / Accumulator | `ACC_FORMAT`、`AB_START` | 累加格式和 AB 内部起始位置 | 保存/读取 Partial Sum，形成最终累加结果 |
| AO 参数读取 | `SCALE_BASE`、`SCALE_LENGTH`、`SCALE_REGION` | Bias/Scale 参数流 | 向 AO 提供 Bias、Scale、Shift |
| AO Scale / Activation | `OFM_PRECISION`、`OFM_ZERO_POINT`、`OFM_SCALE`、`ACTIVATION*` | 输出量化和激活 | 执行 Scale、Shift、Rounding、Saturation 和 Activation |
| OFM DMA | `OFM_BASE*`、`OFM_STRIDE_*`、`OFM_REGION` | 输出地址和布局 | 从 OB 读取打包输出并写回外部内存 |

### 7.2 配置寄存器不等于物理 SRAM 地址

`AB_START`、`IFM_IB_END` 和 `IFM2_IB_START` 是 NPU 内部 Buffer 布局参数，不是 CPU 物理地址，也不是外部 DMA 的 AXI 地址。它们必须按照新 NPU 内部 SRAM 的 Bank、Row、端口和保留区规则进行合法性检查。

U65 参考分析中，IB/AB/OB 的物理 Bank、逻辑 Bank 和地址布局具有专门约束。新 NPU 必须根据自己的 SRAM 组织重新定义内部地址字段宽度和范围，不能直接复制 U65 的 Bank 数量或地址边界。

### 7.3 自动 DMA 与显式 DMA 的区别

- **算子相关 DMA：**Conv2D/Depthwise/Pool 执行时，NPU 控制器依据 IFM、Weight、Scale 和 OFM 配置自动发起相应数据流。
- **显式 M2M DMA：**软件配置 DMA0 描述符后，执行 `nx.npu.dma`，要求 NPU 搬运软件指定的数据区域。

`nx.npu.conv2d` 不应要求 CPU 逐个发出 IFM DMA、Weight DMA、Bias DMA 和 OFM DMA 指令；否则会把内部数据调度职责重新推回 CPU，削弱 NPU 自动调度的价值。

## 8. 控制流程与时序关系

### 8.1 一个算子任务的执行步骤

1. CPU 写入 Base Pointer 和 Region 配置。
2. CPU 写入 IFM/OFM/Kernel/Weight/Scale/Accumulator/Activation 等任务配置。
3. 每次 `nx.npu.config` 都返回该寄存器写入是否有效。
4. CPU 发出 `nx.npu.conv2d` 等算子指令。
5. NPU 对完整上下文进行校验；若无效或资源不可用，立即返回 `ACCEPTED=0` 和拒绝原因。
6. 若校验成功，NPU 复制当前配置为任务上下文快照，返回 `ACCEPTED=1`。
7. NPU 在后台执行 DMA、MAC、Accumulator、AO 和输出写回。
8. 成功时设置 `OP_DONE`；失败时设置相应 Error 和 IRQ Status。
9. 若对应中断使能，NPU IRQ 通知 CPU。
10. CPU ISR 读取 `NPU_STATUS`、`NPU_INT_STATUS` 和错误寄存器，完成软件处理后通过 W1C 清除中断挂起位。

### 8.2 控制流程图

```mermaid
flowchart TD
    S["CPU writes config registers"]
    C["nx.npu.conv2d / pool / elementwise"]
    V{"Context valid and resource ready?"}
    R["Return ACCEPTED=0"]
    Q["Snapshot task context"]
    E["Run DMA / compute / AO"]
    F{"Any execution error?"}
    D{"All required stages complete?"}
    OK["Set OP_DONE"]
    ER["Set OP_ERROR / DMA error"]
    IRQ["Assert NPU IRQ if enabled"]
    ISR["CPU ISR reads status and error"]
    CLR["CPU clears W1C interrupt bits"]

    S --> C
    C --> V
    V -->|"No"| R
    V -->|"Yes"| Q
    Q --> E
    E --> F
    F -->|"Yes"| ER
    F -->|"No"| D
    D -->|"Yes"| OK
    D -->|"No: continue"| E
    OK --> IRQ
    ER --> IRQ
    IRQ --> ISR
    ISR --> CLR
```

**节点说明**

- `CPU writes config registers`：CPU 使用 `nx.npu.config` 设置待提交任务上下文。
- `nx.npu.conv2d / pool / elementwise`：CPU 发出的算子提交指令。
- `Context valid and resource ready?`：检查算子必需寄存器、精度组合、地址范围、内部 Buffer 容量和执行资源。
- `Return ACCEPTED=0`：任务没有被接受，CPU 根据 `REJECT_REASON` 修正配置。
- `Snapshot task context`：把当前配置复制到独立任务上下文，避免之后写配置寄存器改变当前任务。
- `Run DMA / compute / AO`：后台执行数据读取、计算、累加、量化、激活和输出写回。
- `Any execution error?`：检查 DMA、MAC、AO 或其他执行阶段是否报告错误。
- `All required stages complete?`：在无错误前提下，检查本任务所有必需阶段是否完成；若未完成则继续执行。
- `Set OP_DONE`：设置任务成功完成的 Sticky 状态。
- `Set OP_ERROR / DMA error`：记录执行错误和错误来源。
- `Assert NPU IRQ if enabled`：根据中断使能位向 SoC 发出 IRQ。
- `CPU ISR reads status and error`：CPU 读取状态、中断原因和错误地址等信息。
- `CPU clears W1C interrupt bits`：CPU 写 1 清除已处理的中断状态位。

**边 / 方向说明**

1. `CPU writes config registers → nx.npu.conv2d`：配置完成后 CPU 发出执行指令；这是软件控制顺序。
2. `nx.npu.conv2d → Context valid`：执行指令触发完整上下文校验。
3. `Context valid → Return ACCEPTED=0`：校验失败或资源不足，立即拒绝任务，不启动计算。
4. `Context valid → Snapshot task context`：校验成功后保存任务参数快照。
5. `Snapshot task context → Run DMA / compute / AO`：任务控制器消费快照并启动各执行阶段。
6. `Run DMA / compute / AO → Any execution error?`：执行阶段通过 done/error 状态反馈任务控制器。
7. `Any execution error? → Set OP_ERROR / DMA error`：任一必需阶段失败，记录对应错误状态。
8. `Any execution error? → All required stages complete?`：没有错误时继续检查是否全部阶段完成。
9. `All required stages complete? → Set OP_DONE`：全部必需阶段完成且无错误，设置成功完成状态。
10. `All required stages complete? → Run DMA / compute / AO`：还有阶段未完成时继续执行，不报告任务完成。
11. `OP_DONE / OP_ERROR → Assert NPU IRQ`：中断逻辑根据 `NPU_INT_ENABLE` 产生中断请求。
12. `Assert NPU IRQ → CPU ISR`：SoC 中断控制器将中断通知 CPU。
13. `CPU ISR → W1C clear`：软件读取并处理状态后清除对应 Sticky 位。

**时序边界**

该图表示逻辑控制顺序，不是周期级时序图。任务完成条件建议包含所有必需输出写回事务的完成响应；MAC 计算完成、AO 输出完成和外部 DMA 写响应完成是不同事件，不能混成同一个硬件 done。

### 8.3 配置、接受和完成是三个不同事件

| 事件 | 发生位置 | CPU 获得的反馈 | 是否表示计算完成 |
|---|---|---|---|
| Config Accepted | 配置寄存器写入时 | `nx.npu.config` 的 `CFG_VALID=1` | 否 |
| Task Accepted | 算子执行指令时 | `nx.npu.conv2d` 的 `ACCEPTED=1` | 否 |
| Task Completed | NPU 所有必需执行阶段完成后 | `OP_DONE` 状态和 IRQ | 是 |
| Task Failed | NPU 检测到执行/总线错误后 | Error Status 和 IRQ | 失败终态 |

**不需要 ACK 指令的原因：**NPU 的执行状态由硬件状态寄存器和 Sticky 中断状态维护。CPU 只需读取状态并清除中断挂起位，不需要发送一条 ACK 指令让 NPU 知道 CPU 已经看到了完成事件。

## 9. 具体案例 / 完整执行示例

### 9.1 案例输入与假设

`[示例]` 以一个普通 Conv2D 为例，说明配置寄存器和指令之间的关系。此例不是新 NPU RTL 已验证的配置，也不代表新 NPU 的最终精度支持范围。

| 参数 | 示例值 | 说明 |
|---|---:|---|
| IFM Shape | `8 × 8 × 3` | NHWC |
| Kernel | `3 × 3 × 3 × 4` | 3×3 Kernel，Cin=3，Cout=4 |
| Stride | `1 × 1` | X/Y stride 为 1 |
| Padding | SAME | 上下左右各 1 |
| OFM Shape | `8 × 8 × 4` | NHWC |
| IFM Type | INT8 | 输入 signed 8-bit |
| Weight Type | INT8 | 示例假设，Weight 流实际编码由 Weight Decoder/编译器定义 |
| Accumulator | I32 | 示例假设 |
| OFM Type | INT8 | 输出 signed 8-bit |
| IFM Region | Region 0 | Base Pointer 0 |
| Weight Region | Region 1 | Base Pointer 1 |
| Scale Region | Region 2 | Base Pointer 2 |
| OFM Region | Region 3 | Base Pointer 3 |

### 9.2 地址和 Stride 示例

假设系统物理地址如下：

| Base Pointer | 物理基地址 | 用途 |
|---|---:|---|
| `BASEP0` | `0x80000000` | IFM |
| `BASEP1` | `0x81000000` | Weight |
| `BASEP2` | `0x82000000` | Bias/Scale |
| `BASEP3` | `0x83000000` | OFM |

假设 Region-relative offset：

| Tensor | Offset | 最终 Region 解析地址 |
|---|---:|---:|
| IFM | `0x00010000` | `0x80010000` |
| Weight | `0x00020000` | `0x81020000` |
| Scale/Bias | `0x00030000` | `0x82030000` |
| OFM | `0x00040000` | `0x83040000` |

NHWC、INT8 的示例 Stride：

| Tensor | `STRIDE_C` | `STRIDE_X` | `STRIDE_Y` | 推导 |
|---|---:|---:|---:|---|
| IFM | 1 Byte | 3 Byte | 24 Byte | C=3；一行 8×3=24 Byte |
| OFM | 1 Byte | 4 Byte | 32 Byte | C=4；一行 8×4=32 Byte |

因此，IFM 的一个元素坐标 `(x,y,c)` 对应的逻辑地址偏移为：

```text
IFM_offset = IFM_BASE0 + x*IFM_STRIDE_X
                        + y*IFM_STRIDE_Y
                        + c*IFM_STRIDE_C
```

OFM 地址同理。实际 DMA 访问还要结合 Region Base Pointer、Block/Tiling、Burst 对齐和硬件地址生成规则。

### 9.3 软件配置示例

以下汇编是说明指令用法的伪代码。`NPU_REG_*` 是软件头文件中定义的 Register ID 常量；`WEIGHT_STREAM_BYTES`、`SCALE_STREAM_BYTES` 和具体量化参数应由模型编译器产生。

```asm
# t0 = Register ID, t1 = register value, t2 = result

# 1. 配置 Region Base Pointer 0..3（示意：每个 64-bit Base Pointer 分两次写）
li      t0, 0x0080              # BASEP0_LO
li      t1, 0x80000000
nx.npu.config t2, t0, t1

li      t0, 0x0084              # BASEP0_HI
li      t1, 0x00000000
nx.npu.config t2, t0, t1

# 2. 配置 IFM Region 和 IFM Base Offset
li      t0, 0x083C              # IFM_REGION
li      t1, 0
nx.npu.config t2, t0, t1

li      t0, 0x0A00              # IFM_BASE0_LO
li      t1, 0x00010000
nx.npu.config t2, t0, t1

li      t0, 0x0A04              # IFM_BASE0_HI
li      t1, 0
nx.npu.config t2, t0, t1

# 3. 配置 IFM Shape / Precision / Padding
li      t0, 0x0810              # IFM_DEPTH_M1 = 3 - 1
li      t1, 2
nx.npu.config t2, t0, t1

li      t0, 0x0814              # IFM_PRECISION: signed W8, NHWC
li      t1, 0x0001
nx.npu.config t2, t0, t1

li      t0, 0x0800              # IFM_PAD_TOP
li      t1, 1
nx.npu.config t2, t0, t1
li      t0, 0x0804              # IFM_PAD_LEFT
li      t1, 1
nx.npu.config t2, t0, t1
li      t0, 0x0808              # IFM_PAD_RIGHT
li      t1, 1
nx.npu.config t2, t0, t1
li      t0, 0x080C              # IFM_PAD_BOTTOM
li      t1, 1
nx.npu.config t2, t0, t1

# 4. 配置 OFM Shape / Precision
li      t0, 0x0844              # OFM_WIDTH_M1 = 8 - 1
li      t1, 7
nx.npu.config t2, t0, t1
li      t0, 0x0848              # OFM_HEIGHT_M1 = 8 - 1
li      t1, 7
nx.npu.config t2, t0, t1
li      t0, 0x084C              # OFM_DEPTH_M1 = 4 - 1
li      t1, 3
nx.npu.config t2, t0, t1
li      t0, 0x0850              # OFM_PRECISION: signed 8-bit, NHWC
li      t1, 0x0001
nx.npu.config t2, t0, t1

# 5. 配置 Kernel / Accumulator / Activation
li      t0, 0x0880              # KERNEL_WIDTH_M1 = 3 - 1
li      t1, 2
nx.npu.config t2, t0, t1
li      t0, 0x0884              # KERNEL_HEIGHT_M1 = 3 - 1
li      t1, 2
nx.npu.config t2, t0, t1
li      t0, 0x0888              # KERNEL_STRIDE: stride=1, no dilation, depth order
li      t1, 0
nx.npu.config t2, t0, t1
li      t0, 0x0890              # ACC_FORMAT = I32
li      t1, 0
nx.npu.config t2, t0, t1
li      t0, 0x0894              # ACTIVATION = NONE, clip mode selected separately
li      t1, 0
nx.npu.config t2, t0, t1

# 6. 配置 Weight / Scale / OFM Region 和地址
# 具体 Weight/Scale 流长度、Scale、Shift 和压缩格式由编译器提供。
# 这里省略重复的 BASEP1..3、Weight、Scale、OFM 地址寄存器写入。

# 7. 提交 Conv2D 任务
nx.npu.conv2d t2
# t2[0] == 1 表示任务被接受；不代表计算已经完成。
```

**示例限制：**该代码省略了 OFM Base/Stride、Weight/Scale Base/Length、量化 Scale/Shift、内部 Buffer 的 `AB_START` / `IFM_IB_END`、OFM Block Size、Tile 参数和 RegionCFG 等配置。真实驱动必须完整写入目标 NPU 所需字段；不能直接把本段伪代码当作可运行的完整驱动程序。

### 9.4 完成和错误处理中断示例

```asm
# ISR 中读取状态
li      t0, 0x0C08              # NPU_INT_STATUS
nx.npu.read t1, t0

li      t0, 0x0C0C              # NPU_ERROR_CODE
nx.npu.read t2, t0

# 处理完成或错误后，写 1 清除对应 Sticky 中断位
li      t0, 0x0C08              # NPU_INT_STATUS
li      t1, 0x00000003          # 示例：清 OP_DONE 和 OP_ERROR
nx.npu.config t2, t0, t1
```

这里没有 ACK 指令。CPU 通过读取状态获取完成/错误信息，再使用普通配置写操作清除 W1C 中断位。

## 10. 约束、边界条件与异常情况

### 10.1 指令和 NICE 约束

| 条件 | 要求 | 违反后的影响 | 依据 / 验证方式 |
|---|---|---|---|
| NICE 扩展未使能 | 目标 CPU 必须启用 NICE | 指令可能触发 Illegal Instruction | `[Spec]` NICE 配置和目标 Core Databook |
| `mstatus.xs` 为 0 | NICE 指令执行前必须满足 NICE 规范要求 | Illegal Instruction Exception | `[Spec]` NICE Transfer 章节 |
| opcode/funct7 冲突 | `custom-0` 和 `funct7` 编码必须与目标 Core 已有扩展不冲突 | 指令被错误译码或不可用 | `[待验证]` 目标 Nuclei Core 解码配置 |
| `xd/xs1/xs2` 不匹配 | 必须与指令表一致 | 操作数/结果行为不符合规范 | `[待验证]` 指令译码仿真 |
| 请求握手未完成 | `valid` 和请求字段必须保持稳定到 `ready` | 请求丢失或接口协议错误 | `[Spec]` NICE Request Channel |

### 10.2 配置寄存器约束

| 条件 | 要求 | 违反后的影响 |
|---|---|---|
| 未知 Register ID | 不得写入未知寄存器 | `CFG_VALID=0`，返回 `BAD_REGISTER` |
| 写入只读寄存器 | 不允许通过 `nx.npu.config` 修改 RO 字段 | `CFG_VALID=0` |
| Reserved bit 非零 | 保留位必须写 0 | `CFG_VALID=0` 或按寄存器规则屏蔽；本规范建议拒绝 |
| 非法 Precision/Activation/Accumulator 枚举 | 只允许定义的枚举值 | `CFG_VALID=0` |
| 40-bit 地址高位越界 | 高位必须满足 DMA 地址宽度 | 配置拒绝 |
| Region 编号越界 | Region ID 必须在实现范围内 | 配置拒绝 |
| 内部 SRAM 地址越界 | `AB_START`、`IFM_IB_END`、`IFM2_IB_START` 必须符合 SRAM 规划 | 完整上下文校验失败 |
| Block Size 不合法 | 必须满足 uBlock 粒度、MAC 阵列和 SRAM 约束 | 完整上下文校验失败 |
| 缺少必需参数 | 算子执行前必须检查必需寄存器是否配置 | 执行指令返回 `ACCEPTED=0` |

### 10.3 执行与任务状态约束

1. `CFG_VALID=1` 只说明当前单个寄存器写入有效，不代表完整算子配置已经有效。
2. `ACCEPTED=1` 只表示任务已接受并保存上下文快照，不代表 DMA 或 MAC 已完成。
3. NPU 不得在任务仍使用某个配置上下文时，让后续配置写入改变已提交任务的参数。
4. 如果实现只有一个活动任务槽，任务执行期间再次提交算子必须返回 `BUSY`；若实现多任务队列，必须定义队列深度、上下文快照和完成事件关联方式。
5. 任务成功完成建议以所有必需计算、AO 后处理和输出写响应完成为准，而不是仅以 MAC 最后一个结果产生为准。
6. 发生 DMA 或计算错误时，NPU 应记录错误原因，并在安全停止/排空必要事务后产生错误中断；具体错误恢复策略由新 RTL 定义。

### 10.4 DMA 地址与 Cache 一致性

NPU DMA Master 和 CPU Cache 是否一致，取决于 SoC 的 Cache Coherency 设计。若 NPU DMA 不是硬件一致性 Master，驱动必须在启动任务前对输入/Weight/Scale 数据执行必要的 Cache Clean，并在输出 DMA 完成后对 OFM 区域执行必要的 Cache Invalidate。`NPU_INT_STATUS.OP_DONE` 本身不自动代表 CPU Cache 已经失效。

### 10.5 权限和安全

`[Spec]` NICE 请求带有 `nice_req_mmode`，用于指示 CPU 当前是 Machine Mode 还是 User Mode。NPU 访问策略尚未冻结。

`[设计建议]` 在权限策略确定前，先将 `nx.npu.config`、算子提交、DMA 和状态寄存器访问限制在 M-mode；若后续允许 U-mode 推理，必须增加任务地址范围、DMA Region 和中断状态的访问控制，避免用户态任务访问任意物理地址。

## 11. 关键结论

### 11.1 已确认的设计决策

1. CPU-NPU 指令接口采用 Nuclei NICE。
2. 采用 NICE + Register Configuration 方案 B。
3. 指令统一使用 `nx.npu.` 前缀。
4. `nx.npu.config` 负责写入一个 NPU 配置寄存器，并返回配置有效/无效。
5. 配置和执行分离：`nx.npu.conv2d` 等算子指令负责启动任务。
6. 不定义 ACK 指令；任务完成和失败通过 NPU IRQ 与状态寄存器反馈。
7. Arm Ethos-U65 的 IFM、OFM、Kernel、Weight、Scale、Accumulator、Activation 和 DMA 寄存器组织作为优先参考。

### 11.2 基于参考 RTL 得到的设计结论

1. U65 的配置体系把 IFM、OFM、Kernel、Weight、Scale、Accumulator、Activation 和 DMA 参数分组，适合作为新 NPU 的寄存器组织参考。
2. Region Base Pointer 与 Region-relative offset 分离，可以让多个 Tensor 共享一套 Region 地址映射。
3. IFM/OFM 的形状、Stride、Padding 和 Precision 必须与 DMA 地址生成、Tiling 和 MAC 遍历保持一致。
4. Accumulator 格式必须考虑乘积位宽和累加范围，不能只按输入位宽机械决定。
5. MAC 完成、AO 完成、OFM DMA 写响应完成是不同事件；完整任务完成状态必须有明确的终止条件。
6. NICE 的指令响应适合报告“配置是否成功”和“任务是否被接受”；长时间执行结果更适合由独立 NPU IRQ 通知。

### 11.3 对新 NPU 实现的影响

- 需要一个 NICE 指令 Decoder 和配置寄存器写/读通路。
- 需要完整任务配置校验器。
- 需要在任务提交时保存配置快照。
- 需要 NPU 状态寄存器、Sticky 中断状态和错误详情寄存器。
- 需要定义 DMA Region、Base Pointer、外部地址和内部 SRAM 地址之间的关系。
- 需要在编译器/SDK 中提供 Register ID 常量、寄存器写入 API、算子提交 API 和 ISR 驱动。

## 12. 尚未确认 / 待验证事项

| 待验证问题 | 当前缺少的证据 | 建议验证方法 | 状态 |
|---|---|---|---|
| 目标 Nuclei Core 的 `custom-0` 是否可用 | 当前未提供目标 Core 的完整配置和已有自定义指令表 | 检查 Core 配置、NICE decoder 和 opcode 冲突 | 未开始 |
| 默认 NICE Decode 是否足够 | 尚未确定是否需要修改 `exu_nice_decode.v` | 先按默认格式做译码仿真；若资源不足再评估自定义 Decode | 未开始 |
| 新 NPU 外部 DMA 地址宽度 | 当前 U65 参考 RTL 使用 40-bit AXI 地址，新 NPU 地址宽度未冻结 | 检查新 NPU DMA/SoC 总线规格 | 未开始 |
| 新 NPU 是否保留 8 个 Base Pointer / 8 个 Region | 尚未确认新 SoC 的内存区域和 DMA 资源数量 | 根据 SoC 地址空间和 DMA Master 设计确定 | 未开始 |
| 新 NPU 内部 IB/AB/OB 地址字段 | U65 的 Bank/Row 布局不能直接套用到新 NPU | 根据新 SRAM Bank、深度、端口和保留区重新定义 | 未开始 |
| 新 NPU 支持哪些 Precision/Accumulator 格式 | 参考 U65 支持 W8_I8/W8_I16/W8_I32 和 I32/I40/F16；新 MAC RTL 未提供 | 根据乘法器、累加器位宽和溢出策略确认 | 未开始 |
| Pool/Elementwise 的完整模式集合 | 参考 U65 命令编码可作为候选，新硬件算子支持范围未确认 | 与算子库和 MAC/AO RTL 对齐 | 未开始 |
| Weight/Scale 数据流格式 | 参考 U65 使用 Weight Decoder 和 BAS 参数流；新格式未定义 | 与模型编译器、Weight Decoder 和 AO 参数接口共同定义 | 未开始 |
| 配置上下文数量和任务队列深度 | 当前文档只定义逻辑快照语义，未冻结物理队列结构 | 根据期望并发度和任务调度架构确定 | 未开始 |
| `OP_DONE` 的最终完成点 | 需要结合新 DMA 的写响应和输出 Buffer 发布逻辑 | RTL 追踪 + 波形验证 | 未开始 |
| 错误恢复和 DMA abort 语义 | 当前只有错误上报建议，没有新 RTL 状态机 | 定义错误后排空、停止、重试和复位行为 | 未开始 |
| CPU Cache Coherency | SoC Cache/DMA 一致性方案未提供 | 明确 coherent/non-coherent DMA 和驱动维护策略 | 未开始 |
| M-mode/U-mode 访问策略 | 当前未定义软件安全模型 | 结合 PMP、OS 和 DMA 地址保护设计确认 | 未开始 |
| 中断 PLIC 连接和优先级 | SoC 中断拓扑未提供 | 定义 IRQ 号、触发类型、优先级和清除流程 | 未开始 |

## 13. 参考资料与源码定位

| 类型 | 文档 / 文件 / 模块 / 符号 | 具体位置 | 支持的内容 |
|---|---|---|---|
| Spec | `Nuclei_NICE_Extension` | 第 5 章，pp. 7–9 | NICE 指令格式、默认译码、funct7 类型位和用户自定义 Decode |
| Spec | `Nuclei_NICE_Extension` | 第 6 章，pp. 10–12 | NICE Request、One-Cycle Response、Multi-Cycle Response 和 Memory Channel |
| Spec | `Nuclei_NICE_Extension` | 第 7 章，pp. 13–15 | NICE 单周期/多周期响应及 Blocking/Non-Blocking 行为 |
| Spec | `Nuclei_NICE_Extension` | 第 8–9 章，pp. 16–21 | NICE Memory Access 和 Response Error 语义 |
| Spec | `Nuclei_nacc_doc_v1.0.8` | 第 7 章、第 8 章 | NACC 中断类别和寄存器组织；仅作辅助参考，不直接作为 NX ISA 定义 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser_pkg.sv` | 91–193 行 | U65 `NPU_OP_*`、`NPU_SET_*` 命令编码 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv` | 45–301 行 | U65 Base、Base Pointer、TSU、IFM/OFM/Weight/Scale/DMA Register Offset |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv` | 2430–2599 行 | Operation、Precision、Activation、Resampling、Accumulator、Weight Order 等枚举和位宽 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv` | 2641–2755 行 | `stripe_config_t` 与 `stripe_config_core1_t` 完整配置字段 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 180–200 行 | U65 命令 ID 到寄存器字段的映射 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 230–290 行 | Padding、Shape、Kernel、Accumulator、Activation、Region 等字段写入 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 520–560 行 | IFM/OFM Precision、Kernel Stride、Dilation、Weight Order、IFM2 Broadcast 字段编码 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv` | 424–503 行 | U65 Operation 命令和 DMA0 命令识别 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv` | 791–811 行 | Pool MAX/AVG/Reduce 和 Elementwise 子操作编码 |
| RTL | `logical/ethosu65_cc/verilog/ethosu65_cc_reg.sv` | 5101–5117 行 | BASEP0..BASEP7 和 REGIONCFG 输出组织 |
| RTL | `logical/ethosu65_dma/verilog/ethosu65_dma_fm_block_ctrl.sv` | 277–319 行 | IFM/IFM2/OFM Region Base Pointer 和 Stride 使用 |
| RTL | `logical/ethosu65_dma/verilog/ethosu65_dma_stream_reader.sv` | 333–340 行 | Weight/Scale Stream Reader 使用 Base Pointer 和 RegionCFG |
| Wiki | `01-System-Architecture-and-Conv2D-Dataflow` | 控制系统和 Conv2D 数据流章节 | CC/TSU、Stripe/Block、DMA、MAC、AO 的关系 |
| Wiki | `02-MAC-Microarchitecture` | MAC CTRL、AI、Adder/Accumulator 章节 | MAC 配置字段、遍历和累加接口 |
| Wiki | `03-DMA-Microarchitecture` | DMA Channel、Region Address 和 M2M 章节 | IFM/WGT/BAS/OFM/M2M 数据流和地址类型 |
| Wiki | `04-Memory-Microarchitecture` | Shared Buffer、IB/AB/OB 和 Memory Map 章节 | 内部 SRAM 地址和生命周期约束 |
| Wiki | `05-Tiling-and-Data-Reuse` | Stripe、Block、uBlock 和 Tiling 章节 | OFM Block、IFM Patch 和 Block 参数语义 |
| Wiki | `06-Cross-Operation-Dataflow` | Producer/Consumer 和 Completion 章节 | 任务完成、DMA 写回和跨算子依赖边界 |
| Wiki | `10-Quantization-and-Activation` | AO Scale、Bias、Shift、Activation 章节 | 输出量化和激活配置的实际用途 |
| Wiki 规范 | `NPU_RTL_Technical_Wiki_Standard_and_Template_v1.3` | 第 12 章及附录 | 统一章节顺序、证据标签、图示和自审要求 |

---

## 附录 A：错误码建议

以下错误码是 `[设计建议]`，新 RTL 应统一实现并在 SDK 头文件中公开。

| Error Code | 名称 | 含义 |
|---:|---|---|
| `0x00` | `NPU_ERR_NONE` | 无错误 |
| `0x01` | `NPU_ERR_BAD_REGISTER` | Register ID 不存在 |
| `0x02` | `NPU_ERR_READ_ONLY` | 对只读寄存器执行写操作 |
| `0x03` | `NPU_ERR_RESERVED_BITS` | Reserved bit 非零 |
| `0x04` | `NPU_ERR_BAD_ENUM` | Precision/Activation/Mode 等枚举非法 |
| `0x05` | `NPU_ERR_RANGE` | 参数超出实现范围 |
| `0x06` | `NPU_ERR_BAD_REGION` | Region 编号无效 |
| `0x07` | `NPU_ERR_BAD_ADDRESS` | 地址越界、对齐错误或高位无效 |
| `0x08` | `NPU_ERR_SRAM_RANGE` | 内部 SRAM 地址或容量规划非法 |
| `0x09` | `NPU_ERR_MISSING_CONFIG` | 缺少算子执行必需配置 |
| `0x0A` | `NPU_ERR_CONFIG_CONFLICT` | 配置组合不兼容 |
| `0x0B` | `NPU_ERR_BUSY` | NPU 当前不能接受新的任务 |
| `0x0C` | `NPU_ERR_QUEUE_FULL` | 任务队列已满（若实现队列） |
| `0x0D` | `NPU_ERR_DMA_READ` | DMA 读错误 |
| `0x0E` | `NPU_ERR_DMA_WRITE` | DMA 写错误 |
| `0x0F` | `NPU_ERR_ECC` | ECC 不可纠正错误 |
| `0x10` | `NPU_ERR_INTERNAL` | NPU 内部错误 |
| `0x11` | `NPU_ERR_ABORTED` | 任务被软件或系统终止 |

## 附录 B：建议的 SDK 接口形态

以下为软件 API 形态示意，不是本规范要求的最终 C ABI。

```c
/* Register access */
int nx_npu_config_write(uint16_t reg_id, uint32_t value);
uint32_t nx_npu_config_read(uint16_t reg_id);

/* Operation submission */
int nx_npu_submit_conv2d(void);
int nx_npu_submit_depthwise(void);
int nx_npu_submit_pool(uint32_t mode);
int nx_npu_submit_elementwise(uint32_t mode);
int nx_npu_submit_dma(void);

/* Status and interrupt */
uint32_t nx_npu_get_status(void);
uint32_t nx_npu_get_irq_status(void);
uint32_t nx_npu_get_error_code(void);
void nx_npu_clear_irq(uint32_t w1c_mask);
```

SDK 驱动应在 `nx_npu_submit_*()` 之前完成完整寄存器配置和 Cache 维护；提交成功后等待 IRQ 或通过状态寄存器轮询。驱动不得把 `ACCEPTED=1` 误认为任务已经完成。

## 附录 C：交付前自检

- [x] 使用统一 Wiki 模板的章节骨架，包含文档信息和变更历史。
- [x] 区分 NICE Spec 事实、Arm U65 RTL 事实、新 NPU 设计决策和待验证事项。
- [x] 指令命名统一使用 `nx.npu.` 前缀。
- [x] 配置与执行分离，`nx.npu.config` 返回配置有效/无效。
- [x] 算子执行采用异步接受模型，执行完成/失败通过 IRQ 和状态寄存器通知。
- [x] 未定义 ACK 指令；中断清除采用 W1C 状态寄存器写入。
- [x] 区分系统物理地址、Region-relative offset 和 NPU 内部 SRAM 地址。
- [x] 图采用纵向布局，避免过宽；每个图均提供节点、边/方向和图示边界说明。
- [x] 给出 Conv2D 配置示例，并明确标注省略字段和示例假设。
- [x] 对尚未由新 NPU RTL 证明的内容列入待验证事项。
- [ ] 目标 Nuclei Core 的 opcode/funct7 冲突检查和实际 NICE Decoder 仿真。
- [ ] 新 NPU RTL 完成后逐项核对寄存器位宽、复位值、访问权限和执行行为。
- [ ] 完成任务完成点、错误排空、IRQ 和 W1C 行为的 RTL 仿真及波形验证。

**最终说明：**本文件是 NX NPU 自定义指令集与寄存器架构的 v0.1 设计提案。Arm U65 字段和编码只作为优先参考；新 NPU RTL 的实际能力、地址宽度、内部 SRAM 布局和算子支持范围冻结后，必须更新本规范并形成寄存器级 RTL 对照表。
