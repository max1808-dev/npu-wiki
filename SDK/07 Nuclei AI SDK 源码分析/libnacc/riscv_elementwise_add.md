# riscv_elementwise_add_s8 算子流程

`riscv_elementwise_add_s8()` 是 SDK 中 TFLM INT8 ADD 的 NACC wrapper。它将两个连续存储的 INT8 tensor 相加，按输出量化参数重新量化，并裁剪到融合激活范围。NACC 驱动沿 W 切分超宽输入，wrapper 对整次 Add 只启动一次 NACC。硬件路径按输入 1 的 H/W/C 配置，支持范围受 batch、广播形状和寄存器字段约束。

## TFLM 入口与量化

```mermaid
flowchart TD
    P["PrepareAdd 检查输入和输出类型，保存量化参数"] --> E["每次 Eval 取得 tensor 形状和缓冲区，分析广播"]
    E --> U{"启用 USE_NACC？"}
    U -- 否 --> B{"需要广播？"}
    B -- 是 --> R["TFLM 参考广播内核"]
    B -- 否 --> N["调用按元素数处理的 NMSIS Add"]
    U -- 是 --> G{"GenericBroadcast？"}
    G -- 是 --> R
    G -- 否 --> F{"第一输入归为快速广播？"}
    F -- 是 --> S["交换两个输入及对应量化参数"]
    F -- 否 --> D["左补 1 到 NHWC，确定广播标志"]
    S --> D
    D --> W["调用 SDK 的 s8 wrapper"]
```

1. `PrepareAdd()` 检查两个输入及输出类型一致。INT8 输入 offset 取各自的负 zero point，输出 offset 取输出 zero point，公共左移为 20。令 `S=2×max(scale1,scale2)`，两个输入的实数乘数为 `scale1/S` 和 `scale2/S`，将输入转换到共同的加法尺度。输出实数乘数为 `S/(2^20×scale_out)`，将和转换到输出尺度。三个实数乘数分别编码为整数 multiplier 和 shift。融合激活转换为输出量化域的上下限。准备阶段保存这些参数，供每次推理复用。 [CalculateOpData](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L64) · [PrepareAdd](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L379)
2. `EvalAddQuantizedInt8()` 每次推理读取模型 tensor 形状、运行时缓冲区地址和已保存的量化参数。启用 `USE_NACC` 时，通用广播交给 TFLM 参考内核。第一输入归为快速广播时，交换数据指针及对应 offset、multiplier、shift，使较小的一侧进入第二操作数通路。然后把形状左补 1 到四维 NHWC，根据第二输入的 H/W/C 选广播标志。未启用 `USE_NACC` 时，有广播走参考内核，同形状使用按元素数处理的 NMSIS 接口。 [s8 Eval](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L124)

| 标志 | 第二输入的典型 H/W/C | 行为 |
|---:|---|---|
| -1 | H,W,C | 同形状相加 |
| 0 | 1,1,C | 各空间位置复用通道向量 |
| 1 | 1,W,C | 沿 H 复用 |
| 2 | H,1,C | 沿 W 复用 |
| 3 | 1,1,1 | 复用标量 |
| 4 | 1,W,1 | 沿 H、C 复用 |
| 5 | H,1,1 | 沿 W、C 复用 |
| 6 | H,W,1 | 沿 C 复用 |

表中按 N=1 举例。形状检测按输入 2 的维度是否等于 1，驱动按标志选择广播寄存器及第二输入的 DMA 参数。 [标志选择](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L173) · [驱动广播配置](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L946)

## NACC 提交与 CPU 回退

```mermaid
flowchart TD
    W["读取两输入的元素数，调用计数加 1"] --> A{"启用 NACC_ELEMENT_ADD_ALT？"}
    A -- 否 --> C{"广播标志为 -1？"}
    A -- 是 --> H["按编译条件切换 NACC0 复位，配置 H/W/C 和三个缓冲区"]
    H --> B{"广播标志大于 0？"}
    B -- 是 --> Z["nacc_num 设为 0"]
    B -- 否 --> Q["nacc_num 取 BASIC_BROADCAST_NUM"]
    Z --> D{"nacc_num 为 0 或 H 不大于 BASIC_BROADCAST_NUM？"}
    Q --> D
    D -- 是 --> M["nacc_mode 设为 0"]
    D -- 否 --> P["nacc_mode 设为 2"]
    M --> I["配置量化，刷新并关闭 DCache，调用 NACC_Init"]
    P --> I
    I --> T["驱动计算 W 切分、通道批次和 DMA 参数"]
    T --> K{"初始化成功？"}
    K -- 否 --> C
    C -- 是 --> L["按输入 1 元素数线性读取两输入"]
    C -- 否 --> S["按输入 1 NHWC 遍历，输入 2 单例维取索引 0"]
    L --> F["逐元素量化相加，裁剪并写回"]
    S --> F
    K -- 是 --> J["打开传输完成中断并启动 NACC"]
    J --> U{"完成标志已置位？"}
    U -- 否 --> U
    U -- 是 --> V["清标志并开启 DCache"]
    F --> R["返回成功"]
    V --> R
```

1. wrapper 的整个定义由 `USE_NACC` 控制。示例 Makefile 在 `USE_NACC_ALT=1` 时同时定义 `USE_NACC`、`NACC_ELEMENT_ADD_ALT`，并设 `BASIC_BROADCAST_NUM=0`。硬件分支中的层计数为无符号类型，与 0 比较的条件恒成立。只有定义 `MISC_HAS_NACC0_RST` 才切换复位控制。 [示例构建](../examples/Makefile.common#L1) · [wrapper 入口](riscv_elementwise_add_s8.c#L112)
2. 输入 1、输入 2 和输出分别挂到 `InFm`、`Kernel`、`OutFm`，供驱动设置 DMA 地址。输入和输出都按输入 1 的 H/W/C 配置。输入输出采用 s8 格式，padding 为 0，bias 关闭。标志大于 0 时限制 `nacc_num=0`，其余使用 `BASIC_BROADCAST_NUM`。当该配置非零且 H 大于它时，`nacc_mode=2` 按 H 分配行组。示例值为 0，因此选择模式 0。 [尺寸、广播与量化配置](riscv_elementwise_add_s8.c#L126)
3. wrapper 配好两套输入量化和输出量化，再刷新并关闭 DCache。驱动初始化通过 MMIO 写入 DMA 基址、量化和切分配置。成功后打开完整传输中断，`NACC_FcnStart()` 选择 ADD、开启输入量化并启动。中断处理程序置完成标志，wrapper 退出忙等、清标志并开启 DCache。这条路径每次推理重新配置寄存器。C 源码可确认寄存器写操作，CPU 指令和总线事务需通过反汇编或硬件观测核实。 [wrapper 提交](riscv_elementwise_add_s8.c#L198) · [驱动初始化](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L26) · [ADD 启动](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L99) · [完成中断](system_setup.cc#L15)
4. 关闭 `NACC_ELEMENT_ADD_ALT` 或初始化返回非零时走标量路径。无广播按输入 1 元素数线性读取。广播按输入 1 的 NHWC 坐标遍历，输入 2 的单例维索引取 0。每个输入先加 offset、左移、requantize，再将二者相加并按输出参数 requantize，随后加输出 zero point、裁剪到激活上下限并写回 INT8。 [标量流程](riscv_elementwise_add_s8.c#L256)

## W 切分和 DMA 边界

```mermaid
flowchart TD
    A["ADD 驱动从候选片宽 250 开始"] --> B{"输入或输出 W 不大于候选片宽？"}
    B -- 是 --> C["配置整行，额外切片数为 0"]
    B -- 否 --> D["计算额外切片数和末片宽，整除时末片为完整片"]
    C --> E{"片宽对应的内存基址小于量化内存基址？"}
    D --> E
    E -- 否 --> X["缩小候选片宽继续尝试，最终越界则返回 -1"]
    X --> B
    E -- 是 --> H["按 nacc_mode 配置 H 行组和跨度"]
    H --> F["按 C 和广播标志配置 DMA 传输长度及批次"]
    F --> G["写入切分、行跨度和片间偏移寄存器"]
```

驱动 ADD 分支尝试候选片宽 250。对 wrapper 提交的等输入输出宽度，合法正 W 在该候选值上即可满足片宽内存基址小于 511 的检查。W≤250 时传整行，W>250 时额外切片数为 `ceil(W/250)-1`，末片宽为余数，整除时取 250。没有窗口重叠，padding 保持为零。H 行组由广播配置决定，DMA 根据 C 设置跨度和传输长度，通道批次数为 `ceil(C/64)`。驱动将这些参数写入寄存器，NACC 按配置执行，CPU 无需逐片重设地址或再次启动。 [W 和 H 切分](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L864) · [通道与 DMA](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L932) · [切分寄存器](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L1080)

同形状 `[1,4,601,64]` 的 s8 Add，每行切成 `250+250+101`，额外切片数为 2。整行跨度是 38,464 字节，输入片间偏移是 16,000 字节，末片传输长度为 6,464 字节。驱动保留整块缓冲区的 DMA 基址及完整输出行跨度，四行由一次提交处理。

额外切片数字段只有 8 位。W=64,000 时额外切片数为 255。W=64,001 时计算结果为 256，写入字段后截断为 0，驱动没有据此自动回退。超限后的输出与中断行为需要上板验证。s8 文件中的 `findClosestFactors()` 未参与执行，`MAX_CHANEL=2048` 没有约束 s8 通道数。 [寄存器字段](../../../SoC/ns_core0/Common/Include/ns_nacc.h#L855) · [s8 因子分解定义](riscv_elementwise_add_s8.c#L54)

## 形状与错误处理限制

- 硬件提交只配置一次 H/W/C。对同形状 `[2,28,28,32]` 输入，wrapper 会尝试提交一份 `28×28×32` 配置，没有 batch 循环或自动回退。标量同形状分支按包含 N 的元素数执行。NACC 调用方固定扩展到四维，超过四维也没有显式回退。 [调用方形状处理](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L154) · [wrapper 尺寸配置](riscv_elementwise_add_s8.c#L112)
- 快速广播分类可以包含两边各沿不同轴扩展的情形。例如 `[1,1,5,8] + [1,4,1,8]` 应输出 `[1,4,5,8]`。此时本地调用方选标志 2，wrapper 仍以输入 1 配置 H=1，标量路径也只遍历输入 1，存在输出不完整的问题。 [广播分类](../tensorflow/lite/kernels/internal/reference/process_broadcast_shapes.h#L46) · [标量遍历](riscv_elementwise_add_s8.c#L262)
- 驱动检查发现非法 `nacc_num` 等配置时返回错误，wrapper 回退到 CPU。失败发生在关闭 DCache 之后，回退跳过重新开启 DCache 的代码。若提交成功但完整传输中断未置位，忙等无超时。 [驱动检查](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L328) · [回退与等待](riscv_elementwise_add_s8.c#L198)

## 与同 SDK 的 s16 Add 对照

s16 的 TFLM 入口要求两个输入和输出的 zero point 都为 0，公共左移为 15，广播直接走参考内核。同形状时只把扁平元素数交给 wrapper。s16 wrapper 调用 `findClosestFactors()` 构造 H/W/C，设置 s16 输入输出格式，并进入同一个驱动切分分支。例如同样是 8192 个元素，s8 的 `[1,1,256,32]` 按模型 W 切成 `250+6`，s16 则构造 `H=2,W=2,C=2048`，无需 W 切分。s16 找不到满足 `A×A×C=N` 且 `C≤2048` 的解时会保留 `1×1×1`，调用点没有因此回退。 [s16 TFLM 路径](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L254) · [zero point 校验](../tensorflow/lite/micro/kernels/nmsis_nn/add.cc#L404) · [s16 因子分解](riscv_elementwise_add_s16.c#L59) · [s16 硬件配置](riscv_elementwise_add_s16.c#L110)
