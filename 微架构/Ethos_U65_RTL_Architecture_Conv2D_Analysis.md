# Ethos-U65 RTL 细粒度架构与 Conv2D 数据流分析

> 内部分析资料。依据本次提供的 `logical(2).tar` 源码，未向外部服务提交 RTL。  
> 源码版本头：`ETHOSU65-ML006-r0p0-00eac0`。  
> 证据等级：**[RTL]** 可从实例、端口或逻辑核实；**[推断]** 从结构推断设计动机；**[示例]** 便于理解而设定的执行参数，不代表该 RTL 运行的真实周期或固定调度次序。

## 1. 代码概况及重要限制

- 主要模块目录：`ethosu65`、`ethosu65_cc`、`ethosu65_dma`、`ethosu65_mac`、`ethosu65_wd`、`ethosu65_ao`、`ethosu65_sb`、`ethosu65_cpm`、`ethosu65_mbist`，以及 `models` / `testbench`。
- 实际包含 137 个 `.sv` 文件（包含验证相关文件）。
- `config/ethosu65.yaml` 中 `NUM_MACS: 512`，而上传的 `ETHOSU65.sv` 存在占位符 `localparam CFG = <UNCONFIGURED>;`；即**这是需要配置生成/替换才能编译的交付形式**，不可仅凭这份原始顶层断言已完成 512-MAC 实例化。下面用 512 对应的**推断配置**解释，并清楚区别 RTL 的每核常量。
- `ethosu65_pkg.sv` 定义单 core 的 `NUM_MACS_PER_CORE=256` 分支、`NUM_DPUS=32`、`NUM_MULT_PER_DPU=8`；据此 512 = 2 core × 256 单核乘法通道。这里的“MAC 数量”是 8-bit 乘法通道口径，不等同独立 512 个完整 32-bit 累加器。
- 在解读这些文件前，应遵守源代码文件头的专有许可及保密声明；本文只保存派生架构分析而不复制 RTL。

## 2. 详细顶层模块框图（实际模块实例）

```mermaid
flowchart TB
    CPU[CPU / Driver] -->|APB 配置寄存器 / 命令队列地址| CC
    MEM[(外部 SRAM / DRAM\n命令流、IFM、Weight、Bias-Scale、OFM)]
    subgraph NPU[ETHOSU65 顶层]
      CC[CC: Command Controller]
      subgraph DMA[DMA 子系统]
         CMD[CMD fetch]
         ARB[AXI Read/Write arbiters]
         RB[Read Buffer per read channel]
         IFM[IFM reader / unpack / SB writer]
         WGT[Weight stream reader]
         BAS[Bias/Scale stream reader]
         OFM[OFM SB reader / pack / external writer]
         M2M[Memory-to-Memory / SB transfers]
      end
      CPM[CPM: clock / power / reset management]
      MBIST[MBIST test logic]
      subgraph CORE0[Core 0 : compute subsystem]
        SB0[(Shared Buffer: banked SRAM)]
        WD0[WD: weight decoder and dual buffers]
        MAC0[MAC: IFM address / DPU array / adder array]
        AO0[AO: bias-scale / activation / output writer]
      end
      subgraph CORE1[Core 1 if configured]
        SB1[(Shared Buffer)]
        WD1[Weight decoder]
        MAC1[MAC array]
        AO1[Output/Activation]
      end
    end
    CC -->|command/control| CMD
    CC -->|IFM / OFM / WGT / AO block commands| IFM
    CC --> MAC0
    CC --> AO0
    CC --> WD0
    CC --> MAC1
    CC --> AO1
    CMD --> ARB
    ARB <--> MEM
    RB --> IFM
    RB --> WGT
    RB --> BAS
    IFM --> SB0
    IFM --> SB1
    WGT --> WD0
    WGT --> WD1
    BAS --> AO0
    BAS --> AO1
    SB0 --> MAC0
    WD0 --> MAC0
    MAC0 --> AO0
    AO0 --> SB0
    SB1 --> MAC1
    WD1 --> MAC1
    MAC1 --> AO1
    AO1 --> SB1
    SB0 --> OFM
    SB1 --> OFM
    M2M <--> SB0
    M2M <--> SB1
    OFM --> ARB
```

**重要：** 此图表示 *logical source-level connectivity* 而非单周期传送顺序。控制器向 WD 的具体影响经 TSU 选择的 OFD 命令和 DMA 权重 bitstream 路径实现；不存在一根直接承载权重数据的 CC→WD 总线。`BAS→AO` 是 OFM 参数流，不是 SB 中的普通 IFM 数据流。

**顶层端口证据：** `ethosu65/verilog/ETHOSU65.sv` 提供 APB、两组 AXI 主接口 M0/M1、IRQ、clock/power 接口；实例化 CC (`:331`)、DMA (`:552`)、Core (`:678`)、CPM (`:784`)、MBIST (`:836`)；`ethosu65_core.sv` 实例化 MAC (`:150`)、WD (`:204`)、AO (`:236`)、SB (`:293`)。

### 2.1 各顶层 Component 的职责与设计考虑

| 模块 | 经 RTL 核实的作用 | 设计考虑（推断） | 源码定位 |
|---|---|---|---|
| CC / Command Controller | APB 寄存器、命令解析、TSU、stripe/block 参数和任务分发、done 信号回收 | CPU 配置一次，NPU 自主执行大量细粒度任务，降低 CPU 控制开销 | `ethosu65_cc.sv`, `_reg.sv`, `_cmd_parser.sv`, `_tsu.sv` |
| DMA | 命令流、IFM、Weight、Bias/Scale、OFM、M2M 独立读写通路；AXI 仲裁、read buffer | 可在等待内存时交叠计算与搬运；数据专用通路降低跨单元耦合 | `ethosu65_dma.sv` |
| CORE | 每核统一封装 MAC/WD/AO/SB，与 CC/DMA 通过明确 ready/valid 协议连接 | 多核可复用/扩展；不同核以相同逻辑结构工作 | `ethosu65_core.sv` |
| SB | 多 bank 共享 SRAM；MAC、AO、DMA 读写端口的选择/仲裁 | 允许不同角色将 SB 区域作为 IFM/累加中间数据/OFM，减少反复外存访问 | `ethosu65_sb.sv`, `_ram_ctl.sv` |
| WD | 权重 bitstream 接收、bitbuffer、权重解压/解码及两套缓冲输出 | 压缩权重降低带宽；双 buffer 方便预取下一权重块 | `ethosu65_wd.sv`, `_core.sv`, `_buffer_wrapper.sv` |
| MAC | IFM 地址生成、uBlock traversal、DPU 乘累加和后级 adder array | 把地址生成与数值计算拆开；本地累加避免完整部分和频繁进出 SRAM | `ethosu65_mac.sv`, `_ai.sv`, `_utrav.sv`, `_dpu_array.sv`, `_adder_array.sv` |
| AO | 输出参数解析、SB 读取、缩放/量化、激活函数、SB 写回 | 乘累加和后处理流水化、支持多个操作模式 | `ethosu65_ao.sv`, `_ofmparam.sv`, `_scale.sv`, `_sigmoid.sv`, `_act_lut.sv`, `_sbw.sv` |
| CPM | Clock/power/reset 协调 | 空闲时节能并满足 SoC 低功耗管理 | `ethosu65_cpm.sv` |
| MBIST | RAM 测试接口 | 支持制造测试与量产良率排查 | `ethosu65_mbist/` |

## 3. 控制系统内部架构

```mermaid
flowchart TD
    APB[APB register interface] --> REG[cc_reg: config/status/IRQ/queue]
    REG --> QCFG[Command queue setup]
    QCFG --> FETCH[DMA cmd: stream reader]
    FETCH --> PARSER[cc_cmd_parser: commands decode]
    PARSER --> TSU[cc_tsu: task sequencing unit]
    TSU --> TRV[tsu_traversal: iterate kernel / depth / XY]
    TSU --> DISP[tsu_blk_dispatch: block dispatch / completion]
    TSU --> SREG[2 stripe config banks]
    TSU --> BREG[4 block config banks]
    DISP --> IFM[DMA IFM block]
    DISP --> OFM[DMA OFM block]
    DISP --> WD[Weight decode request]
    DISP --> MAC[MAC block]
    DISP --> AO[AO block]
    IFM -. done .-> DISP
    OFM -. done / complete .-> DISP
    MAC -. done .-> DISP
    AO -. done .-> DISP
    DISP -. completion .-> REG
    REG --> IRQ[IRQ/PMU/status]
```

- **[RTL]** `ethosu65_cc_tsu_pkg.sv` 指定 `NUM_STRIPE_BANKS=2`、`NUM_BLOCK_BANKS=4`；`blk_cmd_t` 包含 `stripe_sel` 和 `blk_sel`。这是配置寄存器组数，不应误读成有 2 条 stripe 或 4 个物理 compute core。
- **[RTL]** `ethosu65_cc_tsu_traversal.sv` 有 `subkernel_x/y`、`ifm_z_div8`、`ofm_z_ublk`、`ofm_x/y_ublk` 的进位/边界/首末条件，证明由硬件生成多维 uBlock 遍历而非每一个输出元素都由 CPU 单独下达。
- **[RTL]** `ethosu65_cc_tsu_blk_dispatch.sv` 管理 DMA IFM/OFM、MAC、AO 的分发和完成反馈；`ethosu65_cc_tsu.sv` 使用 `blockdep` 相关依赖条件。
- **[推断]** Stripe / Block 的多组配置用来重叠配置、分发和在途任务，提高并行，而不是表示同一时刻一定能执行 4 个 MAC block。

### 3.1 粒度与边界

| 层级 | 含义 | 谁生成/消费 | 备注 |
|---|---|---|---|
| CPU graph/operator | 编译器确定的网络层和融合子图 | 软件编译器/runtime | RTL 本身没有通用 TFLite 图解析器 |
| Command stream | 设置参数、DMA、operation start 等命令序列 | DMA CMD reader → parser | 对应外存命令流 |
| Stripe | 较大工作区域及其长期参数，包含 kernel/stride/layout 等 | TSU/stripe_cfg | 具体边界由编译器选取 |
| Block | stripe 内依赖调度的块 | TSU traversal/dispatch | 带 block 配置、done |
| uBlock | 低层并行输出片段 | MAC AI/DPU | 256-MAC core: spatial 2×2、output depth 8 |
| MAC element | 8-bit 乘法/累加输入 | DPU | 单 DPU 8 个乘法通道 |

## 4. DMA 的细粒度框图及搬运路径

```mermaid
flowchart LR
 EXT[(外存 / AXI)] <--> AXI[AXI M0/M1: read/write arbitration]
 AXI --> RB[RB: per read-channel buffer]
 RB --> CMD[CMD reader]
 CMD --> CTRL[CC parser]
 RB --> IFM[IFM job/block/burst → unpack → SB writer]
 IFM --> SB[(Core shared SRAM)]
 RB --> WT[WGT stream → downsizer]
 WT --> WD[WD bitstream / decode / buffer]
 RB --> BS[Bias-Scale stream → downsizer]
 BS --> OP[AO OFM-param bias/scale/shift]
 SB --> OUT[OFM SB reader → pack → AXI writer]
 OUT --> AXI
 RB --> M2M[M2M reader/aligner/writer]
 M2M --> SB
 SB --> M2M
 M2M --> AXI
```

#### 4.1 每条通路具体搬运什么

| 数据类别 | 来源（典型） | 去向 | 路径和功能 | 核心源码 |
|---|---|---|---|---|
| CMD | 外存命令列表 | CC command parser | DMA 读取控制流，和 tensor 数据分开 | `_dma_cmd.sv`, `_stream_reader.sv` |
| IFM | 外存输入 feature map | SB | 按 Block/坐标/stride 产生 burst，拆包、写入 banked SB | `_dma_ifm.sv`, `_fm_job_ctrl.sv`, `_fm_block_ctrl.sv`, `_fm_burst_gen.sv`, `_ifm_unpack_top.sv`, `_ifm_sb_writer.sv` |
| Weight | 外存压缩权重 bitstream | WD | 独立流式读数据；在 WD 解码成供 DPU 消费的权重，不等于必须先写入 SB | `_dma_stream_reader.sv`, `_dma_downsizer.sv`, `_wd_core.sv` |
| Bias/Scale | 外存的输出通道参数流 | AO OFM parameter | 与 IFM 和 Weight 分开；AO 拆为 bias/scale/shift | `_dma_stream_reader.sv`, `_ao_ofmparam.sv` |
| OFM | SB 输出数据 | 外存 | SB read、pack、写 AXI，响应处理 | `_dma_ofm.sv`, `_ofm_sb_reader.sv`, `_ofm_pack.sv`, `_ofm_ext_writer.sv`, `_ofm_bresp_handler.sv` |
| M2M | 外存或 SB（随命令配置） | 外存或 SB | 非 Conv 计算本身的显式复制/布局与中间结果管理 | `_dma_m2m.sv`, `_m2m_aligner.sv` |

#### 4.2 重要存储/接口事实

- **[RTL]** `ethosu65_pkg.sv` 指定 `AXI_DATA_W=128`、`AXI_ADDR_W=40`、`NUM_AXI_IFS=2`，且顶层有 M0/M1 端口。两个 AXI 接口不等于容量/带宽一定翻倍：还需看仲裁、SoC 外部互联和存储控制器。
- **[RTL]** 每个物理 SB bank 是 `256 × 64bit = 2048B`；每个 256-MAC core 有 `24` 个 bank，故每核**原始数据位容量** `24×256×8B = 49,152B = 48KiB`。若采用两个 core，则总计 **96KiB**（不含 ECC 开销、DMA read buffers、WD 缓冲、MAC 内部寄存器）。
- **[RTL]** `SB_LOGICAL_BANK_DEPTH=128`，每物理 bank 可以映射两个 logical bank；这是地址组织，不是容量增加一倍。
- **[RTL]** 每核 `NUM_SB_IB_PORTS=4`、`NUM_SB_ACC_PORTS=5`、`NUM_SBR_AO=5`；MAC 既有 input read 也有 accumulator read/write，AO 有独立读写，DMA 也有 SB 接口。源代码包含 bank/port mux；不能假定所有端口在同一 bank 上可无限制并发。
- **[推断]** 为获得高 MAC 利用率，compiler 应尽量让不同数据角色错开 bank/地址，并考虑交叠预取和计算，以避免 bank conflict、AXI stall 和输出回压。

## 5. 单核计算数据路径（细粒度）

```mermaid
flowchart TB
  subgraph STORAGE[Shared Buffer: 24 physical banks × 256×64b]
    IB[Input Buffer logical area]
    AB[Accumulator / intermediate logical area]
    OB[Output Buffer logical area]
  end
  WSTR[Weight bitstream from DMA] --> WBIT[WD: stripe control + bit buffer]
  WBIT --> WDEC[WD Core: decode / unpack]
  WDEC --> WBUF[WD: double buffer 0/1]
  WBUF --> DPU[DPU array: 4 sets × 8 DPU]
  IB --> AI[MAC AI: input address generation / uBlock traversal]
  AI --> DPU
  DPU --> SUM[MAC adder array / accumulation merge]
  AB <--> SUM
  SUM --> AO[AO: SBR / OFM param / scale / activation]
  BIAS[Bias/scale stream from DMA] --> AO
  AO --> OB
  OB --> OFMDMA[DMA OFM reader → pack → AXI]
```

### 5.1 MAC 执行子模块

| Component | 源码直接支持的职责 | 设计考虑（推断） |
|---|---|---|
| `mac_ctrl` | 选择 stripe/block 配置、向 AI/DPU/Adder Array 送配置、收集 done | 将不同内部流水级解耦，可允许阶段并行 |
| `mac_ai` | IFM 侧控制、SB IB 访问、激活块生成、weight block 选择、FIFO | 减少 DPU 自行计算复杂地址；缓存深度受限时支持 backpressure |
| `mac_utrav` | 低层 uBlock traversal 控制 | 在 kernel XY / depth / spatial 坐标间迭代、重用 IFM |
| `mac_dpu_array` | 32 DPU，按 `4 spatial sets × 8 output-depth DPUs` 实例化 | 单时刻处理小空间片 × 多个 OFM 通道 |
| `mac_dpu` | 每 DPU 8 个乘法输入、局部加法树、32bit 累加寄存器、max-pool 选择 | 支持普通卷积、depthwise/pooling/reduce_sum 模式复用 |
| `mac_adder_array` | 32 DPU 的输出合并、累加读取/写回、双级/条件处理 | 承担跨轮次 partial sum 或在需要时写回 SB |

**注意:** 乘法器数与吞吐率要区分；`32 DPUs × 8 multipliers = 256 8-bit multiply lanes/core`。不能因此宣称“256 输出像素/周期”或“512 MAC/cycle 恒定”；有效周期速率取决于 kernel、weight 解码、数据可用性和流水状态。

### 5.2 WD 模块

- `wd_stripe_ctrl`：消费 per-stripe 配置。
- `wd_core`：消费压缩权重 bitstream，依据格式解码/解包。
- `wd_bitbuf`：bit-level 输入缓存，支持非对齐/可变长度 bitstream 的提取。
- `wd_buffer_wrapper` + 两个 `wd_buffer`：两组权重缓冲。MAC 端口 `dw0_* / dw1_*`，由 `switch_weight_block` 选择。
- **[推断]** 双缓冲有利于上一权重组计算时预装下一组，但是否实现严格同周期 overlap 需要对 `ready/valid` 时序仿真进一步核实。

### 5.3 AO 模块

- `ao_ctrl`：跟随 Block 进度、控制参数获取/结果写回。
- `ao_ofmparam`：接收 OFMP 参数流，在 RTL 中形成独立的 `bias[7:0][39:0]`、`scale[7:0][31:0]`、`shift[7:0][5:0]` 信号；**不能把它简化为只有 Bias**。
- `ao_sbr` + `ao_sbr_ib` / `ao_sbr_ab`：从 SB 读取不同类别的输入/中间数值。
- `ao_scale` / `ao_scale_ctrl` / `ao_scale_pipe`：定点缩放、移位及后处理流水。
- `ao_sigmoid` / `ao_act_lut`：特殊激活路径及查表支持；普通 ReLU 是否走特定 clamp/其他路径要结合配置解析。
- `ao_sbw`：结果写入 SB，随后由 DMA OFM 单元搬到外存或作为后续算子输入。

## 6. Conv2D 示例：输入/输出、分块与切割

**[示例]** 选用易于手算的 NHWC 8-bit 量化模型：

- IFM = `[1, 8, 8, 3]` (H=8, W=8, Cin=3)
- Weight = `[3,3,3,4]`（语义上 KH=3, KW=3, Cin=3, Cout=4；此处不是在声明 RTL 原始压缩格式）
- Bias = `[4]`，stride=1，padding=SAME，dilation=1
- OFM = `[1,8,8,4]`
- 结果共有 `8×8×4=256` 个 int8 元素；每个输出像素每输出通道理论上需要 `3×3×3=27` 次乘法，因此有效乘法次数为 `8×8×4×27=6912`（未计 padding 零值跳过、量化/变换额外运算）。

### 6.1 结果切割：空间 2×2、通道最多 8 的 uBlock

**[RTL]** 每 256-MAC core 的 `UBLK_HEIGHT=2`、`UBLK_WIDTH=2`、`UBLK_DEPTH=8`。针对 Cout=4 的示例，一个 nominal uBlock 覆盖 2×2 空间位置和 4 个有效输出通道，硬件存在不足 8 通道的掩码/禁用逻辑；不意味着一定使用全部 8 个 DPU-depth 位置。

```text
OFM 8x8x4
  8x8 平面 -> 4x4 个 2x2 空间 uBlock = 16 uBlock 位置
  每个 uBlock (nominal): 2x2x8 输出槽位
  实际 Cout=4 -> 每 uBlock 最多 2x2x4 = 16 个有效结果

一个 2x2 空间 uBlock，3x3 kernel，stride 1：
  所需 IFM 空间 patch 最大 4x4（内部位置，不含边界裁剪）
  IFM 通道 Cin=3，因此原始 patch 最多 4x4x3 = 48B
  uBlock 需要的有效卷积乘法 = 2x2x4x3x3x3 = 432
```

**边界说明：** SAME padding 下边界 uBlock 的一些 patch 坐标落在 IFM 范围外；不会简单假设 DMA 去读取非法地址。具体 padding 值注入、mask、边界坐标由 IFM/AI 遍历及 DMA 控制落实。这里的 `4×4 patch` 只是数据需求示例，**不等于实际一次 AXI burst 必然传 48B**，也不等于实际 compiler 的 stripe/block 仅包含这个 patch。

### 6.2 进一步按 Cin、kernel 和 Cout 切割

`tsu_traversal` 存在 `ifm_z_div8`（8 通道为组）、`subkernel_x/y`、`ofm_z_ublk`、`ofm_x/y_ublk`，因此可以把计算逻辑抽象为：

```text
for each stripe selected by the compiler:
    for each block in stripe:                   # hardware TSU dispatch
        for each OFM spatial uBlock (2x2):      # traversal order示意，不宣称精确嵌套顺序
            for each OFM depth uBlock (8 lanes):
                reset / reuse accumulators as configured
                for each kernel sub-position (ky,kx):
                    for each Cin group of 8 lanes:
                        fetch activation vector for 2x2 spatial positions
                        decode/load weight vectors for output channels
                        run DPU vector MAC, accumulate partial sums
                combine/reformat partial sums as configured
                feed AO bias-scale-activation, write OFM to SB
```

**必须强调：** 上述 `for` 是逻辑等价伪代码，并非从 RTL 抽取得到的准确循环优先级。源码含多个配合运行的 traversal 状态机，真正执行可 overlap、pipeline、用 `valid/ready` 停顿；需要波形才可确定每个 cycle 的前后次序。Cin=3 会形成不足 8 个有效输入 lane 的尾块。

### 6.3 一个内部 2×2 OFM uBlock 的 Conv2D 计算实例

假设输出左上角坐标 `(oy,ox)=(2,2)`，则覆盖 `(2,2),(2,3),(3,2),(3,3)`。这些位置对应的 IFM 合并覆盖区为 `y=1..4,x=1..4`，尺寸 4×4×3。对于输出通道 oc=0：

```text
O[2,2,0] = B[0]
         + sum(ky=0..2, kx=0..2, ci=0..2)
             IFM[2+ky-1, 2+kx-1, ci] * W[ky,kx,ci,0]
```

- 对一个输出通道和一个空间位置：27 次乘法，归约为一个累加值。
- 对一个 uBlock（2×2×4 有效元素）：共 `16×27=432` 次乘法（理论有效数学运算量）。
- 权重在 4 个空间位置上复用；IFM patch 中的相同数据在多个输出位置和多个输出通道间复用。
- DPU 的一个输入拍最多有 8 个 8-bit multiply lanes，但不能把 27 次乘法简单除以 8 得到实际 cycle 数：权重/activation packing、端口带宽、decode、padding、微循环和流水有效率均会影响周期。

## 7. 具体数据流与控制流

```mermaid
sequenceDiagram
    participant CPU
    participant CC as CC/TSU
    participant DM as DMA
    participant SB as SB SRAM
    participant WD as Weight Decoder
    participant MAC
    participant AO
    participant EXT as External RAM
    CPU->>CC: APB配置 / command queue / start
    CC->>DM: 请求 command stream
    DM->>EXT: AXI Read command
    EXT-->>DM: command words
    DM-->>CC: command valid/data
    CC->>CC: parse stripe/block, traversal
    par IFM read
      CC->>DM: IFM block command
      DM->>EXT: AXI Read IFM
      EXT-->>DM: IFM bursts
      DM->>SB: unpack + write IFM
    and weight/bias prefetch
      CC->>DM: weight OFD / parameter transfer
      DM->>EXT: AXI Read weight stream
      EXT-->>DM: compressed weight data
      DM->>WD: bitstream data
      WD->>WD: decode + double buffer
      DM->>EXT: AXI Read OFMP stream
      EXT-->>DM: bias/scale/shift
      DM->>AO: OFM params stream
    end
    CC->>MAC: block cmd + config selection
    MAC->>SB: Read IFM / possible partial sum
    SB-->>MAC: activation/accum data
    WD-->>MAC: decoded weights
    MAC->>MAC: vector multiply / local accumulation / adder
    MAC-->>AO: completion/partial sum via configured path
    AO->>SB: read accum/intermediate where applicable
    SB-->>AO: input data
    AO->>AO: bias+scale+activation
    AO->>SB: write output to SB
    CC->>DM: OFM block command
    DM->>SB: read packed OFM
    SB-->>DM: output data
    DM->>EXT: AXI Write OFM
    EXT-->>DM: write response
    DM-->>CC: OFM done/complete
    MAC-->>CC: MAC done
    AO-->>CC: AO done
    CC-->>CPU: status / optional interrupt
```

**本图是依赖关系和信息流示意，不保证每条消息依时间线严格串行。** 尤其 `MAC → AO` 不应误解为必有一条可直接传送完整 32-bit 结果的专用简单总线。根据 `ethosu65_mac.sv`、`ethosu65_core.sv`、`ethosu65_ao.sv`，MAC adder/sum 的数据驻留/交接需结合 SB 的 accumulator read/write、AO SBR 通路来看。`

### 7.1 任务并行与资源冲突

| 可重叠工作（架构允许/推断） | 主要依赖 | 可能瓶颈 |
|---|---|---|
| 下一 Block 的 IFM 读取 vs 当前 Block MAC | 目标 SB 空间不能覆盖当前活跃数据 | SB bank 端口冲突、AXI Read 仲裁 |
| 下一 Weight 解码 vs 当前 Weight 计算 | 双权重缓冲可选、buffer 未被消费阻塞 | 压缩权重解码吞吐、bitstream read stall |
| AO 当前块处理 vs MAC 下一块乘累加 | accumulator / output buffer 交接正确，CC dependency 满足 | SB shared port、AO scale stage、blockdep |
| OFM 上一个块写回 vs 下一块计算 | 输出 SB 保留到 DMA 读完成 | AXI write response、OFM pack、SB bandwidth |
| 两个 core 并行运算（当 512 配置启用） | 任务 partition、独立 per-core SB、共享外部通路 | DMA arbitration、memory bandwidth、任务均衡 |

## 8. 为什么这么设计：架构权衡

1. **独立 CMD、IFM、Weight、Bias/Scale、OFM 数据路径。** [RTL] 路径独立存在；[推断] 让数据的生命期/格式不同的问题由各自专用硬件解决，减少 MAC 等待外存。
2. **把压缩权重直接送 WD，而不是常规先搬 SB。** [RTL] Weight stream → WD；[推断] 权重格式和 IFM banked access pattern 相差很大，直接边解码边供给更有效。
3. **片上 SB 共享并分 bank。** [RTL] 包含 IFM、MAC accumulator、AO、DMA 端口；[推断] 可灵活分配中间 buffer，代价是 bank 冲突与编译器分配复杂度。
4. **固定大小 uBlock 与 8 通道乘法向量。** [RTL] 2×2×8 的参数与 8-way DPU；[推断] 保证规则并行计算和权重复用，尾块需要 lane mask，尤其 Cout 不为 8 的整数倍。
5. **在低层用硬件 TSU traversal。** [RTL] 多维计数状态存在；[推断] command stream 压缩成较少的高层指令，不必由 CPU 逐 MAC 发指令。
6. **WD 和 MAC 的双缓冲/两套流控制。** [RTL] 有 buffer0/1、dw0/1、ib0/1、ob0/1；[推断] 主要为了隐藏读取、解码、写回延迟，但是否双缓冲所有数据类型要逐端口核实。
7. **输出后处理独立 AO。** [RTL] bias/scale/shift、sigmoid/LUT、SB writer；[推断] 使定点量化与 MAC 数值路径分离，提高功能覆盖和时钟/门控效率。
8. **分区时钟门控与 MBIST。** [RTL] DMA 各路径、MAC、WD、AO 有 clock gating 和 RAM MBIST；[推断] 面向可量产的低功耗嵌入式 NPU。

## 9. 对自研 NPU / NICE + Register Configuration 的参考价值

此处是**架构借鉴**而不是把 Arm 命令集直接照搬：

- CPU-NPU 前端可使用项目既定的 `nx.npu.config` + 运算触发指令模型；硬件内部仍可使用 CMD / Stripe / Block / uBlock 风格的任务调度。
- `CONFIG` 返回只代表配置合法性/接收情况，不应被解释为整个 Conv2D 已完成；计算完成/错误可通过状态寄存器和中断报告，避免人为追加同步 ACK 指令。
- 大量内部 uOps 不应对应大量 CPU 自定义指令；适合把 tiling、padding、量化、DMA 描述为寄存器任务上下文，并在 NPU 内部硬件展开。
- 是否需要显式搬运 weight/IFM 或让 NPU 自动搬运，应由实际片上 SRAM 组织、DMA 主控能力、跨算子融合计划决定。该参考 RTL 展示了一种 hybrid 方案：IFM 自动搬到 SB、Weight 由独立流送 WD、OFM 从 SB 写回、M2M 支持显式复制。
- 跨算子 `Conv2D → MaxPool` 直通在此代码中**不能仅凭独立 AO/MAC 图推断已经支持完整 producer-consumer bypass**；需要追踪数据是否可在不经外存/SB 中断的情况下被下一个算子读取，及 TSU blockdep 如何触发。

## 10. 进一步需做的 RTL 验证（尚未完成，不把推断称为事实）

- 将 `CFG` 替换为 512-MAC 配置、生成 elaborated instance tree，确认 core count 和物理每 bank RAM 宏。
- 结合 `ethosu65_cc_cmd_parser_pkg.sv` / `cc_reg_pkg.sv` 做 **命令编码→配置位域→模块事件** 的逐字段映射。
- 使用 execution testbench 的真实 command stream，记录一次 Conv2D 的 TSU traversal 次序、IFM/Weight/AO valid-ready、SB 地址，以及 output AXI 时序。
- 对相同 Conv2D 改变 Cout=4/8/9、Cin=3/8/9、Padding、Stride，以确认尾块、mask、broadcast、跨 bank 边界行为。
- 分析 burst size、read buffer、各 SB 端口仲裁公式，给出理论峰值带宽与实际 stall 统计；仅依据 RTL 结构无法得出真实性能数字。
- 单独验证 Bias/Scale 是按 block、stripe 还是输出 depth group 重新读取，不能把“硬件有 OFM 参数流”推导成“每个 2×2 uBlock 必须从 DRAM 读取一遍 bias”。

## 11. 源码定位索引

| 目标 | 文件 |
|---|---|
| 总集成与 AXI/APB | `logical/ethosu65/verilog/ETHOSU65.sv` |
| 每核四大模块 | `logical/ethosu65/verilog/ethosu65_core.sv` |
| 静态资源常量/容量 | `logical/ethosu65/verilog/ethosu65_pkg.sv` |
| Command parser | `logical/ethosu65_cc/verilog/ethosu65_cc_cmd_parser.sv` |
| TSU、多维 traversal | `logical/ethosu65_cc/verilog/ethosu65_cc_tsu*.sv` |
| DMA 外存读写及 M2M | `logical/ethosu65_dma/verilog/ethosu65_dma*.sv` |
| 权重解码、双缓冲 | `logical/ethosu65_wd/verilog/ethosu65_wd*.sv` |
| MAC AI/uBlock/DPU/adder | `logical/ethosu65_mac/verilog/ethosu65_mac*.sv` |
| AO 定点输出/激活 | `logical/ethosu65_ao/verilog/ethosu65_ao*.sv` |
| 多 bank SRAM | `logical/ethosu65_sb/verilog/ethosu65_sb*.sv` |
