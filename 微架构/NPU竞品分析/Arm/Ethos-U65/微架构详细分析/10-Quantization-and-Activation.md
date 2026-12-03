# Ethos-U65 RTL 深入分析（十）：Quantization & Activation Data Path

> **分析对象**：Ethos-U65 AO（Arithmetic/Output）模块中的量化、舍入、饱和和 Activation 数据通路。  
> **源码基线**：`logical(3).tar`；`logical/config/ethosu65.yaml` 标注版本 `ETHOSU65-ML006-r0p0-00eac0`，配置 `NUM_MACS: 512`。  
> **分析范围**：`logical/ethosu65_ao/verilog/`，重点覆盖 `ethosu65_ao_ofmparam`、`ethosu65_ao_scale_ctrl`、`ethosu65_ao_scale_pipe`、`ethosu65_ao_act_lut`、`ethosu65_ao_sigmoid`、`ethosu65_ao_ctrl` 和顶层 `ethosu65_ao`。  
> **分析方法**：依据当前归档中的静态 RTL 重建数据通路；没有执行 RTL 仿真或 bit-exact 软件对拍。  
> **证据标记**：`[RTL]` 表示当前 RTL 可直接核实；`[推断]` 表示根据 RTL 结构得出的设计解释；`[示例]` 表示教学用数值或场景；`[待验证]` 表示当前 RTL 片段不足以确认、需要其他规范或仿真支持。  
> **边界**：本文讨论 U65 AO 的实现，不把它泛化为所有 TFLite 模型或所有 NPU 的唯一量化规则。

## Change History

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-03 | 首次建立 AO 量化与激活数据通路分析 |
| v2.0 | 2026-12-03 | 按 Wiki 规则重新组织；以 `logical(3).tar` 重新核对 AO RTL；修正 Scale、Sigmoid/Tanh、Activation LUT 的实际先后关系；补充节点/边方向解释、证据边界和自审 |

## 1. 本篇要回答的问题

本篇从 RTL 数据路径出发，回答：

1. MAC/Accumulator 输出如何进入 AO？
2. Bias、Scale、Shift 如何装载，如何与 OFM Channel 对齐？
3. Scale Controller 如何根据 Operation 生成多节拍控制？
4. Scale Pipeline 如何执行乘法、累加、Rounding、Shift 和 Saturation？
5. Input Zero Point 与 Output Zero Point 分别在哪里处理？
6. Sigmoid/Tanh 的内部 LUT 如何寻址和插值？
7. Programmable Activation LUT 为什么访问 Shared Buffer，地址和返回数据如何关联？
8. ReLU 等简单激活与非线性 LUT 激活的硬件路径有什么区别？
9. AO 的结果如何进入 OB/OFM 输出路径？

**先给出整体结论：**

- `[RTL]` U65 的 AO 不是一个单独的“乘 Scale 再右移”模块，而是由 OFM 参数装载、Scale Controller、Scale Pipeline、AO Control、Sigmoid/Tanh 和 Programmable Activation LUT 等模块共同组成。
- `[RTL]` Scale Pipeline 内部执行定点算术、模式相关舍入和内部饱和；之后 AO Control 再选择普通输出、Sigmoid/Tanh 或 Programmable LUT 路径。
- `[RTL]` Sigmoid/Tanh 使用 AO 内部 256×15-bit LUT；Programmable Activation LUT 则通过 Shared Buffer 的请求/响应接口访问。
- `[RTL]` `ethosu65_ao_act_lut` 不只是“查表模块”：它还负责共同的输出数据预处理，包括输入范围预限制、Output Zero Point 修正和 Activation Min/Max 限幅。非 LUT 激活也会经过该模块的直通输出路径。
- `[RTL]` 顶层实际顺序是：SBR 数据进入 Scale；Scale 输出进入 AO Control；Sigmoid/Tanh 数据先经过内部 Sigmoid 模块，再进入 Act LUT 的共同输出处理；普通输出和 Programmable LUT 数据也由 AO Control 送入 Act LUT。

## 2. 先看 AO 顶层：模块之间实际怎样连接

### 2.1 顶层数据路径

```mermaid
flowchart LR
    SBR["AO SBR: read IB / AB data"] -->|"data, valid, control"| SCALE["AO Scale"]
    PARAM["OFM Parameter Loader"] -->|"Bias / Scale / Shift banks"| SCALE
    SCALE -->|"scaled data, valid, control"| CTRL["AO Control"]
    CTRL -->|"Sigmoid/Tanh selected data"| SIG["Internal Sigmoid / Tanh"]
    SIG -->|"16-bit result, valid, control"| ACT["AO Activation LUT / common output processing"]
    CTRL -->|"ordinary data or Programmable LUT input"| ACT
    ACT -->|"final data, control, valid"| SBW["AO SB Writer"]
    SBW -->|"OB write request / address / data"| OB["Output Buffer (OB)"]
```

### 2.2 节点说明

| 节点 | 是什么 | 在这条路径中的作用 |
|---|---|---|
| AO SBR | AO 内部的 Shared Buffer Reader | 根据 Block 配置从 IB 或 AB 读取输入数据；将数据、valid 和控制信息送入 Scale |
| OFM Parameter Loader | `ethosu65_ao_ofmparam` | 接收 OFM 参数流，保存并输出 Bias、Scale、Shift |
| AO Scale | `ethosu65_ao_scale`，内部包含 Scale Controller 和多个 Scale Pipeline lane | 根据 Operation/Precision 选择输入和参数，执行定点缩放 |
| AO Control | `ethosu65_ao_ctrl` | 管理 Block 命令、数据节拍、Activation 路由和 throttle |
| Internal Sigmoid/Tanh | `ethosu65_ao_sigmoid` | 对 Sigmoid/Tanh 执行内部 LUT 查表和插值 |
| AO Activation LUT | `ethosu65_ao_act_lut` | 执行共同的输出预处理；需要 Programmable LUT 时生成 Shared Buffer 请求并处理响应 |
| AO SB Writer | `ethosu65_ao_sbw` | 将最终输出数据组织成 OB 写请求 |
| Output Buffer (OB) | AO 的输出缓冲区 | 暂存 AO 输出，供后续 OFM DMA 读取 |

### 2.3 每条边的方向和含义

| 有向边 | 传递内容 | 方向说明 |
|---|---|---|
| AO SBR → AO Scale | `data`, `valid`, `rd_ctrl_t` | SBR 提供从 IB/AB 读出的数据；Scale 在 valid 对应的节拍消费数据 |
| OFM Parameter Loader → AO Scale | 8-entry Bias/Scale/Shift 参数组及 `ofm_sel` 选择 | Loader 提供参数 bank；Scale Controller 按当前 OFM Channel/lane 选择参数 |
| AO Scale → AO Control | 缩放结果、valid、控制信息 | Scale 把定点算术结果交给 Control；Control 决定后续走哪条 Activation 路径 |
| AO Control → Internal Sigmoid/Tanh | 18-bit 输入数据、valid、控制、函数选择和 16-bit 模式 | 仅当对应 Sigmoid/Tanh Activation 被启用时，Control 将数据送入内部非线性函数模块 |
| Internal Sigmoid/Tanh → AO Activation LUT | Sigmoid/Tanh 的 16-bit 结果、valid 和控制 | Sigmoid/Tanh 输出继续进入 Act LUT 的共同输出处理；这条边不是 Programmable LUT 查询 |
| AO Control → AO Activation LUT | 普通输出数据，或 Programmable LUT 输入数据 | 普通路径用于直接进行输出预处理；Programmable LUT 路径还会触发 Shared Buffer 查表 |
| AO Activation LUT → AO SB Writer | 最终输出数据、valid、控制和单元素/多元素标记 | Act LUT 返回已经完成共同输出处理或查表恢复的数据 |
| AO SB Writer → OB | OB 写请求、地址、数据 | SB Writer 把 AO 最终输出写入 OB；后续 OFM DMA 再消费 OB |

### 2.4 一个重要的顺序修正

原始结构图容易让人误以为 Output Zero Point 和 Activation 限幅都发生在 Sigmoid/Tanh 之前。顶层连接并不是这样：

- `[RTL]` Scale 输出首先进入 AO Control。
- `[RTL]` 若是 Sigmoid/Tanh，AO Control 将数据送入 `ethosu65_ao_sigmoid`；Sigmoid/Tanh 输出再进入 `ethosu65_ao_act_lut`。
- `[RTL]` 若是普通输出或 Programmable LUT，AO Control 直接将相应数据送入 `ethosu65_ao_act_lut`。
- `[RTL]` `ethosu65_ao_act_lut` 的共同输入预处理（范围预限制、Output Zero Point、Activation Min/Max）位于它自己的输入路径上；对于 Sigmoid/Tanh，它发生在 Sigmoid/Tanh 模块之后。

因此，不能把所有 Zero Point 和 Saturation 都画成 Scale Pipeline 之前或 Sigmoid/Tanh 之前的一道统一处理。

### 2.5 源码定位

- `[RTL]` 顶层模块连接：`logical/ethosu65_ao/verilog/ethosu65_ao.sv:190–214,217–272,275–348,351–403,406–426`。
- `[RTL]` AO Control 选择输出路径：`ethosu65_ao_ctrl.sv:1035–1044`。
- `[RTL]` AO Control 对 Sigmoid/Tanh/LUT 的使能判断：`ethosu65_ao_ctrl.sv:554–565`。
- `[RTL]` Act LUT 的公共输出处理：`ethosu65_ao_act_lut.sv:113–160,304–315`。

## 3. RTL 模块分工

| 模块 | 主要职责 | 需要关注的信号/状态 |
|---|---|---|
| `ethosu65_ao_ofmparam` | 接收 OFM 参数流并组织 Bias/Scale/Shift bank | `ofmp_data_i`, `ofmp_ready_o`, `s_regbank`, `s_phase`, `ofm_sel_i` |
| `ethosu65_ao_scale_ctrl` | 按 Operation、Precision、Channel/lane 选择输入和参数；生成多节拍微操作使能 | `s_op_cnt`, `i_op_cycles`, `op00/01/10/11_en`, `ofm_sel` |
| `ethosu65_ao_scale_pipe` | 执行 Operand Offset、乘法、累加、Rounding、Shift、Saturation | `s_prod0`, `s_prod1`, `s_acc`, `i_acc_round`, `i_acc_sat` |
| `ethosu65_ao_ctrl` | 调度 AO Block 子命令，选择普通/Sigmoid/Tanh/Programmable LUT 路径，并管理 throttle | `i_sbr_sigmoid`, `i_sbr_tanh`, `i_sbr_lut`, `i_sbr_throttle`, `s_buf_*` |
| `ethosu65_ao_sigmoid` | 内部 Sigmoid/Tanh 查表和插值 | `i_lut`, `i_abs`, `i_hi`, `i_lo`, `i_interp`, `i_clamp` |
| `ethosu65_ao_act_lut` | 公共输出预处理、Programmable LUT 地址生成、请求/响应关联、结果恢复 | `i_data_zp_corr`, `i_data_sat`, `i_byte_addr_offset`, FIFO |
| `ethosu65_ao_sbw` | 把最终输出写入 OB | `ob_req_o`, `ob_addr_o`, `ob_data_o`, `ob0/ob1_valid` |
| `ethosu65_ao` | 连接上述模块及 Shared Buffer/OB 接口 | 顶层 valid/data/control 和请求/响应信号 |

## 4. OFM Parameter Loader：Bias、Scale、Shift 如何装载

### 4.1 参数流接口

`ethosu65_ao_ofmparam` 接收 `ofmp_data_i`，并通过 `ofmp_valid_i/ofmp_ready_o` 握手接收参数数据。`OFMP_DATA_W` 在当前 package 中定义为 64 bit，因此一个输入 beat 携带 8 个 byte。

`[RTL]` 输出参数接口是 8-entry 组织：

| 输出 | 宽度 | 含义 |
|---|---:|---|
| `ofm_bias_o[7:0]` | 8 × 40 bit | 8 个参数 lane 对应的 Bias |
| `ofm_scale_o[7:0]` | 8 × 32 bit | 8 个参数 lane 对应的 Scale |
| `ofm_shift_o[7:0]` | 8 × 6 bit | 8 个参数 lane 对应的 Shift |

每个逻辑参数项的位宽为：

\[
40 + 32 + 6 = 78\text{ bits}
\]

注意：输入端口不是一个 78-bit 宽的单项参数接口。RTL 将 `ofmp_data_i` 按多个接收节拍分配到寄存器 bank 的不同字段。

### 4.2 内部寄存器 bank

RTL 声明：

```systemverilog
logic [15:0][79:2] s_regbank;
```

这表示 16 行寄存器，每行有效位宽为 78 bit（bit 79:2）。它不是 16 个完整 OFM Channel 的所有参数长期存储，而是 Loader 内部的分组/缓冲结构。

`i_bankrow` 根据 `s_phase` 对当前接收的 8 个数据 byte 进行重新排列，再通过 `i_row_en` 和 `i_col_en` 写入指定行和字段。

### 4.3 数据如何进入寄存器行

```mermaid
flowchart TD
    DATA["ofmp_data_i: 8 input bytes"] -->|"current beat"| PHASE["s_phase decode"]
    PHASE -->|"byte rotation / field placement"| BANKROW["i_bankrow: 78-bit row image"]
    PHASE -->|"row select"| ROWEN["i_row_en"]
    PHASE -->|"field select"| COLEN["i_col_en"]
    BANKROW -->|"selected fields written"| REGBANK["s_regbank: 16 rows × 78 bits"]
    ROWEN -->|"which row receives write"| REGBANK
    COLEN -->|"which field slices receive write"| REGBANK
    REGBANK -->|"selected row group"| MUX["output_mux"]
    MUX -->|"8 lanes of Bias / Scale / Shift"| SCALE["AO Scale Controller"]
```

#### 节点说明

- **`ofmp_data_i`**：当前 OFM 参数输入 beat，携带 8 个 byte。
- **`s_phase decode`**：根据当前接收 phase 决定 byte 应如何旋转、拼接和落位。
- **`i_bankrow`**：把当前 beat 重排成一行寄存器的候选字段内容；不是完整参数项输入端口。
- **`i_row_en`**：选择本次写入的寄存器行。
- **`i_col_en`**：选择该行中哪些字段 slice 被更新。
- **`s_regbank`**：保存重排后 Bias/Scale/Shift 的 16 行寄存器 bank。
- **`output_mux`**：根据 `ofm_sel_i` 从前 8 行或后 8 行选出 8 组参数。
- **AO Scale Controller**：接收 Loader 输出参数并按 lane/Channel 选择。

#### 每条边的方向说明

1. `ofmp_data_i → s_phase decode`：当前输入 beat 与 Loader 当前 phase 一起决定数据布局。
2. `s_phase decode → i_bankrow`：phase 逻辑把 8 个输入 byte 放入对应字段位置。
3. `s_phase decode → i_row_en`：phase 决定哪些寄存器行在本 beat 更新。
4. `s_phase decode → i_col_en`：phase 决定每个被选中行的哪些字段 slice 更新。
5. `i_bankrow → s_regbank`：候选数据字段写入被选中的寄存器 slice。
6. `i_row_en → s_regbank`：行使能限定本次写入目标行。
7. `i_col_en → s_regbank`：列/字段使能限定本次写入目标字段。
8. `s_regbank → output_mux`：输出 mux 读取寄存器 bank 中已装载的参数字段。
9. `output_mux → AO Scale Controller`：输出 8 组 Bias/Scale/Shift，供 Scale Controller 选择。

#### 关键字段拆分

`output_mux` 中的字段连接：

- Bias：由寄存器 `[47:40]`, `[55:48]`, `[63:56]`, `[71:64]`, `[79:72]` 组成 40 bit。
- Scale：由寄存器 `[15:8]`, `[23:16]`, `[31:24]`, `[39:32]` 组成 32 bit。
- Shift：来自 `[7:2]`，共 6 bit。
- `ofm_sel_i=0` 选择 `s_regbank[0..7]`；`ofm_sel_i=1` 选择 `s_regbank[8..15]`。

### 4.4 两组参数 bank 的切换与握手

`[RTL]` Loader 维护 `s_ofm_p0_valid` 和 `s_ofm_p1_valid` 两个 valid 状态。`ofmp_ready_o` 只在命令有效、OFM 参数需要装载且目标参数组可用时拉高；目标组由 `s_row4_cnt[1]` 选择。

Scale/Control 一侧通过 `ofm_p0_ready_i` 或 `ofm_p1_ready_i` 表示对应参数组已被消费。Control 的 ready 生成条件包含 `in_valid_i && in_ctrl_i.last8`，即与该组数据的处理节拍边界相关联。

这意味着：

- 参数接收不是无限制覆盖寄存器 bank；
- Loader 以两组参数 bank 的 valid/ready 状态避免覆盖尚未被 Scale 消费的参数；
- `ofm_sel_i` 决定当前 Scale 读取哪一组 8-entry 参数。

`[推断]` 这种组织使参数装载和计算消费可以分组衔接；但不能仅凭双 bank 结构推导具体每周期可装载多少 Channel，实际节奏还受 `ofmp_enable`、Block depth、`last8` 和配置参数影响。

### 4.5 源码定位

- `[RTL]` 参数输入端口和 8-entry 输出：`ethosu65_ao_ofmparam.sv:30–42`。
- `[RTL]` 16×78-bit 寄存器 bank：`ethosu65_ao_ofmparam.sv:63–76`。
- `[RTL]` phase byte 重排：`ethosu65_ao_ofmparam.sv:110–130`。
- `[RTL]` Bias/Scale/Shift 字段拆分：`ethosu65_ao_ofmparam.sv:133–144`。
- `[RTL]` OFM 参数使能和接收握手：`ethosu65_ao_ofmparam.sv:146–173,286–295`。
- `[RTL]` 行/字段写入：`ethosu65_ao_ofmparam.sv:226–282`。
- `[RTL]` 两组参数 valid 状态：`ethosu65_ao_ofmparam.sv:205–222`。

## 5. Bias：40-bit 参数如何进入 Scale Pipeline

Bias 是与 OFM Channel 对应的参数。对于卷积类运算，MAC 产生的累加结果需要结合对应输出 Channel 的 Bias 和 Scale/Shift 完成后处理。

但这里要区分两件事：

- **参数组织**：Loader 将 Bias 保存为 40 bit。
- **算术执行**：Scale Controller 并不是简单把完整 40-bit Bias 直接送进一个独立 Bias 加法器；它按 `s_op_cnt` 将 Bias 片段选择到 Scale Pipeline 的 operand/offset 输入。

### 5.1 Bias 分片选择

`ethosu65_ao_scale_ctrl.sv` 中：

```systemverilog
assign i_bias_offs[i] =
    s_op_cnt[1:0] == 2'd0 ? {1'b0, i_ofm_bias[i][15:0]} :
    s_op_cnt[1:0] == 2'd1 ? {i_ofm_bias[i][31] & i_op_end, i_ofm_bias[i][31:16]} :
                            {{9{i_ofm_bias[i][39]}}, i_ofm_bias[i][39:32]};
```

按节拍选择：

| `s_op_cnt[1:0]` | 送入的 Bias 片段 | 说明 |
|---:|---|---|
| 0 | `bias[15:0]`，前面补 0 | 低 16 bit |
| 1 | `bias[31:16]`，最高位与 `i_op_end` 组合 | 中间 16 bit；符号/进位处理与操作结束条件相关 |
| 2 或 3 | `bias[39:32]`，符号扩展到 17 bit | 高 8 bit |

这说明 Bias 以多个片段参与 Scale Pipe 的多节拍算术。具体每个片段在完整数学表达式中的权重位置，还要结合 Scale Pipe 的乘积移位和累加器输入选择理解。

### 5.2 Bias 不是 IFM Zero Point

- Bias 是 OFM Channel 参数，由 OFM Parameter Loader 提供。
- IFM Zero Point 用于把量化输入从整数编码域移到以零为中心的运算域。
- Output Zero Point 用于将结果映射回输出量化编码域，当前 RTL 在 Act LUT 公共输出处理阶段加入。

三者用途不同，不应在同一处统一加减。

## 6. Scale Controller：Operation 如何转成微操作序列

`ethosu65_ao_scale_ctrl` 的职责不是只把 Scale/Shift 参数接到乘法器，而是根据 Operation、输入/输出精度、Scale Mode、Accumulator Format 等字段，生成 Scale Pipe 每个节拍的输入选择和使能。

### 6.1 主要控制信号

| 信号 | 作用 |
|---|---|
| `op_en` | 启动/更新 Scale Pipe 当前 Operation 的控制状态 |
| `op00_en` / `op01_en` | 更新乘积通路 0 的两个乘法操作数 |
| `op10_en` / `op11_en` | 更新乘积通路 1 的两个乘法操作数 |
| `op_shift_en` | 更新本次 Operation 使用的 Shift |
| `op_end` | 标记 Scale Controller 定义的 Operation 最后节拍 |
| `s_op_cnt` | 当前 Operation 的节拍计数 |
| `ofm_sel` | 选择当前 OFM 参数 bank |

### 6.2 Operation 分类

下表描述 Scale Controller/Scale Pipe 中可观察到的控制分类，不代表每一种操作都使用相同的完整数学公式。

| Operation | RTL 中的处理特征 |
|---|---|
| `OP_ADD` / `OP_SUB` | Elementwise 双输入加减；部分配置进入 Rescale 子流程 |
| `OP_MUL` | Elementwise 乘法；非 32-bit 情况可能分多个节拍处理 |
| `OP_MIN` / `OP_MAX` | 比较路径；Scale Controller 对应 Scale=1、Shift=0 的选择 |
| `OP_PRELU` | 根据输入符号决定是否采用 Scale |
| `OP_ABS` | 先根据输入符号形成绝对值，再进入相关缩放路径 |
| `OP_POOL_AVG` | 使用 Scale 路径处理平均池化结果 |
| `OP_POOL_MAX` | `ethosu65_ao_ctrl` 将 Scale Active 关闭；Scale 结果走旁路/直通控制 |
| `OP_CLZ` | 具有独立 CLZ 处理，不应当按普通乘法缩放理解 |
| `OP_SHL` / `OP_SHR` | 由移位相关控制选择输入和 Shift |

注意：`OP_POOL_MAX` 的旁路描述来自 AO Control 的 `nxt_scale_active = operation != OP_POOL_MAX`。不要把它解释成“整个 AO 所有模块都不工作”；输出控制、Activation/写回路径仍然存在。

### 6.3 Scale Controller 的节拍计数

`i_op_cycles` 主要分支如下：

| 条件 | Controller 节拍计数 |
|---|---:|
| 32-bit Elementwise | 1 |
| `MUL` | 2 |
| `PRELU` | 1 |
| `ABS` | 1 |
| `MIN/MAX` | 1 |
| Rescale `ADD/SUB` | 5 |
| 其他 Elementwise | 3 |
| 非 Elementwise，Accumulator Format 为 `F16` 或 `I40` | 2 |
| 其他非 Elementwise | 1 |

`i_op_end = |s_op_cnt && s_op_cnt == i_op_cycles`。这里的计数是 Scale Controller 定义的操作节拍，不等于整个 AO Block 的总周期，也不等于整个 NPU 的计算周期。实际执行还受数据输入、SBR 节拍、AO throttle、LUT 响应和输出反压影响。

### 6.4 OFM Channel/lane 参数选择

Scale Controller 根据 `NUM_SCALE` 选择参数方式：

- `NUM_SCALE == 1`：一个 Scale lane 通过 `s_ofm_idx` 逐项选择 8-entry OFM 参数数组。
- `NUM_SCALE < 8`：多个 lane 使用 `s_ofm_idx` 与 lane 编号组合出参数索引。
- `NUM_SCALE == 8`：各 lane 直接对应 8-entry 参数数组。

因此，Loader 输出 8 组参数，不代表每种 CFG 都一定有 8 个 Scale Unit。实际并行数由 `NUM_SCALE_UNIT(CFG)` 决定。

### 6.5 参数 bank 切换

`ctrl_i.switch8` 使 Scale Controller 更新下一组 OFM 参数 bank 的选择状态；在 Operation 结束时，当前 `ofm_sel` 才按状态切换。这样参数选择与当前数据组的 Operation 边界保持关联。

`[推断]` `switch8` 与双参数 bank 机制配合，用于在 OFM Channel 分组迭代时切换参数组；具体参数装载和消费的逐拍关系应结合 Loader valid/ready 波形确认。

### 6.6 源码定位

- `[RTL]` OFM 参数索引选择：`ethosu65_ao_scale_ctrl.sv:255–304`。
- `[RTL]` Bias 分片：`ethosu65_ao_scale_ctrl.sv:307–311`。
- `[RTL]` Scale/Shift/Offset 选择：`ethosu65_ao_scale_ctrl.sv:313–369`。
- `[RTL]` Operation 节拍数：`ethosu65_ao_scale_ctrl.sv:371–383`。
- `[RTL]` `switch8` 和 `ofm_sel` 状态：`ethosu65_ao_scale_ctrl.sv:386–415`。
- `[RTL]` Operand 选择与符号扩展：`ethosu65_ao_scale_ctrl.sv:429–469`。
- `[RTL]` 微操作使能：`ethosu65_ao_scale_ctrl.sv:499–553`。
- `[RTL]` AO Control 对 Pool Max 的 Scale Active 控制：`ethosu65_ao_ctrl.sv:303–310`。

## 7. Input Zero Point：Elementwise Operand Offset

Elementwise 运算可能有两个输入 Operand。Scale Controller 根据 `ifm2_bc_scalar`、`ifm2_bc_opswap` 和 Operation 类型，决定第二个 Operand 是否来自广播 scalar，以及两个 Operand 的先后顺序。

对于输入 Zero Point，RTL 形成负值：

```systemverilog
operand_offset = (~zero_point) + 1;
```

在二进制补码中，`~Z + 1` 等于 `-Z`。因此，后续加法：

\[
x_{\text{quant}} + (-Z)
\]

等价于：

\[
x_{\text{quant}} - Z
\]

其目的是把量化整数编码转换为以零为中心的 Operand 值。

### 7.1 Input Zero Point 在哪里进入？

`ethosu65_ao_scale_ctrl.sv` 生成 `i_ew_opa_offs` 和 `i_ew_opb_offs`，再根据 Rescale/Operand Swap 选择 `i_ew_offs0/i_ew_offs1`。Scale Pipe 中：

```systemverilog
i_sum0_tmp = op0_i + offs0_i + i_carry0;
i_sum1     = op1_i + offs1_i + s_carry1;
```

也就是说，输入 Operand Offset 是在 Scale Pipeline 的乘法前加到 Operand 路径上的，而不是在最后输出阶段加。

### 7.2 三种偏移不要混淆

| 参数 | 作用 | 当前 RTL 所在路径 |
|---|---|---|
| IFM Zero Point | 对输入 Operand 去偏移，形成 centered input | Scale Controller → Scale Pipe 的 Operand Offset |
| OFM Bias | OFM Channel 的偏置参数 | OFM Parameter Loader → Scale Controller → Scale Pipe |
| OFM Zero Point | 把结果映射到输出量化编码域 | `ethosu65_ao_act_lut` 的公共输出预处理 |

## 8. Scale Pipeline：定点算术数据通路

### 8.1 数据通路总览

```mermaid
flowchart LR
    OP0["Operand 0"] -->|"operand value"| ADD0["Offset adder 0"]
    OFF0["Offset 0 / carry"] -->|"offset and carry"| ADD0
    OP1["Operand 1"] -->|"operand value"| ADD1["Offset adder 1"]
    OFF1["Offset 1 / carry"] -->|"offset and carry"| ADD1
    ADD0 -->|"sum / signed operand"| MUL0["Multiplier 0"]
    ADD1 -->|"sum / signed operand"| MUL1["Multiplier 1"]
    SCALE0["Scale operand 0"] -->|"multiplier input"| MUL0
    SCALE1["Scale operand 1"] -->|"multiplier input"| MUL1
    MUL0 -->|"33-bit product register"| PROD0["Product register 0"]
    MUL1 -->|"34-bit product register"| PROD1["Product register 1"]
    PROD0 -->|"shifted / extended product"| ACCADD["74-bit add / accumulate"]
    PROD1 -->|"shifted / extended product"| ACCADD
    ACCADD -->|"next accumulated value"| ACC["74-bit accumulator"]
    ACC -->|"accumulator and rounding mode"| ROUND["Rounding addend"]
    ROUND -->|"rounded value"| SHIFT["Arithmetic right shift"]
    SHIFT -->|"shifted value"| SAT["Saturation"]
    SAT -->|"WR_ELEM_W result"| OUT["Scale output"]
```

### 8.2 节点说明

| 节点 | 含义 | 作用 |
|---|---|---|
| Operand 0 / Operand 1 | 当前输入操作数 | 来自 SBR 数据或 Elementwise 输入选择 |
| Offset 0 / Offset 1 | 输入 Zero Point、Bias 或其他操作相关 offset | 在乘法前对输入/中间操作数做补偿 |
| Offset adder 0 / 1 | `i_sum0_tmp`、`i_sum1` 加法路径 | 将 Operand、Offset 和 carry 合并 |
| Scale operand 0 / 1 | 当前节拍使用的乘法系数片段 | 由 Scale Controller 根据 Operation 和节拍提供 |
| Multiplier 0 / 1 | 两条独立乘法路径 | 产生两个部分乘积 |
| Product register 0 / 1 | `s_prod0`、`s_prod1` | 分别保存 33-bit、34-bit signed product |
| 74-bit add / accumulate | `i_add_sum` | 根据移位控制组合两个乘积、carry 修正和旧 accumulator |
| 74-bit accumulator | `s_acc` | 保存多节拍运算的中间累加结果 |
| Rounding addend | Natural、To-Zero 或 TFL rounding 修正量 | 在右移之前加入舍入偏置 |
| Arithmetic right shift | `$signed(i_acc_round) >>> s_rnd_shift` | 按 Shift 做算术右移 |
| Saturation | `i_acc_sat` | 将结果限制到目标内部输出范围；特定路径按 32-bit 范围处理 |
| Scale output | `out_data_o` | 把 Scale Pipeline 结果交给 AO Control |

### 8.3 每条边的方向说明

1. `Operand 0 → Offset adder 0`：提供第一条算术输入。
2. `Offset 0 / carry → Offset adder 0`：提供输入补偿值和进位；两者与 Operand 0 相加。
3. `Operand 1 → Offset adder 1`：提供第二条算术输入。
4. `Offset 1 / carry → Offset adder 1`：提供第二条输入补偿值和进位。
5. `Offset adder 0 → Multiplier 0`：把处理后的 Operand 0 作为乘法输入之一。
6. `Offset adder 1 → Multiplier 1`：把处理后的 Operand 1 作为乘法输入之一。
7. `Scale operand 0 → Multiplier 0`：提供当前节拍的第一个 Scale/乘法操作数。
8. `Scale operand 1 → Multiplier 1`：提供当前节拍的第二个 Scale/乘法操作数。
9. `Multiplier 0 → Product register 0`：保存 33-bit signed 乘积。
10. `Multiplier 1 → Product register 1`：保存 34-bit signed 乘积。
11. `Product register 0 → 74-bit add / accumulate`：按 `s_add_op0_lshift` 选择扩展、移位或补码修正后进入加法器。
12. `Product register 1 → 74-bit add / accumulate`：按 `s_add_op1_lshift` 选择扩展和移位后进入加法器。
13. `74-bit add / accumulate → 74-bit accumulator`：更新当前多节拍累加状态。
14. `74-bit accumulator → Rounding addend`：提供待舍入的累加结果；Rounding addend 与 accumulator 相加形成 `i_acc_round`。
15. `Rounding addend → Arithmetic right shift`：经过舍入修正后的值进入算术右移。
16. `Arithmetic right shift → Saturation`：把移位结果交给范围比较。
17. `Saturation → Scale output`：输出 `WR_ELEM_W` 位结果。

### 8.4 两条乘积通路不是“每拍两个完整任意宽乘法”

`[RTL]` `s_prod0` 是 33-bit signed register，`s_prod1` 是 34-bit signed register。乘法操作数寄存器宽度也不同：

- `s_mul0_op0/op1`：17 bit；
- `s_mul1_op0`：18 bit；
- `s_mul1_op1`：17 bit。

非 32-bit Elementwise 的某些操作会把输入分片，并由 `op00/01/10/11` 在不同节拍更新乘法操作数。乘积再通过 `s_add_op0_lshift` 和 `s_add_op1_lshift` 选择不同拼接/移位形式进入 74-bit 加法器。

因此，不能将每个 Scale lane 简化成每周期对两个完整任意宽 Operand 做一次普通乘法。

### 8.5 74-bit accumulator 的作用

RTL 声明：

```systemverilog
logic [73:0] s_acc;
```

`i_add_sum` 将以下内容合并：

- 旧 accumulator（某些 Operation/节拍会清零或旁路旧值）；
- 乘积 0 经扩展/移位后的值；
- 乘积 1 经扩展/移位后的值；
- `s_add_op0_negcarry` 等补码/carry 修正。

74-bit 是内部算术状态宽度，不是最终 OFM 数据位宽。最终输出位宽仍由 `WR_ELEM_W` 和后续路径决定。

### 8.6 Bias、Scale 和 Offset 不构成一个固定公式

Scale Controller 根据 Operation、节拍和输入精度提供 `op0/op1`、`scale0/scale1`、`offs0/offs1` 和 Shift。Scale Pipe 再根据这些信号更新乘积寄存器、累加器和控制状态。

所以更准确的描述是：

> AO Scale 是一个由控制器驱动的多节拍定点算术单元；Bias 分片、Scale 分片、Operand Offset、乘积移位和累加器清零/累加行为共同构成每种 Operation 的数值过程。

不能仅凭模块名字，把所有卷积路径统一写成 `acc + bias → multiply → shift`，也不能据此推导软件侧完整量化公式。

## 9. Rounding：右移前如何加入舍入修正

RTL 先形成 `i_acc_round`，再执行算术右移：

```systemverilog
i_acc_round       = accumulator + rounding_addend;
i_acc_round_shift = $signed(i_acc_round) >>> shift;
```

Scale Pipe 有三类主要舍入控制：

1. `OFM_ROUNDING_TO_ZERO`
2. Natural rounding
3. TensorFlow rounding（`OFM_ROUNDING_TFL`）

### 9.1 Natural Rounding

RTL：

```systemverilog
i_acc_nat_round =
    s_rnd_shift != 6'd0
      ? 63'd1 << (s_rnd_shift - 6'd1)
      : 63'd0;
```

当 Shift 不为 0 时，加入 \(2^{shift-1}\)，即半个目标 LSB 对应的偏置；Shift 为 0 时不加入偏置。

### 9.2 Round to Zero

RTL：

```systemverilog
i_acc_toz_round =
    i_acc_sign
      ? (63'd1 << s_rnd_shift) - 1'd1
      : 63'd0;
```

只有累加值为负数时才加入 \((2^{shift}-1)\)，正数加入 0。随后仍执行 signed arithmetic right shift。

这样处理的目的，是抵消负数算术右移本身向负无穷取整的效果，使结果朝零方向靠近。不要把它和 Natural Rounding 的固定半 LSB 正偏置混为一谈。

### 9.3 TensorFlow Rounding

RTL 用三个条件标记不同的 TFL 修正情况：

```systemverilog
nxt_rnd_tfl_ofm      = shift > 31 && rnd_mode == OFM_ROUNDING_TFL;
nxt_rnd_tfl_ifm_8bit = !acc_16bit && shift > 11 && rnd_mode == 2'd3;
nxt_rnd_tfl_ifm_16bit=  acc_16bit && shift > 16 && rnd_mode == 2'd3;
```

`i_acc_tfl_round` 根据累加值符号，以及 OFM/IFM 精度对应的标记，构造一个位级修正向量。它不是简单将 Natural Rounding 的常数替换成另一个常数。

**[待验证]** 该位级实现的全部 tie-breaking 行为，需要与对应软件参考实现建立逐位测试；仅凭信号名称不能断言所有 TensorFlow/TFLite 版本都采用完全相同的舍入语义。

### 9.4 三种舍入的比较

| 模式 | RTL 修正量 | 关键特点 |
|---|---|---|
| Natural | Shift>0 时 \(2^{shift-1}\) | 固定半 LSB 正偏置 |
| To Zero | 负数时 \(2^{shift}-1\)，正数为 0 | 通过符号相关偏置抵消负数算术右移的向下取整 |
| TensorFlow | 由符号、Shift、IFM/OFM 精度标记构造位级修正 | 不能简化为单一常数；需 bit-exact 验证 |

## 10. Scale Pipeline 的 Saturation

右移之后，RTL 依据 `s_shl` 和 `s_out_act_is_32bit` 选择输出处理：

- `s_shl=1`：直接取 `i_acc_round_shift` 的 `WR_ELEM_W` 位，不走下面的常规饱和比较。
- 非 SHL 且 `s_out_act_is_32bit=1`：限制到 signed 32-bit 范围。
- 其他常规路径：限制到内部 signed 18-bit 范围 `[-0x20000, 0x1ffff]`，再形成 `WR_ELEM_W` 输出。

核心判断：

```systemverilog
$signed(i_acc_round_shift) < -74'sh80000000
$signed(i_acc_round_shift) >  74'sh7fffffff

$signed(i_acc_round_shift) < -74'sh20000
$signed(i_acc_round_shift) >  74'sh1ffff
```

### 10.1 为什么需要 Saturation

定点乘法和累加可能产生超出目标位宽的结果。如果直接截断高位，数值可能回绕到另一侧；饱和则把结果限制在最小/最大可表示边界。

### 10.2 Scale Saturation 与 Activation Saturation 是两个位置

| 位置 | 处理对象 | 边界来源 |
|---|---|---|
| `ethosu65_ao_scale_pipe` | Scale/Rescale 后的算术结果 | 32-bit 特殊模式或内部 signed 18-bit 范围 |
| `ethosu65_ao_act_lut` | Scale 输出或 Sigmoid/Tanh 输出进入 Activation 阶段的数据 | Clip Range、OFM Precision、OFM Zero Point、Activation Min/Max |

一条数据是否经过两处范围限制，取决于 Operation 和 Activation 路径。不能把这两处 Saturation 合并成一个模块或一个统一边界。

## 11. Output Zero Point 与 Activation 公共预处理

`ethosu65_ao_act_lut` 的输入不一定都会触发 Shared Buffer LUT 查询，但都会经过它的公共输入处理路径。

### 11.1 先决定符号、Zero Point 和 Activation 边界

RTL 从 Stripe 配置取出：

- `ofm_precision_sign`
- `ofm_precision_bits`
- `ofm_zero_point`
- `activation_min`
- `activation_max`
- `clip_range`

`act_is_32bit` 的判断条件是：

```systemverilog
clip_range == CLIP_RANGE_OFM_PRECISION
&& ofm_precision == OFM_PRECISION_U32
```

在该特殊 32-bit 模式下：

- Output Zero Point 设为 0；
- Activation 最小值设为 `0x80000000`；
- Activation 最大值设为 `0x7fffffff`。

其他模式下，Zero Point、Activation Min/Max 按当前输出符号规则扩展。

### 11.2 输入预限制、加 Zero Point、再做 Activation Clamp

对每个输入 lane，RTL 顺序为：

1. 若不是上述特殊 32-bit 模式，先将输入值限制到内部预处理区间；
2. 将 `i_zp` 加到输入值；
3. 将加完 Zero Point 的值限制到 `i_sat_min` 和 `i_sat_max`。

对应 RTL：

```systemverilog
i_data_zp_corr[i] = i_data[i] + i_zp;

i_data_sat[i] =
    $signed(i_data_zp_corr[i]) < $signed(i_sat_min) ? i_sat_min[DATAPATH_W-1:0] :
    $signed(i_data_zp_corr[i]) > $signed(i_sat_max) ? i_sat_max[DATAPATH_W-1:0] :
                                                      i_data_zp_corr[i][DATAPATH_W-1:0];
```

这里的第一个预限制范围在非 32-bit 特殊模式下由 RTL 常量形成：

\[
-32768 \leq i\_data \leq 65535
\]

它不是简单地按最终 U8/U16 输出范围直接裁剪；最终 Activation Min/Max 限幅是在加上 OFM Zero Point 之后执行。

### 11.3 Output Zero Point 与 Input Zero Point 的区别

- Input Zero Point：在 Scale Pipeline 的 Operand Offset 路径中做 `x - Z`。
- Output Zero Point：在 Act LUT 的输出准备路径中做 `y + Z_{\text{out}}`。
- Bias：是 per-OFM-Channel 参数，进入 Scale Pipeline 的多节拍算术。

三者不能互换，也不能把 `i_zp` 的输出修正误写成 Scale Pipeline 的 Bias 加法。

### 11.4 这一步是否只为 LUT 服务？

不是。`ethosu65_ao_act_lut` 的 `out_valid_o` 有两种来源：

- Shared Buffer LUT 响应有效时，输出恢复后的 LUT 数据；
- 当前输入有效且 `i_act_lut_enable=0` 时，直接输出已经完成 `i_data_sat` 处理的数据。

所以普通激活/简单 Clamp 路径也会使用该模块的公共输出处理；只有 Programmable LUT 模式才真正发起 LUT 读取请求。

## 12. Activation 路径选择：简单 Clamp、Sigmoid/Tanh、Programmable LUT

### 12.1 控制条件

`ethosu65_ao_ctrl` 中的主要启用条件：

- Sigmoid：Activation 为 `ACTIVATION_SIGMOID` 且 OFM Precision 小于 U32。
- Tanh：Activation 为 `ACTIVATION_TANH` 且 OFM Precision 小于 U32。
- Programmable LUT：Activation 从 `ACTIVATION_LUT_16` 起，且 OFM Precision 小于 U32，或 `clip_range == CLIP_RANGE_FORCE_INT8`。

对于 `OP_POOL_MAX`，AO Control 将 `scale_active` 关闭；这表示该 Operation 的 Scale 处理旁路，不表示 AO 的输出控制和写回路径整体关闭。

### 12.2 三类路径对比

| 路径 | 先经过什么 | 后经过什么 | 是否访问 Shared Buffer LUT |
|---|---|---|---|
| 普通输出 / 简单 Clamp | Scale → AO Control | Act LUT 公共预处理 → AO SB Writer | 否 |
| Sigmoid / Tanh | Scale → AO Control → 内部 Sigmoid/Tanh | Act LUT 公共预处理 → AO SB Writer | 否；使用 AO 内部 LUT |
| Programmable LUT | Scale → AO Control | Act LUT 公共预处理 → Shared Buffer LUT 请求/响应 → AO SB Writer | 是 |

### 12.3 ReLU 的实现方式

ReLU 类操作不应被理解为一定存在一个独立的 ReLU 乘法/查表模块。对于通过 Activation Min/Max 表达的简单截断，硬件可以在 Act LUT 的公共输出处理阶段使用配置的边界完成 Clamp。

**[待验证]** 某个具体命令中的 ReLU 是否完全等价于特定 `activation_min/max` 编码，需要结合 Activation 编码规范、命令生成和测试向量确认。本文不把所有 ReLU 变体统一成同一个固定配置。

## 13. Sigmoid / Tanh：内部 256-entry LUT 和插值

`ethosu65_ao_sigmoid` 内部定义：

```systemverilog
logic [0:255][14:0] i_lut;
```

也就是 256 项、每项 15 bit 的常量 LUT。它不需要通过 Shared Buffer 发起外部查表请求。

### 13.1 输入拆分和地址

输入是 18-bit signed：

- `i_sign = in_data_i[17]`；
- `i_abs`：负数取补码绝对值，非负数直接使用；
- Sigmoid：`i_hi = i_abs[17:9]`，`i_lo = i_abs[8:0]`；
- Tanh：`i_hi = {i_abs[17] | i_abs[16], i_abs[15:8]}`，`i_lo = {1'b0, i_abs[7:0]}`；
- `i_hi >= 255` 时设置 `i_clamp`。

`i_hi[7:0]` 用作当前 LUT 索引，下一项索引为 `i_hi[7:0] + 1`。在 clamp 区，输出使用专门的饱和值分支，不依赖正常插值结果。

### 13.2 插值

RTL 先取相邻两个表项：

\[
base = LUT[index]
\]

\[
delta = LUT[index+1] - LUT[index]
\]

然后使用输入低位 fraction 计算：

\[
interp = base\_scaled + delta \times fraction
\]

RTL 对应 `i_inter_hi`、`i_inter_lo` 和 `i_interp`。Sigmoid 与 Tanh 的高位基值拼接方式不同，低位 fraction 的宽度/来源也不同；不能将两者简化成完全相同的地址切片。

### 13.3 正负输入如何恢复

RTL 对输入先取绝对值，所以查表阶段使用非负索引。输出阶段再根据输入符号和函数类型形成最终结果：

- Sigmoid 对正负输入使用互补关系；
- Tanh 对正负输入使用符号反转关系；
- 8-bit/16-bit 输出使用不同的移位、偏置和饱和值。

因此，不能简单地把查表结果加一个 sign bit 就得到完整 Tanh/Sigmoid 输出。

### 13.4 Sigmoid/Tanh 路径图

```mermaid
flowchart LR
    IN["18-bit signed input"] -->|"sign and magnitude"| ABS["Absolute value / sign capture"]
    ABS -->|"abs high bits"| IDX["Index and clamp check"]
    ABS -->|"abs low bits"| FRAC["Interpolation fraction"]
    IDX -->|"index"| LUT0["Internal 256 × 15-bit LUT"]
    LUT0 -->|"current and next table values"| DELTA["Base / delta"]
    FRAC -->|"fraction"| INTERP["Interpolation arithmetic"]
    DELTA -->|"base and delta"| INTERP
    INTERP -->|"interpolated fixed-point value"| RESTORE["Function / sign / precision restore"]
    IDX -->|"clamp flag"| RESTORE
    RESTORE -->|"16-bit output and control"| ACT["AO Activation LUT common processing"]
```

#### 节点说明

- **18-bit signed input**：Scale 后由 AO Control 送来的 Sigmoid/Tanh 输入。
- **Absolute value / sign capture**：保存输入符号，并对负输入取绝对值。
- **Index and clamp check**：从绝对值高位产生 LUT 索引，并判断是否进入饱和区。
- **Interpolation fraction**：从绝对值低位提取插值 fraction。
- **Internal LUT**：模块内的 256×15-bit 常量表。
- **Base / delta**：取相邻 LUT 表项，形成基值和差值。
- **Interpolation arithmetic**：将 delta 与 fraction 相乘并叠加 base。
- **Function / sign / precision restore**：根据 Sigmoid/Tanh、输入符号、8/16-bit 模式以及 clamp 标记形成最终输出。
- **AO Activation LUT common processing**：接收 Sigmoid/Tanh 输出，执行公共 Output Zero Point 和 Activation Min/Max 处理；此处不代表再次做 Programmable LUT 查表。

#### 每条边的方向说明

1. `18-bit signed input → Absolute value / sign capture`：提供输入值；该节点同时记录符号并计算绝对值。
2. `Absolute value / sign capture → Index and clamp check`：提供绝对值高位，用于索引和饱和判断。
3. `Absolute value / sign capture → Interpolation fraction`：提供绝对值低位，作为相邻表项之间的插值比例。
4. `Index and clamp check → Internal LUT`：给出当前索引，供 LUT 读取当前项和下一项。
5. `Internal LUT → Base / delta`：输出相邻表项，形成 base 和 delta。
6. `Interpolation fraction → Interpolation arithmetic`：提供低位 fraction。
7. `Base / delta → Interpolation arithmetic`：提供基值和相邻表项差值。
8. `Interpolation arithmetic → Function / sign / precision restore`：提供插值结果。
9. `Index and clamp check → Function / sign / precision restore`：提供 clamp 标记；进入饱和区时选择专门常量。
10. `Function / sign / precision restore → AO Activation LUT common processing`：输出 16-bit 结果及对应控制信息，交给顶层 Act LUT 公共输出处理。

#### 图示边界

- 图中没有展开 256 项 LUT 的常量内容。
- 插值路径按 RTL 的定点位宽和拼接实现，不等同于通用浮点 Sigmoid/Tanh。
- 具体输入绝对值与实数 x 之间的定点比例、表项对应的实数坐标，不能仅凭模块端口位宽完整推导。

## 14. Programmable Activation LUT：Shared Buffer 查表

Programmable Activation LUT 与 Sigmoid/Tanh 的内部 LUT 不同。它通过 AO 顶层暴露的 Shared Buffer 请求/响应接口访问表数据。

### 14.1 LUT 是否启用

`ethosu65_ao_act_lut` 的使能条件：

```systemverilog
i_act_lut_enable =
    activation >= ACTIVATION_LUT_16
    && (ofm_precision_bits < OFM_PRECISION_U32
        || clip_range == CLIP_RANGE_FORCE_INT8);
```

当条件不成立时，Act LUT 不发起 Shared Buffer 请求，但仍可执行公共输出预处理并直接输出数据。

### 14.2 地址生成

RTL 将 Activation 编号映射为：

```systemverilog
i_lut_sel = activation - ACTIVATION_LUT_16;
```

LUT bank 选择为 Shared Buffer 的最后一个 bank：

```systemverilog
i_act_lut_bank = NUM_SB_BANKS(CFG) - 1;
```

Byte offset 按 OFM 精度生成：

| OFM Precision | 地址字段构造（RTL） | 含义 |
|---|---|---|
| U8 | `{lut_sel, ofm_sign ^ data[7], data[6:0]}` | Activation 选择字段、符号相关字段和低 7-bit 输入共同决定 byte offset |
| U16 | `{1'b1 ^ data[15], data[14:7], 2'b00}` | 以输入高位和中间位形成对齐的 LUT 地址 |
| U32/其他分支 | `{lut_sel[2], 1'b1 ^ data[7], data[6:0], 2'b00}` | 使用该分支规定的高位选择和对齐方式 |

最终请求地址由 LUT bank 和 byte offset 的高位组合生成；低 3 bit 作为 64-bit 响应中的 byte/word 选择信息保存到 FIFO。

### 14.3 请求—响应关联 FIFO

FIFO 深度为 4。每次发起 LUT 请求时，FIFO 保存：

- `i_byte_addr_offset[2:0]`：返回数据中的 byte/word 选择；
- `in_ctrl_i`：对应输入元素的读控制信息；
- `i_data_sat[0][6:0]`：U16 插值使用的 offset 信息（U8 分支不需要该 offset，因此写 0）。

当 `sbr_act_lut_rsp_valid_i` 到来时，FIFO 弹出最早请求对应的控制和选择信息。该结构按请求/响应顺序关联数据；当前可见接口没有在这段模块中显示独立 transaction ID。

### 14.4 Shared Buffer LUT 数据如何解释

| OFM Precision | 从 Shared Buffer 响应取什么 | 后续处理 |
|---|---|---|
| U8 | 从 64-bit 响应中按 byte select 选 8 bit | 直接作为 8-bit LUT 结果 |
| U16 | 读取 Base 和 Slope 两个 16-bit 值 | 与输入 offset 相乘后做定点插值 |
| U32 / 特定分支 | 根据选择位从响应中取 32-bit 数据 | 作为 32-bit LUT 结果 |

U16 插值 RTL：

```systemverilog
i_mult_result = $signed(i_slope) * $signed({1'b0, i_offset});

i_16b_result =
    16'($signed(i_base)
      + $signed($signed(i_mult_result + 64) >>> 7));
```

可写成：

\[
result = base + \left((slope \times offset + 64) \gg 7\right)
\]

其中 `+64` 和 `>>>7` 是 RTL 定点插值的一部分；Slope 按 signed 16-bit 解释，Offset 为保存的低位值。

### 14.5 Programmable LUT 请求/响应图

```mermaid
flowchart LR
    DATA["Preprocessed OFM data"] -->|"precision and activation fields"| ADDR["LUT bank / byte address generation"]
    ADDR -->|"SB request address and valid"| SBUF["Shared Buffer LUT bank"]
    ADDR -->|"byte select, control, offset"| FIFO["4-entry request metadata FIFO"]
    SBUF -->|"64-bit response data and valid"| RESULT["U8 select / U16 interpolate / U32 select"]
    FIFO -->|"matching metadata on response"| RESULT
    RESULT -->|"LUT result and saved control"| OUT["Act LUT output register"]
```

#### 节点说明

- **Preprocessed OFM data**：已完成输入预限制、Output Zero Point 修正和 Activation Min/Max Clamp 的数据。
- **LUT bank / byte address generation**：根据 Activation 编号、OFM Precision 和输入值计算 LUT bank/地址。
- **Shared Buffer LUT bank**：保存 Programmable Activation LUT 内容的 Shared Buffer bank。
- **4-entry request metadata FIFO**：保存每个请求对应的 byte select、控制字段和插值 offset。
- **U8 select / U16 interpolate / U32 select**：根据 OFM Precision 解释返回的 64-bit 数据。
- **Act LUT output register**：保存结果和与该输入对应的控制信息，等待输出。

#### 每条边的方向说明

1. `Preprocessed OFM data → LUT bank / byte address generation`：提供已经完成公共预处理的数据以及当前 Activation/Precision 配置。
2. `LUT bank / byte address generation → Shared Buffer LUT bank`：发起 Shared Buffer 读取请求，提供 LUT 地址和 valid。
3. `LUT bank / byte address generation → 4-entry request metadata FIFO`：保存当前请求对应的 byte select、control 和插值 offset。
4. `Shared Buffer LUT bank → U8/U16/U32 result logic`：返回 64-bit LUT 数据和 response valid。
5. `4-entry request metadata FIFO → U8/U16/U32 result logic`：在响应到达时提供匹配的选择和控制信息。
6. `U8/U16/U32 result logic → Act LUT output register`：将解释/插值后的 LUT 结果及对应控制字段写入输出寄存器。

#### 图示边界

- 图中的 FIFO 是请求元数据 FIFO，不是保存完整 LUT 数据的缓存。
- FIFO 与 Shared Buffer 响应通过顺序关联；图中没有表示独立 tag 的返回重排机制。
- Shared Buffer 返回延迟、仲裁等待和请求速率会影响吞吐；不能仅凭 FIFO 深度 4 推导固定的 LUT 每周期吞吐。

## 15. AO Control 的 throttle：为什么 LUT 路径需要节拍管理

### 15.1 throttle 的生成

`ethosu65_ao_ctrl` 生成：

```systemverilog
i_sbr_throttle = i_sbr_sigmoid | i_sbr_tanh | i_sbr_lut;
```

其中：

- Sigmoid/Tanh 仅在 OFM Precision 小于 U32 时启用对应路径；
- Programmable LUT 在 OFM Precision 小于 U32，或 Force INT8 条件下启用。

Control 还根据 Operation、Accumulator Format、IFM/OFM Precision、Element 数量等计算 `i_sbr_cnt_end`。当 throttle 有效时，`last_cycle()` 会将相应处理路径的节拍计数考虑进去。

### 15.2 throttle 的作用

- `[RTL]` Sigmoid/Tanh/Programmable LUT 的使能参与 `i_sbr_throttle`。
- `[RTL]` AO Control 使用 `i_sbr_cnt_end` 管理当前 SBR 处理节拍，并有 drain 计数处理新 Stripe/Scale/Activation 状态切换。
- `[推断]` throttle 使 AO Control 不会按普通 Scale 路径的节拍过早推进慢速 Activation 数据，避免输入、输出和控制字段失配。

### 15.3 不能从 throttle 推导什么

- 不能据此推导 Sigmoid/Tanh 每个输入固定需要多少个系统时钟周期；
- 不能据此推导 Shared Buffer LUT 一定每周期返回一个请求；
- 不能把 AO Control 的 `s_sbr_cnt` 计数直接等同于整个 NPU Block 周期数；
- 真实吞吐还取决于 Shared Buffer 响应、FIFO 占用、AO 输出缓冲区状态和外部反压。

### 15.4 源码定位

- `[RTL]` Sigmoid/Tanh/LUT enable 和 throttle：`ethosu65_ao_ctrl.sv:554–569`。
- `[RTL]` Operation 对 `i_sbr_cnt_end` 的分支：`ethosu65_ao_ctrl.sv:572–624`。
- `[RTL]` SBR go 条件与计数推进：`ethosu65_ao_ctrl.sv:626–673`。
- `[RTL]` drain 计数和状态切换：`ethosu65_ao_ctrl.sv:298–325`。

## 16. Conv2D 一个输出元素的端到端例子

### 16.1 端到端步骤

以 Conv2D 的一个 OFM Channel、一个空间位置为例：

1. MAC 根据 IFM 和 Weight 做乘加，形成累加结果。
2. 结果保存在 Accumulator Buffer（AB）。
3. AO SBR 根据 Block 配置从 AB 读取累加结果。
4. OFM Parameter Loader 已装载该 OFM Channel 对应的 Bias、Scale、Shift。
5. Scale Controller 根据 Operation/Precision/Channel 选择本 lane 参数，并按节拍控制 Scale Pipe。
6. Scale Pipe 完成 Bias/Offset 相关算术、乘积组合、累加、Rounding、Arithmetic Shift 和内部 Saturation。
7. AO Control 根据 Activation 类型选择普通、Sigmoid/Tanh 或 Programmable LUT 路径。
8. Act LUT 执行共同的输入预限制、Output Zero Point 修正和 Activation Min/Max Clamp。
9. 若是 Programmable LUT，Act LUT 发起 Shared Buffer 读取，返回数据按 U8/U16/U32 规则选择或插值；若是普通路径则直接输出；若是 Sigmoid/Tanh，则内部函数结果已经在前一级生成。
10. AO SB Writer 将最终数据写入 OB，后续 OFM DMA 读取 OB 并写到外部 OFM 地址。

### 16.2 数据流示意

```text
IFM + Weight
    |
    v
MAC accumulation
    |
    v
Accumulator Buffer (AB)
    |
    | AO SBR reads accumulator
    v
AO Scale Controller <--- OFM Parameter Loader
    |                      Bias[OFM channel]
    |                      Scale[OFM channel]
    |                      Shift[OFM channel]
    v
Scale Pipeline
    | Operand offset / Bias fragments
    | Multiply / Accumulate
    | Rounding / Arithmetic shift
    | Scale saturation
    v
AO Control
    |-----------------------------|
    |                             |
    v                             v
Normal / Programmable LUT       Sigmoid / Tanh
    |                             |
    |                             v
    |                       Internal 256-entry LUT
    |                             |
    |                             v
    |                       Sigmoid/Tanh result
    |                             |
    |-------------|---------------|
                  v
        AO Activation LUT common stage
        | input pre-limit
        | Output Zero Point
        | Activation Min/Max clamp
        | optional Shared Buffer LUT request/response
                  |
                  v
             AO SB Writer
                  |
                  v
             Output Buffer (OB)
                  |
                  v
             OFM DMA
```

### 16.3 参数粒度、数据粒度和控制粒度

- **参数粒度**：Bias、Scale、Shift 按 OFM Channel 组织；同一输出 Channel 的空间位置使用相应 Channel 参数。
- **数据粒度**：AO 内部按 `NUM_SCALE_UNIT(CFG)` 个 Scale lane 并行处理；不能因为 OFM Parameter Loader 输出 8-entry 参数数组，就假定所有 CFG 都有 8 个 Scale Unit。
- **控制粒度**：Scale Controller 按 Operation/Precision/Scale Mode/Accumulator Format 生成多节拍微操作。
- **输出粒度**：Act LUT 和 SB Writer 需要保持输出数据与 `rd_ctrl_t` 控制信息对应，特别是 last/Block 边界标记。

## 17. 数值示例：Scale、Rounding 和 Saturation

以下是教学用示例，不代表 U65 的某个真实命令配置，也不用于反推 Scale 参数编码。

假设 Scale Pipeline 某次运算已经得到待舍入整数：

\[
A \times M = 1000 \times 3 = 3000
\]

假设 Shift=2，采用 Natural Rounding：

\[
R = 2^{2-1}=2
\]

\[
Y = (3000+2) \gg 2 = 750
\]

若目标内部/输出范围是 signed 8-bit：

\[
-128 \leq Y \leq 127
\]

那么饱和结果为：

\[
Y_{\text{sat}}=127
\]

随后，若配置需要 Output Zero Point 和 Activation Min/Max 处理，Act LUT 公共输出阶段还会执行对应的输出域修正与 Clamp。

这个例子只演示“舍入偏置 → 右移 → 饱和”的顺序。实际 U65 Scale Pipeline 的乘积位宽、分片、累加、TFL rounding 位级修正和内部 18/32-bit 饱和条件，应以 RTL 为准。

## 18. 对自研 NPU 的设计启示

本节为自研 NPU 的设计建议，不是 Ethos-U65 已实现功能的描述。

### 18.1 先定义数值语义，再划分流水级

建议先把以下行为写成可执行的 bit-exact 规范：

1. Operand signed/unsigned 解释；
2. Input Zero Point 的减法位置；
3. Bias 的量化域、位宽和 per-channel 规则；
4. Scale/Multiplier 的编码；
5. 中间乘积位宽；
6. 累加器位宽与溢出规则；
7. Rounding mode 和 tie-breaking；
8. Arithmetic shift 的边界；
9. Saturation 范围；
10. Output Zero Point；
11. Activation Min/Max；
12. 非线性 Activation 的近似和查表格式。

然后再决定这些操作是一个组合级、多个流水级，还是可配置多节拍执行单元。

### 18.2 Per-channel 参数带宽必须匹配 MAC 输出并行度

如果 MAC 同时产生多个 OFM Channel，就要确保 Bias、Scale、Shift 能以相应速率提供。参数 bank 的数量、lane 数量、切换机制和参数装载 DMA 都应在微架构阶段一起考虑。

### 18.3 固定函数 LUT 与可编程 LUT 是不同选择

- 小型固定函数（例如 Sigmoid/Tanh）可以考虑内部 ROM/LUT；
- 可编程 Activation 可以放在共享 SRAM；
- 若查表延迟高于计算流水，需要请求元数据 FIFO、响应顺序关联、backpressure/throttle；
- 如果 LUT 内容由软件生成，需要明确定义表项格式、版本、地址布局和初始化责任。

### 18.4 Golden Model 必须 bit-exact

Golden Model 不能只比较浮点结果。至少需要逐项复现：

- signed/unsigned 扩展；
- 乘法器操作数宽度和结果宽度；
- 中间乘积拼接与移位；
- accumulator 宽度；
- rounding mode；
- shift=0、最大 shift 和超范围 shift；
- saturation min/max；
- Input/Output Zero Point 的扩展规则；
- Activation Clamp；
- Sigmoid/Tanh LUT 和插值；
- Programmable LUT 地址与 U8/U16/U32 返回解释。

建议每个阶段输出中间 trace，例如 Operand、Offset、Product0/1、Accumulator、Rounding Addend、Shift Result、Saturated Result、ZP-corrected Result、Activation Result，并逐项与 RTL 仿真对齐。

## 19. 验证计划

| 测试项 | 重点检查 |
|---|---|
| OFM 参数接收 | `ofmp_valid/ready`、phase、row/column enable、参数字段拼接 |
| 双参数 bank | p0/p1 valid/ready、`ofm_sel`、`switch8`、last8 边界 |
| Bias 分片 | 正负值、40-bit 符号扩展、跨 16-bit 片段的拼接和节拍 |
| Scale/Shift | 最大/最小 Scale、Shift=0、最大 Shift、不同 Accumulator Format |
| Elementwise Operand Offset | signed/unsigned IFM、Zero Point=0/边界、scalar broadcast、operand swap |
| Natural Rounding | 正负数、half-way tie case |
| Round-to-Zero | 正负数、不能整除的值、负数算术右移边界 |
| TensorFlow Rounding | OFM Shift>31、IFM 8-bit Shift>11、IFM 16-bit Shift>16、正负数 |
| Scale Saturation | 18-bit min-1/min/max/max+1；32-bit min/max；SHL bypass |
| Output Zero Point | signed/unsigned、0、正负编码、32-bit 特殊路径 |
| Activation Min/Max | 小于 min、等于 min、等于 max、大于 max |
| Sigmoid | 正负输入、0、LUT index 边界、clamp 区、8/16-bit 输出 |
| Tanh | 正负输入、奇对称关系、LUT index 边界、clamp 区 |
| Programmable LUT U8 | 地址生成、byte select、响应与请求顺序 |
| Programmable LUT U16 | Base/Slope 取值、offset、`+64` rounding、`>>>7` |
| Programmable LUT U32 | 32-bit word select 和允许条件 |
| LUT FIFO | 深度 4、连续请求、延迟响应、响应 valid 与 metadata 对齐 |
| Backpressure | Shared Buffer 响应延迟、OB full、参数 bank 未 ready、AO throttle |
| Activation 路由 | 普通/Sigmoid/Tanh/Programmable LUT 四类路径和控制字段一致性 |
| End-to-end | MAC/AB→AO→OB，输出数据和控制边界正确 |

建议至少记录以下波形信号：

```text
OFM Parameter Loader:
  ofmp_valid_i, ofmp_ready_o, ofmp_data_i,
  s_phase, s_row4_cnt, s_ofmp_rx_cnt, s_ofm8_cnt,
  s_ofm_p0_valid, s_ofm_p1_valid, ofm_sel_i,
  i_row_en, i_col_en, s_regbank

Scale Controller:
  trig_i, s_op_cnt, i_op_cycles, i_op_end,
  i_ofm_bias, i_ofm_scale, i_ofm_shift,
  i_offs0, i_offs1, i_scale0, i_scale1,
  op00_en, op01_en, op10_en, op11_en, op_shift_en

Scale Pipeline:
  i_sum0_tmp, i_sum0, i_sum1,
  s_mul0_op0/op1, s_mul1_op0/op1,
  s_prod0, s_prod1, i_add_sum, s_acc,
  i_acc_nat_round, i_acc_toz_round, i_acc_tfl_round,
  i_acc_round, i_acc_round_shift, i_acc_sat

AO Control / Activation:
  i_sbr_sigmoid, i_sbr_tanh, i_sbr_lut, i_sbr_throttle,
  i_ctl_sigtan_valid, i_ctl_act_lut_valid, i_ctl_valid,
  i_sig_valid, i_act_lut_in_valid,
  i_data, i_data_zp_corr, i_data_sat,
  sbr_act_lut_req_valid_o, sbr_act_lut_req_addr_o,
  sbr_act_lut_rsp_valid_i, sbr_act_lut_rsp_data_i,
  i_fifo_data_cnt, i_byte_sel, i_offset,
  i_8b_result, i_16b_result, i_32b_result

Output:
  i_sbw_in_valid, i_sbw_in_data, i_ob_req, i_ob_addr, i_ob_data,
  ob0_valid, ob1_valid, ob0_ready, ob1_ready
```

## 20. RTL 源码索引

以下路径相对于归档内 `logical/`。行号对应本次核对的 `logical(3).tar`。

| RTL 文件 | 行号 / 信号 | 本文用途 |
|---|---|---|
| `config/ethosu65.yaml` | 14, 24–26 | Release ID 与 `NUM_MACS=512` |
| `ethosu65/verilog/ethosu65_pkg.sv` | 359 | `OFMP_DATA_W=64`，参数输入 beat 为 8 byte |
| `ethosu65_ao/verilog/ethosu65_ao.sv` | 190–214 | OFM Parameter Loader 顶层连接 |
| 同上 | 217–272 | AO SBR 和 AO Scale 顶层连接 |
| 同上 | 275–348 | AO Control 顶层连接 |
| 同上 | 351–403 | Sigmoid/Tanh 与 Act LUT 的数据 mux/连接 |
| 同上 | 406–426,430–445 | AO SB Writer 与 OB 输出连接 |
| `ethosu65_ao/verilog/ethosu65_ao_ofmparam.sv` | 30–42,63–76 | 参数端口和 16×78-bit bank |
| 同上 | 110–130 | phase byte 重排 |
| 同上 | 133–144 | Bias/Scale/Shift 字段拆分 |
| 同上 | 146–173 | 参数使能、接收节拍和 ready |
| 同上 | 205–222,226–282 | p0/p1 valid 和寄存器写入 |
| `ethosu65_ao/verilog/ethosu65_ao_scale_ctrl.sv` | 255–304 | OFM Channel/lane 参数索引 |
| 同上 | 307–311 | Bias 分片 |
| 同上 | 313–369 | Scale/Shift/Offset 选择 |
| 同上 | 371–383 | Operation 节拍数与 `op_end` |
| 同上 | 386–415 | `switch8` / `ofm_sel` 状态 |
| 同上 | 429–469 | Elementwise Operand 选择和符号扩展 |
| 同上 | 499–553 | 多节拍微操作使能 |
| `ethosu65_ao/verilog/ethosu65_ao_scale_pipe.sv` | 79–128 | 乘法器寄存器、74-bit accumulator 和 rounding/saturation 信号 |
| 同上 | 160–187 | Operand Offset 加法和精度判断 |
| 同上 | 206–230 | 乘法操作数生成 |
| 同上 | 317–359 | 乘积、移位和累加控制 |
| 同上 | 417–438 | 乘积扩展/移位及 74-bit 累加 |
| 同上 | 440–504 | Rounding、Arithmetic Shift、Saturation |
| `ethosu65_ao/verilog/ethosu65_ao_act_lut.sv` | 48–57,113–141 | FIFO 深度、符号/Zero Point/Activation 边界 |
| 同上 | 148–160 | 输入预限制、Output Zero Point、Activation Clamp |
| 同上 | 164–179 | LUT bank、地址生成和请求 |
| 同上 | 195–222 | 请求 metadata FIFO 和 response 对齐 |
| 同上 | 225–270 | U8/U16/U32 结果恢复 |
| 同上 | 302–315 | 请求时钟、Block done 和直通/查表输出 |
| `ethosu65_ao/verilog/ethosu65_ao_sigmoid.sv` | 37–71 | 256×15-bit 内部 LUT |
| 同上 | 76–133 | 绝对值、索引、fraction 和相邻表项 |
| 同上 | 167–242 | 插值、正负恢复和饱和输出 |
| `ethosu65_ao/verilog/ethosu65_ao_ctrl.sv` | 290–310 | OFM 参数装载使能、Pool Max scale active |
| 同上 | 554–569 | Sigmoid/Tanh/Programmable LUT enable 与 throttle |
| 同上 | 572–624 | Operation 的 SBR 节拍结束条件 |
| 同上 | 626–673 | SBR go 和计数器 |
| 同上 | 676–757 | 输出缓冲、命令 FIFO 和子模块完成关联 |

## 21. 结论与分析边界

### 21.1 当前 RTL 可以确认

1. `[RTL]` OFM Parameter Loader 接收参数流，将 Bias、Scale、Shift 组织到 16 行、每行 78-bit 的寄存器 bank 中，并输出 8 组参数。
2. `[RTL]` Scale Controller 按 `NUM_SCALE`、Operation、Precision 和节拍选择 OFM 参数、Operand、Offset、Scale 和 Shift。
3. `[RTL]` Bias 以 16-bit/16-bit/8-bit 片段进入 Scale Pipe 相关算术输入；不能仅凭 Bias 端口推导固定的完整数学公式。
4. `[RTL]` Scale Pipeline 使用两条不同位宽的乘积寄存器和 74-bit accumulator，支持多节拍定点算术。
5. `[RTL]` Rounding 在 Arithmetic Right Shift 之前加入模式相关修正量；Natural、To-Zero 和 TFL 使用不同实现。
6. `[RTL]` Scale Pipeline 有内部 Saturation；SHL、32-bit 特殊模式和普通内部 18-bit 路径处理不同。
7. `[RTL]` Input Zero Point 进入 Elementwise Operand Offset；Output Zero Point 在 Act LUT 公共输出处理阶段加入。
8. `[RTL]` Sigmoid/Tanh 使用内部 256×15-bit LUT 和定点插值。
9. `[RTL]` Programmable Activation LUT 通过 Shared Buffer 请求/响应接口访问；4-entry FIFO 保存请求对应的 byte select、控制信息和 offset。
10. `[RTL]` 普通输出、Sigmoid/Tanh 输出和 Programmable LUT 输出最终都进入 AO 输出写路径；其中 Sigmoid/Tanh 先经过内部函数模块，再进入 Act LUT 公共输出处理。

### 21.2 当前静态分析不能直接确认

1. OFM Parameter Stream 在软件侧的完整二进制打包规范。
2. Bias、Scale、Shift 与模型量化参数之间的完整换算公式。
3. 每个 Operation/Accumulator Format 的全部逐位数学表达式。
4. `OFM_ROUNDING_TFL` 与指定 TensorFlow/TFLite 版本参考实现的全部 tie-breaking 对应关系。
5. Sigmoid/Tanh LUT 输入定点格式与实数输入坐标的完整比例关系。
6. Programmable LUT 表内容的生成工具、格式和软件接口。
7. 不同 CFG 下 Scale Unit 数量、吞吐和精确时序。
8. 所有 Activation 编码与 ReLU 类 Clamp 配置之间的完整映射。
9. Shared Buffer 响应延迟变化时的周期级吞吐；需要仿真/波形验证。

### 21.3 最终结论

**U65 AO 的量化与 Activation 是一条由参数装载、微操作调度、定点算术、舍入、饱和、Zero Point 和 Activation 路径共同构成的数据通路。**

理解它时必须把以下层次分开：

- **参数层**：OFM Parameter Loader 如何把 Bias/Scale/Shift 按 Channel/lane 组织并提供给计算路径；
- **算术层**：Scale Controller 如何生成多节拍控制，Scale Pipe 如何执行乘法、累加、舍入、移位和内部饱和；
- **输出量化层**：Act LUT 如何执行 Output Zero Point 和 Activation Min/Max；
- **非线性函数层**：Sigmoid/Tanh 使用内部 LUT；Programmable LUT 使用 Shared Buffer；
- **输出层**：AO SB Writer 将最终数据写入 OB，供后续 OFM DMA 消费。

对自研 NPU，最重要的工作顺序是：先把每个 Operation 的 bit-exact 数值语义定义清楚，再决定乘法器位宽、累加器宽度、参数带宽、舍入/饱和位置、Activation LUT 组织和流水反压机制。不能只照搬模块名称或浮点公式。
