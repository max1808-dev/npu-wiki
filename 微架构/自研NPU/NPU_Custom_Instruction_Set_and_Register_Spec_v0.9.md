# NX NPU 自定义指令集与寄存器定义

> 本文的设计决策以当前项目已经确认的 NICE + Register Configuration 方案 B 为基准；Arm Ethos-U65 RTL 作为寄存器组织和算子配置语义的主要参考。

## 文档信息

| 项目       | 内容                                                                                                                                                                                      |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文档名称     | NPU Custom Instruction Set and Register Specification                                                                                                                                   |
| 文档版本     | v0.9                                                                                                                                                                                    |
| 文档状态     | 设计提案 / 待硬件接口评审                                                                                                                                                                          |
| 保密级别     | 内部保密                                                                                                                                                                                    |
| 分析对象     | 基于 Nuclei NICE 接口的自定义 NPU 指令集、配置寄存器和执行状态接口                                                                                                                                              |
| 主要参考 RTL | Arm NPU RTL                                                                                                                                                                             |
| 接口规范     | Nuclei NICE Extension；Nuclei NACC 文档仅作辅助参考                                                                                                                                              |
| 分析日期     | 2026-12-04                                                                                                                                                                              |
| 关联文档     | 01 System Architecture；02 MAC Microarchitecture；03 DMA Engine；04 Memory Architecture；05 Tiling and Data Reuse；06 Cross-Operation Dataflow；10 Quantization and Activation；Wiki 编写规范 v1.3 |

## 变更历史

| 版本   | 日期         | 修改内容                                                                                                                                                  |                                                                                                    |
| ---- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| v0.1 | 2026-12-04 | 建立 NX NPU 自定义指令集、NICE 编码约定、Arm 风格配置寄存器映射、任务提交和中断状态模型                                                                                                  |                                                                                                    |
| v0.2 | 2026-12-04 | 合并算子专用启动指令为统一 `nx.npu.start rd, rs1`，通过 OP_TYPE/OP_MODE 选择任务类型和子模式                                                                                    |                                                                                                    |
| v0.3 | 2026-12-04 | 将显式 M2M DMA 从计算任务 selector 中分离，新增独立 DMA 提交指令；定义多任务状态和错误管理                                                                                             |                                                                                                    |
| v0.4 | 2026-12-04 | DMA 提交指令调整为无源操作数的 `nx.npu.dma.start rd`；删除专用全局/任务状态查询指令，统一通过 `nx.npu.read` 读取寄存器；精简 Memory Space 章节，仅保留 CPU/NPU 数据交换空间、NPU 内部相关 Buffer 划分及 Region 地址组织。 | |
| V0.5 | 2026-12-04 | 删除 AI 冗余错误描述；统一 Compute Selector 位定义，OP_TYPE 使用 10 bit（rs1[9:0]），OP_MODE 使用 4 bit（rs1[13:10]），Reserved 为 rs1[31:14]。                                                                                                                                           |                                                                                                    |
| v0.6 | 2026-12-04 | 参考 U65 的 Outstanding Operation、Stripe/Block 跟踪和全局故障模型，删除软件可见 Task ID、逐任务状态/错误寄存器；保留内部 Stripe/Operation Context；改为全局状态、错误来源/通道、Sticky IRQ 与内部在途计数管理。 | |
| v0.7 | 2026-12-08 | 在不改变 v0.6 已定义指令编码的前提下，使用原 Reserved 编码 `funct7[3:0]=0x4` 新增 `nx.npu.reset`；补全显式 M2M DMA0 控制寄存器及字段语义；定义 Reset 接受、排空、清理和完成状态。 | |
| v0.9 | 2026-12-08 | 重写第 12 章，限定为影响 ISA、寄存器、Driver/Runtime、编译器及 CPU–NPU 数据交互的软件可见参数；将纯 RTL/微架构实现参数移出本章。 | |
| v0.8 | 2026-12-08 | 新增关键参数与待冻结项章节。 | |

## 1. 本文要解决的问题

本文定义 CPU 如何通过 Nuclei NICE 接口控制自研 NPU，以及 NPU 对软件公开哪些配置寄存器和执行状态。

需要回答以下问题：

1. CPU 使用哪些自定义指令配置 NPU、启动算子和读取状态？
2. 如何将 NICE 的 `rd/rs1/rs2` 操作数映射到 NPU 的内部配置寄存器？
3. 如何尽可能保留 Arm Ethos-U65 的 IFM、OFM、Kernel、Weight、Scale、Accumulator、DMA 等寄存器设计风格？
4. Conv2D、DepthwiseConv2D、Pool、Elementwise 和显式 M2M DMA 如何分别提交？
5. 计算配置有效性、任务接受、任务完成和执行失败分别通过什么机制反馈给软件？
6. 如何将数据在host CPU和NPU间进行传输？
7. 如何通过 Outstanding Operation/DMA 跟踪、全局状态、错误通知和 IRQ 管理多个在途操作？

**核心设计结论：**采用 `nx.npu.config` 写入配置寄存器，采用统一的 `nx.npu.start rd, rs1` 提交任务。`nx.npu.start` 的 `rs1.OP_TYPE` 选择 Conv2D、Depthwise、Pool、Elementwise 等计算任务；显式 M2M DMA 使用独立的 `nx.npu.dma.start` 指令。配置指令立即返回配置有效/无效；`start` 立即返回任务是否被接受；实际执行完成或失败通过全局状态寄存器、全局错误信息和 NPU 中断通知 CPU；硬件内部使用 Outstanding 计数和队列跟踪在途操作，不向软件更新内部 Outstanding 计数。

## 2. 分析范围与边界

### 2.1 本文包含

- NICE 指令编码及请求/响应约定。
- 配置寄存器命名、分组、字段和地址组织。
- NPU Operation/Stripe/Block 在途跟踪、全局执行状态、中断和错误反馈机制。
- 以Conv2D为例说明计算配置和执行示例。

### 2.2 本文不包含

- 具体的微架构实现细节。
- TFLite/Vela 图编译器的完整实现。
- RISC-V GNU/LLVM 汇编器、反汇编器和编译器后端的实现细节。

### 2.3 证据与标记约定

| 标记       | 含义                                         |
| -------- | ------------------------------------------ |
| `[Spec]` | Nuclei NICE 或相关接口规范明确规定的内容                 |
| `[RTL]`  | 可由当前 Arm U65 参考 RTL 直接核实                   |
| `[设计决策]` | 本项目已经确定的指令或接口设计约束                          |
| `[设计建议]` | 为形成完整架构而提出、仍需硬件评审确认的方案                     |
| `[推断]`   | 根据参考 RTL 结构推导的设计含义                         |
| `[示例]`   | 为说明配置和执行而构造的例子                             |
| `[待验证]`  | 需要新 NPU RTL、Nuclei Core 配置、仿真或 SoC 集成验证的事项 |
| `[待定]`   | 当前还不清楚，尚需调研                                |

## 3. 背景与关键概念

### 3.1 NICE 是 CPU 的自定义指令协处理接口

`[Spec]` NICE（Nuclei Instruction Co-unit Extension）允许 CPU 将自定义指令发送给外部协处理单元。CPU 通过 NICE 请求通道发送完整指令编码以及 `rs1/rs2/rs3` 的寄存器值；NICE Core 通过单周期或多周期响应通道返回结果。

本设计使用 NICE 的整数操作数通路，不使用 FPU 寄存器、MAC 专用 `rs3` 或 64-bit pair 特性。这样可以减少对具体 Nuclei Core 可选配置的依赖。

NICE 请求通过 `nice_req_valid && nice_req_ready` 完成接受握手。请求有效期间，指令和操作数必须保持稳定，直到握手成功。

本设计使用的 NICE 信号如下：

| 信号                                  | 方向（相对 NICE Co-unit） | NX NPU 用途                                                 |
| ----------------------------------- | ------------------- | --------------------------------------------------------- |
| `nice_req_valid` / `nice_req_ready` | Request / handshake | 接收 CPU 发出的自定义指令                                           |
| `nice_req_instr`                    | Input to NPU        | 完整 32-bit 指令编码                                            |
| `nice_req_rs1` / `nice_req_rs2`     | Input to NPU        | Register ID、配置值或 Pool/Elementwise mode                    |
| `nice_req_mmode`                    | Input to NPU        | 当前 CPU 指令执行特权级；用于访问权限检查                                   |
| `nice_rsp_1cyc_type`                | Output from NPU     | 指示返回 One-Cycle Response                                   |
| `nice_rsp_1cyc_dat`                 | Output from NPU     | 返回配置结果、任务接受结果或寄存器数据                                       |
| `nice_rsp_1cyc_err`                 | Output from NPU     | 仅用于非法/不支持指令等架构级错误；普通配置无效不使用该信号                            |
| `nice_rsp_multicyc_*`               | Output/handshake    | v0.1 不使用；长时间任务不占用 NICE 多周期响应                              |
| `nice_icb_cmd_*` / `nice_icb_rsp_*` | NICE memory channel | v0.1 不使用于 Tensor/Weight/Scale DMA；数据搬运由 NPU DMA Master 发起 |
| `nice_mem_holdup`                   | NICE memory hold    | v0.1 不使用，因为 NPU 大块 DMA 不经 CPU LSU                         |

`nice_req_rs3` 和 pair-register 信号也不使用；本指令集只使用整数 GPR 的 `rs1/rs2`。

### 3.2 需要的NICE接口功能

NICE 是 CPU 指令级协处理接口。本文采用 NICE 作为 CPU 发起自定义操作的接口。

本设计的 IFM、Weight、Bias/Scale 和 OFM 等大块数据搬运由 NPU 自己的 DMA Master 完成，不通过 NICE LSU 通道逐字搬运。

### 3.3 Register Configuration 方案 B

`[设计决策]` 采用两阶段模型：

1. **配置阶段：**CPU 使用 `nx.npu.config` 将寄存器 ID 和 32-bit 配置值写入 NPU 配置寄存器组。
2. **执行阶段：**CPU 使用统一的 `nx.npu.start rd, rs1` 提交任务；`rs1` 指定 OP_TYPE 和可选 OP_MODE，NPU 据此校验当前配置并启动对应任务。

配置指令和执行指令分离。一个算子任务需要的张量地址、形状、Stride、Padding、精度、Accumulator、Activation 和量化参数，都由配置寄存器提供；`nx.npu.start` 只通过 `rs1` 选择执行类型及必要的少量操作模式参数。新增 `nx.npu.reset` 用于请求 NPU 软复位；该指令使用此前保留的指令编号，不改变已有指令编码。

### 3.4 CPU–NPU 数据交互与 NPU 内部 Memory Space

本节定义CPU 与 NPU 之间交换数据使用的系统内存，以及 NPU 内部用于接收、暂存和输出这些数据的 Buffer。NPU SRAM 的 Bank、容量和具体微架构组织待定。

#### 3.4.1 CPU–NPU 数据交换空间

**CPU–NPU Shared System Memory** 是 CPU 与 NPU 交换 Tensor 数据的系统内存空间。CPU 将输入数据、模型参数和输出缓冲区放在该空间中；NPU 通过 DMA 读取输入和参数，并将计算结果写回该空间。

| 数据类型                                   | 传输方向                       | 用途                      |
| -------------------------------------- | -------------------------- | ----------------------- |
| IFM                                    | Shared System Memory → NPU | 输入 Feature Map          |
| Weight                                 | Shared System Memory → NPU | 模型权重                    |
| Bias / Scale / Quantization Parameters | Shared System Memory → NPU | Bias、量化 Scale、Shift 等参数 |
| OFM                                    | NPU → Shared System Memory | 输出 Feature Map          |
| 中间 Tensor                              | 依执行策略决定                    | 可保留在 NPU 内部 Buffer(U65) |

该空间可以由 SoC 的 DRAM 或系统 SRAM 实现。具体物理介质和地址范围待定；

#### 3.4.2 NPU 内部数据 Buffer

NPU 从 Shared System Memory 读取的数据进入 NPU 内部 Buffer，供计算单元使用；计算结果保存在内部 Buffer，再由 DMA 写回 Shared System Memory。

| NPU 内部空间            | 保存的数据                      | 数据交互用途                      |
| ------------------- | -------------------------- | --------------------------- |
| IFM Buffer          | IFM Tile                   | 接收从系统内存搬入的输入数据，供 MAC/计算单元读取 |
| Weight Buffer       | Weight Tile                | 接收模型权重，供 MAC 阵列读取           |
| Bias / Scale Buffer | Bias、Scale、Shift 等参数       | 为累加结果处理和输出量化提供参数            |
| OFM Buffer          | 输出 Feature Map Tile / 中间结果 | 暂存计算输出，供后续处理或 DMA 写回        |
| Accumulator Buffer  | MAC 部分和、累加结果               | 保存计算过程中的累加数据，供后续计算和输出处理使用   |

`[设计建议]` NPU内部buffer的管理最好由NPU自己来管理。目前的U65需要软件来参与管理。最终如何实现尚需讨论。

#### 3.4.3 Region 与系统内存地址

CPU 通过配置寄存器提供 NPU DMA 所需的系统内存地址。参考 U65 的 Region 组织方式，采用 Region Base Pointer 加相对 Offset 的寻址形式：

```text
NPU_DMA_Address = BASEP[region_id] + region_offset

```

| 字段               | 用途                                         |
| ---------------- | ------------------------------------------ |
| `BASEP0..BASEP7` | Region 的系统内存基地址                            |
| `region_id`      | 由 IFM、OFM、Weight、Scale 或 DMA 配置选择对应 Region |
| `region_offset`  | 相对于所选 Region 基地址的偏移                        |

Region 是 NPU DMA 对内存地址范围的逻辑组织方式。Region 数量、Base Pointer 位宽和地址范围以待定。

#### 3.4.4 数据交互与配置关系

- IFM、Weight、Bias/Scale 和 OFM 的系统内存位置由对应的 Region 与 Base/Offset 配置寄存器指定。
- ==🔴U65 内部 Buffer 的位置或边界由对应的内部 Buffer 配置字段指定，例如 `AB_START`、`IFM_IB_END` 等。我们的NPU的管理策略待定。==
- 自动数据搬运由算子任务配置触发；显式 M2M DMA 由 `nx.npu.dma.start` 提交。
- CPU 不通过 NICE 指令逐字读写 IFM/Weight/OFM 数据；CPU 配置地址和任务参数，数据由 NPU DMA 与内部数据通路搬运。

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

| 节点                           | 实际对象           | 职责                                       | 输入                       | 输出 / 状态             |
| ---------------------------- | -------------- | ---------------------------------------- | ------------------------ | ------------------- |
| CPU                          | RISC-V 主处理器    | 执行驱动程序和模型运行时，发出 NX NPU 指令                | 软件生成的寄存器配置和算子调用          | NICE 指令请求、状态读取和中断处理 |
| NICE                         | Nuclei 指令协处理接口 | 在 CPU 与 NPU 指令单元之间传递指令和 GPR 操作数          | 指令编码、`rs1`、`rs2`         | 请求握手和指令响应           |
| NX NPU instruction decoder   | 新 NPU 指令译码器    | 识别 `nx.npu.config`、算子执行指令和状态读取指令         | NICE 指令编码                | 配置写、状态读或任务提交请求      |
| Configuration register bank  | NPU 配置寄存器组     | 保存 IFM、OFM、Weight、Scale、Kernel、DMA 等任务参数 | Register ID 和 32-bit 配置值 | 当前待提交任务上下文          |
| Configuration validator      | 配置校验器          | 检查寄存器值、必需参数、地址范围和算子约束                    | 当前配置上下文和算子类型             | 有效/无效及错误原因          |
| Task context snapshot        | 任务上下文快照        | 在任务提交时保存本次执行所需的完整配置，避免执行中配置变化影响当前任务      | 已校验的配置寄存器                | 供执行控制器消费的任务描述符      |
| NPU task controller          | NPU 任务控制器      | 调度 DMA、MAC、Accumulator 和 AO 等阶段          | 任务描述符、模块完成/错误反馈          | 各模块启动、停止和控制信号       |
| DMA / MAC / Accumulator / AO | NPU 执行数据通路     | 搬运 Tensor/Weight/Scale，执行计算、累加、量化和激活     | 外部数据、内部 SRAM 数据及配置       | OFM 数据、完成事件或执行错误    |
| Status / interrupt registers | 状态和中断寄存器       | 保存 Busy、Done、Error、IRQ Pending 和错误原因     | 执行模块事件、Decoder 的状态读取请求   | CPU 可读取的状态和中断原因     |
| NPU IRQ to PLIC              | NPU 中断输出       | 将完成/错误事件通知 CPU 中断控制器                     | 中断使能和挂起状态                | CPU 中断请求            |

**边 / 方向说明**

| 方向                           | 传递内容                             | 发起方 / 驱动方                        | 接收方如何使用                             | 关系类型    |
| ---------------------------- | -------------------------------- | -------------------------------- | ----------------------------------- | ------- |
| CPU → NICE                   | `nx.npu.*` 指令                    | CPU 执行自定义指令                      | NICE 接口开始一次请求                       | 指令请求    |
| NICE → Decoder               | 指令字、`rs1`、`rs2`                  | CPU/NICE 请求通道                    | Decoder 根据 opcode/funct7 识别操作并读取操作数 | 指令和操作数  |
| Decoder → Config Bank        | Register ID、32-bit value         | `nx.npu.config` 指令               | 更新对应配置寄存器                           | 配置写入    |
| Decoder → Status             | 状态/寄存器读取请求                       | `nx.npu.read` 或 `nx.npu.read` 指令 | 选择对应状态或寄存器值并送回 NICE 响应路径            | 读请求     |
| Config Bank → Validator      | 当前任务配置字段                         | 执行指令触发校验                         | 检查配置完整性和字段合法性                       | 配置输入    |
| Validator → Descriptor       | 校验通过的配置快照                        | Validator                        | 保存本次任务的独立参数                         | 任务上下文   |
| Descriptor → Task Controller | 完整任务描述符                          | 提交逻辑                             | 启动相应算子执行流程                          | 任务提交    |
| Task Controller → Datapath   | DMA/MAC/AO 控制命令                  | Task Controller                  | 执行数据搬运、乘加、累加和输出处理                   | 控制      |
| Datapath → Status            | 完成事件、DMA 错误或计算错误                 | 执行模块                             | 更新状态和错误原因                           | 完成/错误反馈 |
| Status → IRQ                 | 中断挂起状态                           | 中断逻辑                             | 在对应中断使能时拉起 NPU IRQ                  | 中断请求    |
| IRQ → CPU                    | NPU 中断请求                         | NPU 中断输出                         | CPU 进入 ISR，读取状态和错误原因                | 异步通知    |
| Status → NICE                | 状态寄存器读取结果（经 Decoder/NICE 响应路径返回） | 状态寄存器读出逻辑                        | NICE 将数据写回 `rd`                     | 读响应     |

**图示边界与限制**

- `NPU IRQ` 是独立的 SoC 中断输出。
- 任务上下文快照是本规范建议的隔离机制；自定义 NPU RTL 是否采用寄存器复制、FIFO descriptor 或其他等价实现，待 RTL 设计确认。

## 5. 自定义指令集定义

### 5.1 指令编码约定

`[Spec]` Nuclei NICE 使用 RISC-V 32-bit 指令格式。指令字段如下：

```text
 31             25 24      20 19      15 14 13 12 11       7 6          0
+----------------+----------+----------+--+--+--+-----------+------------+

| funct7 | rs2 | rs1 | xd | xs1 | xs2 | rd | opcode |

+----------------+----------+----------+--+--+--+-----------+------------+

```

| 字段       | 位         | 用途                             |
| -------- | ---------: | ------------------------------ |
| `opcode` | `[6:0]`   | 使用 RISC-V `custom-0`：`0001011` |
| `rd`     | `[11:7]`  | 指令结果写回的 GPR                    |
| `xs2`    | `[12]`    | 是否读取 `rs2`                     |
| `xs1`    | `[13]`    | 是否读取 `rs1`                     |
| `xd`     | `[14]`    | 是否写回 `rd`                      |
| `rs1`    | `[19:15]` | 第一个源 GPR                       |
| `rs2`    | `[24:20]` | 第二个源 GPR                       |
| `funct7` | `[31:25]` | 指令子操作编码                        |

**编码约束：**

1. `[设计建议]` 使用 `custom-0`。
2. `[Spec]` NICE 默认译码中 `funct7[6]`、`funct7[5]`、`funct7[4]` 分别与 MAC/FPU/Pair 类型相关。本设计将这三位固定为 `000`，只使用 `funct7[3:0]` 作为 NX NPU 指令编号。
3. 所有配置值按 32-bit 传输，64-bit/40-bit 寄存器拆分为多个 32-bit Register ID。

### 5.2 指令总表

 计算任务由 `nx.npu.start` 统一提交；独立 DMA 任务由 `nx.npu.dma.start` 提交。
 
`[设计建议]` DMA 任务与计算任务采用独立的状态管理和中断通知机制。

DMA 任务：通过 DMA 专用状态寄存器记录任务执行状态，并通过 DMA 中断通知 CPU 任务完成或执行错误。
    
计算任务：通过计算任务专用状态寄存器记录任务执行状态，并通过计算任务中断通知 CPU 任务完成或执行错误。
    
两类任务的状态管理和中断通知相互独立，分别维护各自的任务生命周期，不共享任务状态寄存器。

| 指令                           | `funct7[3:0]` | `xd` | `xs1` | `xs2` | 操作数约定                                    | 功能              |
| ---------------------------- | -------------: | ----: | -----: | -----: | ---------------------------------------- | --------------- |
| `nx.npu.config rd, rs1, rs2` | `0x0`         | 1    | 1     | 1     | `rs1` = Register ID；`rs2` = 32-bit value | 写配置寄存器，返回配置是否有效 |
| `nx.npu.read rd, rs1`        | `0x1`         | 1    | 1     | 0     | `rs1` = Register ID                      | 读取 NPU 寄存器      |
| `nx.npu.start rd, rs1`       | `0x2`         | 1    | 1     | 0     | `rs1` = Compute Selector                 | 提交计算任务          |
| `nx.npu.dma.start rd`        | `0x3`         | 1    | 0     | 0     | 无源操作数；DMA 参数来自配置寄存器                      | 提交已配置的 DMA 任务   |
| `nx.npu.reset rd`            | `0x4`         | 1    | 0     | 0     | 无源操作数；复位范围由本规范定义                         | 请求 NPU 软复位       |
| Reserved                     | `0x5–0xF`     | —    | —     | —     | —                                        | 保留              |
|                              |               |      |       |       |                                          |                 |

`nx.npu.reset` 使用原 Reserved 编码 `0x4`；其指令格式和复位过程见第 5.6.1 节。

#### 5.2.1 `nx.npu.start` 的 Compute Selector

`nx.npu.start` 的 `rs1` 只描述计算操作：

| `rs1` 位   | 字段        |     位宽 | 含义                                |
| --------- | --------- | -----: | --------------------------------- |
| `[9:0]`   | `OP_TYPE` | 10 bit | 计算任务类别，支持最多 1024 种算子类型编码          |
| `[13:10]` | `OP_MODE` |  4 bit | Pool/Elementwise等算子的子模式           |
| `[31:14]` | Reserved  | 18 bit | 必须为 0；RV64 下 `[XLEN-1:32]` 也必须为 0 |

Selector 编码统一定义为：

```c
rs1 = ((uint32_t)OP_MODE << 10) | (uint32_t)OP_TYPE;
```

其中 `OP_TYPE` 的有效编码范围为 `0x000–0x3FF`，`OP_MODE` 的有效编码范围为 `0x0–0xF`。对于不使用子模式的算子，`OP_MODE` 必须为 0。

|     `OP_TYPE` | 名称          | `OP_MODE`        | 任务含义                                              |
| ------------: | ----------- | ---------------- | ------------------------------------------------- |
|       `0x000` | CONV2D      | 必须为 0            | 普通卷积                                              |
|       `0x001` | DEPTHWISE   | 必须为 0            | 深度卷积                                              |
|       `0x002` | POOL        | Pool mode        | Pool/Reduce                                       |
|       `0x003` | ELEMENTWISE | Elementwise mode | Elementwise 具体运算，包括 ADD / SUB / MUL / MAX / MIN 等 |
| `0x004–0x3FF` | Reserved    | —                | 保留给后续算子类型扩展                                       |

#### 5.2.2 DMA 参数配置

DMA 的源/目的 Region、Offset、Length、Size、Stride、Skip 和传输维度全部通过 `nx.npu.config` 写入 DMA0 配置寄存器。`nx.npu.dma.start` 只负责提交已经配置好的 DMA 描述符，不携带地址或长度操作数。DMA0 寄存器及字段见第 6.12 节。

### 5.2.3 Arm U65 命令到 NX 指令的映射

Arm U65 的 `NPU_SET_*` 是命令流中的寄存器配置命令，`NPU_OP_*` 是命令流中的操作/控制命令。NX 不把每一个 `NPU_SET_*` 都设计成独立的 RISC-V 指令，而是将配置命令统一映射为 Register ID，由 `nx.npu.config` 写入。

| Arm U65 参考命令                              | NX 映射                                      | 处理原则                                      |
| ----------------------------------------- | ------------------------------------------ | ----------------------------------------- |
| `NPU_SET_IFM_*`                           | `nx.npu.config` + IFM Register ID          | 保留 IFM 参数分组和字段语义                          |
| `NPU_SET_OFM_*`                           | `nx.npu.config` + OFM Register ID          | 保留 OFM Shape/Precision/Region/Stride      |
| `NPU_SET_KERNEL_*`                        | `nx.npu.config` + Kernel Register ID       | 保留 Kernel、Stride、Dilation、Weight Order 配置 |
| `NPU_SET_ACC_FORMAT` / `NPU_SET_AB_START` | `nx.npu.config` + Accumulator Register ID  | 保留 Accumulator 格式和内部 Buffer 起点            |
| `NPU_SET_ACTIVATION_*`                    | `nx.npu.config` + Activation Register ID   | 保留 Activation Function 和 Clip Range       |
| `NPU_SET_WEIGHT_*` / `NPU_SET_SCALE_*`    | `nx.npu.config` + Weight/Scale Register ID | 保留参数流地址、长度和 Region                        |
| `NPU_OP_CONV`                             | `nx.npu.start`，`OP_TYPE=CONV2D`            | 统一计算任务提交入口                                |
| `NPU_OP_DEPTHWISE`                        | `nx.npu.start`，`OP_TYPE=DEPTHWISE`         | 统一计算任务提交入口                                |
| `NPU_OP_POOL`                             | `nx.npu.start`，`OP_TYPE=POOL`              | Pool mode 通过 `rs1.OP_MODE` 指定             |
| `NPU_OP_ELEMENTWISE`                      | `nx.npu.start`，`OP_TYPE=ELEMENTWISE`       | Elementwise mode 通过 `rs1.OP_MODE` 指定      |
| `NPU_OP_DMA_START`                        | `nx.npu.dma.start rd`                      | 独立 DMA 提交指令，参数来自 DMA 配置寄存器                |
| 无直接 U65 命令对应                             | `nx.npu.reset rd`                          | NX NPU 软复位请求；使用 NX 自定义指令编码，不映射为 U65 命令     |
| `NPU_OP_DMA_WAIT`                         | ==🔴暂不支持==                                 | ==🔴采用状态寄存器和 IRQ 异步通知，不阻塞等待==             |
| `NPU_OP_IRQ`                              | 不定义直接对应指令                                  | 任务完成/失败由 NPU 事件自动产生 IRQ                   |
| `NPU_OP_STOP`                             | ==🔴暂不支持==                                 | ==🔴若新 NPU 需要可取消任务，后续单独定义安全停止语义==         |
| `NPU_OP_KERNEL_WAIT`                      | ==🔴暂不支持==                                 | ==🔴若任务调度器需要显式 Kernel Barrier，再定义同步机制==   |
| `NPU_OP_PMU_MASK`                         | ==🔴暂不支持==                                 | ==🔴性能计数器控制作为后续 PMU 扩展==                  |
|                                           |                                            |                                           |
|                                           |                                            |                                           |

### 5.3 `nx.npu.config` — 配置 NPU 寄存器

**汇编格式**

```asm
nx.npu.config rd, rs1, rs2

```

**操作数定义**

| 操作数         | 含义                                                  |
| ----------- | --------------------------------------------------- |
| `rs1[15:0]` | 16-bit NPU内部Register ID；`rs1[XLEN-1:16]` 必须为 0      |
| `rs2[31:0]` | 写入目标寄存器的 32-bit value；RV64 下 `rs2[XLEN-1:32]` 必须为 0 |
| `rd`        | 返回配置写入结果                                            |

**执行语义**

1. Decoder 读取 `rs1` 中的 Register ID。
2. Decoder 读取 `rs2` 中的 32-bit value。
3. NPU 检查 Register ID 是否存在、是否可写，以及 value 是否满足该寄存器的局部编码约束。
4. 若合法，将 value 写入配置寄存器组；若非法，不更新目标寄存器。
5. 通过 NICE 单周期响应返回配置结果。

**返回值 `NPU_CFG_RESULT`**

| 位        | 名称           | 含义             |
| -------- | ------------ | -------------- |
| `[0]`    | `CFG_VALID`  | 1：写入成功；0：写入被拒绝 |
| `[7:1]`  | `ERROR_CODE` | 0：无错误；其他值见错误码表 |
| `[31:8]` | Reserved     | 写 0，读回 0       |

`NPU_CFG_RESULT` 的 32-bit 结果在 RV64 下零扩展到 XLEN；`rd=x0` 时软件可以丢弃结果，但硬件仍必须完成配置校验。

**局部校验与完整校验的区别**

- `nx.npu.config` 只负责单个寄存器的局部合法性检查，例如 Register ID、枚举值、保留位、地址高位和字段范围。
- 完整任务是否具备执行条件，由 `nx.npu.start` 根据 Compute Selector 选择算子后触发计算配置校验；`nx.npu.dma.start` 根据 DMA 配置寄存器触发 DMA 描述符校验。
- 配置写入失败通过 `rd.CFG_VALID=0` 返回。

### 5.4 `nx.npu.read` — 读取 NPU 寄存器

**汇编格式**

```asm
nx.npu.read rd, rs1

```

`rs1[15:0]` 为 Register ID，`rs1[XLEN-1:16]` 必须为 0。成功时 `rd` 返回 32-bit 寄存器值并零扩展到 XLEN。读取不存在或不可读的 Register ID 时，建议返回 `0xFFFFFFFF` 并设置 `NPU_EXEC_STATUS.BAD_REG_ACCESS`。

`nx.npu.read rd` 可用于读取计算任务和DMA任务的执行结果。

### 5.5 `nx.npu.start` — 统一任务提交指令

**汇编格式**

```asm
nx.npu.start rd, rs1

```

所有 NPU 任务共用该提交入口。Tensor 地址、Shape、Stride、Padding、精度和量化参数仍由 `nx.npu.config` 写入配置寄存器；`rs1` 只选择任务类别及必要的子模式。

#### 5.5.1 OP_TYPE = CONV2D

```asm
li      t0, NX_NPU_OP_CONV2D
nx.npu.start t1, t0

```

启动普通 Conv2D。IFM、OFM、Kernel、Weight、Scale/Bias、Accumulator、Activation、Tiling 和 Region 参数均来自配置寄存器。`OP_MODE` 必须为 0。

#### 5.5.2 OP_TYPE = DEPTHWISE

```asm
li      t0, NX_NPU_OP_DEPTHWISE
nx.npu.start t1, t0

```

启动 DepthwiseConv2D。IFM/OFM、Kernel、Stride、Padding、Precision 和 Quantization 等参数来自配置寄存器。`OP_MODE` 必须为 0。

#### 5.5.3 OP_TYPE = POOL

`OP_MODE` 定义 Pool mode：

| OP_MODE | 模式         | Arm U65 参考语义    |
| -------: | ---------- | --------------- |
| `0`     | MAX        | `OP_POOL_MAX`   |
| `1`     | AVG        | `OP_POOL_AVG`   |
| `2`     | REDUCE_SUM | `OP_REDUCE_SUM` |
| `3–15`  | Reserved   | 不支持             |

Kernel、Stride、Padding、IFM/OFM Shape 和数据精度由配置寄存器提供。NX 建议对 Reserved mode 返回 `BAD_ENUM`。

#### 5.5.4 OP_TYPE = ELEMENTWISE

`OP_MODE` 定义 Elementwise mode：

| OP_MODE | 模式       | Arm U65 参考语义         |
| -------: | -------- | -------------------- |
| `0`     | MUL      | Elementwise multiply |
| `1`     | ADD      | Elementwise add      |
| `2`     | SUB      | Elementwise subtract |
| `3`     | MIN      | Elementwise minimum  |
| `4`     | MAX      | Elementwise maximum  |
| `5`     | PRELU    | Parametric ReLU      |
| `6`     | ABS      | Absolute value       |
| `7`     | CLZ      | Count leading zeros  |
| `8`     | SHR      | Shift right          |
| `9`     | SHL      | Shift left           |
| `10–15` | Reserved | 不支持                  |

#### 5.5.6 Selector 校验

1. 未定义的 OP_TYPE：拒绝任务，返回 `BAD_SELECTOR`。
2. 对当前 OP_TYPE 不适用但非零的 OP_MODE：拒绝任务，返回 `BAD_SELECTOR`。
3. Pool/Elementwise 的 Reserved OP_MODE：拒绝任务，返回 `BAD_ENUM`。`OP_MODE` 写入 selector 的 `rs1[13:10]`，即 `rs1 = (OP_MODE << 10) | OP_TYPE`。
4. `rs1[31:14]` 非零：拒绝任务，返回 `BAD_SELECTOR`。
5. selector 合法后，NPU 再执行完整配置校验、资源检查和任务上下文快照。
6. selector 合法不代表配置完整，也不代表任务必然被接受。

#### 5.5.7 Compute 提交返回值

`nx.npu.start` 的 `rd` 返回统一的 `NPU_SUBMIT_RESULT`。返回值只报告本次提交是否被接受及拒绝原因，不返回 Task ID。

| 位 | 字段 | 含义 |
|---|---|---|
| `[0]` | `ACCEPTED` | 1：Compute Operation 已接受；0：未接受 |
| `[7:1]` | `REJECT_REASON` | 拒绝原因；`ACCEPTED=1` 时为 0 |
| `[31:8]` | Reserved | 读 0 |

拒绝原因编码：

| 编码 | 名称 | 含义 |
|---:|---|---|
| `0x00` | `NONE` | 无拒绝 |
| `0x01` | `BAD_SELECTOR` | OP_TYPE/OP_MODE 或 Reserved selector 位非法 |
| `0x02` | `INVALID_CONFIG` | 必需配置缺失或配置组合非法 |
| `0x03` | `INVALID_ADDRESS` | 地址、Region 或范围非法 |
| `0x04` | `RESOURCE_BUSY` | 当前 Compute 提交资源暂不可用 |
| `0x05` | `QUEUE_FULL` | Compute Operation Queue 无可用空间 |
| `0x06` | `UNSUPPORTED` | 当前硬件不支持该操作/模式 |
| `0x07–0x7F` | Reserved | 保留扩展 |

显式 DMA 提交使用相同的返回布局；其拒绝原因根据 DMA 描述符校验和 DMA 提交资源确定。`rd=x0` 时软件可以丢弃返回值，但硬件仍必须完成提交校验。

### 5.6 `nx.npu.dma.start` — 独立 DMA 任务提交指令

**汇编格式**

```asm
nx.npu.dma.start rd

```

`nx.npu.dma.start` 专门提交软件显式请求的 DMA 任务，与 `nx.npu.start` 的计算任务语义分离。

- DMA 源/目的 Region、Offset、Length、Size、Skip 等参数来自 DMA0 配置寄存器。
- DMA 模式通过 DMA 配置寄存器中的 `DMA_CONTROL` 字段指定。
- `rd` 仅返回 DMA 描述符是否被接受及拒绝原因，不返回 Task ID。
- 返回值使用 `NPU_SUBMIT_RESULT` 布局，`ACCEPTED` 和 `REJECT_REASON` 的位定义与 Compute 提交相同。
- DMA 任务与计算任务使用独立的提交队列/反压资源；一个队列满不应仅因另一个队列满而被拒绝。
- Conv2D/Depthwise/Pool 内部为取 IFM、Weight、Bias/Scale 和写回 OFM 而触发的数据搬运，仍由 NPU 内部自动调度，不要求 CPU 显式发出 `nx.npu.dma.start`。

### 5.6.1 `nx.npu.reset` — 请求 NPU 软复位

**汇编格式**

```asm
nx.npu.reset rd
```

**指令编码**

| 字段 | 值 | 说明 |
|---|---:|---|
| `opcode` | `custom-0` (`0001011`) | 与本指令集其他指令相同 |
| `funct7[3:0]` | `0x4` | 使用 v0.6 指令表中的 Reserved 编码 |
| `funct7[6:4]` | `000` | NICE 类型位约束不变 |
| `xd/xs1/xs2` | `1/0/0` | 只写回 `rd`，不读取源操作数 |
| `rs1/rs2` | 不使用 | 编码为 0；硬件忽略其值或由 Decoder 要求为 0，最终以指令编码规范冻结为准 |

**执行语义**

1. 指令只发出软复位请求，不在 NICE 通道上等待整个 NPU 复位完成；NICE 立即返回 `NPU_RESET_RESULT`。
2. 请求被接受后，NPU 进入 `RESETTING`：停止接受新的 Compute 和显式 DMA 提交，并阻止新的内部 DMA Job 派发。
3. 清除尚未启动的 Compute/DMA 队列项；对已经发出的 AXI 读写事务，必须按 AXI 协议接收/处理其返回响应后，才能复位相关事务跟踪状态。不得直接丢弃仍在总线中的事务或提前复用其 ID。
4. 对正在执行的 Compute Operation 和显式 M2M DMA，复位语义为 Abort；复位完成后不保证输出 Tensor 完整，也不保证被中止 DMA 的目的缓冲区内容有效。软件必须重新配置并重新提交任务。
5. 排空/中止处理完成后，复位 NPU 可复位域内的控制状态、队列、计数器、配置寄存器、Sticky 状态、中断挂起和错误记录；只读产品标识 `NPU_ID` 不受影响。各 SRAM 数据阵列是否清零不作保证，软件不得依赖复位清除 SRAM 内容。
6. 复位完成后清除 `RESETTING`，NPU 回到空闲状态；所有原配置均视为无效，软件必须重新写入配置。
7. 若 AXI 响应无法返回，复位可能无法完成；系统级超时、总线隔离或外部硬复位属于 SoC 恢复机制，不由本指令单独保证。

**返回值 `NPU_RESET_RESULT`**

| 位 | 字段 | 含义 |
|---|---|---|
| `[0]` | `ACCEPTED` | 1：复位请求已接受；0：请求未接受 |
| `[7:1]` | `REJECT_REASON` | 0：无拒绝；1：复位已在进行；2：当前硬件状态不允许请求；其他保留 |
| `[31:8]` | Reserved | 读 0 |

`ACCEPTED=1` 仅表示复位请求已被接收，不表示复位已经完成。软件应轮询 `NPU_EXEC_STATUS.RESETTING` 或等待 Reset 完成状态/事件后，再重新配置 NPU。`rd=x0` 时可以丢弃返回值，但复位请求仍须执行。

**并发与重复请求**

- `nx.npu.reset` 与 `nx.npu.start`、`nx.npu.dma.start` 同时到达时，必须由 Decoder/提交仲裁逻辑定义确定性优先级；建议 Reset 优先，正在握手的提交要么先被明确接受并随后 Abort，要么明确拒绝，不允许状态不确定。
- `RESETTING=1` 期间，新的 `nx.npu.start` 和 `nx.npu.dma.start` 必须返回拒绝结果；`nx.npu.read` 可用于读取 Reset 状态。
- Reset 进行中再次执行 `nx.npu.reset`，返回 `ACCEPTED=0, REJECT_REASON=RESET_IN_PROGRESS`，不重新启动复位流程。

[设计建议] 上述软复位范围和 AXI 排空行为需要在 RTL reset-domain、DMA Master 和 SoC 总线协议评审中冻结；不得把软复位等同于异步拉低整个 SoC 的硬复位。

### 5.7 Outstanding Operation、全局状态与错误管理

`[设计决策]` 参考 Arm Ethos-U65 的状态管理思路, 硬件内部通过 Outstanding Operation、Stripe Context、Block Counter、DMA Job FIFO 和 AXI Outstanding Counter 跟踪执行进度；CPU 通过全局状态寄存器、错误寄存器和 IRQ 获得执行结果。

#### 5.7.1 内部在途状态跟踪

| 执行对象 | 内部跟踪内容 | 用途 |
|---|---|---|
| Compute Operation | Outstanding Operation 数量、Stripe Context、Block Dispatch/Completion 状态 | 跟踪在途算子、Block 派发和完成 |
| 算子内部 DMA Job | IFM/Weight/Bias/OFM Job FIFO、Block 关联信息 | 管理算子内部数据搬运 |
| 显式 M2M DMA | DMA Descriptor Queue、Outstanding Read/Write Transaction | 跟踪软件显式提交的内存搬运 |
| 全局故障 | Fault Source、Fault Channel、Fault Interface | 记录导致执行异常的硬件来源 |

`[设计建议]` Compute 至少支持两个 Outstanding Stripe/Operation Context，以支持连续算子的配置预装载和 Block Dependency 管理。该数量是内部硬件资源，不映射为 Task ID，也不要求 CPU 选择或查询某个 Stripe。

#### 5.7.2 Compute Operation 状态语义

Compute Operation 的状态由硬件内部跟踪，CPU 不读取逐 Operation 状态字段。

| 内部状态             | 含义                                          |
| ---------------- | ------------------------------------------- |
| IDLE             | 没有待处理的 Compute Operation                    |
| OUTSTANDING      | Operation 已接受，尚未完成全部必需阶段                    |
| BLOCKS_IN_FLIGHT | 一个或多个 Block 已派发，仍有计算、后处理或 OFM 写回未完成         |
| COMPLETED        | 该 Operation 的全部必需 Block、AO 后处理及 OFM 写响应均已完成 |
| ERROR            | 执行过程中发生错误；按错误严重程度停止当前 Operation 或整个 NPU     |

Operation 完成条件必须覆盖计算和输出数据写回，不能仅以最后一个 MAC Block 完成为依据。对于跨 Operation Block Dependency，Producer 的 OFM Block 完成反馈用于更新 Outstanding Block Counter，并决定 Consumer Block 是否允许 Dispatch。

上述状态是内部调度语义，不对应 CPU 可见的逐任务状态寄存器。

#### 5.7.3 DMA 状态语义

DMA 状态由硬件内部队列和 Outstanding Counter 跟踪，不向 CPU 暴露每个 Job 或 Descriptor 的独立状态。

| DMA 对象                | 内部完成条件                        |
| --------------------- | ----------------------------- |
| IFM/Weight/Bias Job   | 对应数据读取、必要的 Unpack/Buffer 写入完成 |
| OFM Job               | 对应 Block 的所有写事务响应完成           |
| 显式 M2M DMA Descriptor | 描述符要求的全部读写事务完成，目标数据已写入        |
| AXI Read Transaction  | 对应 Read 数据传输完成                |
| AXI Write Transaction | 对应 Write Response 返回          |

算子内部 IFM、Weight、Bias/Scale 和 OFM DMA 属于 Compute Operation 的内部执行阶段；显式 M2M DMA 由 `nx.npu.dma.start` 提交。两者可以有独立的内部队列和资源反压，但错误统一上报到 NPU 全局错误状态。

#### 5.7.4 全局错误模型

`[设计决策]` 采用类似 U65 的全局故障模型。硬件不保证将每一种错误精确归属到某个在途 Operation、Stripe 或 DMA Descriptor。CPU 可读取错误类别、来源通道和接口信息；若错误影响共享硬件资源或无法可靠归属，则按 NPU 全局故障处理。

| 错误类别        | 示例                             | 上报方式                                                            |
| ----------- | ------------------------------ | --------------------------------------------------------------- |
| 可检测的操作/配置错误 | 非法算子配置、非法 DMA 描述符、非法地址/格式      | 设置对应全局错误状态和错误码；按实现策略拒绝提交或终止相关执行                                 |
| 全局/不可恢复硬件错误 | AXI Bus Abort、不可纠正 ECC、内部状态机故障 | 设置全局 Fatal/Error 状态，记录 Fault Source/Channel/Interface；必要时停止 NPU |

建议的全局错误码如下：

|          编码 | 名称                  | 含义                             |
| ----------: | ------------------- | ------------------------------ |
|      `0x00` | `NONE`              | 无错误                            |
|      `0x01` | `INVALID_CONFIG`    | 计算配置非法或缺少必需配置                  |
|      `0x02` | `INVALID_DMA_DESC`  | DMA 描述符或 DMA 参数非法              |
|      `0x03` | `INVALID_ADDRESS`   | 外部地址、Region 或地址范围非法            |
|      `0x04` | `INVALID_FORMAT`    | 数据格式或精度不支持                     |
|      `0x05` | `DMA_READ_ERROR`    | DMA 读事务失败                      |
|      `0x06` | `DMA_WRITE_ERROR`   | DMA 写事务失败                      |
|      `0x07` | `SRAM_ACCESS_ERROR` | NPU 内部 SRAM 访问错误               |
|      `0x08` | `COMPUTE_ERROR`     | MAC、Pool、Elementwise 或 AO 执行错误 |
|      `0x09` | `ECC_FATAL`         | 不可纠正 ECC 错误                    |
|      `0x0A` | `INTERNAL_ERROR`    | NPU 内部控制/状态机错误                 |
|      `0x0B` | `TIMEOUT`           | 执行超时                           |
|      `0x0C` | `ABORTED`           | 执行被系统终止                        |
| `0x0D–0xFF` | Reserved            | 保留扩展                           |

`[设计建议]` 采用 First-Fault Capture：首次错误写入后保持，直到软件按规定清除；后续错误仍可置位各自的 IRQ Sticky 位，但不覆盖首个错误详情。不可恢复错误的清除必须与 Reset/恢复流程绑定。

#### 5.7.5 全局状态与错误寄存器

全局状态寄存器负责汇总 Compute、DMA 和 NPU 故障。

- `NPU_STATUS`：NPU Running/Stopped、Compute 完成/错误摘要、DMA 错误摘要、Fatal 状态及 Fault Channel。
- `NPU_EXEC_STATUS`：当前 Compute/DMA 活动状态、提交资源是否可用、输出排空状态。
- `NPU_ERROR_CODE`：锁存的全局错误码。
- `NPU_ERROR_INFO`：错误来源类别、访问通道和接口信息。
- `NPU_INT_STATUS`：Compute 完成/错误、DMA 完成/错误及全局硬件错误的 Sticky IRQ 事件。
- `NPU_EXEC_STATUS.RESETTING`：软复位正在执行；复位请求接受与复位完成是两个不同事件。

寄存器位定义见第 6.3 节。全局错误寄存器的清除规则必须与故障恢复/复位策略一致；不可恢复 Bus Abort 或 ECC Fatal 不得仅通过清除 IRQ 位恢复 NPU。

#### 5.7.6 完成通知与状态清除

- Compute 的全部必需 Block、AO 后处理和 OFM 写响应完成后，置位全局 `OP_DONE`，并按使能配置产生 IRQ。
- 显式 M2M DMA 的描述符全部传输完成后，置位全局 `DMA_DONE`，并按使能配置产生 IRQ。
- Compute 执行失败置位 `OP_ERROR`；DMA 读写失败置位 `DMA_ERROR`；全局 Fatal 错误置位 `FATAL_ERROR`。
- `NPU_INT_STATUS` 采用 W1C，软件写 1 清除已处理的 Sticky IRQ 事件。
- `NPU_STATUS` 中的运行状态由硬件更新；完成/错误摘要位的清除规则应与对应事件清除或错误恢复规则明确绑定。
- `NPU_ERROR_CODE` / `NPU_ERROR_INFO` 采用 First-Fault Capture 时，软件必须按规定顺序读取并清除；清除错误详情不等于完成故障恢复。
- 若多个同类 Operation 在 CPU 清除 Sticky 位之前完成，单个 Sticky 位只能表示“至少发生过一次”，不能表示完成次数或识别具体 Operation。若软件需要精确统计完成数量，必须另行定义完成计数器或事件 FIFO；当前版本不定义 Task ID。

### 5.8 NICE 响应方式

| 指令类型                                | NICE 响应                      | 原因                              |
| ----------------------------------- | ---------------------------- | ------------------------------- |
| `nx.npu.config`                     | One-Cycle Response with data | 需要立即返回配置有效/无效                   |
| `nx.npu.read` / `nx.npu.read`       | One-Cycle Response with data | 寄存器读取                           |
| `nx.npu.start` / `nx.npu.dma.start` | One-Cycle Response with data | 立即返回任务接受/拒绝结果；后台执行继续运行 |
| `nx.npu.reset`                    | One-Cycle Response with data | 立即返回复位请求接受/拒绝结果；复位在后台完成 |

计算任务和DMA任务是异步任务，完成通过中断和状态寄存器来返回结果。

## 6. NPU 配置寄存器定义

### 6.1 通用寄存器访问规则

1. 所有配置寄存器均按 32-bit word 访问。
2. `nx.npu.config` 的 `rs1[15:0]` 是 Register ID，`rs2[31:0]` 是寄存器值。
3. 大于32bit的字段拆分为 LO/HI 两个 32-bit Register ID。
4. 未使用的高位必须写 0。
5. Reserved bit 必须写 0；非法枚举值或越界值必须被拒绝。
6. `nx.npu.config` 修改的是待提交配置上下文；算子指令接受任务时，硬件必须形成独立的任务上下文快照，避免后续配置写影响已提交任务。
7. `[设计建议]` 可写配置寄存器复位值默认为 0。

### 6.2 Register ID 地址空间

| 地址范围                | 用途                                                     | 说明                                                    |
| ------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| `0x0000–0x000C`     | 基础 ID / Status / Control / Reset                       | 保留 Arm U65 Base Register 的地址位置；其中未采用的控制字段标记为 Reserved |
| ~~`0x0010–0x0038`~~ | ~~Queue / Protection / Vendor Control~~                | ~~Arm U65 命令队列相关寄存器；NICE 方案不使用命令流队列，未映射字段保留~~         |
| `0x003C`            | Region Configuration                                   | 每个 Region 使用 2-bit 配置                                 |
| `0x0040–0x004C`     | AXI Limit                                              | 可选的 AXI outstanding / burst / memory type 配置          |
| `0x0080–0x00BC`     | Base Pointer                                           | `BASEP0..BASEP7`，每个 64-bit                            |
| `0x0800–0x08D0`     | IFM / OFM / Kernel / Accumulator / Activation / M2M 配置 | 沿用 Arm U65 TSU 配置寄存器分组                                |
| `0x0900–0x093C`     | IFM2 配置                                                | 第二输入张量、Broadcast 和 Scalar                             |
| `0x0A00–0x0AE4`     | IFM / OFM / Weight / Scale / DMA0 地址与 Stride           | 40-bit 地址拆分为 LO/HI                                    |
| `0x0B00–0x0B58`     | IFM2 地址、Weight1、Scale1                                 | 双输入/多 Core 参考字段；是否实现由新 NPU 资源决定                       |
| `0x0C00–0x0C18`     | NX NPU 扩展状态/中断/错误寄存器                                   | NPU 执行状态、IRQ、全局错误码和错误信息            |

==🔴新NPU设计需要更新Register ID。==

### 6.3 全局状态与中断寄存器

以下定义保留了Arm U65 Base Register 的地址位置和状态组织方式；扩展状态和中断详情放在 `0x0C00` 区域。==🔴新设计需要更新Register ID==。

|  Register ID | 寄存器                     | 访问             | 有效位          | 功能                                             |
| -----------: | ----------------------- | -------------- | ------------ | ---------------------------------------------- |
|     `0x0000` | `NPU_ID`                | RO             | `[31:0]`     | 产品/架构/版本标识                                     |
|     `0x0004` | `NPU_STATUS`            | RO             | `[31:0]`     | 全局状态摘要                                         |
| ~~`0x0008`~~ | ~~`NPU_CONTROL`~~       | ~~Reserved~~   | ~~—~~        | ~~U65 Base CMD 的部分控制语义不在 v0.1 映射；任务启动由算子指令完成~~ |
|     `0x000C` | `NPU_RESET`             | Reserved        | —            | 不通过寄存器写触发复位；软复位统一使用 `nx.npu.reset` 指令，该 Register ID 保留 |
|     `0x0C00` | `NPU_EXEC_STATUS`       | RO             | `[15:0]`     | 当前执行阶段和配置状态                                    |
|     `0x0C04` | `NPU_INT_ENABLE`        | RW             | `[5:0]`      | 中断使能掩码                                         |
|     `0x0C08` | `NPU_INT_STATUS`        | RW1C           | `[5:0]`      | Sticky interrupt status；写 1 清除对应位              |
|     `0x0C0C` | `NPU_ERROR_CODE`        | RO / W1C*      | `[7:0]`      | 全局 First-Fault 错误码；清除规则与故障恢复策略绑定               |
|     `0x0C10` | `NPU_ERROR_INFO`        | RO             | `[15:0]`     | 全局错误来源、访问通道和接口信息                               |
| ~~`0x0C14`~~ | ~~`NPU_ERROR_ADDR_LO`~~ | ~~RO~~         | ~~`[31:0]`~~ | ~~可选的首个故障地址低 32 bit；若硬件不捕获则读 0~~               |
| ~~`0x0C18`~~ | ~~`NPU_ERROR_ADDR_HI`~~ | ~~RO~~         | ~~`[31:0]`~~ | ~~可选的首个故障地址高 32 bit；若硬件不捕获则读 0~~               |
|     ~~`0x0C1C`~~ | ~~`NPU_VERSION`~~           | ~~RO~~             | ~~`[31:0]`~~     | ~~NX NPU ISA/RTL 版本标识~~                            |



#### 6.3.1 `NPU_STATUS`

|       Bit | 字段                   | 含义                                        |
| --------: | -------------------- | ----------------------------------------- |
|         0 | `STATE`              | 1：NPU 有 Compute/DMA 操作在途或正在排空；0：空闲        |
|         1 | `IRQ_RAISED`         | 至少一个中断事件处于挂起状态                            |
|         2 | `BUS_STATUS`         | 检测到 AXI Bus Abort                         |
|         3 | `RESET_STATUS`       | NPU Reset 状态摘要                            |
|         4 | `OP_ERROR`           | 至少一个 Compute Operation 发生错误（全局 Sticky 摘要） |
|         5 | `OP_DONE`            | 至少一个 Compute Operation 完成（全局 Sticky 摘要）   |
|         6 | `DMA_ERROR`          | 至少一个 DMA 操作发生错误（全局 Sticky 摘要）             |
|         7 | `DMA_DONE`           | 至少一个显式 M2M DMA 描述符完成（全局 Sticky 摘要）        |
|         8 | `ECC_FAULT`          | NPU 内部 SRAM/数据路径 ECC 错误                   |
|         9 | `INTERNAL_FAULT`     | NPU 内部控制/状态机故障                            |
| `[11:10]` | Reserved             | 读 0                                       |
| `[15:12]` | `FAULTING_CHANNEL`   | 首个故障对应的 DMA/访问通道编号                        |
|    `[16]` | `FAULTING_INTERFACE` | 首个故障对应的 AXI 接口                            |
| `[31:17]` | Reserved             | 读 0                                       |

`OP_DONE`、`OP_ERROR`、`DMA_DONE`、`DMA_ERROR` 是全局 Sticky 摘要，不编码 Operation ID、Stripe ID 或 Descriptor ID。它们表示至少发生过对应事件；多个同类事件可能合并为同一置位状态。

#### 6.3.2 `NPU_EXEC_STATUS`

| Bit | 字段 | 含义 |
|---:|---|---|
| 0 | `READY` | NPU 当前允许接受相应类型的新提交；Compute/DMA 可分别反压 |
| 1 | `DMA_BUSY` | 显式 M2M DMA 正在执行或仍有 Descriptor 在途 |
| 2 | `COMPUTE_BUSY` | MAC/Pool/Elementwise 等计算操作在途 |
| 3 | `OUTPUT_DRAINING` | 计算已结束，但 AO/OFM 输出或写响应尚未完成 |
| 4 | `CFG_VALID` | 当前待提交配置上下文通过最近一次完整校验 |
| 5 | `BAD_REG_ACCESS` | 最近发生非法 Register ID 或非法读写访问 |
| 6 | `RESETTING` | 1：软复位正在执行；0：复位流程已完成或未启动 |
| 7 | Reserved | 读 0 |
| `[15:8]` | `ACTIVE_OP` | 当前正在 Dispatch 的计算操作类型；若有两个 Stripe 在途，该字段不用于区分两个 Operation |
| `[23:16]` | `COMPUTE_OUTSTANDING` | 内部 Outstanding Compute Operation 数量的只读摘要 |
| `[31:24]` | `DMA_OUTSTANDING` | 显式 M2M DMA Outstanding Descriptor 数量的只读摘要 |

#### 6.3.3 `NPU_ERROR_CODE` / `NPU_ERROR_INFO`

`NPU_ERROR_CODE` 保存全局 First-Fault 错误码，编码见第 5.7.4 节。建议在错误详情被软件读取并完成对应恢复动作后，由专用 W1C 规则清除；若错误属于不可恢复 Bus Abort、ECC Fatal 或内部 Fatal Fault，则必须先执行规定的 Reset/恢复流程，不允许仅清除错误码后继续提交。

`NPU_ERROR_INFO` 建议采用以下布局：

| 位        | 字段                | 含义                                                                                                      |
| -------- | ----------------- | ------------------------------------------------------------------------------------------------------- |
| `[3:0]`  | `FAULT_SOURCE`    | 0：Compute；1：IFM DMA；2：Weight DMA；3：Bias/Scale DMA；4：OFM DMA；5：M2M DMA；6：AXI/总线控制；7：SRAM/ECC；8：内部控制；其他保留 |
| `[7:4]`  | `FAULT_CHANNEL`   | 出错的 DMA/访问通道编号                                                                                          |
| `[8]`    | `FAULT_INTERFACE` | 发生错误的 AXI 接口编号/类型（具体编码待 SoC 接口冻结）                                                                       |
| `[15:9]` | Reserved          | 读 0                                                                                                     |

上述字段是全局故障来源摘要，不包含 Operation ID、Stripe ID 或 Descriptor ID。若共享资源故障无法可靠归属到单个 Operation，应报告实际检测到的共享通道/接口，不得推测具体 Operation 身份。

#### 6.3.4 `NPU_INT_STATUS` / `NPU_INT_ENABLE`

| Bit | 中断事件 | 说明 |
|---:|---|---|
| 0 | `OP_DONE` | 至少一个 Compute Operation 完成 |
| 1 | `OP_ERROR` | Compute Operation 执行错误 |
| 2 | `DMA_DONE` | 至少一个显式 M2M DMA Descriptor 完成 |
| 3 | `DMA_ERROR` | DMA 读写事务或描述符执行失败 |
| 4 | `ECC_ERROR` | NPU 内部 SRAM/数据路径检测到不可纠正 ECC 错误 |
| 5 | `FATAL_ERROR` | Bus Abort、内部状态机或其他不可恢复错误 |
| `[31:6]` | Reserved | 读 0，写入忽略 |

`NPU_INT_STATUS` 采用 W1C。中断位只表示事件类别，不携带 Task ID。若软件需要区分多个同类完成事件的数量，必须依赖 `NPU_EXEC_STATUS` 的计数摘要或后续定义的事件计数器；Sticky IRQ 位本身不提供逐事件身份。

### 6.4 Base Pointer 与 Region 配置

#### 6.4.1 Base Pointer

`[RTL]` [U65 参考] 定义 8 个 64-bit Base Pointer。每个 Base Pointer 由两个 32-bit 寄存器组成：

| Register ID | 寄存器         | 地址组成            |     |
| ----------: | ----------- | --------------- | --- |
|    `0x0080` | `BASEP0_LO` | `BASEP0[31:0]`  |     |
|    `0x0084` | `BASEP0_HI` | `BASEP0[63:32]` |     |
|    `0x0088` | `BASEP1_LO` | `BASEP1[31:0]`  |     |
|    `0x008C` | `BASEP1_HI` | `BASEP1[63:32]` |     |
|    `0x0090` | `BASEP2_LO` | `BASEP2[31:0]`  |     |
|    `0x0094` | `BASEP2_HI` | `BASEP2[63:32]` |     |
|    `0x0098` | `BASEP3_LO` | `BASEP3[31:0]`  |     |
|    `0x009C` | `BASEP3_HI` | `BASEP3[63:32]` |     |
|    `0x00A0` | `BASEP4_LO` | `BASEP4[31:0]`  |     |
|    `0x00A4` | `BASEP4_HI` | `BASEP4[63:32]` |     |
|    `0x00A8` | `BASEP5_LO` | `BASEP5[31:0]`  |     |
|    `0x00AC` | `BASEP5_HI` | `BASEP5[63:32]` |     |
|    `0x00B0` | `BASEP6_LO` | `BASEP6[31:0]`  |     |
|    `0x00B4` | `BASEP6_HI` | `BASEP6[63:32]` |     |
|    `0x00B8` | `BASEP7_LO` | `BASEP7[31:0]`  |     |
|    `0x00BC` | `BASEP7_HI` | `BASEP7[63:32]` |     |
|             |             |                 |     |

U65 参考 RTL 的 AXI 地址宽度为 40 bit，因此其 Base Pointer 的高位有效范围受实际 AXI 地址宽度约束。新 NPU 应根据自身 DMA 地址宽度定义高位有效范围，不能直接假设 64-bit 全部有效。

#### 6~~.4.2 Region Configuration~~

| Register ID | 寄存器         | 字段                                                 |
| -----------: | ----------- | -------------------------------------------------- |
| `0x003C`    | `REGIONCFG` | `REGION0[1:0]`、`REGION1[3:2]`、...、`REGION7[15:14]` |

~~`[RTL]` U65 的每个 Region 使用 2 bit 选择 AXI outstanding counter/接口资源。它不是 Base Pointer 索引；Region 编号用于选择 Base Pointer，而 RegionCFG 用于选择对应的总线资源配置。~~

~~**Region 地址解析：**~~

```text
system_address = BASEP[region_id] + region_relative_offset

```

~~该公式表达 Region Base Pointer 和偏移的逻辑关系。具体是否还需要加入额外地址变换、对齐或 memory attribute，取决于新 NPU DMA RTL 和 SoC 地址映射。~~

#### ~~6.4.3 AXI Limit（可选）~~

| Register ID | 寄存器          | 参考字段                                                                                               |
| -----------: | ------------ | -------------------------------------------------------------------------------------------------- |
| `0x0040`    | `AXI_LIMIT0` | `max_outstanding_write_m1[31:24]`、`max_outstanding_read_m1[23:16]`、`memtype[7:4]`、`max_beats[1:0]` |
| `0x0044`    | `AXI_LIMIT1` | 同上                                                                                                 |
| `0x0048`    | `AXI_LIMIT2` | 同上                                                                                                 |
| `0x004C`    | `AXI_LIMIT3` | 同上                                                                                                 |

~~该组寄存器属于总线事务限制/属性配置，不是算子计算参数。如果新 NPU 的 AXI Master 不支持多组 outstanding 限制或不同 memory type，可保留 Register ID 但不实现对应字段；必须在硬件接口规范中明确读写行为。~~

### 6.5 IFM 配置寄存器

以下 Register ID 沿用 U65 `TSU_IFM_*` 地址。寄存器容器为 32 bit；有效字段宽度由参考 RTL 的 `stripe_config_t` 和写入逻辑确定。

| Register ID | 寄存器              | 有效字段     | 含义                                      |
| -----------: | ---------------- | --------: | --------------------------------------- |
| `0x0800`    | `IFM_PAD_TOP`    | 7 bit    | 输入上方 Padding                            |
| `0x0804`    | `IFM_PAD_LEFT`   | 7 bit    | 输入左侧 Padding                            |
| `0x0808`    | `IFM_PAD_RIGHT`  | 8 bit    | 输入右侧 Padding                            |
| `0x080C`    | `IFM_PAD_BOTTOM` | 8 bit    | 输入下方 Padding                            |
| `0x0810`    | `IFM_DEPTH_M1`   | 16 bit   | IFM Channel 数减一                         |
| `0x0814`    | `IFM_PRECISION`  | `[15:0]` | 输入数据精度、符号、格式、Scale Mode 和 Rounding Mode |
| `0x081C`    | `IFM_UPSCALE`    | 2 bit    | U65 参考语义为 Resampling Mode，不应简单解释为任意倍数放大 |
| `0x0824`    | `IFM_ZERO_POINT` | 16 bit   | 输入量化 Zero Point                         |
| `0x0828`    | `IFM_WIDTH0_M1`  | 16 bit   | IFM Tile 相关宽度参数减一                       |
| `0x082C`    | `IFM_HEIGHT0_M1` | 16 bit   | IFM Tile 第一高度参数减一                       |
| `0x0830`    | `IFM_HEIGHT1_M1` | 16 bit   | IFM Tile 第二高度参数减一                       |
| `0x0834`    | `IFM_IB_END`     | 内部地址字段宽度 | IFM 在 Shared Buffer 中的规划边界              |
| `0x083C`    | `IFM_REGION`     | 3 bit    | 选择 IFM 使用的 Region/Base Pointer          |

**IFM_PRECISION 位定义（U65 参考编码）：**

| Bit       | 字段               | 参考编码/含义                                          |
| ---------: | ---------------- | ------------------------------------------------ |
| `[0]`     | `precision_sign` | 0：unsigned；1：signed                              |
| `[3:2]`   | `precision_bits` | `00`：W8_I8；`01`：W8_I16；`10`：W8_I32；`11`：Reserved |
| `[7:6]`   | `format`         | `00`：NHWC；`01`：BRICK；其他 Reserved                 |
| `[9:8]`   | `scale_mode`     | `00`：16-bit；`01`：OPA；`10`：OPB                    |
| `[15:14]` | `rounding_mode`  | `00`：TFL；`10`：Natural；其他 Reserved                |
| 其他位       | Reserved         | 写 0                                              |

`IFM_UPSCALE` 在 U65 RTL 中映射到 `resampling_t`：`00` NONE、`01` NEAREST、`10` TRANSPOSE。新 NPU 是否保留这三种模式，需结合新数据通路确认。

### 6.6 OFM 配置寄存器

| Register ID | 寄存器                 | 有效字段     | 含义                                 |
| -----------: | ------------------- | --------: | ---------------------------------- |
| `0x0844`    | `OFM_WIDTH_M1`      | 16 bit   | 输出 Feature Map 宽度减一                |
| `0x0848`    | `OFM_HEIGHT_M1`     | 16 bit   | 输出 Feature Map 高度减一                |
| `0x084C`    | `OFM_DEPTH_M1`      | 16 bit   | 输出 Channel 数减一                     |
| `0x0850`    | `OFM_PRECISION`     | `[15:0]` | 输出精度、符号、格式、Global Scale 和 Rounding |
| `0x0854`    | `OFM_BLK_WIDTH_M1`  | 6 bit 编码 | OFM Block 宽度，以 uBlock 数量编码         |
| `0x0858`    | `OFM_BLK_HEIGHT_M1` | 5 bit 编码 | OFM Block 高度，以 uBlock 数量编码         |
| `0x085C`    | `OFM_BLK_DEPTH_M1`  | 5 bit 编码 | OFM Block 深度，以 uBlock 数量编码         |
| `0x0860`    | `OFM_ZERO_POINT`    | 16 bit   | 输出量化 Zero Point                    |
| `0x0868`    | `OFM_WIDTH0_M1`     | 16 bit   | OFM Tile 相关宽度参数减一                  |
| `0x086C`    | `OFM_HEIGHT0_M1`    | 16 bit   | OFM Tile 第一高度参数减一                  |
| `0x0870`    | `OFM_HEIGHT1_M1`    | 16 bit   | OFM Tile 第二高度参数减一                  |
| `0x087C`    | `OFM_REGION`        | 3 bit    | 选择 OFM 使用的 Region/Base Pointer     |

**OFM_PRECISION 位定义（U65 参考编码）：**

| Bit       | 字段               | 参考编码/含义                                          |
| ---------: | ---------------- | ------------------------------------------------ |
| `[0]`     | `precision_sign` | 0：unsigned；1：signed                              |
| `[2:1]`   | `precision_bits` | `00`：8-bit；`01`：16-bit；`10`：32-bit；`11`：Reserved |
| `[7:6]`   | `format`         | `00`：NHWC；`01`：BRICK                             |
| `[8]`     | `scale_global`   | 选择全局 Scale 模式                                    |
| `[15:14]` | `rounding_mode`  | `00`：TFL；`01`：Toward Zero；`10`：Natural           |
| 其他位       | Reserved         | 写 0                                              |

**Block Size 注意事项：**`OFM_BLK_WIDTH_M1`、`OFM_BLK_HEIGHT_M1` 和 `OFM_BLK_DEPTH_M1` 的值按 uBlock 粒度编码。U65 RTL 会根据配置和 uBlock 最小粒度做位移/裁剪；新 NPU 必须根据自己的 MAC/阵列组织重新定义合法范围，不能仅复制寄存器位宽就宣称语义完全相同。

### 6.7 Kernel、Accumulator 和 Activation 配置寄存器

| Register ID | 寄存器                | 有效字段              | 含义                                                 |
| -----------: | ------------------ | -----------------: | -------------------------------------------------- |
| `0x0880`    | `KERNEL_WIDTH_M1`  | 16 bit            | Kernel 宽度减一                                        |
| `0x0884`    | `KERNEL_HEIGHT_M1` | 16 bit            | Kernel 高度减一                                        |
| `0x0888`    | `KERNEL_STRIDE`    | `[9:0]`           | X/Y Stride、Weight Order、Dilation 和 Kernel Split 配置 |
| `0x088C`    | `PARALLEL_MODE`    | bit 0             | U65 参考并行模式开关                                       |
| `0x0890`    | `ACC_FORMAT`       | 2 bit             | Accumulator 格式                                     |
| `0x0894`    | `ACTIVATION`       | `[15:12]`、`[4:0]` | Activation Function 和 Clip Range                   |
| `0x0898`    | `ACTIVATION_MIN`   | 16 bit            | Activation 输出下限                                    |
| `0x089C`    | `ACTIVATION_MAX`   | 16 bit            | Activation 输出上限                                    |
| `0x08A0`    | `WEIGHT_REGION`    | 3 bit             | Weight Region/Base Pointer 选择                      |
| `0x08A4`    | `SCALE_REGION`     | 3 bit             | Bias/Scale Region/Base Pointer 选择                  |
| `0x08B4`    | `AB_START`         | 内部地址字段宽度          | Accumulator Buffer 起始位置                            |
| `0x08BC`    | `BLOCKDEP`         | 2 bit             | 跨 Stripe 的 Block Dependency 配置                     |

**KERNEL_STRIDE 位定义（U65 参考 RTL）：**

| Bit   | 字段                      | 含义                                         |
| -----: | ----------------------- | ------------------------------------------ |
| `[0]` | `kernel_x_stride_m1[0]` | X Stride 低位                                |
| `[1]` | `kernel_y_stride_m1[0]` | Y Stride 低位                                |
| `[2]` | `kernel_weight_order`   | 0：Weight Depth Order；1：Weight Kernel Order |
| `[3]` | `kernel_x_dilation`     | X 方向 Dilation 控制                           |
| `[4]` | `kernel_y_dilation`     | Y 方向 Dilation 控制                           |
| `[5]` | `kernel_split_size`     | 0：8×8 decomposition；1：4×4 decomposition    |
| `[6]` | `kernel_x_stride_m1[1]` | X Stride 高位                                |
| `[9]` | `kernel_y_stride_m1[1]` | Y Stride 高位                                |
| 其他位   | Reserved                | 写 0                                        |

**ACC_FORMAT 编码（U65 参考 RTL）：**

| 值   | 格式       | 含义                                |
| ---: | -------- | --------------------------------- |
| `0` | I32      | 32-bit Integer Accumulator        |
| `1` | I40      | 40-bit Integer Accumulator        |
| `2` | F16      | 16-bit Floating-point Accumulator |
| `3` | Reserved | 不支持                               |

Accumulator 格式不是只由输入数据位宽决定。它还必须满足乘积位宽、输入 Channel 累加次数、Bias/Partial Sum 范围和目标溢出策略。新 NPU 应根据自身 MAC 累加器实现重新确认 I32/I40/F16 是否全部支持。

**ACTIVATION 编码（U65 参考 RTL）：**

| 字段                  | 位         | 说明                                                               |
| ------------------- | ---------: | ---------------------------------------------------------------- |
| Activation Function | `[4:0]`   | `0` NONE；`3` TANH；`4` SIGMOID；`16–23` Programmable LUT 选择        |
| Clip Range          | `[15:12]` | `0` OFM Precision；`2` Force UINT8；`3` Force INT8；`5` Force INT16 |
| 其他位                 | Reserved  | 写 0                                                              |

`ACTIVATION_MIN/MAX` 是 AO 输出处理使用的限幅参数，不应与输入 Padding 或 Zero Point 混淆。

#### 6.7.1 ACTIVATION_MIN / ACTIVATION_MAX 的配置语义

| 寄存器              | Register ID | 建议有效位    | 软件写入内容    | 作用       |
| ---------------- | -----------: | --------: | --------- | -------- |
| `ACTIVATION_MIN` | `0x0898`    | `[15:0]` | OFM 量化域下限 | 输出不得低于该值 |
| `ACTIVATION_MAX` | `0x089C`    | `[15:0]` | OFM 量化域上限 | 输出不得高于该值 |

### 6.8 IFM2 配置寄存器

IFM2 用于 Elementwise 等需要第二输入张量或 Broadcast/Scalar 输入的操作。

| Register ID | 寄存器               | 有效字段                | 含义                                                                  |
| -----------: | ----------------- | -------------------: | ------------------------------------------------------------------- |
| `0x0900`    | `IFM2_BROADCAST`  | `[2:0]`、bit 6、bit 7 | Broadcast Mode、Operand Swap、Scalar Mode                             |
| `0x0904`    | `IFM2_SCALAR`     | 16 bit              | Scalar 输入值                                                          |
| `0x0914`    | `IFM2_PRECISION`  | `[7:6]`             | **U65 参考 RTL 实际写入 `ifm2_format`**，不是独立的 IFM2 bit-width precision 字段 |
| `0x0924`    | `IFM2_ZERO_POINT` | 16 bit              | 第二输入 Zero Point                                                     |
| `0x0928`    | `IFM2_WIDTH0_M1`  | 16 bit              | 第二输入 Tile 宽度减一                                                      |
| `0x092C`    | `IFM2_HEIGHT0_M1` | 16 bit              | 第二输入 Tile 第一高度减一                                                    |
| `0x0930`    | `IFM2_HEIGHT1_M1` | 16 bit              | 第二输入 Tile 第二高度减一                                                    |
| `0x0934`    | `IFM2_IB_START`   | 内部地址字段宽度            | 第二输入在内部 Buffer 的起始位置                                                |
| `0x093C`    | `IFM2_REGION`     | 3 bit               | 第二输入 Region/Base Pointer 选择                                         |

`IFM2_BROADCAST` 的 U65 参考 RTL 字段：`[2:0]` 为 Broadcast 类型，bit 6 为 Operand Swap，bit 7 为 Scalar 模式。新 NPU 应明确自己的 Broadcast 支持范围；不得把参考 RTL 中未启用的模式自动当作新 NPU 已支持功能。

### 6.9 IFM 地址与 Stride 寄存器

IFM 地址寄存器沿用 U65 40-bit offset 组织。每个地址由 LO/HI 两个 32-bit Register ID 组成；实际有效宽度以新 NPU DMA 地址宽度为准。

| Register ID         | 寄存器                  | 含义                     |
| -------------------: | -------------------- | ---------------------- |
| `0x0A00` / `0x0A04` | `IFM_BASE0_LO/HI`    | IFM Base 0 offset      |
| `0x0A08` / `0x0A0C` | `IFM_BASE1_LO/HI`    | IFM Base 1 offset      |
| `0x0A10` / `0x0A14` | `IFM_BASE2_LO/HI`    | IFM Base 2 offset      |
| `0x0A18` / `0x0A1C` | `IFM_BASE3_LO/HI`    | IFM Base 3 offset      |
| `0x0A20` / `0x0A24` | `IFM_STRIDE_X_LO/HI` | X 方向 byte stride       |
| `0x0A28` / `0x0A2C` | `IFM_STRIDE_Y_LO/HI` | Y 方向 byte stride       |
| `0x0A30` / `0x0A34` | `IFM_STRIDE_C_LO/HI` | Channel 方向 byte stride |

### 6.10 OFM 地址与 Stride 寄存器

| Register ID         | 寄存器                  | 含义                     |
| -------------------: | -------------------- | ---------------------- |
| `0x0A40` / `0x0A44` | `OFM_BASE0_LO/HI`    | OFM Base 0 offset      |
| `0x0A48` / `0x0A4C` | `OFM_BASE1_LO/HI`    | OFM Base 1 offset      |
| `0x0A50` / `0x0A54` | `OFM_BASE2_LO/HI`    | OFM Base 2 offset      |
| `0x0A58` / `0x0A5C` | `OFM_BASE3_LO/HI`    | OFM Base 3 offset      |
| `0x0A60` / `0x0A64` | `OFM_STRIDE_X_LO/HI` | X 方向 byte stride       |
| `0x0A68` / `0x0A6C` | `OFM_STRIDE_Y_LO/HI` | Y 方向 byte stride       |
| `0x0A70` / `0x0A74` | `OFM_STRIDE_C_LO/HI` | Channel 方向 byte stride |

对于 NHWC 布局，常见的逻辑关系是 `stride_c = element_size`、`stride_x = channels × element_size`、`stride_y = width × channels × element_size`。实际值必须按编译器输出的张量布局和硬件地址生成规则计算。

### 6.11 Weight、Scale 和量化参数寄存器

| Register ID         | 寄存器                 | 有效字段          | 含义                                      |
| -------------------: | ------------------- | -------------: | --------------------------------------- |
| `0x0A80` / `0x0A84` | `WEIGHT_BASE_LO/HI` | 40-bit offset | Weight bitstream 的 Region-relative 起始偏移 |
| `0x0A88`            | `WEIGHT_LENGTH`     | 32 bit        | Weight 数据流长度，单位由 DMA/Decoder 接口定义       |
| `0x0A90` / `0x0A94` | `SCALE_BASE_LO/HI`  | 40-bit offset | Bias/Scale 参数流的 Region-relative 起始偏移    |
| `0x0A98`            | `SCALE_LENGTH`      | 20 bit        | Bias/Scale 参数流长度                        |
| `0x0AA0`            | `OFM_SCALE`         | 32 bit        | 输出 Scale 参数                             |
| `0x0AA4`            | `OFM_SCALE_SHIFT`   | 6 bit         | 输出 Scale Shift                          |
| `0x0AA8`            | `OPA_SCALE`         | 32 bit        | Operand A Scale 参数                      |
| `0x0AAC`            | `OPA_SCALE_SHIFT`   | 6 bit         | Operand A Shift                         |
| `0x0AB0`            | `OPB_SCALE`         | 16 bit        | Operand B Scale 参数                      |

`[RTL]` U65 AO 使用 Bias、Scale 和 Shift 参数执行输出量化；Bias/Scale 参数也可通过 BAS DMA 流提供。`WEIGHT_LENGTH` 指向权重流长度，不应在压缩 Weight 模式下直接等同于 `Kernel × Cin × Cout` 的原始元素字节数。

### 6.12 显式 M2M DMA0 配置寄存器

本组寄存器描述由软件显式提交的 Memory-to-Memory DMA。软件先通过多条 `nx.npu.config` 写入 DMA0 描述符，再通过 `nx.npu.dma.start rd` 提交。DMA 启动后，硬件应锁存本次描述符，后续对 DMA0 配置寄存器的写入不得改变已经接受的传输。

| Register ID | 寄存器 | 有效字段 | 含义 |
|---:|---|---|---|
| `0x08C0` | `DMA0_SRC_REGION` | `[10:9]`、`[2:0]` | 源传输维度/Stride Mode 与源 Region 或 Core 选择 |
| `0x08C4` | `DMA0_DST_REGION` | `[10:9]`、bit `[8]`、`[2:0]` | 目的传输维度/Stride Mode、目的 RAM 类型及 Region/Core 选择 |
| `0x08C8` | `DMA0_SIZE0` | `[15:0]` | 第二维传输元素/行数参数；精确定义由 DMA 地址生成 RTL 冻结 |
| `0x08CC` | `DMA0_SIZE1` | `[15:0]` | 第三维传输元素/平面数参数；精确定义由 DMA 地址生成 RTL 冻结 |
| `0x08D0` | `DMA0_CONTROL` | `[1:0]` | 传输维度：0=1D，1=2D，2=3D，3=Reserved |
| `0x0AC0` / `0x0AC4` | `DMA0_SRC_LO/HI` | 40-bit offset | M2M 源地址偏移；与源 Region/Base Pointer 组合，或按内部 RAM 模式解释 |
| `0x0AC8` / `0x0ACC` | `DMA0_DST_LO/HI` | 40-bit offset | M2M 目的地址偏移；与目的 Region/Base Pointer 组合，或作为内部 RAM 地址 |
| `0x0AD0` / `0x0AD4` | `DMA0_LEN_LO/HI` | 40 bit | 总传输长度，单位 Byte；必须满足地址对齐及 DMA 支持范围 |
| `0x0AD8` / `0x0ADC` | `DMA0_SKIP0_LO/HI` | 40 bit | 2D/3D 模式下第一维边界后的额外跳过字节数/地址步进参数 |
| `0x0AE0` / `0x0AE4` | `DMA0_SKIP1_LO/HI` | 40 bit | 3D 模式下第二维边界后的额外跳过字节数/地址步进参数 |

**Region 字段定义（参考 U65，NX 字段仍需 RTL 评审）**

| 寄存器 | Bit | 字段 | 含义 |
|---|---:|---|---|
| `DMA0_SRC_REGION` | `[10:9]` | `stride_mode` | 0：1D；1：2D；2：3D；3：Reserved |
| `DMA0_SRC_REGION` | `[2:0]` | `region_or_core` | 源 Region/Base Pointer 或 Core 索引，具体由 M2M 模式决定 |
| `DMA0_SRC_REGION` | `[8:3]` | Reserved | 写 0 |
| `DMA0_DST_REGION` | `[10:9]` | `stride_mode` | 目的端 Stride Mode；必须与 DMA0_CONTROL 的维度设置一致 |
| `DMA0_DST_REGION` | `[8]` | `ram` | 0：AXI RAM；1：Shared Buffer RAM |
| `DMA0_DST_REGION` | `[2:0]` | `region_or_core` | 目的 Region 或 Core 选择，具体由 `ram` 和实现配置决定 |
| `DMA0_DST_REGION` | `[7:3]` | Reserved | 写 0 |
| `DMA0_CONTROL` | `[1:0]` | `transfer_mode` | 0：1D；1：2D；2：3D；3：Reserved |
| `DMA0_CONTROL` | `[31:2]` | Reserved | 写 0 |

`DMA0_CONTROL.transfer_mode` 是描述符维度的主选择字段；源/目的 Region 中的 `stride_mode` 必须与其一致，否则 `nx.npu.dma.start` 返回 `INVALID_DMA_DESC`。1D 只使用 SRC、DST 和 LEN；2D 额外使用 SIZE0 与 SKIP0；3D 额外使用 SIZE1 与 SKIP1。SIZE 字段的计数基准、SKIP 是“额外跳过字节数”还是完整行/平面步长的一部分，必须在 DMA RTL 地址生成器接口冻结时统一定义，当前表述属于寄存器接口提案，不宣称已由新 RTL 验证。

源地址按源 Region 选择 Base Pointer 并加上源 Offset。目的端若 `ram=AXI_RAM`，则按目的 Region 选择 Base Pointer 并加上目的 Offset；若 `ram=SB_RAM`，目的 Offset 是 NPU 内部 Shared Buffer 地址，`region_or_core` 用于选择对应 Core/内部目标，不经过系统 Base Pointer。M2M 的具体 stride mode、对齐、Burst 边界、可访问 RAM 类型及最大长度必须由新 DMA RTL 明确。

**DMA 描述符校验要求**

- SRC/DST Region 编号必须存在，且对应 Base Pointer 已配置（内部 Shared Buffer 目的端除外）。
- SRC/DST 地址加长度不得发生地址位宽溢出；40-bit LO/HI 之外的保留高位必须为 0。
- `DMA0_LEN` 必须非零；长度、地址对齐和最大 Burst/传输长度必须符合 DMA 实现约束。
- `DMA0_CONTROL`、SRC_REGION 和 DST_REGION 的传输维度必须合法且一致；1D 不得依赖 SIZE/SKIP 字段。
- 2D/3D 所需的 SIZE/SKIP 字段必须完整、非零/合法；源和目的地址步进计算不得越界。
- 目的 RAM 类型、Region/Core 选择和地址范围必须匹配目标存储器实际可访问性。

任何校验失败都拒绝该次 DMA 提交，不得部分启动描述符；具体错误通过 `nx.npu.dma.start` 的 `NPU_SUBMIT_RESULT` 返回，并按全局错误策略记录可见错误。

### 6.13 IFM2 地址、Weight1 和 Scale1 寄存器

| Register ID         | 寄存器                   | 含义                       |
| -------------------: | --------------------- | ------------------------ |
| `0x0B00` / `0x0B04` | `IFM2_BASE0_LO/HI`    | IFM2 Base 0 offset       |
| `0x0B08` / `0x0B0C` | `IFM2_BASE1_LO/HI`    | IFM2 Base 1 offset       |
| `0x0B10` / `0x0B14` | `IFM2_BASE2_LO/HI`    | IFM2 Base 2 offset       |
| `0x0B18` / `0x0B1C` | `IFM2_BASE3_LO/HI`    | IFM2 Base 3 offset       |
| `0x0B20` / `0x0B24` | `IFM2_STRIDE_X_LO/HI` | IFM2 X byte stride       |
| `0x0B28` / `0x0B2C` | `IFM2_STRIDE_Y_LO/HI` | IFM2 Y byte stride       |
| `0x0B30` / `0x0B34` | `IFM2_STRIDE_C_LO/HI` | IFM2 Channel byte stride |
| `0x0B40` / `0x0B44` | `WEIGHT1_BASE_LO/HI`  | 第二 Weight 流 Base offset  |
| `0x0B48`            | `WEIGHT1_LENGTH`      | 第二 Weight 流长度            |
| `0x0B50` / `0x0B54` | `SCALE1_BASE_LO/HI`   | 第二 Scale 流 Base offset   |
| `0x0B58`            | `SCALE1_LENGTH`       | 第二 Scale 流长度             |

`WEIGHT1` / `SCALE1` 是 U65 双 Core 参考配置中的字段。新 NPU 若为单计算 Core，可以将这些 ID 保留为 Reserved；若未来支持多 Core 或独立 Weight/Scale 通道，再定义其生效条件。

## ~~7. 配置寄存器如何驱动微架构~~

### ~~7.1 Conv2D 配置到数据通路的映射~~

| 数据通路阶段                 | 关键寄存器                                                            | 配置内容                         | 硬件使用方式                                          |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------- | ----------------------------------------------- |
| IFM DMA                | `IFM_BASE*`、`IFM_STRIDE_*`、`IFM_REGION`                          | IFM 外部地址和布局                  | 生成 IFM Block/Chunk 的外部读取地址，将 IFM 数据写入 IB        |
| IFM Unpack / IB Writer | `IFM_PRECISION`、`IFM_WIDTH/HEIGHT*`、`IFM_PAD_*`、`IFM_ZERO_POINT` | 输入精度、尺寸、Padding 和 Zero Point | 解包、格式整理、Padding 处理和量化输入修正                       |
| Weight DMA / Decoder   | `WEIGHT_BASE`、`WEIGHT_LENGTH`、`WEIGHT_REGION`                    | Weight 流地址、长度和 Region        | 读取压缩 Weight bitstream，解码后供 DPU 消费               |
| MAC AI / UTRAV         | `OFM_*`、`KERNEL_*`、`IFM_DEPTH_M1`、Block Size                     | 输出空间、Kernel 和 Channel 遍历范围   | 生成 IFM 访问坐标和 uBlock 遍历控制                        |
| DPU Array              | `IFM_PRECISION`、`KERNEL_STRIDE`、Operation                        | 操作数精度和计算模式                   | 选择有效 Lane、Weight Phase 和乘加模式                    |
| Adder / Accumulator    | `ACC_FORMAT`、`AB_START`                                          | 累加格式和 AB 内部起始位置              | 保存/读取 Partial Sum，形成最终累加结果                      |
| AO 参数读取                | `SCALE_BASE`、`SCALE_LENGTH`、`SCALE_REGION`                       | Bias/Scale 参数流               | 向 AO 提供 Bias、Scale、Shift                        |
| AO Scale / Activation  | `OFM_PRECISION`、`OFM_ZERO_POINT`、`OFM_SCALE`、`ACTIVATION*`       | 输出量化和激活                      | 执行 Scale、Shift、Rounding、Saturation 和 Activation |
| OFM DMA                | `OFM_BASE*`、`OFM_STRIDE_*`、`OFM_REGION`                          | 输出地址和布局                      | 从 OB 读取打包输出并写回外部内存                              |

### ~~7.2 配置寄存器不等于物理 SRAM 地址~~

~~`AB_START`、`IFM_IB_END` 和 `IFM2_IB_START` 是 NPU 内部 Buffer 布局参数，不是 CPU 物理地址，也不是外部 DMA 的 AXI 地址。它们必须按照新 NPU 内部 SRAM 的 Bank、Row、端口和保留区规则进行合法性检查。~~

~~U65 参考分析中，IB/AB/OB 的物理 Bank、逻辑 Bank 和地址布局具有专门约束。新 NPU 必须根据自己的 SRAM 组织重新定义内部地址字段宽度和范围，不能直接复制 U65 的 Bank 数量或地址边界。~~

### ~~7.3 自动 DMA 与显式 DMA 的区别~~

- ~~**算子相关 DMA：**Conv2D/Depthwise/Pool 执行时，NPU 控制器依据 IFM、Weight、Scale 和 OFM 配置自动发起相应数据流。~~
- ~~**显式 M2M DMA：**软件配置 DMA0 描述符后，执行 `nx.npu.dma.start`，要求 NPU 搬运软件指定的数据区域。~~

~~`nx.npu.start` 不应要求 CPU 逐个发出 IFM DMA、Weight DMA、Bias DMA 和 OFM DMA 指令；否则会把内部数据调度职责重新推回 CPU，削弱 NPU 自动调度的价值。~~

## 8. 控制流程与时序关系

### 8.1 一个算子任务的执行步骤

1. CPU 写入 Base Pointer 和 Region 配置。
2. CPU 写入 IFM/OFM/Kernel/Weight/Scale/Accumulator/Activation 等任务配置。
3. 每次 `nx.npu.config` 都返回该寄存器写入是否有效。
4. CPU 发出 `nx.npu.start` 提交计算任务，或发出 `nx.npu.dma.start rd` 提交显式 DMA 任务。
5. NPU 对完整上下文进行校验；若无效或对应提交队列无空间，按 NICE 请求反压/响应规则等待或返回拒绝；接受后返回 `ACCEPTED=1`，不分配 Task ID。
6. 若校验成功，NPU 复制当前配置为任务上下文快照，返回 `ACCEPTED=1`。
7. NPU 在后台执行 DMA、MAC、Accumulator、AO 和输出写回。
8. 成功时置位全局 `OP_DONE` 或 `DMA_DONE`；失败时更新全局错误码、错误来源和对应 IRQ Sticky 位。
9. 若对应中断使能，NPU IRQ 通知 CPU。
10. CPU ISR 使用 `nx.npu.read` 读取 `NPU_STATUS`、`NPU_EXEC_STATUS`、`NPU_ERROR_CODE`、`NPU_ERROR_INFO` 和 `NPU_INT_STATUS`；处理完成后按定义 W1C 清除可清除的事件位。

### 8.2 控制流程图

```mermaid
flowchart TD
    S["CPU writes config registers"]
    C["nx.npu.start (compute) / nx.npu.dma"]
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
- `nx.npu.start (compute) / nx.npu.dma`：分别提交计算任务和独立 DMA 任务；两类任务使用独立提交入口。
- `Context valid and resource ready?`：检查算子必需寄存器、精度组合、地址范围、内部 Buffer 容量和执行资源。
- `Return ACCEPTED=0`：任务没有被接受，CPU 根据 `REJECT_REASON` 修正配置。
- `Snapshot task context`：把当前配置复制到独立任务上下文，避免之后写配置寄存器改变当前任务。
- `Run DMA / compute / AO`：后台执行数据读取、计算、累加、量化、激活和输出写回。
- `Any execution error?`：检查 DMA、MAC、AO 或其他执行阶段是否报告错误。
- `All required stages complete?`：在无错误前提下，检查本任务所有必需阶段是否完成；若未完成则继续执行。
- `Set OP_DONE`：设置任务成功完成的 Sticky 状态。
- `Set OP_ERROR / DMA error`：在对应 内部 Outstanding 跟踪状态 中记录错误码和错误来源。
- `Assert NPU IRQ if enabled`：根据中断使能位向 SoC 发出 IRQ。
- `CPU ISR reads status and error`：CPU 读取状态、中断原因和错误地址等信息。
- `CPU clears W1C interrupt bits`：CPU 写 1 清除已处理的 IRQ Sticky 汇总位；内部 Outstanding 跟踪状态 仍保留，直至显式释放。

**边 / 方向说明**

1. `CPU writes config registers → nx.npu.conv2d`：配置完成后 CPU 发出对应计算或 DMA 提交指令；这是软件控制顺序。
2. `nx.npu.conv2d → Context valid`：提交指令触发相应计算/DMA 描述符校验。
3. `Context valid → Return ACCEPTED=0`：校验失败或资源不足，立即拒绝任务，不启动计算。
4. `Context valid → Snapshot task context`：校验成功后保存任务参数快照。
5. `Snapshot task context → Run DMA / compute / AO`：任务控制器消费快照并启动各执行阶段。
6. `Run DMA / compute / AO → Any execution error?`：执行阶段通过 done/error 状态反馈任务控制器。
7. `Any execution error? → Set OP_ERROR / DMA error`：任一必需阶段失败，记录对应错误状态。
8. `Any execution error? → All required stages complete?`：没有错误时继续检查是否全部阶段完成。
9. `All required stages complete? → Set OP_DONE`：全部必需阶段完成且无错误，在对应 内部 Outstanding 跟踪状态 中设置成功终态。
10. `All required stages complete? → Run DMA / compute / AO`：还有阶段未完成时继续执行，不报告任务完成。
11. `OP_DONE / OP_ERROR → Assert NPU IRQ`：中断逻辑根据 `NPU_INT_ENABLE` 产生中断请求。
12. `Assert NPU IRQ → CPU ISR`：SoC 中断控制器将中断通知 CPU。
13. `CPU ISR → W1C clear`：软件读取并处理状态后清除对应 Sticky 位。

**时序边界**

该图表示逻辑控制顺序，不是周期级时序图。任务完成条件建议包含所有必需输出写回事务的完成响应；MAC 计算完成、AO 输出完成和外部 DMA 写响应完成是不同事件，不能混成同一个硬件 done。

### 8.3 多 Operation 在途管理与全局状态生命周期

Compute Operation 和显式 M2M DMA 可以独立提交，并由各自的内部队列/资源跟踪机制推进。硬件不分配 Task ID，也不创建供 CPU 查询的逐任务状态槽。

```mermaid
flowchart TD
    A["nx.npu.start / nx.npu.dma.start"]
    B{"对应提交资源可用？"}
    C["NICE 请求保持 / backpressure"]
    D["接受提交并更新内部 Outstanding 计数"]
    E["内部队列 / Stripe Context / Descriptor Queue"]
    F["执行 Compute / DMA / AO"]
    G{"执行结果"}
    H["更新全局 DONE 摘要"]
    I["锁存全局错误码和 Fault Source"]
    J["更新 NPU_INT_STATUS Sticky Event"]
    K["CPU ISR 读取全局状态/错误"]
    L["W1C 清除已处理 IRQ Event"]

    A --> B
    B -->|"No"| C
    C --> B
    B -->|"Yes"| D
    D --> E
    E --> F
    F --> G
    G -->|"Success"| H
    G -->|"Failure"| I
    H --> J
    I --> J
    J --> K
    K --> L
```

**节点说明**

- `nx.npu.start / nx.npu.dma.start`：CPU 分别提交计算操作和显式 M2M DMA 描述符。
- `对应提交资源可用？`：分别检查 Compute Operation Context/Queue 或 DMA Descriptor Queue 是否可接受新提交。
- `NICE 请求保持 / backpressure`：资源暂不可用时按 NICE 握手规则保持请求，不将暂时性资源不足误报为执行错误。
- `接受提交并更新内部 Outstanding 计数`：硬件接受操作；不分配 Task ID。
- `内部队列 / Stripe Context / Descriptor Queue`：保存硬件执行所需上下文，并跟踪在途 Operation、Block Job 和 DMA Descriptor。
- `执行 Compute / DMA / AO`：后台执行数据读取、计算、累加、量化、激活和输出写回。
- `更新全局 DONE 摘要`：完整操作完成后置位 `OP_DONE` 或 `DMA_DONE`。
- `锁存全局错误码和 Fault Source`：发生错误时记录全局错误类别、来源通道和接口；不保证映射到某个软件可见 Operation ID。
- `更新 NPU_INT_STATUS Sticky Event`：根据完成/错误类型置位对应中断事件。
- `CPU ISR 读取全局状态/错误`：CPU 通过 `nx.npu.read` 读取状态、IRQ、错误码和错误来源。
- `W1C 清除已处理 IRQ Event`：CPU 清除已处理的 Sticky IRQ 位；不可恢复故障仍需按 Reset/恢复流程处理。

**执行与状态规则**

1. Compute 内部通过 Outstanding Operation、Stripe Context 和 Block Counter 跟踪在途操作；DMA 内部通过 Job FIFO、Descriptor Queue 和 AXI Outstanding Counter 跟踪数据搬运。
2. Compute Operation 的完成点是该 Operation 的必需 Block、AO 后处理和 OFM 写响应均完成。
3. 显式 M2M DMA 的完成点是描述符要求的全部数据传输及目标写入完成。
4. Compute/DMA 的完成事件只更新全局 Sticky 状态和 IRQ，不携带 Task ID。
5. 若多个同类操作在软件清除 Sticky 位前完成，单个位只表示至少发生过一次，不能区分具体操作，也不能表示精确完成次数。
6. 当前版本不定义完成事件 FIFO、Task ID 或逐任务错误记录；若软件未来需要逐个确认每个异步提交的完成结果，必须另行增加完成计数/事件队列机制，不能仅依赖 Sticky 位。

### 8.~~4 配置、接受和完成是三个不同事件~~

| 事件 | 发生位置 | CPU 获得的反馈 | 是否表示执行完成 |
|---|---|---|---|
| Config Accepted | 配置寄存器写入时 | `nx.npu.config` 的 `CFG_VALID=1` | 否 |
| Operation Accepted | `nx.npu.start` 或 `nx.npu.dma.start` 时 | `ACCEPTED=1`；不返回 Task ID | 否 |
| Compute Completed | Compute Operation 所有必需阶段完成后 | `NPU_STATUS.OP_DONE` 和 IRQ | 是 |
| DMA Completed | M2M DMA 描述符所有传输完成后 | `NPU_STATUS.DMA_DONE` 和 IRQ | 是 |
| Execution Error | NPU 检测到执行/总线错误后 | 全局错误状态、`NPU_ERROR_CODE`、`NPU_ERROR_INFO` 和 IRQ | 失败 |

~~**完成通知机制：**NPU 内部通过 Outstanding Operation/Descriptor 跟踪执行进度；CPU 通过 `NPU_STATUS`、`NPU_EXEC_STATUS`、`NPU_INT_STATUS` 和全局错误寄存器读取状态。全局 Sticky 位不提供逐 Operation 身份；软件清除 IRQ 后，硬件内部在途计数和队列按实际完成状态自动更新，不需要软件回收 内部 Stripe/Operation Context。~~

## 9. 具体案例 / 完整执行示例

### 9.1 案例输入与假设

`[示例]` 以一个普通 Conv2D 为例，说明配置寄存器和指令之间的关系。此例不是新 NPU RTL 已验证的配置，也不代表新 NPU 的最终精度支持范围。

| 参数            | 示例值             | 说明                                      |
| ------------- | ---------------: | --------------------------------------- |
| IFM Shape     | `8 × 8 × 3`     | NHWC                                    |
| Kernel        | `3 × 3 × 3 × 4` | 3×3 Kernel，Cin=3，Cout=4                 |
| Stride        | `1 × 1`         | X/Y stride 为 1                          |
| Padding       | SAME            | 上下左右各 1                                 |
| OFM Shape     | `8 × 8 × 4`     | NHWC                                    |
| IFM Type      | INT8            | 输入 signed 8-bit                         |
| Weight Type   | INT8            | 示例假设，Weight 流实际编码由 Weight Decoder/编译器定义 |
| Accumulator   | I32             | 示例假设                                    |
| OFM Type      | INT8            | 输出 signed 8-bit                         |
| IFM Region    | Region 0        | Base Pointer 0                          |
| Weight Region | Region 1        | Base Pointer 1                          |
| Scale Region  | Region 2        | Base Pointer 2                          |
| OFM Region    | Region 3        | Base Pointer 3                          |

### 9.2 地址和 Stride 示例

假设系统物理地址如下：

| Base Pointer | 物理基地址        | 用途         |
| ------------ | ------------: | ---------- |
| `BASEP0`     | `0x80000000` | IFM        |
| `BASEP1`     | `0x81000000` | Weight     |
| `BASEP2`     | `0x82000000` | Bias/Scale |
| `BASEP3`     | `0x83000000` | OFM        |

假设 Region-relative offset：

| Tensor     | Offset       | 最终 Region 解析地址 |
| ---------- | ------------: | --------------: |
| IFM        | `0x00010000` | `0x80010000`   |
| Weight     | `0x00020000` | `0x81020000`   |
| Scale/Bias | `0x00030000` | `0x82030000`   |
| OFM        | `0x00040000` | `0x83040000`   |

NHWC、INT8 的示例 Stride：

| Tensor | `STRIDE_C` | `STRIDE_X` | `STRIDE_Y` | 推导                 |
| ------ | ----------: | ----------: | ----------: | ------------------ |
| IFM    | 1 Byte     | 3 Byte     | 24 Byte    | C=3；一行 8×3=24 Byte |
| OFM    | 1 Byte     | 4 Byte     | 32 Byte    | C=4；一行 8×4=32 Byte |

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
li      t0, 0x0894              # ACTIVATION = NONE for this baseline example
li      t1, 0
nx.npu.config t2, t0, t1

# For a fused Conv2D + ReLU6 task, configure ACTIVATION_MIN/MAX

# using the OFM quantization Scale and Zero Point as specified in 6.7.1.

# 6. 配置 Weight / Scale / OFM Region 和地址

# 具体 Weight/Scale 流长度、Scale、Shift 和压缩格式由编译器提供。

# 这里省略重复的 BASEP1..3、Weight、Scale、OFM 地址寄存器写入。

# 7. 提交 Conv2D 任务

li      t0, NX_NPU_OP_CONV2Dnnx.npu.start t2, t0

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

CPU 收到 IRQ 后，通过 `nx.npu.read` 读取 `NPU_STATUS`、`NPU_EXEC_STATUS`、`NPU_INT_STATUS`、`NPU_ERROR_CODE` 和 `NPU_ERROR_INFO`；随后按规则 W1C 清除已处理的 IRQ Sticky 位。

## 10. ~~约束、边界条件与异常情况~~

### ~~10.1 指令和 NICE 约束~~

| 条件               | 要求                                         | 违反后的影响                        | 依据 / 验证方式                         |
| ---------------- | ------------------------------------------ | ----------------------------- | --------------------------------- |
| NICE 扩展未使能       | 目标 CPU 必须启用 NICE                           | 指令可能触发 Illegal Instruction    | `[Spec]` NICE 配置和目标 Core Databook |
| `mstatus.xs` 为 0 | NICE 指令执行前必须满足 NICE 规范要求                   | Illegal Instruction Exception | `[Spec]` NICE Transfer 章节         |
| opcode/funct7 冲突 | `custom-0` 和 `funct7` 编码必须与目标 Core 已有扩展不冲突 | 指令被错误译码或不可用                   | `[待验证]` 目标 Nuclei Core 解码配置       |
| `xd/xs1/xs2` 不匹配 | 必须与指令表一致                                   | 操作数/结果行为不符合规范                 | `[待验证]` 指令译码仿真                    |
| 请求握手未完成          | `valid` 和请求字段必须保持稳定到 `ready`               | 请求丢失或接口协议错误                   | `[Spec]` NICE Request Channel     |

### ~~10.2 配置寄存器约束~~

| 条件                                     | 要求                                                   | 违反后的影响                          |
| -------------------------------------- | ---------------------------------------------------- | ------------------------------- |
| 未知 Register ID                         | 不得写入未知寄存器                                            | `CFG_VALID=0`，返回 `BAD_REGISTER` |
| 写入只读寄存器                                | 不允许通过 `nx.npu.config` 修改 RO 字段                       | `CFG_VALID=0`                   |
| Reserved bit 非零                        | 保留位必须写 0                                             | `CFG_VALID=0` 或按寄存器规则屏蔽；本规范建议拒绝 |
| 非法 Precision/Activation/Accumulator 枚举 | 只允许定义的枚举值                                            | `CFG_VALID=0`                   |
| `ACTIVATION_MIN > ACTIVATION_MAX`      | 下限不得大于上限                                             | `CFG_VALID=0`                   |
| Activation threshold 超出 OFM 可表示范围      | 按 `OFM_PRECISION` 检查 signed/unsigned 范围，不得静默截断       | `CFG_VALID=0`                   |
| Activation threshold 与 OFM 量化参数不匹配     | MIN/MAX 必须由该 OFM 的 Scale/Zero Point 计算               | 配置/模型校验失败                       |
| 40-bit 地址高位越界                          | 高位必须满足 DMA 地址宽度                                      | 配置拒绝                            |
| Region 编号越界                            | Region ID 必须在实现范围内                                   | 配置拒绝                            |
| 内部 SRAM 地址越界                           | `AB_START`、`IFM_IB_END`、`IFM2_IB_START` 必须符合 SRAM 规划 | 完整上下文校验失败                       |
| Block Size 不合法                         | 必须满足 uBlock 粒度、MAC 阵列和 SRAM 约束                       | 完整上下文校验失败                       |
| 缺少必需参数                                 | 算子执行前必须检查必需寄存器是否配置                                   | 执行指令返回 `ACCEPTED=0`             |

### ~~10.3 执行与状态约束~~

1. ~~`CFG_VALID=1` 只说明当前单个寄存器写入有效，不代表完整算子配置已经有效。~~
2. ~~`ACCEPTED=1` 只表示 Operation/Descriptor 已被接受，不代表 DMA 或 MAC 已完成。~~
3. ~~NPU 不得在已接受的 Operation 仍使用某个配置上下文时，让后续配置写入改变该 Operation 的参数；应通过内部 Stripe/Operation Context 保存必要快照。~~
4. ~~Compute 与显式 DMA 提交资源可以分别管理反压；一个队列满不应无条件阻塞另一个队列。接受后更新内部 Outstanding 计数，不分配 Task ID。~~
5. ~~Compute 成功完成以所有必需计算、AO 后处理和 OFM 写响应完成为准，而不是仅以 MAC 最后一个结果产生为准。~~
6. ~~显式 M2M DMA 成功完成以描述符要求的全部读写事务完成、目标数据写入为准。~~
7. ~~发生 DMA 或计算错误时，NPU 更新全局错误码和 Fault Source/Channel/Interface；若错误不可恢复或影响共享资源，应设置全局 Fatal 状态并按定义停止/排空 NPU。~~
8. ~~`NPU_INT_STATUS` 的 Sticky 事件采用 W1C；`NPU_ERROR_CODE/INFO` 的清除必须遵循 First-Fault Capture 和故障恢复规则。清除 IRQ 不等于恢复硬件故障。~~
9. ~~全局 Sticky DONE/ERROR 位不能区分多个同类在途 Operation 的身份；如软件需要逐个确认完成，后续必须增加完成计数器或事件 FIFO。~~

### ~~10.4 权限和安全~~

~~`[Spec]` NICE 请求带有 `nice_req_mmode`，用于指示 CPU 当前是 Machine Mode 还是 User Mode。NPU 访问策略尚未冻结。~~

~~`[设计建议]` 在权限策略确定前，先将 `nx.npu.config`、算子提交、DMA 和状态寄存器访问限制在 M-mode；若后续允许 U-mode 推理，必须增加任务地址范围、DMA Region 和中断状态的访问控制，避免用户态任务访问任意物理地址。~~

## 11. 关键结论

### 11.1 已确认的设计决策

1. CPU-NPU 指令接口采用 Nuclei NICE。
2. 采用 NICE + Register Configuration 方案 B。
3. 指令统一使用 `nx.npu.` 前缀。
4. `nx.npu.config` 负责写入一个 NPU 配置寄存器，并返回配置有效/无效。
5. 配置和执行分离：`nx.npu.start` 根据 OP_TYPE/OP_MODE 选择并提交计算操作。
6. 计算操作统一通过 `nx.npu.start rd, rs1` 提交；显式 M2M DMA 使用独立 `nx.npu.dma.start rd`；软复位通过 `nx.npu.reset rd` 请求。
7. 不向软件分配 Task ID，不定义逐操作 `TASK_STATUS`、`TASK_ERROR` 或软件可见 Task Slot；内部仍保留 Stripe/Operation Context。
8. Compute 内部通过 Outstanding Operation、双 Stripe Context、Block Counter 和 Block Dependency 跟踪在途操作。
9. DMA 内部通过 Job FIFO、Descriptor Queue 和 AXI Outstanding Counter 跟踪传输。
10. CPU 通过全局 `NPU_STATUS`、`NPU_EXEC_STATUS`、`NPU_ERROR_CODE`、`NPU_ERROR_INFO` 和 `NPU_INT_STATUS` 查询状态及错误。
11. IRQ Sticky 位采用 W1C；全局错误详情的清除与故障恢复策略绑定。
12. `nx.npu.reset` 使用 `funct7[3:0]=0x4`，不改变 v0.6 中 `0x0–0x3` 已定义指令的编码；复位请求异步完成，复位期间禁止新任务提交。
13. 显式 M2M DMA0 使用独立配置寄存器组，`nx.npu.dma.start` 锁存描述符后异步执行。

### 11.2 基于参考 RTL 得到的设计结论

1. U65 的配置体系把 IFM、OFM、Kernel、Weight、Scale、Accumulator、Activation 和 DMA 参数分组，适合作为新 NPU 的寄存器组织参考。
2. Region Base Pointer 与 Region-relative offset 分离，可以让多个 Tensor 共享一套 Region 地址映射。
3. IFM/OFM 的形状、Stride、Padding 和 Precision 必须与 DMA 地址生成、Tiling 和 MAC 遍历保持一致。
4. Accumulator 格式必须考虑乘积位宽和累加范围，不能只按输入位宽机械决定。
5. MAC 完成、AO 完成、OFM DMA 写响应完成是不同事件；完整任务完成状态必须有明确的终止条件。
6. NICE 的指令响应适合报告“配置是否成功”和“任务是否被接受”；长时间执行结果更适合由独立 NPU IRQ 通知。

### 11.3 对新 NPU 实现的影响

- 需要一个 NICE 指令 Decoder 和配置寄存器写/读通路。
- 需要完整任务配置校验器和提交资源反压逻辑。
- 需要内部 Outstanding Operation/Stripe/Block 跟踪机制。
- 需要 DMA Job FIFO、Descriptor Queue 和 AXI Outstanding 跟踪机制。
- 需要全局 NPU 状态寄存器、Sticky IRQ 汇总、First-Fault 错误码和 Fault Source/Channel/Interface 记录。
- 不需要软件可见 Task ID、逐任务状态/错误寄存器或软件回收接口；内部仍需要 Stripe/Operation Context。
- 需要定义 DMA Region、Base Pointer、外部地址和内部 SRAM 地址之间的关系。
- 需要在编译器/SDK 中提供 Register ID 常量、寄存器写入 API、计算/DMA 提交 API、Reset API、全局状态/错误读取 API 和 ISR 驱动。

## 12. 影响软硬件接口的关键设计参数与待确认项

本节只整理会影响 **ISA、配置寄存器定义、驱动程序、Runtime、编译器或 CPU–NPU 数据交互约定** 的参数。这里不是 NPU RTL 微架构参数清单，不规定 MAC 阵列规模、SRAM Bank 数量、AXI Outstanding 深度等纯硬件实现细节。

判断原则：如果某项参数会改变软件写入的值、地址解释方式、数据布局、任务提交/完成行为，或软件必须遵守的约束，就应在本节定义；如果硬件可以在不改变软件接口和行为的前提下自行调整，则不属于本节范围。

参数状态：

- **已定义**：当前指令集/寄存器文档已有明确约定。
- **部分定义**：已有字段或方向，但取值范围、边界或行为尚未完整定义。
- **待确认**：需要结合 SoC 地址图、软件栈或算子支持范围确定。
- **实现相关**：由 RTL/SoC 集成决定，原则上不作为软件可见参数；只有影响软件约束时才需要定义其外部表现。

### 12.1 CPU–NPU 地址与内存访问约定

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| NPU 外部 DMA 地址宽度 | 待确认 | Driver/Runtime 需要提供可被 NPU DMA 访问的地址；影响指针/地址寄存器定义 | 32-bit、40-bit 或其他宽度；是否允许高位地址；地址超范围时的错误行为 |
| Base Pointer 与 Offset 组合规则 | 部分定义 | 软件/编译器需要知道配置的是完整地址还是 Region-relative offset | Base Pointer 数量、有效位宽、与 DMA SRC/DST Offset 的拼接/相加规则；溢出检查规则 |
| CPU–NPU 共享内存范围 | 待确认 | 模型、IFM、Weight、Bias/Scale、OFM 必须放在 NPU 可访问的内存范围 | 哪些系统内存区域可被 DMA 访问；不可访问区域的处理方式 |
| DMA 地址对齐要求 | 待确认 | 编译器和 Runtime 需要按要求分配/对齐 Tensor、Weight 和参数 | 源/目的地址对齐粒度；长度是否需要对齐；非对齐访问是否支持 |
| DMA 地址单位 | 部分定义 | 软件必须知道地址和长度按 Byte、Element 还是 Beat 解释 | SRC/DST 是 Byte Address；LEN、SIZE、STRIDE、SKIP 的单位及换算规则 |
| CPU 与 NPU 的 Cache/内存同步责任 | 待确认 | Driver 必须知道 DMA 前后是否执行 Cache clean/invalidate 及内存屏障 | 一致性由硬件保证，还是由软件维护；输入提交前、输出读取前的软件同步要求 |

> AXI `DATA_WIDTH`、AXI `ID_WIDTH`、AXI Outstanding 深度和 AXI Master 数量属于总线/RTL 实现参数。只要它们不改变软件可见的地址、对齐、传输长度或完成语义，就不需要在 ISA Spec 中规定具体数值。若 AXI 数据宽度导致 DMA 有额外对齐/长度限制，则只需在本节定义该软件约束，不必把 AXI 总线位宽本身写成 ISA 参数。

### 12.2 Tensor 描述与数据布局参数

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| Tensor 维度顺序 | 部分定义 | 模型转换器和 Runtime 必须按相同维度解释 Tensor | NHWC/NCHW 等支持情况；每个 OP_TYPE 的布局限制 |
| Tensor Shape 字段宽度 | 部分定义 | 决定最大可表达的 Width、Height、Channel、Batch | 各维度寄存器位宽、实际最大值、0/1 编码语义（例如 M1 字段） |
| Stride 字段宽度与单位 | 部分定义 | 决定软件能描述的 Tensor 跨度和内存布局 | X/Y/C/Batch stride 的位宽、单位（Byte/Element）及允许范围 |
| Padding / Dilation / Upscale | 部分定义 | 编译器需要将算子属性转换成硬件字段 | 各方向字段范围、步长语义、支持的 Dilation/Upscale 组合及不支持时的处理 |
| Tensor 地址与内部 Buffer 地址的区分 | 已定义方向 | 软件需要知道哪些地址由 CPU 提供，哪些是 NPU 内部存储位置 | 外部系统地址字段与 NPU 内部 Buffer 配置字段的语义、合法范围和可见性 |
| 内部 Buffer 软件可见性 | 待确认 | 决定 Runtime 是否需要显式管理 IFM/IFM2/Weight/Accumulator/OFM Buffer | Buffer 是否完全由 NPU 管理；若软件可配置，需定义容量、地址单位、边界和生命周期约束 |

### 12.3 数据类型、量化与激活语义

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| IFM/IFM2/Weight/OFM 支持的数据类型 | 部分定义 | 编译器决定算子能否映射到 NPU，以及是否需要拆分/回退 CPU | 各 OP_TYPE 支持的 INT8/UINT8/INT16/INT32 等类型及合法组合 |
| 输入与输出 signedness | 部分定义 | 影响 Tensor 解释、量化参数和算子结果 | 每种算子的 signed/unsigned 约束；IFM 与 IFM2 是否必须匹配 |
| Accumulator 格式 | 部分定义 | 量化/算子映射需要知道累加精度和溢出行为 | 支持的累加格式、与输入/权重精度的组合、溢出/饱和语义 |
| Quantization 参数格式 | 部分定义 | 编译器需要生成 Scale、Multiplier、Shift、Zero Point | 参数位宽、有符号性、逐 Tensor/逐 Channel 支持、舍入和饱和规则 |
| Activation Function 编码 | 部分定义 | 编译器需将融合激活映射为寄存器配置 | NONE、LUT、SIGMOID、TANH 等编码及各算子允许的组合 |
| Activation Clip Range 与 MIN/MAX | 部分定义 | 决定 ReLU/ReLU6/Clamp 等融合是否可由硬件实现 | Clip Range、ACTIVATION_MIN/MAX 的处理顺序、比较域、优先级和合法组合 |
| Elementwise 模式与 Broadcast | 部分定义 | 编译器需要判断两个输入的 Shape 是否可执行 | ADD/MUL 等模式编码；H/W/C 广播规则；Scalar 语义；IFM2 作为 A/B 的选择规则 |

### 12.4 算子能力与配置限制

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| OP_TYPE 编码空间 | 已定义 | 编译器生成任务选择值，Runtime/Driver 传递 OP_TYPE | `OP_TYPE[9:0]` 的已分配值、Reserved 值和扩展规则 |
| OP_MODE 编码空间 | 已定义字段方向 | 编译器生成具体算子模式 | `OP_MODE[3:0]` 的各算子解释、默认值、保留值和非法组合 |
| 每个 OP_TYPE 的必需配置 | 部分定义 | Driver/Runtime 必须知道启动前需要写哪些配置寄存器 | 必需/可选寄存器、字段默认值、配置有效性检查条件 |
| 算子形状/参数限制 | 待确认 | 编译器决定是否能下发，或需要切分/回退 | Kernel、Stride、Padding、Channel、Pool 等参数的范围和组合限制 |
| 算子融合能力 | 部分定义 | 图编译器决定哪些相邻算子可融合为一次 NPU Operation | Conv+Activation、Elementwise 等融合组合，以及融合后的量化/Clamp 语义 |
| 不支持配置的处理 | 部分定义 | 软件需要区分配置错误、非法指令和硬件执行错误 | `nx.npu.config` 返回无效的条件；`nx.npu.start` 拒绝任务的条件和返回值 |

### 12.5 DMA 软件编程模型

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| 显式 DMA 的用途与适用范围 | 已定义方向 | Runtime 决定何时使用独立 M2M DMA，何时由算子数据流自动搬运 | 显式 DMA 与 Compute 内部数据搬运的职责边界 |
| DMA 维度模式 | 部分定义 | Driver/Runtime 需要生成对应描述符 | 1D/2D/3D 的维度含义和合法组合 |
| DMA LEN/SIZE/SKIP 语义 | 部分定义 | 软件必须按准确公式计算传输参数 | 每个字段的单位、计数基准、地址递增公式、行/平面间隙含义 |
| DMA 最大长度与维度范围 | 待确认 | 编译器/Runtime 需要切分超限传输 | 单次传输最大 Byte 数、SIZE 最大值、SKIP 范围及分段规则 |
| DMA 对齐与尾部处理 | 待确认 | 决定模型数据和中间 Buffer 的布局 | 非对齐地址/长度支持情况；尾部 Byte 的处理方式 |
| DMA 配置与启动顺序 | 已定义方向 | Driver 必须遵循规定的寄存器写入和提交顺序 | `nx.npu.dma.config` 与 `nx.npu.dma.start` 的配置锁定、重复提交和忙状态行为 |
| DMA 完成与错误通知 | 部分定义 | Driver 通过状态/IRQ 判断搬运是否结束及失败原因 | DONE/ERROR 的置位、清除、错误码、错误地址有效性和 IRQ 行为 |

### 12.6 任务提交、状态、错误与复位语义

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| Compute 提交接受条件 | 部分定义 | Runtime 知道何时任务已被 NPU 接受，何时需要重试/等待 | `nx.npu.start` 的返回值、Busy/Queue Full 行为、配置校验失败行为 |
| 并发提交能力的软件可见保证 | 部分定义 | Runtime 决定是否可连续提交多个 Operation | 软件允许的 outstanding 提交数量；不要求软件感知内部 Stripe 调度细节 |
| Compute/DMA 完成定义 | 部分定义 | Driver 知道何时可以读取输出或复用 Buffer | DONE 对应的最终完成点；OFM 写回是否必须完成后才报告完成 |
| 全局状态寄存器语义 | 部分定义 | Driver 读取状态并管理任务生命周期 | NONE/RUNNING/DONE/ERROR 状态转换、Sticky 位和 W1C 清除规则 |
| 错误码与错误信息 | 部分定义 | Driver 进行错误分类、日志记录和恢复 | 错误码分配、错误来源、First-Fault 规则、错误地址有效标志 |
| IRQ 行为 | 部分定义 | Driver 注册 ISR 并处理中断 | Compute/DMA IRQ 来源、合并/独立方式、屏蔽、挂起和清除语义 |
| `nx.npu.reset` 软件语义 | 部分定义 | Driver 执行错误恢复并重新初始化 NPU | 复位影响范围、执行中任务处理、复位完成判定、寄存器复位值及 SRAM 内容是否保留 |
| Reset 后重新初始化要求 | 待确认 | Runtime/Driver 知道哪些配置必须重写 | NPU_ID/能力寄存器是否保留；配置寄存器、DMA 状态和错误状态的复位值 |

### 12.7 版本识别与能力发现

| 参数 | 当前状态 | 对软件的影响 | 需要明确的内容 |
|---|---|---|---|
| `NPU_ID` | 已定义寄存器方向 | Driver 识别产品/架构版本 | 字段编码、版本兼容规则和读取时机 |
| NPU Capability | 待确认 | Driver/Runtime 判断当前硬件支持的算子、精度和功能 | 是否定义能力寄存器；能力位与 OP_TYPE/Precision 支持集合的对应关系 |
| 寄存器/ISA 兼容版本 | 待确认 | SDK/Driver 判断寄存器布局和指令语义是否兼容 | 版本升级时新增字段、Reserved 位和旧软件兼容策略 |

### 12.8 不纳入 ISA Spec 的纯实现参数

以下参数由 RTL 微架构和 SoC 集成设计决定。只要不改变本规范定义的软件可见行为，就不在 ISA Spec 中冻结具体数值：

- AXI `DATA_WIDTH`、`ID_WIDTH`、Burst 实现细节、Outstanding 深度和物理 AXI Master 数量；
- DMA 内部 FIFO 深度、Job Queue 深度、仲裁器结构和流水级数；
- NPU SRAM 的 Bank 数量、每 Bank 深度/宽度、端口数量和物理组织；
- MAC/DPU 数量、乘法器阵列规模、Lane 物理数量和内部流水线级数；
- 内部调度器状态机、Stripe/Block 内部 Context 数量及其物理实现；
- 时钟频率、门控粒度、内部 CDC 结构等实现参数。

如果上述实现参数会对软件形成可观察限制（例如 DMA 地址对齐、单次传输最大长度、可提交任务数量或复位完成时间），则只在对应的软件接口条目中定义该限制或行为，不要求 ISA Spec 描述其内部实现原因。

### 12.9 本节优先待确认项

建议按软件接口依赖关系优先确认以下事项：

1. **外部地址模型**：NPU DMA 有效地址宽度、Base Pointer 与 Offset 组合规则、DMA 可访问的系统内存范围。
2. **DMA 描述符语义**：LEN/SIZE/SKIP 单位、1D/2D/3D 地址生成公式、对齐要求和最大传输限制。
3. **Tensor 配置边界**：Shape/Stride 字段位宽、最大维度、维度顺序和数据布局。
4. **算子软件契约**：OP_TYPE/OP_MODE、每种算子的支持精度、输入/输出 Shape 限制、Broadcast 和融合激活语义。
5. **量化语义**：Multiplier/Shift/Zero Point 格式、舍入/饱和规则、Activation Clip Range 与 MIN/MAX 的组合规则。
6. **任务生命周期**：提交接受条件、DONE 的定义、状态 W1C 规则、错误码和 IRQ 清除语义。
7. **复位契约**：复位期间任务/ DMA 的处理、复位完成判定以及复位后需要软件重写的配置。
8. **能力发现与兼容性**：`NPU_ID`、能力寄存器（若需要）以及 ISA/寄存器版本兼容策略。

## 13. 尚未确认 / 待验证事项

| 待验证问题                                    | 当前缺少的证据                                                   | 建议验证方法                               | 状态  |
| ---------------------------------------- | --------------------------------------------------------- | ------------------------------------ | --- |
| 目标 Nuclei Core 的 `custom-0` 是否可用         | 当前未提供目标 Core 的完整配置和已有自定义指令表                               | 检查 Core 配置、NICE decoder 和 opcode 冲突  | 未开始 |
| 默认 NICE Decode 是否足够                      | 尚未确定是否需要修改 `exu_nice_decode.v`                            | 先按默认格式做译码仿真；若资源不足再评估自定义 Decode       | 未开始 |
| 新 NPU 外部 DMA 地址宽度                        | 当前 U65 参考 RTL 使用 40-bit AXI 地址，新 NPU 地址宽度未冻结              | 检查新 NPU DMA/SoC 总线规格                 | 未开始 |
| 新 NPU 是否保留 8 个 Base Pointer / 8 个 Region | 尚未确认新 SoC 的内存区域和 DMA 资源数量                                 | 根据 SoC 地址空间和 DMA Master 设计确定         | 未开始 |
| 新 NPU 内部 IB/AB/OB 地址字段                   | U65 的 Bank/Row 布局不能直接套用到新 NPU                             | 根据新 SRAM Bank、深度、端口和保留区重新定义          | 未开始 |
| 新 NPU 支持哪些 Precision/Accumulator 格式      | 参考 U65 支持 W8_I8/W8_I16/W8_I32 和 I32/I40/F16；新 MAC RTL 未提供 | 根据乘法器、累加器位宽和溢出策略确认                   | 未开始 |
| Pool/Elementwise 的完整模式集合                 | 参考 U65 命令编码可作为候选，新硬件算子支持范围未确认                             | 与算子库和 MAC/AO RTL 对齐                  | 未开始 |
| Weight/Scale 数据流格式                       | 参考 U65 使用 Weight Decoder 和 BAS 参数流；新格式未定义                 | 与模型编译器、Weight Decoder 和 AO 参数接口共同定义  | 未开始 |
| Compute/DMA 队列深度及独立反压                    | 尚未冻结队列资源和 NICE 请求保持实现                                     | 根据并发度定义队列深度，并仿真队列满/释放过程              | 未开始 |
| Outstanding Operation 数量与内部跟踪策略 | 建议双 Stripe/Operation Context；不向软件暴露 Task ID | 验证双 Stripe 在途、Block Dependency 和完成计数更新 | 未开始 |
| 全局完成事件保持 | 多个同类操作可能在 CPU 处理前完成，Sticky 位会合并事件 | 压力测试并发完成、IRQ 合并和软件延迟处理 | 未开始 |
| 完成计数/事件 FIFO 是否需要扩展 | 当前 Sticky 位不能识别多个同类完成事件的数量或身份 | 根据驱动是否需要逐个确认提交结果决定是否增加计数器/FIFO | 待定 |
| 全局错误/IRQ 清除语义 | First-Fault Capture、IRQ W1C 与硬件新事件置位的竞态 | RTL 仿真和波形检查 | 未开始 |
| Compute/DMA 全局 DONE 的最终完成点                          | 需要结合新 DMA 的写响应和输出 Buffer 发布逻辑                             | RTL 追踪 + 波形验证                        | 未开始 |
| Reset reset-domain 与 AXI outstanding 排空语义 | 当前为接口提案，尚无新 NPU reset-domain/AXI RTL 证据 | 仿真 Reset 与读写响应并发、队列清空、超时和重新初始化 | 未开始 |
| DMA0 SIZE/SKIP 地址生成公式及计数基准 | 新 DMA 地址生成 RTL 尚未提供 | 冻结 2D/3D 的行/平面计数、stride/skip 公式和边界检查 | 未开始 |
| 错误恢复和 DMA abort 语义                       | 当前只有全局错误上报建议，没有新 RTL 故障恢复状态机                                    | 定义错误后排空、停止、重试和复位行为                   | 未开始 |
| CPU Cache Coherency                      | SoC Cache/DMA 一致性方案未提供                                    | 明确 coherent/non-coherent DMA 和驱动维护策略 | 未开始 |
| M-mode/U-mode 访问策略                       | 当前未定义软件安全模型                                               | 结合 PMP、OS 和 DMA 地址保护设计确认             | 未开始 |
| 中断 PLIC 连接和优先级                           | SoC 中断拓扑未提供                                               | 定义 IRQ 号、触发类型、优先级和清除流程               | 未开始 |

## 14. 参考资料与源码定位

| 类型      | 文档 / 文件 / 模块 / 符号                                                | 具体位置                                   | 支持的内容                                                                     |
| ------- | ---------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| Spec    | `Nuclei_NICE_Extension`                                          | 第 5 章，pp. 7–9                          | NICE 指令格式、默认译码、funct7 类型位和用户自定义 Decode                                    |
| Spec    | `Nuclei_NICE_Extension`                                          | 第 6 章，pp. 10–12                        | NICE Request、One-Cycle Response、Multi-Cycle Response 和 Memory Channel     |
| Spec    | `Nuclei_NICE_Extension`                                          | 第 7 章，pp. 13–15                        | NICE 单周期/多周期响应及 Blocking/Non-Blocking 行为                                  |
| Spec    | `Nuclei_NICE_Extension`                                          | 第 8–9 章，pp. 16–21                      | NICE Memory Access 和 Response Error 语义                                    |
| Spec    | `Nuclei_nacc_doc_v1.0.8`                                         | 第 7 章、第 8 章                            | NACC 中断类别和寄存器组织；仅作辅助参考，不直接作为 NX ISA 定义                                    |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser_pkg.sv`      | 91–193 行                               | U65 `NPU_OP_*`、`NPU_SET_*` 命令编码                                           |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv`             | 45–301 行                               | U65 Base、Base Pointer、TSU、IFM/OFM/Weight/Scale/DMA Register Offset        |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv`             | 2430–2599 行                            | Operation、Precision、Activation、Resampling、Accumulator、Weight Order 等枚举和位宽 |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_reg_pkg.sv`             | 2641–2755 行                            | `stripe_config_t` 与 `stripe_config_core1_t` 完整配置字段                        |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 180–200 行                              | U65 命令 ID 到寄存器字段的映射                                                       |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 230–290 行                              | Padding、Shape、Kernel、Accumulator、Activation、Region 等字段写入                  |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu_reg_bank_stripe.sv` | 520–560 行                              | IFM/OFM Precision、Kernel Stride、Dilation、Weight Order、IFM2 Broadcast 字段编码 |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv`          | 424–503 行                              | U65 Operation 命令和 DMA0 命令识别                                               |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv`          | 791–811 行                              | Pool MAX/AVG/Reduce 和 Elementwise 子操作编码                                   |
| RTL     | `logical/ethosu65_cc/verilog/ethosu65_cc_reg.sv`                 | 5101–5117 行                            | BASEP0..BASEP7 和 REGIONCFG 输出组织                                           |
| RTL     | `logical/ethosu65_dma/verilog/ethosu65_dma_fm_block_ctrl.sv`     | 277–319 行                              | IFM/IFM2/OFM Region Base Pointer 和 Stride 使用                              |
| RTL     | `logical/ethosu65_dma/verilog/ethosu65_dma_stream_reader.sv`     | 333–340 行                              | Weight/Scale Stream Reader 使用 Base Pointer 和 RegionCFG                    |
| Wiki    | `01-System-Architecture-and-Conv2D-Dataflow`                     | 控制系统和 Conv2D 数据流章节                     | CC/TSU、Stripe/Block、DMA、MAC、AO 的关系                                        |
| Wiki    | `02-MAC-Microarchitecture`                                       | MAC CTRL、AI、Adder/Accumulator 章节       | MAC 配置字段、遍历和累加接口                                                          |
| Wiki    | `03-DMA-Microarchitecture`                                       | DMA Channel、Region Address 和 M2M 章节    | IFM/WGT/BAS/OFM/M2M 数据流和地址类型                                              |
| Wiki    | `04-Memory-Microarchitecture`                                    | Shared Buffer、IB/AB/OB 和 Memory Map 章节 | 内部 SRAM 地址和生命周期约束                                                         |
| Wiki    | `05-Tiling-and-Data-Reuse`                                       | Stripe、Block、uBlock 和 Tiling 章节        | OFM Block、IFM Patch 和 Block 参数语义                                          |
| Wiki    | `06-Cross-Operation-Dataflow`                                    | Producer/Consumer 和 Completion 章节      | 任务完成、DMA 写回和跨算子依赖边界                                                       |
| Wiki    | `10-Quantization-and-Activation`                                 | AO Scale、Bias、Shift、Activation 章节      | 输出量化和激活配置的实际用途                                                            |
| Wiki 规范 | `NPU_RTL_Technical_Wiki_Standard_and_Template_v1.3`              | 第 12 章及附录                              | 统一章节顺序、证据标签、图示和自审要求                                                       |

---

## 附录 A：全局 Error Code

全局错误码定义见第 5.7.4 节。错误码由 `NPU_ERROR_CODE` 保存，属于 NPU 级 First-Fault 信息，不对应某个 Operation、Stripe 或 DMA Descriptor。

## 附录 B：交付前自检

- [x] 使用统一 Wiki 模板的章节骨架，包含文档信息和变更历史。
- [x] 区分 NICE Spec 事实、Arm U65 RTL 事实、新 NPU 设计决策和待验证事项。
- [x] 指令命名统一使用 `nx.npu.` 前缀。
- [x] 配置与执行分离，`nx.npu.config` 返回配置有效/无效。
- [x] 计算任务统一使用 `nx.npu.start`；显式 DMA 使用独立 `nx.npu.dma.start`。
- [x] 计算和显式 DMA 使用独立提交指令；DMA 参数全部来自配置寄存器，两类任务分别反压。
- [x] 新增 `nx.npu.reset`，使用原 Reserved 指令编码 `0x4`，未修改已有指令编码。
- [x] 补充 DMA0 控制寄存器、维度模式、Region 字段、长度/Size/Skip 及提交校验要求。
- [x] 参考 U65 采用内部 Outstanding Operation/Stripe/Block 跟踪和全局状态/错误/IRQ；不向软件分配 Task ID。
- [x] `nx.npu.read` 读取全局状态和错误信息；IRQ Sticky 汇总采用 W1C；全局错误清除与故障恢复策略绑定。
- [x] IRQ Sticky 汇总采用 W1C；内部 Outstanding 资源在硬件完成后自动释放，不需要软件回收 内部 Stripe/Operation Context。
- [x] 区分系统物理地址、Region-relative offset 和 NPU 内部 SRAM 地址。
- [x] 图采用纵向布局，避免过宽；每个图均提供节点、边/方向和图示边界说明。
- [x] 给出 Conv2D 配置示例，并明确标注省略字段和示例假设。
- [x] 对尚未由新 NPU RTL 证明的内容列入待验证事项。
- [ ] 目标 Nuclei Core 的 opcode/funct7 冲突检查和实际 NICE Decoder 仿真。
- [ ] 新 NPU RTL 完成后逐项核对寄存器位宽、复位值、访问权限和执行行为。
- [ ] 完成任务完成点、错误排空、IRQ 和 W1C 行为的 RTL 仿真及波形验证。

**最终说明：**本文件是 NX NPU 自定义指令集与寄存器架构的 v0.7 设计提案。Arm U65 字段和编码只作为优先参考；新 NPU RTL 的实际能力、地址宽度、内部 SRAM 布局和算子支持范围冻结后，必须更新本规范并形成寄存器级 RTL 对照表。
