# MAX_POOL（最大池化）算子详解

## 1. 概述

Max Pooling（最大池化）对输入特征图（Feature Map）的局部区域取最大值，用该区域最强的激活响应代表整个区域。通常用于空间降采样、保留显著特征以及减少后续计算和数据搬运量。

例如 NHWC 布局下 `[1,8,8,3]` 经过 2×2 池化、Stride=2、VALID Padding，输出为 `[1,4,4,3]`。每个 Channel 独立计算，不混合通道，也不需要可学习的 Weight 或 Bias。

MAX_POOL 不是简单地隔行隔列取样，而是先比较窗口内的所有有效元素，再选择最大值。

## 2. 基本计算原理

输入单通道 4×4 特征图，Kernel=2×2，Stride=2，Padding=VALID：

```text
输入                         输出
┌───────┬───────┐
│ 1   2 │ 3   4 │
│ 5   6 │ 7   8 │             6   8
├───────┼───────┤    ───▶
│ 9  10 │11  12 │            14  16
│13  14 │15  16 │
└───────┴───────┘
```

| 输出位置 | 输入窗口 | 计算 | 结果 |
|---|---|---|---:|
| (0,0) | 1,2,5,6 | max(1,2,5,6) | 6 |
| (0,1) | 3,4,7,8 | max(3,4,7,8) | 8 |
| (1,0) | 9,10,13,14 | max(9,10,13,14) | 14 |
| (1,1) | 11,12,15,16 | max(11,12,15,16) | 16 |

16 个元素变成 4 个，数据量减少 75%（元素类型相同）。每个完整窗口用 3 次二元比较即可得到结果，不需要乘法、加法或除法。

实际特征并不总是按大小排列：

```text
 1  9  2  3
 4  2  8  1       9  8
 7  1  0  6  -->  7  6
 3  5  4  2
```

最大值可以出现在窗口的任意位置。标准 MAX_POOL 输出最大值，不输出其坐标。

### 2.1 为什么要取最大值？

卷积输出的某个 Channel 通常代表某种学习到的特征响应。例如局部区域只有一个强响应：

```text
0 0 0
0 9 0
0 0 0
```

MAX_POOL=9，而 AVG_POOL=1。MAX_POOL 保留了强响应，即便强响应在同一个窗口内发生小幅位移，池化结果也可能不变。但它会丢失精确空间位置及其他响应，也可能保留噪声峰值；并不是对所有任务都更优。

## 3. 多通道计算

假设输入 `[1,4,4,3]`（N、H、W、C）。三个通道分别计算：

```text
Channel 0              Channel 1              Channel 2
 1  2  3  4            10  20  30  40         2 2 4 4
 5  6  7  8            50  60  70  80         2 2 4 4
 9 10 11 12            90 100 110 120         6 6 8 8
13 14 15 16           130 140 150 160         6 6 8 8
     ↓                       ↓                    ↓
 6  8                   60  80                2 4
14 16                  140 160                6 8
```

输出为 `[1,2,2,3]`，48 个元素变成 12 个。此例为一般数值演示，并非 INT8 数据。

数学表达式：

$$
Y[n,y,x,c]=\max_{(i,j)\in W(y,x)} X[n,i,j,c]
$$

其中 W 是输出位置对应的有效输入窗口，c 为通道索引。同一个输出元素只依赖同一个输入通道。

NHWC 存储中，同一空间位置的各 Channel 连续排列，元素偏移为 `((n*H+h)*W+w)*C+c`。硬件可以一次读取多个 Channel，使用多个独立比较器并行计算，但不能把这些 Channel 相互比较后只保留一个最大值。

## 4. 算子参数

以 TFLite 的 `MAX_POOL_2D` 为例：

| 参数 | 含义 | 示例 |
|---|---|---|
| filter_height | 窗口高度 | 2 |
| filter_width | 窗口宽度 | 2 |
| stride_h | 垂直步长 | 2 |
| stride_w | 水平步长 | 2 |
| padding | 边界处理 | SAME / VALID |
| fused_activation_function | 输出融合激活 | NONE / RELU / RELU6 |

Tensor 另外包含 shape、type、scale、zero_point 等。Kernel 仅指窗口大小，不是权重；标准 Pool2DOptions 没有 dilation 或 bias 字段。

### 4.1 Kernel 与 Stride

同样的 4×4 输入（1~16），Kernel=2×2，VALID：

```text
Stride=1，输出 3×3       Stride=2，输出 2×2
 6  7  8                  6  8
10 11 12                 14 16
14 15 16
```

Stride 小于 Kernel 时窗口重叠，可复用输入；Stride 等于 Kernel 时窗口互不重叠；Stride 大于 Kernel 时可能跳过部分输入。池化并不必然降低空间尺寸，例如 SAME、Stride=1 时尺寸不变。

### 4.2 Padding 与输出形状

对单个空间维度，输入 I、窗口 F、步长 S：

$$
O_{VALID}=\left\lfloor\frac{I-F}{S}\right\rfloor+1
$$

$$
O_{SAME}=\left\lceil\frac{I}{S}\right\rceil
$$

VALID 公式用于有合法完整窗口的情形，高度和宽度分别计算。SAME 的总 padding 与前后分配：

$$
P=\max(0,(O-1)S+F-I)
$$

$$
P_{before}=\lfloor P/2\rfloor,\qquad P_{after}=P-P_{before}
$$

例如输入 5×5，Kernel=2×2，Stride=2，VALID 输出 2×2，SAME 输出 3×3。SAME 在底部和右侧各增加一个虚拟边界位置。

### 4.3 SAME Padding 的关键：不能用零填充参与比较

输入是全负值的 3×3 特征图，Kernel=2×2，Stride=2，SAME：

```text
-8 -3 -7
-4 -5 -2
-9 -6 -1
```

有效窗口与输出：

| 位置 | 有效元素 | 输出 |
|---|---|---:|
| (0,0) | -8,-3,-4,-5 | -3 |
| (0,1) | -7,-2 | -2 |
| (1,0) | -9,-6 | -6 |
| (1,1) | -1 | -1 |

```text
-3 -2
-6 -1
```

若错误地将 padding 填成 0，后三个输出都会错误地变为 0。正确做法是排除无效位置，或在普通有限数值比较中使用不大于任何有效值的哨兵（INT8 为 -128，浮点数学语义可用负无穷）。浮点 NaN、无穷等特殊值需按目标参考实现单独验证。

注意：量化 zero_point 代表真实数值 0，并不代表最大池化的无效边界。显式 PAD 算子生成的真实元素也不能直接当作隐式池化边界忽略。

## 5. 与 AVG_POOL、Conv2D 的区别

| 项目 | MAX_POOL | AVG_POOL | Conv2D |
|---|---|---|---|
| 核心操作 | 最大值比较 | 求和后求平均 | 加权乘加 |
| 特征作用 | 保留强响应 | 保留平均响应 | 学习和提取特征 |
| 权重/Bias | 无 | 无 | 通常有 |
| 跨通道计算 | 否 | 否 | 普通卷积通常是 |
| 输出 Channel | 不变 | 不变 | 由 Filter 数量决定 |
| 硬件主要资源 | Comparator、MUX | Adder、缩放/除法 | MAC、累加器、量化单元 |

输入 8×8×3：

| 配置 | 输出形状 | 权重数量（不含 Bias） |
|---|---|---:|
| Conv2D 3×3，4 Filters，SAME，Stride=1 | 8×8×4 | 108 |
| AVG_POOL 2×2，Stride=2 | 4×4×3 | 0 |
| MAX_POOL 2×2，Stride=2 | 4×4×3 | 0 |

MAX_POOL 是非线性操作，不能通过固定权重的普通卷积直接等价替代。与 AVG_POOL 不同，它也不需要除法和平均值舍入。

## 6. Global Max Pooling

全局最大池化对每个 Channel 的整个空间范围取最大值：

$$
Y[n,c]=\max_{0\le h<H,\,0\le w<W}X[n,h,w,c]
$$

```text
[1,8,8,32] --> Global Max Pool --> [1,1,1,32]
```

若不保留空间维度，输出也可为 `[1,32]`。它描述每个特征在全图中的最强响应，可用于分类等任务。

TensorFlow 可使用 `tf.reduce_max(x, axis=[1,2], keepdims=True)`；TFLite 中可能表示为 `REDUCE_MAX`，或在固定空间尺寸下用覆盖全图的 `MAX_POOL_2D` 表示，实际转换结果取决于 Converter。

## 7. INT8 量化计算

### 7.1 为什么可以直接比较整数？

量化关系：

$$
r=s(q-z),\qquad s>0
$$

同一 scale、zero_point 下，整数的大小顺序与实数相同。TFLite INT8 MAX_POOL_2D 规范要求输入输出具有相同的 scale 和 zero_point，且为 per-tensor 量化。因此：

$$
q_{out}=\max(q_1,q_2,\ldots,q_K)
$$

例如 scale=0.25，zero_point=-3：

| INT8 | 对应实数 |
|---:|---:|
| -10 | -1.75 |
| -5 | -0.5 |
| 2 | 1.25 |
| 7 | 2.5 |

输出 INT8=7，对应实数 2.5。不需要反量化、乘 scale、重新量化或累加器扩位。比较器必须使用有符号语义：例如 INT8 的 -1（0xFF）小于 1（0x01），不能当作 UINT8 比较。

### 7.2 融合激活

若 `fused_activation_function=RELU`，则结果需要限制在量化后的激活范围内。以上述参数为例，真实零对应 -3：

```text
输入窗口: [-12,-9,-8,-5]
MAX:      -5
RELU:     max(-5,-3) = -3
```

RELU6 的上限为量化后的 6，本例为 21。最终输出为 `clamp(max_value, activation_min, activation_max)`。硬件应使用编译器或 Runtime 计算的合法量化上下限。

### 7.3 不同量化参数怎么办？

标准 INT8 MAX_POOL_2D 不允许输入输出量化参数不同。如果目标图需要不同量化参数，应在图优化中保留或插入显式 requantization，或者拒绝该硬件映射并选择合法的处理方案。不能只比较后直接写入不同量化语义的 Tensor。

## 8. TensorFlow、TFLite 与 TFLM

### 8.1 TensorFlow 原始模型示例

不依赖 Keras，直接使用 TensorFlow API：

```python
import tensorflow as tf

class MaxPoolModel(tf.Module):
    @tf.function(input_signature=[
        tf.TensorSpec([1, 4, 4, 1], tf.float32, name="input")
    ])
    def __call__(self, x):
        return tf.nn.max_pool2d(x, ksize=[2, 2],
                               strides=[2, 2], padding="VALID")

model = MaxPoolModel()
x = tf.reshape(tf.range(1, 17, dtype=tf.float32), [1, 4, 4, 1])
print(tf.squeeze(model(x)).numpy())
# [[ 6.  8.]
#  [14. 16.]]

tf.saved_model.save(model, "max_pool_saved_model")
converter = tf.lite.TFLiteConverter.from_saved_model("max_pool_saved_model")
with open("max_pool.tflite", "wb") as f:
    f.write(converter.convert())
```

示例默认转换浮点模型；完整 INT8 转换需要代表性数据集及相应量化配置。

### 8.2 TFLite FlatBuffer 表示

`MAX_POOL_2D` 是标准 BuiltinOperator，与 AVERAGE_POOL_2D 共用 Pool2DOptions：

```text
Pool2DOptions:
    padding
    stride_w
    stride_h
    filter_width
    filter_height
    fused_activation_function
```

示意模型（不是实际 FlatBuffer dump）：

```text
OperatorCodes[0]: MAX_POOL_2D
SubGraph:
    inputs: [0]
    outputs: [1]
    Operators[0]:
        opcode_index: 0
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
    Tensors[0]: shape=[1,8,8,3], type=INT8
    Tensors[1]: shape=[1,4,4,3], type=INT8
    # 两个 Tensor 的 scale/zero_point 相同
```

没有权重 Tensor 或 Bias Tensor。运行时通过 Tensor 索引获取输入输出缓冲区。

### 8.3 TFLM 执行与参考实现

使用 `MicroMutableOpResolver` 的应用可以注册 `AddMaxPool2D()`，然后通过 MicroInterpreter 的 AllocateTensors / Invoke 完成准备和执行。Prepare 阶段计算 padding、激活范围及检查参数，Eval 阶段执行相应的数据类型 kernel。

下面是独立编写的 NHWC INT8 参考伪代码，用于说明计算语义，不是官方源码摘录：

```cpp
for (int n = 0; n < N; ++n)
  for (int oy = 0; oy < OH; ++oy)
    for (int ox = 0; ox < OW; ++ox)
      for (int c = 0; c < C; ++c) {
        int m = -128;
        int y0 = oy * SH - pad_top;
        int x0 = ox * SW - pad_left;
        for (int ky = 0; ky < KH; ++ky)
          for (int kx = 0; kx < KW; ++kx) {
            int y = y0 + ky, x = x0 + kx;
            if (y < 0 || y >= H || x < 0 || x >= W) continue;
            int i = ((n * H + y) * W + x) * C + c;
            m = std::max(m, int(input[i]));
          }
        int o = ((n * OH + oy) * OW + ox) * C + c;
        output[o] = std::min(act_max, std::max(act_min, m));
      }
```

前提是参数合法、每个输出窗口至少有一个有效元素，输入输出量化参数一致。真实实现还需要参数校验和平台优化。

## 9. 自研 NPU 硬件实现

### 9.1 基本数据路径

```mermaid
flowchart TD
    A[Input SRAM] --> B[Window Generator]
    B --> C[Valid Mask / Boundary Check]
    C --> D[Max Reduction / Comparator Tree]
    D --> E[Activation Clamp]
    E --> F[Output SRAM]
```

| 模块 | 功能 |
|---|---|
| Input SRAM / DMA | 提供输入 Feature Map |
| Window Generator | 根据 Kernel、Stride、Padding 产生输入地址 |
| Valid Mask | 排除无效边界元素 |
| Max Reduction | 在每个 Channel 内比较窗口数据 |
| Activation Clamp | 可选激活范围限制 |
| Output SRAM / DMA | 保存及搬运输出 |

### 9.2 比较器设计

2×2 窗口可使用三级输入比较操作构成两级树：

```text
 a ─┐
    MAX ─┐
 b ─┘    │
         MAX ── output
 c ─┐    │
    MAX ─┘
 d ─┘
```

3 个二元比较器、2 层组合逻辑。3×3 窗口需要 8 次比较，平衡树最多 4 层比较。可插入流水寄存器提高频率，但需要权衡面积和延迟。

另一种实现使用单比较器与 running-max 寄存器，逐元素更新。若每周期处理一个输入，需要 K 次更新（或首元素装载后 K-1 次比较），面积较小但窗口吞吐率较低。

| 实现 | 优点 | 缺点 |
|---|---|---|
| 独立比较器树 | 高吞吐、简单整数路径 | 需要并行读取窗口数据 |
| 时分复用比较器 | 面积较小、支持灵活窗口大小 | 更多周期 |
| 复用向量 ALU 的 MAX 指令 | 减少独立计算资源 | 依赖现有 ALU 及窗口调度能力 |

MAC 本身不能直接实现 max reduction；若已有向量 MAX/比较选择逻辑，才有可能复用。MAX_POOL 和 AVG_POOL 可以共享窗口生成、输入缓存、DMA、输出激活等模块。

### 9.3 Channel 并行与带宽

NHWC 中可以按 Channel 分组。例如每周期并行处理 16 个 Channel，每个 Channel 独立做比较。若一次性输入 2×2 窗口的所有数据，需要向计算单元提供 64 个 INT8 元素（64 Byte）；这可以来自内部寄存器、行缓冲或 SRAM 多 Bank，不意味着外部 DMA 每周期一定要搬运 64 Byte。

如果 C=20 而并行宽度为 16，则最后一组仅 4 个有效 Channel，需要 lane mask，避免读写越界。

### 9.4 Tiling 与 Halo

输入 Feature Map 超过 NPU SRAM 容量时，可按输出 tile 反推出输入区域。单个空间维度的输出 tile 从 o 开始、长度 T，所需输入的半开区间为：

$$
[oS-P_{before},\ (o+T-1)S-P_{before}+F)
$$

实际 DMA 读取区间需裁剪到 `[0,I)`，其余位置以 valid mask 表示。

例如 Kernel=3、Stride=1、VALID：输出行 0~3 需要输入行 0~5；输出行 4~7 需要输入行 4~9。两块共享输入行 4、5（2 行 Halo）。不能将 tile 边界误当作模型边界，否则最大值可能错误。

对于连续相邻输出 tile，输入跨度重叠通常为 `max(0,F-S)`，边界裁剪后可能更小。采用 line buffer 或保留重叠行，可减少重复 DMA。

### 9.5 性能估算

输入 `[1,32,32,64]` INT8，2×2、Stride=2、VALID：

| 项目 | 数值 |
|---|---:|
| 输入元素/字节 | 65,536 |
| 输出元素/字节 | 16,384 |
| 二元比较次数 | 49,152 |
| 理想最少输入+输出搬运 | 81,920 Byte |

假设有效 DMA 带宽 30 MB/s，输入输出共用串行搬运资源且数据均需跨 DMA 接口，理想传输时间约 2.73 ms；若 16 个 Channel 的完整窗口每周期同时产生结果、频率 100 MHz，纯计算理想时间约 10.24 μs（1024 周期）。这是模型估算，不是实测；流水启动、内部供数、DMA 重叠、存储布局和调度都会改变结果。

因此不能只关注比较器的算力，还需要关注输入复用、SRAM Bank 冲突、DMA 启动开销及中间 Tensor 的写回。

### 9.6 算子融合

```mermaid
flowchart LR
    A[Conv2D] --> B[ReLU] --> C[MAX_POOL] --> D[Output]
```

若硬件支持流式计算，可以让 Conv2D 输出经过激活后直接进入池化窗口缓冲，避免中间 Tensor 写回外部 SRAM 再读出。需要满足输入产出顺序、窗口数据完整性、量化和激活语义，以及中间 Tensor 无其他必须保留的消费者等条件。

对于单调非递减的 ReLU / clamp，在相同数值域中有 `max(f(x)) = f(max(x))`。但跨 Conv2D 的量化、舍入和饱和边界仍须保持原图语义；不能无条件移除中间量化操作。

### 9.7 图编译器和 Runtime

```mermaid
flowchart TD
    A[TensorFlow SavedModel] --> B[TFLite Converter]
    B --> C[标准 TFLite 模型]
    C --> D[目标 NPU 图编译器]
    D --> E{硬件是否支持参数组合}
    E -->|支持| F[分块 / 内存规划 / 命令生成]
    E -->|不支持| G[保留 CPU 标准算子]
    F --> H[目标优化模型 / NPU 子图]
    G --> H
    H --> I[TFLM Runtime]
    I --> J[NPU Runtime / Driver]
```

目标编译器检查 Kernel、Stride、Padding、类型、量化参数、融合激活、Tensor 形状、SRAM 容量及布局。可将支持的 MAX_POOL 与前后算子组合成 NPU 子图，并生成命令；不能映射的算子保留 CPU 路径。单算子映射也可以通过替换 TFLM kernel 实现，不一定必须新增 Custom Operator；若采用离线子图封装，则常使用 Custom Operator 承载 NPU 命令及元数据。

## 10. 算子验证与总结

### 10.1 验证方案

| 测试项 | 重点 |
|---|---|
| 基本计算 | 2×2、3×3、非方形窗口 |
| 窗口重叠 | Stride=1 的输出及输入复用 |
| 非对称参数 | stride_h != stride_w |
| SAME 边界 | 奇数尺寸、非对称 padding |
| 全负输入 | 防止 padding=0 或 running-max 初始化为 0 |
| INT8 极值 | -128、127、有符号比较 |
| 相同最大值 | 多个最大元素、全相同窗口 |
| 多通道 | Channel 隔离，尾部 lane mask |
| 量化 | 非零 zero_point、相同输入输出参数 |
| 融合激活 | NONE、RELU、RELU6 |
| Tiling | Halo、跨 tile 最大值、DMA 边界 |
| 融合 | Conv2D + ReLU + MAX_POOL 与未融合结果比较 |
| 非法参数 | 不支持的类型、窗口、步长、量化参数 |
| 浮点特殊值（若支持） | NaN、Inf、负零等按目标参考实现检查 |

建议使用相同 TFLite 模型、相同输入和固定版本的 TFLM Reference Kernel 生成 golden output。INT8 合法标准算子的输出应逐元素完全一致；浮点则根据目标语义制定误差及特殊值规则。另需独立记录 DMA 时间、计算周期、SRAM 峰值和端到端耗时。

### 10.2 总结

- MAX_POOL 在每个 Channel 的局部窗口内取最大值，不跨通道，不需要权重和 Bias。
- Kernel、Stride、Padding 决定空间输出形状，并非所有池化都会降采样。
- SAME 边界必须排除无效元素，不能简单填零参与比较。
- 标准 INT8 MAX_POOL 可直接比较有符号量化整数，无需乘法、除法或重新量化。
- 硬件的重点是窗口生成、比较器并行度、边界 mask、SRAM/DMA 调度及融合。

## 11. 参考资料

1. [TensorFlow tf.nn.max_pool2d API](https://www.tensorflow.org/api_docs/python/tf/nn/max_pool2d)
2. [TensorFlow Lite INT8 量化规范](https://www.tensorflow.org/lite/performance/quantization_spec)
3. [TFLM FlatBuffer Schema](https://github.com/tensorflow/tflite-micro/blob/main/tensorflow/compiler/mlir/lite/schema/schema.fbs)
4. [TFLM 源码仓库](https://github.com/tensorflow/tflite-micro)（重点查阅 micro/kernels 下的 pooling 实现以及 kernels/internal/reference 下的参考实现）
5. [TensorFlow Lite Builtin Operators](https://github.com/tensorflow/tensorflow/blob/master/tensorflow/lite/builtin_ops.h)

相关 Wiki：[[AVG_POOL]]

> 说明：本文依据标准算子语义编写，硬件架构、性能数据和伪代码为设计分析及理论示例，未针对具体 NPU RTL 或固定 TFLM commit 运行验证。
