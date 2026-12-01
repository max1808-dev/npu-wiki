# AVG_POOL（平均池化）算子详解

## 1. 概述

Average Pooling（平均池化）对输入特征图（Feature Map）的局部区域求平均值，用一个数代表该区域。通常用于空间降采样、平滑局部响应和减少后续计算及数据搬运量。

例如，NHWC 布局下 `[1,8,8,3]` 经 2×2 池化、步长 2 后变为 `[1,4,4,3]`。每个 Channel 独立计算，不混合通道，不需要可学习的权重或 Bias。

## 2. 基本计算原理

输入单通道 4×4 特征图，Kernel=2×2，Stride=2，Padding=VALID：

```text
输入                         输出
┌───────┬───────┐
│ 1   2 │ 3   4 │
│ 5   6 │ 7   8 │            3.5   5.5
├───────┼───────┤    ───▶
│ 9  10 │11  12 │           11.5  13.5
│13  14 │15  16 │
└───────┴───────┘
```

| 输出位置 | 输入窗口 | 计算 | 结果 |
|---|---|---|---:|
| (0,0) | 1,2,5,6 | 14/4 | 3.5 |
| (0,1) | 3,4,7,8 | 22/4 | 5.5 |
| (1,0) | 9,10,13,14 | 46/4 | 11.5 |
| (1,1) | 11,12,15,16 | 54/4 | 13.5 |

元素数量从 16 降至 4，减少 75%。这里使用浮点计算说明原理，INT8 输出需要取整。

## 3. 多通道计算

假设输入为 `[1,4,4,3]`，即 N=1、H=4、W=4、C=3。每个通道分别计算：

```text
Channel 0              Channel 1              Channel 2
 1  2  3  4            10  20  30  40         2 2 4 4
 5  6  7  8            50  60  70  80         2 2 4 4
 9 10 11 12            90 100 110 120         6 6 8 8
13 14 15 16           130 140 150 160         6 6 8 8
     ↓                       ↓                    ↓
 3.5  5.5               35  55                2 4
11.5 13.5              115 135                6 8
```

输出为 `[1,2,2,3]`，48 个元素变为 12 个。上例数值用于浮点演示，不代表 INT8 范围。

数学表达式：

$$
Y[n,y,x,c]=\frac{1}{K_{y,x}}\sum_{(i,j)\in W(y,x)}X[n,i,j,c]
$$

其中 $W(y,x)$ 是输出位置对应的有效输入窗口，$K_{y,x}$ 是有效元素数。输入和输出的通道索引 c 相同。

## 4. 算子参数

以 TensorFlow Lite 的 `AVERAGE_POOL_2D` 为例：

| 参数 | 含义 | 示例 |
|---|---|---|
| filter_height | 窗口高度 | 2 |
| filter_width | 窗口宽度 | 2 |
| stride_h | 垂直步长 | 2 |
| stride_w | 水平步长 | 2 |
| padding | 边界处理 | SAME / VALID |
| fused_activation_function | 输出融合激活 | NONE / RELU / RELU6 |

Tensor 属性另外包含 shape、type、scale、zero_point 等。Kernel 是窗口大小，并非可学习卷积权重。标准 Pool2DOptions 没有 dilation 或 bias 参数。

### 4.1 Kernel 与 Stride

2×2 窗口最多包含 4 个元素；3×3 窗口最多包含 9 个元素。Stride 决定窗口移动距离。

同样的 4×4 输入，2×2 窗口、VALID：

```text
Stride=1，输出 3×3        Stride=2，输出 2×2
 3.5  4.5  5.5            3.5  5.5
 7.5  8.5  9.5           11.5 13.5
11.5 12.5 13.5
```

Stride 小于 Kernel 时窗口重叠，可以复用输入数据；Stride 大于 Kernel 时可能跳过部分输入。

### 4.2 Padding 与输出形状

对于单个空间维度，输入大小 I、窗口大小 F、步长 S：

$$
O_{VALID}=\left\lfloor\frac{I-F}{S}\right\rfloor+1
$$

$$
O_{SAME}=\left\lceil\frac{I}{S}\right\rceil
$$

VALID 公式适用于窗口可以合法落在输入内的情况。高度和宽度分别计算。SAME 所需总 padding 为：

$$
P=\max(0,(O-1)S+F-I)
$$

前侧 padding 为 floor(P/2)，后侧为剩余部分。以 5×5 输入、2×2 窗口、Stride=2 为例，VALID 输出 2×2，SAME 输出 3×3。

### 4.3 SAME 边界的除数

TFLite 平均池化不将边界外的 padding 元素计入除数。

```text
窗口覆盖范围：
┌─────┬─────┐
│  6  │  8  │  有效输入
├─────┼─────┤
│ PAD │ PAD │  边界外
└─────┴─────┘
正确：(6+8)/2 = 7
错误：(6+8+0+0)/4 = 3.5
```

在上面的 5×5 示例中，SAME 的有效元素数量分布为：

```text
4 4 2
4 4 2
2 2 1
```

硬件不能对所有窗口固定除以 4，否则边界计算错误。

## 5. AVG_POOL、MAX_POOL 与 Conv2D 对比

例如窗口 `[1,2;3,10]`：AVG_POOL=(1+2+3+10)/4=4，MAX_POOL=10。

| 特性 | AVG_POOL | MAX_POOL | 普通 Conv2D |
|---|---|---|---|
| 核心计算 | 求和、除法 | 比较取最大值 | 乘加、Bias |
| 侧重点 | 区域平均响应 | 区域最强响应 | 学习特征 |
| 可学习权重 | 无 | 无 | 有 |
| 跨通道累加 | 无 | 无 | 通常有 |
| 输出通道 | 等于输入通道 | 等于输入通道 | 由 Filter 数决定 |
| 计算硬件 | 加法器、缩放单元 | 比较器 | MAC 阵列 |

若输入 8×8×3：

| 算子 | 配置 | 输出 | 权重数量 |
|---|---|---|---:|
| Conv2D | 3×3，4 个 Filter，SAME，Stride=1 | 8×8×4 | 108（另有 4 个 Bias，若启用） |
| AVG_POOL | 2×2，Stride=2 | 4×4×3 | 0 |
| MAX_POOL | 2×2，Stride=2 | 4×4×3 | 0 |

例如局部区域只有中心元素为 9，其余八个为 0，MAX_POOL 输出 9，而 AVG_POOL 输出 1。前者保留强响应，后者平滑局部变化；两者没有普遍的优劣关系。

## 6. Global Average Pooling（GAP）

GAP 对每个通道的整个空间区域求平均：

$$
Y[n,c]=\frac{1}{HW}\sum_{h=0}^{H-1}\sum_{w=0}^{W-1}X[n,h,w,c]
$$

```text
[1,8,8,32] → Global Average Pooling → [1,1,1,32]
```

也可以根据框架配置去掉空间维度，输出 `[1,32]`。每个通道的 64 个值变成一个值，常用于分类网络最后几层。TFLite 中可能表示为 `MEAN` 或 `AVERAGE_POOL_2D`，取决于转换与图优化。

## 7. INT8 量化计算

### 7.1 量化参数

实数与量化整数的关系：

$$
r=s(q-z)
$$

TFLite INT8 AVERAGE_POOL_2D 要求输入和输出使用相同的 scale 和 zero_point。因此平均操作可直接在整数域完成，不必逐个反量化：

$$
q_{out}=\operatorname{Round}\left(\frac{\sum_i q_i}{K}\right)
$$

例如 `[10,20,30,41]` 累加为 101，除以 4 得 25.25，取整输出 25。

### 7.2 舍入、累加与激活

TFLite 整数参考实现使用对称的最近整数舍入（恰好一半时远离零）。例如 +2.5→+3，-2.5→-3。实现时需核对目标 TFLM 版本及实际 kernel。

```cpp
// 示意：K > 0，使用 C++ 整数除法向零截断语义
int32_t avg = (sum >= 0) ? (sum + K / 2) / K
                         : (sum - K / 2) / K;
```

输出还需按数据类型及融合激活范围 clamp。INT8 ReLU 的实数零对应 zero_point，而非一定等于整数 0。

累加器需要足够位宽。K 个 INT8 数的最小和为 -128K，最大和为 127K；例如 3×3 池化需要至少 12 位有符号累加器（不含额外舍入裕量），通常使用 INT32。GAP 的窗口可能更大，应单独检查溢出。

## 8. TensorFlow 与 TFLite 模型表示

### 8.1 TensorFlow 示例

```python
import tensorflow as tf
x = tf.reshape(tf.range(1, 17, dtype=tf.float32), [1,4,4,1])
y = tf.nn.avg_pool2d(x, ksize=[2,2], strides=[2,2], padding='VALID')
print(y.numpy().reshape(2,2))
```

### 8.2 FlatBuffer Schema

```text
table Pool2DOptions {
  padding: Padding;
  stride_w: int;
  stride_h: int;
  filter_width: int;
  filter_height: int;
  fused_activation_function: ActivationFunctionType;
}
```

逻辑结构示例（不是实际 FlatBuffer 二进制）：

```yaml
OperatorCode: AVERAGE_POOL_2D
Operator:
  inputs: [0]
  outputs: [1]
  builtin_options_type: Pool2DOptions
  builtin_options:
    padding: VALID
    stride_w: 2
    stride_h: 2
    filter_width: 2
    filter_height: 2
    fused_activation_function: NONE
Tensor0:
  shape: [1, 8, 8, 3]
  type: INT8
  scale: 0.1
  zero_point: -5
Tensor1:
  shape: [1, 4, 4, 3]
  type: INT8
  scale: 0.1
  zero_point: -5
```

实际 Operator 通过 opcode_index 引用 OperatorCode 表；Tensor 通过索引引用量化信息和 buffer 等结构。

## 9. 自研 NPU 硬件实现

```mermaid
flowchart TD
    A[Input SRAM] --> B[Window Generator]
    B --> C[Accumulator]
    B --> D[Valid Element Counter]
    C --> E[Average / Scaling Unit]
    D --> E
    E --> F[Activation / Clamp]
    F --> G[Output SRAM]
```

| 模块 | 功能 |
|---|---|
| Input SRAM | 存放输入 Feature Map |
| Window Generator | 根据窗口、步长和 padding 生成地址及有效标记 |
| Accumulator | 对每个通道的有效元素累加 |
| Valid Element Counter | 计算当前窗口有效元素数量 |
| Average / Scaling | 除法、定点舍入 |
| Activation / Clamp | 融合激活和输出范围限制 |
| Output SRAM | 保存结果 |

### 9.1 硬件设计考虑

| 设计问题 | 考虑内容 |
|---|---|
| Kernel | 最大窗口尺寸，是否支持非方形窗口、GAP |
| Stride | 独立 H/W 步长及支持范围 |
| Padding | SAME/VALID、有效区域和可变除数 |
| Data Type | INT8、UINT8、INT16、FP16 等 |
| Accumulator | 位宽及溢出保护 |
| Division | 除法器或倒数乘法与移位，必须满足舍入精度 |
| Parallelism | 同时处理多少 Channel 或窗口 |
| Memory Layout | NHWC 与内部布局、通道对齐 |
| DMA / Tiling | 重叠窗口数据复用、跨 Tile 边界处理 |
| Fusion | 与 Conv2D 等算子连接，减少中间结果写回 |

### 9.2 是否需要独立硬件？

不一定。可以考虑三种方案：

| 方案 | 优点 | 限制 |
|---|---|---|
| 独立池化单元 | 控制简单，可与 MAC 并行 | 增加面积 |
| 复用 MAC/累加及缩放单元 | 节省计算资源 | 需要窗口控制、有效计数与调度支持 |
| 转换为固定权重 Depthwise Conv2D | 可利用已有卷积路径 | SAME 边界、量化权重精度和舍入可能不等价 |

固定窗口且有效元素数为 2 的幂时，可以使用移位配合舍入修正；例如 2×2 完整窗口除以 4。3×3 完整窗口除以 9，可使用倒数乘法，但应验证整个输入范围的结果。边界有效元素数量可变，不能总用固定缩放系数。

对于固定功能嵌入式 NPU，建议先评估复用现有累加与缩放单元，并测量 SRAM/DMA 带宽及算子融合收益，再决定是否增加独立单元。这是架构建议，并非已验证的具体硬件结论。

### 9.3 图编译器与 Runtime

```text
原始 TensorFlow 模型
    ↓ TFLite Converter
TFLite 标准模型（AVERAGE_POOL_2D）
    ↓ 目标 NPU 图编译器
硬件能力检查 → CPU/NPU 划分 → Tiling / 内存规划
    ↓
目标优化模型（NPU 子图及命令、CPU 算子）
    ↓ TFLM Runtime + NPU Driver
NPU 执行
```

图编译器应检查窗口、步长、形状、数据类型、量化参数及激活限制。满足硬件能力时可将 AVG_POOL 编入 NPU 子图，与相邻算子联合调度；否则由 CPU kernel 执行。NPU 命令可以采用寄存器配置或 Command Stream，取决于硬件接口。标准 TFLite 算子本身没有指定 CPU/NPU 执行位置的属性。

### 9.4 验证建议

| 测试项 | 示例 |
|---|---|
| 基本功能 | 2×2、3×3 窗口 |
| 非方形窗口 | 2×3、不同 H/W 步长 |
| 重叠窗口 | Kernel=3，Stride=1 |
| SAME 边界 | 5×5 输入，Kernel=2，Stride=2 |
| 多通道 | C=1、3、非硬件对齐的 C |
| INT8 极值 | -128、127、正负混合 |
| 舍入 | ±2.5、非整数均值 |
| 量化参数 | 非零 zero_point、相同输入输出 scale |
| 激活 | NONE、RELU、RELU6 |
| GAP | 大窗口、累加溢出检查 |
| Tiling | 跨 Tile 窗口、边缘块 |
| 融合 | Conv2D → AVG_POOL 与非融合结果对比 |

以实际目标版本 TFLM reference kernel 为基准进行逐元素对比；INT8 目标可要求 bit-exact，并单独统计性能和搬运量。

## 10. 总结

AVG_POOL 是独立处理每个通道的空间平均操作，没有可学习权重或 Bias。主要参数是 Kernel、Stride、Padding 和融合激活。与 MAX_POOL 相比，它保留平均响应而非峰值；与 Conv2D 相比，不需要普通卷积的跨通道乘加。

NPU 实现的重点是有效元素计数、整数舍入、累加位宽、窗口数据复用和算子融合。尤其需要确保 SAME 边界以及 INT8 结果与目标 TFLM 实现一致。

## 11. 参考资料

- [TensorFlow tf.nn.avg_pool2d](https://www.tensorflow.org/api_docs/python/tf/nn/avg_pool2d)
- [LiteRT 8-bit Quantization Specification](https://ai.google.dev/edge/litert/models/quantization_spec)
- [TensorFlow Lite FlatBuffer Schema](https://github.com/tensorflow/tensorflow/blob/master/tensorflow/compiler/mlir/lite/schema/schema.fbs)
- [TFLite Micro 源代码](https://github.com/tensorflow/tflite-micro)

本文以标准 TFLite 二维池化语义为基准，硬件部分为通用设计分析；未针对某一具体 NPU RTL 或固定版本 TFLM 进行实测。参考链接未在本次整理中重新在线核验。
