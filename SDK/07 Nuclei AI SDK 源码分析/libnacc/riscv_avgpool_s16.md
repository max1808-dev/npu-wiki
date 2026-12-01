# riscv_avgpool_s16 算子流程

`riscv_avgpool_s16()` 对 INT16 特征图逐通道执行二维平均池化。TFLM 把输入、输出尺寸和池化参数传给它。算子按 HWC 布局处理一张特征图，直接写入 `dst`，标量路径不使用 `ctx`。参见 [TFLM 调用入口](../tensorflow/lite/micro/kernels/nmsis_nn/pooling.cc#L73) 和 [算子入口](riscv_avgpool_s16.c#L61)。

## 入口、硬件执行与回退

整个函数受 `USE_NACC` 编译开关控制。下图从函数已编译并被调用开始。实际条件中的 `avg_pool_s16_layer_num >= 0` 对无符号计数器恒成立。图省略了默认关闭的调试打印。

```mermaid
flowchart TD
    A(["调用 riscv_avgpool_s16"]) --> B["读取输入输出高宽、通道数<br/>读取窗口、步长、padding 和激活范围<br/>调用计数加 1"]
    B --> C{"编译时启用 NACC_AVGPOOL_ALT？"}
    C -- 否 --> CPU["执行 CPU 标量流程<br/>见下一张图"]
    C -- 是 --> D{"窗口高和宽均为 2？"}
    D -- 否 --> CPU
    D -- 是 --> E["若启用 MISC_HAS_NACC0_RST<br/>切换 NACC0 复位控制"]
    E --> F["配置 NACC_POOLING_AVG<br/>设置输入输出地址和尺寸<br/>设置窗口、步长、padding、激活范围"]
    F --> G["设定 INT16 输入和输出<br/>关闭 bias 和额外量化<br/>nacc_mode 设为 0"]
    G --> H["刷新并失效 DCache<br/>关闭 DCache"]
    H --> I["调用 NACC_Init<br/>HAL 配置寄存器及 DMA"]
    I --> J{"初始化成功？"}
    J -- 否 --> K["打印回退信息<br/>跳转时 DCache 仍关闭"]
    K --> CPU
    J -- 是 --> L["使能传输完成中断<br/>调用 NACC_FcnStart"]
    L --> M{"完成标志已置位？"}
    M -- "否，继续忙等" --> M
    M -- 是 --> N["清零完成标志<br/>开启 DCache"]
    N --> O(["返回 RISCV_NMSIS_NN_SUCCESS"])
```

完成标志由中断处理代码置位，忙等没有超时。初始化失败会绕过开启 DCache 的代码，CPU 路径返回时也不会恢复它。参见 [硬件路径与回退](riscv_avgpool_s16.c#L84) 和 [中断处理](system_setup.cc#L24)。

## CPU 标量循环

`oy`、`ox`、`c` 分别是输出行、输出列和通道。内层的 `ky`、`kx` 扫描输入窗口，每次只读当前通道。流程对应 [scalar_handler](riscv_avgpool_s16.c#L187)。

```mermaid
flowchart TD
    A(["进入 scalar_handler"]) --> Y0["oy = 0"]
    Y0 --> Y{"oy 小于输出高度？"}
    Y -- 否 --> OK(["返回 RISCV_NMSIS_NN_SUCCESS"])
    Y -- 是 --> X0["ox = 0"]
    X0 --> X{"ox 小于输出宽度？"}
    X -- 否 --> Y1["oy 加 1"] --> Y
    X -- 是 --> C0["c = 0"]
    C0 --> C{"c 小于通道数？"}
    C -- 否 --> X1["ox 加 1"] --> X
    C -- 是 --> W["sum = 0，count = 0<br/>y0 = oy × stride_y − pad_y<br/>x0 = ox × stride_x − pad_x"]
    W --> KY0["ky = y0"]
    KY0 --> KY{"ky 小于 y0 + kernel_y？"}
    KY -- 是 --> KX0["kx = x0"]
    KX0 --> KX{"kx 小于 x0 + kernel_x？"}
    KX -- 否 --> KY1["ky 加 1"] --> KY
    KX -- 是 --> B{"输入坐标 ky、kx 在图像内？"}
    B -- 是 --> S["累加 src 中的 (ky, kx, c)<br/>count 加 1"]
    B -- "否，跳过 padding" --> KX1["kx 加 1"]
    S --> KX1 --> KX
    KY -- "否，窗口扫描完成" --> Z{"count 等于 0？"}
    Z -- 是 --> ERR(["返回 RISCV_NMSIS_NN_ARG_ERROR"])
    Z -- 否 --> Q{"sum 大于 0？"}
    Q -- 是 --> P["avg = (sum + count / 2) / count"]
    Q -- 否 --> R["avg = (sum − count / 2) / count"]
    P --> CL["将 avg 裁剪到激活范围"]
    R --> CL
    CL --> OUT["写入 dst 中的 (oy, ox, c)"]
    OUT --> C1["c 加 1"] --> C
```

输入下标为 `(ky * input_x + kx) * ch_src + c`，输出下标为 `(oy * output_x + ox) * ch_src + c`。分母只统计图像内的元素。整数平均值舍入到最近整数，恰好一半时远离零，例如有效值 `-2` 和 `-3` 得到 `-3`，随后才裁剪。参见 [边界判断、舍入与写回](riscv_avgpool_s16.c#L194)。

## 限制与不足

| 限制 | 触发条件与后果 |
| --- | --- |
| 硬件仅接收 `2×2` 窗口 | 未定义 `NACC_AVGPOOL_ALT` 或窗口尺寸不是 `2×2`，直接走 CPU。CPU 对每个输出扫描整个窗口，耗时随窗口面积和输出元素数增长。[硬件入口](riscv_avgpool_s16.c#L85) |
| 池化没有宽度 tiling | HAL 使用整行宽，通道传输按 `ceil(C / 64)` 配置批次。若 `kernel_h × input_w > 511`，初始化失败并回退。例如 `2×2` 池化遇到输入宽度 `256` 时触发这项检查。[HAL 池化分支](../../../SoC/ns_core0/Common/Source/Drivers/ns_nacc.c#L687) |
| 初始化失败后 DCache 仍关闭 | 调用先关闭 DCache，再调用 `NACC_Init()`。初始化失败时直接跳到标量代码，绕过恢复缓存的语句。[初始化与回退](riscv_avgpool_s16.c#L137) |
| 硬件完成等待没有超时 | 如果中断一直未置位 `full_trans_done_flg`，函数就一直忙等，无法返回或回退。[完成等待](riscv_avgpool_s16.c#L145) |
| CPU 累加和舍入可能溢出 | 累加器是 `int`。以 32 位 `int` 为例，若一个窗口包含 `256×256` 个 `-32768`，累加和达到 `INT32_MIN`，随后 `sum - count / 2` 就会溢出。[累加与舍入](riscv_avgpool_s16.c#L194) |
| 空窗口可能留下部分输出 | 当某个输出窗口没有覆盖任何有效输入时，CPU 立即返回 `RISCV_NMSIS_NN_ARG_ERROR`。之前已计算的输出仍留在 `dst`。[错误返回与写回](riscv_avgpool_s16.c#L208) |

## 与 s8 的区别

两者的控制流、舍入公式和宽度分块策略相同。s16 每元素 2 字节，硬件输入输出格式字段均为 `1`，CPU 累加器仍为 `int`。[s8 对照](riscv_avgpool_s8.c#L124) · [s16 格式](riscv_avgpool_s16.c#L124)
