# DepthwiseConv2D 算子

## 1. 算子简介

`DepthwiseConv2D`（深度卷积）是一种二维卷积算子。它对输入特征图的**每一个通道分别进行卷积**，不同输入通道之间不进行数据混合或累加。

普通 `Conv2D` 会让一个卷积核同时处理输入的所有通道，并将各通道的计算结果累加，得到一个输出通道。

而 `DepthwiseConv2D` 为每个输入通道分配独立的卷积核，只在该通道自己的二维特征图上进行卷积。因此，它主要用于提取各通道内部的空间特征。

## 2. 与普通 Conv2D 的区别

假设输入特征图为：

```text
Input: [1, 8, 8, 3]
```

即 Batch 为 1，特征图大小为 8×8，包含 3 个通道。

### 2.1 普通 Conv2D

假设使用 4 个 `3×3` 卷积核：

```text
Filter: [3, 3, 3, 4]
Output: [1, 8, 8, 4]   # 假设 padding=SAME、stride=1
```

每个卷积核的深度都是 3。计算一个输出通道时，需要分别处理输入的 3 个通道，并将结果累加。

### 2.2 DepthwiseConv2D

设置 `depth_multiplier=1`，使用 `3×3` 卷积核：

```text
Filter: [3, 3, 3, 1]
Output: [1, 8, 8, 3]   # 假设 padding=SAME、stride=1
```

其计算关系是：

| 输入通道 | 使用的卷积核 | 生成的输出通道 |
|---|---|---|
| Input Channel 0 | Filter 0 | Output Channel 0 |
| Input Channel 1 | Filter 1 | Output Channel 1 |
| Input Channel 2 | Filter 2 | Output Channel 2 |

每个输入通道独立卷积，不会把 Channel 0、1、2 的结果相加。

**核心区别：普通 Conv2D 在计算一个输出通道时会跨输入通道累加；DepthwiseConv2D 不跨通道累加，每个输入通道独立计算。**

## 3. depth_multiplier 是什么？

`depth_multiplier` 表示：**每个输入通道使用多少个独立卷积核，也就是每个输入通道产生多少个输出通道。**

输出通道数为：

\[
C_{out}=C_{in}\times depth\_multiplier
\]

例如输入有 3 个通道：

### depth_multiplier = 1

每个输入通道使用 1 个卷积核：

```text
Input channels:  3
Output channels: 3
Filter shape:    [3, 3, 3, 1]
```

### depth_multiplier = 2

每个输入通道使用 2 个独立卷积核：

```text
Input channels:  3
Output channels: 6
Filter shape:    [3, 3, 3, 2]
```

对应关系：

| 输入通道 | 独立卷积核 | 输出通道 |
|---|---|---|
| Channel 0 | Filter 0、Filter 1 | Output 0、Output 1 |
| Channel 1 | Filter 2、Filter 3 | Output 2、Output 3 |
| Channel 2 | Filter 4、Filter 5 | Output 4、Output 5 |

## 4. 一个简单的计算例子

假设输入只有一个通道，输入数据为：

\[
X=
\begin{bmatrix}
1&2&3\\
4&5&6\\
7&8&9
\end{bmatrix}
\]

卷积核为：

\[
W=
\begin{bmatrix}
1&1&1\\
1&1&1\\
1&1&1
\end{bmatrix}
\]

设置 `padding=VALID`、`stride=1`。由于输入和卷积核都是 `3×3`，输出只有一个元素：

\[
Y=1+2+3+4+5+6+7+8+9=45
\]

如果输入有多个通道，DepthwiseConv2D 就对每个通道分别执行这样的计算，得到对应的输出通道。

## 5. DepthwiseConv2D 有什么用？

DepthwiseConv2D 的主要作用是以较少的计算量提取空间特征。

它常用于轻量级卷积神经网络，例如 MobileNet。

在 MobileNet 常见的深度可分离卷积（Depthwise Separable Convolution）中，会连续使用两个算子：

1. **DepthwiseConv2D**：每个输入通道独立进行空间卷积，提取该通道的空间特征。
2. **Pointwise Conv2D（1×1 Conv2D）**：通过 `1×1` 卷积组合不同通道的信息，完成通道之间的特征融合。

因此，DepthwiseConv2D 负责“通道内的空间特征提取”，Pointwise Conv2D 负责“通道间的信息融合”。两者配合，可以用比普通 Conv2D 更少的计算量完成特征提取。

## 6. 主要参数

| 参数 | 含义 |
|---|---|
| `input` | 输入特征图，通常采用 NHWC 布局 |
| `filter` | 深度卷积核，TensorFlow API 逻辑形状为 `[Kh, Kw, Cin, depth_multiplier]` |
| `strides` | 卷积核在高度和宽度方向上的滑动步长 |
| `padding` | 边界填充方式，通常为 `SAME` 或 `VALID` |
| `depth_multiplier` | 每个输入通道产生的输出通道数 |
| `dilations` | 卷积核膨胀系数 |
| `bias` | 可选偏置，每个输出通道对应一个 Bias |
| `activation` | 可选激活函数；在模型中也可能表现为后续独立算子或融合激活 |

输出通道数：

\[
C_{out}=C_{in}\times depth\_multiplier
\]

在 `SAME`、`stride=1` 的情况下，输出的高度和宽度通常与输入相同；`VALID` 不进行边界填充，输出空间尺寸会相应减小。

## 7. 小结

- DepthwiseConv2D 是一种二维卷积算子。
- 它对输入的每个通道分别进行卷积，不在不同输入通道之间累加。
- `depth_multiplier` 决定每个输入通道产生多少个输出通道。
- 输出通道数为 `输入通道数 × depth_multiplier`。
- 它常与 `1×1 Conv2D` 配合构成深度可分离卷积：前者提取通道内空间特征，后者融合通道信息。
- 它的主要价值是减少卷积计算量，常见于 MobileNet 等轻量级网络。

## 8. 参考资料

1. [TensorFlow API: tf.nn.depthwise_conv2d](https://www.tensorflow.org/api_docs/python/tf/nn/depthwise_conv2d) — 底层算子接口、Filter 形状及参数说明。
2. [TensorFlow API: tf.keras.layers.DepthwiseConv2D](https://www.tensorflow.org/api_docs/python/tf/keras/layers/DepthwiseConv2D) — Keras 层接口及参数说明。
3. [TensorFlow Lite Builtin Operators](https://github.com/tensorflow/tensorflow/blob/master/tensorflow/lite/schema/schema.fbs) — TFLite FlatBuffer Schema 中的 `DEPTHWISE_CONV_2D` 和 `DepthwiseConv2DOptions` 定义。
