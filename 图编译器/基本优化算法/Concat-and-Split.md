# Vela 图优化：Concat-and-Split 图优化分析

> 文档类型：技术 Wiki  
> 状态：Draft  
> 版本：v0.1  
> 分析对象：Arm Ethos-U Vela（NXP `nxp-imx/ethos-u-vela`）  
> 源码分支：`lf-6.18.20_2.0.0`  
> Vela 版本：5.0.0  
> 核心源码：`ethosu/vela/tflite_graph_optimiser.py`  
> 分析范围：传统 Python TFLite 图优化路径；不代表 Regor C++ 后端的实现

---

## Change History

| 版本         | 日期         | 修改内容                                                                             |
| ---------- | ---------- | -------------------------------------------------------------------------------- |
| Draft v0.1 | 2026-12-08 | 初稿：解释 Concat/Split 的逆操作关系、Vela 的 Slice Write/Read 改写、消费者吸收机制、源码调用顺序、限制及 NPU 后端影响 |

---

## 1. 概述

### 1.1 Concat-and-Split 是什么

Concat（拼接）将多个 Tensor 沿指定维度组合成一个更大的 Tensor；Split（拆分）则从一个 Tensor 中沿指定维度切出多个 Tensor。

例如，两个 Feature Map：

- `A`：`[1, 4, 4, 16]`
- `B`：`[1, 4, 4, 32]`

沿 Channel 维度拼接：

```text
A [1,4,4,16] ──┐
               ├── Concat(axis=3) ──> C [1,4,4,48]
B [1,4,4,32] ──┘
```

如果随后又按照相同的边界拆分：

```text
C [1,4,4,48]
       │
       └── SplitV(axis=3, sizes=[16,32])
                  ├── S0 [1,4,4,16]
                  └── S1 [1,4,4,32]
```

那么：

```text
S0 = A
S1 = B
```

在拼接顺序、拆分轴和拆分边界完全一致时，Concat 后再 Split 不会产生新的数值结果。它只是先把数据组合起来，再按原来的边界拆回去。

**通用图优化的目标**是识别这种冗余的数据组织过程，尽可能让下游算子直接使用原始 Tensor，避免不必要的中间 Tensor 和数据处理。

但要特别注意：这描述的是 Concat/Split 的数学关系和一种可能的图重写，并不等于所有图编译器都实现了直接删除 Concat 和 Split 的优化。

### 1.2 Vela 实际采用什么方式

**[源码证据]** 在本 Wiki 分析的 Vela 分支中，没有发现一个直接匹配 `Concat -> Split`、然后将两个节点整体删除并把 Split 输出逐一替换成 Concat 输入的专用 Pass。

Vela 实际采用的是分阶段的 Slice Read/Write 表示：

1. 将 Concat 转换为多个写入同一输出 Tensor 不同区域的 1×1 AvgPool NOP 操作。
2. 将 Split、SplitV 等操作转换为 `SplitSliceRead`，记录输入区域的读取偏移和读取形状。
3. 尝试将 `SplitSliceRead` 的读取动作移动到下游消费者。
4. 如果消费者不能吸收读取动作，则保留一个带读取偏移的 NOP AvgPool 操作。

因此，本 Wiki 分成两个层次：

- **通用优化原理**：什么时候 Concat 和 Split 可以直接抵消。
- **Vela 源码实现**：Vela 如何把拼接和拆分表达为部分写入、局部读取，并尝试将读取融合到消费者。

不能把通用的直接抵消规则误写成 Vela 已实现的源码行为。

### 1.3 优化发生在哪个阶段

该优化发生在 Vela 读取 TFLite 模型、建立内部 Neural Network Graph（NNG）之后，属于早期 TFLite 图优化过程。

它不是：

- TensorFlow 模型训练优化；
- TFLite Converter 的模型导出过程；
- NPU RTL 中的硬件优化；
- DMA 硬件自动识别 Concat/Split。

Vela 在图优化阶段改变内部 Operation、Tensor 和读取/写入区域描述，后续再交给 Pass 组织、调度、内存规划和 NPU 命令生成阶段处理。

---

## 2. 背景：为什么计算图中会出现 Concat 和 Split

### 2.1 Concat 的正常用途

Concat 经常出现在多分支网络中。不同分支产生的 Feature Map 可以沿 Channel 维度拼接，形成一个包含多组特征的 Tensor。

例如：

```mermaid
flowchart TB
    X["输入 Feature Map"]
    X --> B1["分支 A：Conv"]
    X --> B2["分支 B：Conv"]
    B1 --> A["Feature A"]
    B2 --> B["Feature B"]
    A --> C["Concat：沿 Channel 拼接"]
    B --> C
    C --> Y["合并后的 Feature Map"]
```

**图解：**

1. 两个分支分别提取不同特征。
2. `Feature A` 和 `Feature B` 的空间维度相同。
3. Concat 沿 Channel 维度将两个 Feature Map 合并。
4. 后续算子可以在合并后的 Feature Map 上进行计算。

这是一种正常的模型结构。此时 Concat 有实际意义，不能删除。

### 2.2 Split 的正常用途

Split 可以将一个 Tensor 划分为多个子 Tensor，供不同分支分别使用。

例如，一个包含 48 个 Channel 的 Feature Map，可以拆成 16 Channel 和 32 Channel 两部分：

```mermaid
flowchart TB
    X["Feature Map：48 Channels"]
    X --> S["Split：axis = Channel"]
    S --> A["输出 A：16 Channels"]
    S --> B["输出 B：32 Channels"]
    A --> CA["分支 A 的后续算子"]
    B --> CB["分支 B 的后续算子"]
```

**图解：**

- Split 不改变被选中数据的数值。
- 它改变的是数据的组织方式和 Tensor 引用关系。
- 两个输出分别对应输入 Tensor 的不同区域。

### 2.3 为什么会出现 Concat 后又 Split

Concat 后紧接 Split 并不是所有模型都会出现的常规结构。

它可能来自：

1. 模型代码先将多个 Tensor 组织成一个 Tensor，后续接口再按原有边界拆分。
2. 模型导出或图转换过程保留了组合、拆分的表达。
3. 多轮图变换之后，形成了可以进一步简化的拼接和拆分关系。

以上是可能的来源，不代表本 Wiki 分析的 Vela 源码证明了这些来源一定会发生。

本 Wiki 使用一个**最小化示例**解释直接抵消条件，不把这个示例描述成真实模型必然产生的结构。

### 2.4 Vela 源码中一个真实的 Split/Concat 产生场景：Grouped Conv

**[源码证据]** Vela 的 `convert_conv_groups()` 会在 `num_conv_groups > 1` 时，将分组卷积改写成：

```text
原始 Grouped Conv2D
        │
        ▼
      Split
        │
   ┌────┼────┐
   ▼    ▼    ▼
 Conv0 Conv1 Conv2
   │    │    │
   └────┼────┘
        ▼
      Concat
        │
        ▼
       OFM
```

具体过程：

1. 沿输入 Channel 维度拆分 IFM。
2. 为每个 Conv Group 建立独立的卷积操作。
3. 按 Group 切分 Weight 和 Bias。
4. 每个分组卷积产生一部分 OFM。
5. 使用 Concat 将各组输出重新组合。

源码在 `convert_conv_groups()` 中创建 Split、多个 Conv Group 和 Concat，随后返回新的 Concat Operation，使后续图优化继续处理这些节点。

这是真正由 Vela 自身图转换产生的 Split/Concat 结构。注意，它们中间存在卷积计算，并不是可以直接抵消的 `Concat -> Split` 逆操作。

源码：[`tflite_graph_optimiser.py::convert_conv_groups()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L2650-L2771)。

---

## 3. 优化前的计算图：Concat 后再 Split

### 3.1 最小化示例

**[示例]** 假设模型内部有两个 Feature Map：

| Tensor | Shape | 含义 |
|---|---|---|
| `A` | `[1, 4, 4, 16]` | 分支 A 的输出 |
| `B` | `[1, 4, 4, 32]` | 分支 B 的输出 |
| `C` | `[1, 4, 4, 48]` | Concat 的输出 |
| `S0` | `[1, 4, 4, 16]` | Split 的第一个输出 |
| `S1` | `[1, 4, 4, 32]` | Split 的第二个输出 |

沿 Channel 维度执行：

```text
C = Concat(A, B, axis=3)

S0, S1 = SplitV(C, axis=3, sizes=[16, 32])
```

完整计算图：

```mermaid
flowchart TB
    A["A：1×4×4×16"]
    B["B：1×4×4×32"]
    C["Concat：axis=3"]
    T["C：1×4×4×48"]
    S["SplitV：axis=3<br/>sizes=[16,32]"]
    S0["S0：1×4×4×16"]
    S1["S1：1×4×4×32"]
    CA["Consumer A"]
    CB["Consumer B"]

    A --> C
    B --> C
    C --> T
    T --> S
    S --> S0
    S --> S1
    S0 --> CA
    S1 --> CB
```

**图解：**

- `A` 和 `B` 是两个原始输入 Tensor。
- `C` 是 Concat 创建的完整 Tensor。
- `S` 根据 Channel 维度的边界读取 `C`。
- `S0` 和 `S1` 分别供两个下游消费者使用。

### 3.2 数据在 Tensor 中的位置

这里最重要的是理解 Channel 维度的排列。

假设每个空间位置有 48 个 Channel：

```text
C 的 Channel：

|<------ A：16 ------>|<----------- B：32 ----------->|
| A0 A1 ... A15       | B0 B1 ... B31                 |
0                    16                               48
```

Concat 之后：

- Channel `[0, 16)` 来自 A。
- Channel `[16, 48)` 来自 B。

Split 使用相同的边界：

```text
Split 输出：

S0：C[0:16]  = A
S1：C[16:48] = B
```

因此，Split 没有创造任何新的数值，只是重新读取 C 中已经存在的区域。

### 3.3 原始图中的冗余在哪里

如果下游只需要 `S0` 和 `S1`，而且它们与 `A`、`B` 完全对应，那么：

```text
A ──> Concat ──> C ──> Split ──> S0 ──> Consumer A
B ──> Concat ──> C ──> Split ──> S1 ──> Consumer B
```

中间的 C 被创建出来，又被拆分回原来的两部分。

从数据依赖看，下游消费者可以直接使用：

```text
A ───────────────────> Consumer A
B ───────────────────> Consumer B
```

这才是直接消除 Concat/Split 对的理想图重写。

---

## 4. 通用 Concat-and-Split 优化条件

### 4.1 维度和拆分边界必须对应

要让 Split 输出与 Concat 输入一一对应，至少需要满足：

1. Concat 和 Split 使用相同的拆分维度。
2. Split 的输出顺序与 Concat 输入顺序一致。
3. 每个 Split 输出在拆分轴上的长度，等于对应 Concat 输入的长度。
4. 其他维度的 Shape 保持一致。
5. 没有改变数据值的中间算子。

以本例为例：

| 项目 | Concat | Split |
|---|---|---|
| Axis | 3 | 3 |
| 输入/输出分段 | 16、32 | 16、32 |
| 总 Channel 数 | 48 | 48 |
| 分段顺序 | A、B | S0、S1 |

满足这些条件时：

```text
S0 = A
S1 = B
```

### 4.2 数据类型和量化参数必须兼容

直接替换 Tensor 引用时，还需要检查：

- 数据类型是否一致；
- 量化 Scale 是否一致；
- Zero Point 是否一致；
- 是否存在重新量化；
- 是否存在数据布局转换；
- 是否存在改变数值的 Activation。

不能只比较 Shape。

如果 Concat/Split 中间存在 Quantize、Transpose 或其他数据变换，就不能直接把 Split 输出替换为原始输入 Tensor，除非进一步证明变换可以安全地吸收或重写。

### 4.3 Concat 输出是否还有其他消费者

这是决定能否删除 Concat 的关键条件。

**情况 A：Concat 输出只有 Split 一个消费者**

```mermaid
flowchart TB
    A["A"] --> C["Concat"]
    B["B"] --> C
    C --> S["Split"]
    S --> CA["Consumer A"]
    S --> CB["Consumer B"]
```

如果拆分结果与原始输入完全对应，可以：

- 删除 Split；
- 将两个消费者分别连接到 A 和 B；
- 删除不再需要的 C；
- 删除 Concat。

**情况 B：Concat 输出还有其他消费者**

```mermaid
flowchart TB
    A["A"] --> C["Concat"]
    B["B"] --> C
    C --> S["Split"]
    C --> OTHER["其他消费者"]
    S --> CA["Consumer A"]
    S --> CB["Consumer B"]
```

此时不能直接删除 Concat，因为 `OTHER` 仍然需要完整的 C。

但可以考虑只消除 Split 分支：

- Consumer A 直接使用 A；
- Consumer B 直接使用 B；
- C 继续保留，供 OTHER 使用。

### 4.4 通用优化条件汇总

| 检查项 | 直接抵消要求 |
|---|---|
| Concat/Split 轴 | 相同 |
| 输入与输出顺序 | 一一对应 |
| 分段长度 | 完全一致 |
| 非拆分维度 | Shape 一致 |
| 数据类型 | 兼容 |
| 量化参数 | 不产生数值变化 |
| 中间算子 | 不存在未处理的数据变换 |
| Concat 其他消费者 | 若要删除 Concat，必须不存在其他依赖 |
| 图输出 | 不能删除仍被模型输出使用的 Tensor |

这些是通用图重写的正确性条件，不应直接当作 Vela 源码中的条件列表。

---

## 5. Vela 的 Concat 实现：ConcatSliceWrite

### 5.1 为什么要改写 Concat

Concat 的本质是将多个输入 Tensor 的数据放到一个输出 Tensor 的不同区域。

Vela 不把 Concat 保留为一个普通的多输入拼接操作，而是将其拆成多个局部写入操作。

例如：

```text
A ──┐
    ├── Concat ──> C
B ──┘
```

改写后：

```text
A ──> AvgPool NOP ──┐
                    ├──> C
B ──> AvgPool NOP ──┘
```

每个 AvgPool NOP 负责写入 C 的一个区域。

### 5.2 1×1 AvgPool NOP 是什么

**[源码证据]** `create_avgpool_nop()` 创建一个内部 `Op.AvgPool`：

- Kernel：1×1；
- Stride：1×1；
- Padding：VALID；
- 显式 Padding：0；
- `run_on_npu = True`。

1×1 的窗口只包含一个输入元素，因此在该用法下它是一个 copy-like 的操作，不是对多个元素求平均。

源码：

[`operation_util.py::create_avgpool_nop()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation_util.py#L35-L47)。

### 5.3 Vela 如何计算每个输入的写入位置

核心函数：

```python
rewrite_concat_ops(op, arch)
```

它首先检查：

```python
if not op.run_on_npu or not op.type.is_concat_op():
    return
```

也就是说，只有被标记为 NPU 执行的 Concat 类操作才会进入该改写。

随后：

1. 获取 Concat 输出 Tensor。
2. 清空该 Tensor 原来的生产者列表。
3. 初始化累计偏移 `offset = 0`。
4. 获取 Concat 输入和拼接轴。
5. 遍历每个输入 Tensor。
6. 为当前输入计算 `write_offset`。
7. 创建对应的 AvgPool NOP。
8. 更新下一输入的累计偏移。

核心逻辑可以概括为：

```python
offset = 0

for idx, inp in enumerate(inputs):
    write_offset = [0, 0, 0, 0]
    write_offset[axis_4D] = offset

    concat_end = offset + op.ifm_shapes[idx][axis_4D]

    create_avg_pool_for_concat(
        op,
        op.name + str(idx) + "_avgpool",
        inp,
        op.ifm_shapes[idx],
        Shape4D.from_list(write_offset),
    )

    offset = concat_end
```

最后检查：

```python
assert ofm.shape[axis] == offset
```

这保证所有输入在拼接轴上的长度之和与输出 Tensor 对应维度一致。

源码：[`tflite_graph_optimiser.py::rewrite_concat_ops()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L86-L125)。

### 5.4 具体计算示例

仍然使用：

```text
A = [1, 4, 4, 16]
B = [1, 4, 4, 32]

C = [1, 4, 4, 48]
axis = 3
```

Concat 沿 Channel 维度写入。

| 输入 | 输入 Shape | 写入起点 | 写入区域 |
|---|---|---|---|
| A | `[1,4,4,16]` | `[0,0,0,0]` | Channel 0～15 |
| B | `[1,4,4,32]` | `[0,0,0,16]` | Channel 16～47 |

图示：

```text
C = [1,4,4,48]

Channel:
0                 16                                48
|------------------|---------------------------------|
|         A        |                B                |
|------------------|---------------------------------|
        ↑                           ↑
 write_offset=0             write_offset=16
```

对应的两个内部操作：

```text
AvgPool_NOP_A:
    IFM        = A
    OFM        = C
    write_offset = [0, 0, 0, 0]
    write_shape  = [1, 4, 4, 16]

AvgPool_NOP_B:
    IFM        = B
    OFM        = C
    write_offset = [0, 0, 0, 16]
    write_shape  = [1, 4, 4, 32]
```

这里的 `write_offset` 和 `write_shape` 描述的是**写入 OFM 的区域**，不是 IFM 的读取偏移。

### 5.5 ConcatSliceWrite 标记

`create_avg_pool_for_concat()` 除了创建 AvgPool NOP，还设置：

```python
avgpool_op.memory_function = Op.ConcatSliceWrite
```

同时设置：

```python
avgpool_op.write_offset = write_offset
avgpool_op.write_shape = ifm_shape
avgpool_op.outputs = [ofm]
```

这个标记用于保留该操作属于 Concat 局部写入的语义，供后续 Pass 组织和后端处理。

因此，不能仅看到内部 Operation 类型是 `AvgPool`，就把它当成普通模型中的 AveragePool 算子。

源码：

[`graph_optimiser_util.py::create_avg_pool_for_concat()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/graph_optimiser_util.py#L322-L337)。

### 5.6 Pack 的特殊处理

Vela 的 `is_concat_op()` 不仅包含 Concat，还包含：

- `Concat`
- `ConcatTFLite`
- `PackReshaped`
- `Pack`

其中 Pack 也称 Stack。

Pack 与 Concat 的区别在于，Pack 会在指定 Axis 插入一个长度为 1 的新维度。

例如：

```text
输入 A：[1, 4, 4, 16]
输入 B：[1, 4, 4, 16]

Pack(axis=0)

输出：[2, 1, 4, 4, 16]
```

Vela 在 `rewrite_concat_ops()` 中专门处理 Pack：

1. 将负 Axis 转换成正 Axis。
2. 在输入 Shape 对应位置插入维度 1。
3. 更新输入 Shape。
4. 将操作类型改成 `PackReshaped`。
5. 再走统一的局部写入逻辑。

因此，不能把 Pack 的 Shape 变化简单理解为普通 Concat 的 Channel 拼接。

源码：[`operation.py::Op.is_concat_op()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation.py#L362-L366)；[`tflite_graph_optimiser.py::rewrite_concat_ops()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L86-L125)。

---

## 6. Vela 的 Split 实现：SplitSliceRead

### 6.1 为什么将 Split 转换成 SplitSliceRead

Split 的核心工作不是计算，而是从输入 Tensor 中读取指定区域。

例如：

```text
C：[1, 4, 4, 48]

Split(axis=3, sizes=[16,32])

S0 = C[:, :, :, 0:16]
S1 = C[:, :, :, 16:48]
```

Vela 将这种行为表示成：

```text
C ──> SplitSliceRead ──> S0
C ──> SplitSliceRead ──> S1
```

每个 `SplitSliceRead` 记录：

- 输入 Tensor；
- 输出 Tensor；
- 读取起点 `read_offset`；
- 读取区域 `read_shape`；
- 必要时的输入 Stride 倍数。

这样就不必把 Split 仅仅作为一个多输出算子保留在内部图中。

### 6.2 哪些 Split 类操作会被处理

`Op.is_split_op()` 包括：

- `Split`
- `SplitV`
- `StridedSlice`
- `Slice`
- `UnpackReshaped`
- `Unpack`

但是 `rewrite_split_ops()` 有一个明确排除条件：

```python
if len(tens.ops) == 1 and tens.ops[0].type.is_split_op() and tens.ops[0].type != Op.Unpack:
```

所以 `Unpack` 不走这里的 `SplitSliceRead` 改写路径，而是在前面的专门处理流程中处理。

此外，如果 Split 操作没有被判定为 NPU 支持：

```python
if not split_op.run_on_npu:
    return tens
```

Vela 就保留该操作，不进行这里的 NPU 改写。

源码：[`operation.py::Op.is_split_op()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation.py#L362-L366)；[`tflite_graph_optimiser.py::rewrite_split_ops()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L128-L183)。

### 6.3 Split 的读取偏移如何计算

以 Channel 维度拆分为例：

```text
C：[1,4,4,48]

S0：[1,4,4,16]
S1：[1,4,4,32]
```

第一个输出：

```text
read_offset = [0, 0, 0, 0]
read_shape  = [1, 4, 4, 16]
```

第二个输出：

```text
read_offset = [0, 0, 0, 16]
read_shape  = [1, 4, 4, 32]
```

Vela 的实现会根据输出 Tensor 在 Split 输出列表中的位置，累计此前输出在拆分轴上的长度，从而得到当前输出的起始偏移。

例如：

```python
offset_start = [0] * 4

for idx, out in enumerate(outputs):
    ...
    if out == tens:
        read_shape = split_op.ofm_shapes[idx]
        break

    offset_start[axis_4D] += split_op.ofm_shapes[idx][axis_4D]
```

这意味着 Split 的第 N 个输出，其起始偏移由前面 N-1 个输出的 Shape 决定。

### 6.4 SplitV、Slice 和 StridedSlice 的处理

Vela 通过 `get_split_inputs_axis()` 提取各类 Split 的参数。

| 操作 | 偏移/尺寸来源 |
|---|---|
| Split | Axis 和输出数量；根据输出 Shape 累计偏移 |
| SplitV | 常量 `size_splits` 和 Axis |
| Slice | `begin` 和 `size` |
| StridedSlice | 已解析的 `offset_begin`、`offset_end` 和 Stride |
| UnpackReshaped | Axis 和输出数量；每个输出对应一个拆分位置 |

SplitV 允许一个 `size_splits` 元素为 `-1`，表示由输入维度减去其他分段长度推导该分段长度。

StridedSlice 还需要考虑 Stride。Vela 将 H/W 方向的 Stride 倍数记录到 `ifm_stride_multiplier` 中。

源码：[`operation.py::get_split_inputs_axis()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation.py#L723-L795)。

---

## 7. 关键优化：将 SplitSliceRead 移入下游消费者

### 7.1 为什么还需要这一步

到目前为止，Vela 已经把：

```text
Split
```

转换成：

```text
SplitSliceRead
```

但如果仍然单独执行 SplitSliceRead，就仍然可能需要：

1. 从原始 Tensor 读取一个区域；
2. 将该区域写入 Split 输出 Tensor；
3. 下游算子再读取 Split 输出 Tensor。

例如：

```mermaid
flowchart TB
    C["C：完整 Tensor"]
    R["SplitSliceRead"]
    S["S0：切片 Tensor"]
    CONV["Conv2D"]
    OFM["Conv 输出"]

    C --> R
    R --> S
    S --> CONV
    CONV --> OFM
```

这里的 S0 只是 C 的一部分。

如果 Conv2D 本身可以从 C 指定区域读取，那么没有必要先创建 S0，再让 Conv2D 读取 S0。

因此，Vela 会尝试将 SplitSliceRead 移动到消费者。

### 7.2 优化前

```text
C：[1,4,4,48]
        │
        ▼
  SplitSliceRead
  offset = [0,0,0,16]
  shape  = [1,4,4,32]
        │
        ▼
  S1：[1,4,4,32]
        │
        ▼
     Conv2D
```

Conv2D 只需要 C 的 Channel 16～47。

### 7.3 优化后

```text
C：[1,4,4,48]
        │
        │ read_offset = [0,0,0,16]
        │ read_shape  = [1,4,4,32]
        ▼
     Conv2D
```

现在 Conv2D：

- 输入 Tensor 直接变成 C；
- 读取偏移记录在 Conv2D 的输入参数中；
- 读取 Shape 记录在 Conv2D 的输入参数中；
- 不再需要单独的 S1 Tensor 作为 Conv2D 输入。

这就是 **将切片读取下沉到消费者（Slice Read Sinking）**。

### 7.4 Vela 如何修改消费者

核心函数：

```python
move_splitsliceread_to_consumer(op, cons_op)
```

如果消费者使用 SplitSliceRead 的输出作为 IFM：

```python
cons_op.read_offsets[0] = op.read_offsets[0]
cons_op.read_shapes[0] = op.read_shapes[0]

cons_op.set_input_tensor(
    op.ifm,
    cons_op.type.info.indices.ifms[0]
)

cons_op.ifm_shapes[0] = op.ifm_shapes[0]
```

如果消费者使用它作为 IFM2，则修改 IFM2 对应的读取参数和 Tensor 引用。

最后，代码会更新消费者列表，并清理不再需要的 SplitSliceRead 输出连接。

**最重要的变化不是把 SplitSliceRead 改名，而是修改了消费者的输入 Tensor 引用和读取区域。**

源码：[`graph_optimiser_util.py::move_splitsliceread_to_consumer()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/graph_optimiser_util.py#L210-L225)。

### 7.5 哪些条件允许移动

`remove_SplitSliceRead()` 会检查以下条件。

| 检查条件 | 目的 |
|---|---|
| SplitSliceRead 输出 Shape 与 OFM Shape 一致 | 防止 Shape 语义不一致 |
| IFM Stride 倍数全部为 1 | 避免不支持的 Stride 组合 |
| 所有消费者都存在且运行在 NPU | 不把偏移读取传给 CPU 消费者 |
| 消费者不是 memory-only 操作 | 避免与内存型操作的 Shape/布局处理冲突 |
| 消费者不是 Memcpy | 避免直接复制语义冲突 |
| 消费者原始类型不是 Transpose | Transpose 的 IFM Shape 可能已被重解释 |
| 消费者原始类型不是 SplitSliceRead | 当前实现不支持连续的多个 Split |
| 读取 Shape 能适配消费者 IFM Shape | 防止越界或 Shape 不兼容 |
| 二元 Elementwise 不需要相应的 Broadcast | 防止改变广播语义 |

其中，`check_splitsliceread_to_consumer_shape()` 会检查读取区域的各维长度是否不大于消费者对应 IFM 的 Shape。

对于二元 Elementwise，还需要检查输出 Shape 是否与 SplitSliceRead 的输出 Shape 相同，以避免把需要广播的输入错误地转换成普通切片读取。

源码：

- [`tflite_graph_optimiser.py::remove_SplitSliceRead()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L186-L230)
- [`graph_optimiser_util.py::check_splitsliceread_to_consumer_shape()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/graph_optimiser_util.py#L195-L207)

### 7.6 不能移动时怎么办

如果上述条件不满足，Vela 不会强行修改消费者。

它会创建一个 NOP AvgPool：

```python
avgpool_op = create_avgpool_nop(op.name + "_avgpool")
avgpool_op.add_input_tensor(op.ifm)
avgpool_op.outputs = [op.ofm]

avgpool_op.read_offsets[0] = op.read_offsets[0]
avgpool_op.read_shapes[0] = op.read_shapes[0]
```

也就是说：

```text
C
│
▼
AvgPool NOP（带 read_offset/read_shape）
│
▼
S1
│
▼
Consumer
```

如果 IFM Stride 倍数不全为 1，还会复制 Stride 倍数，并强制输入 Tensor 使用 Linear Format。

因此，**SplitSliceRead 不一定会被消除**。只有满足消费者吸收条件时，才会被移动到消费者。

---

## 8. Vela 中 Concat 和 Split 的整体执行顺序

### 8.1 图优化调用顺序

` tflite_optimise_graph()` 中与本主题有关的顺序如下：

```mermaid
flowchart TB
    A["读取 TFLite，建立 NNG"]
    B["静态优化"]
    C["Pre-processing<br/>支持性检查、Shape、Reshape"]
    D["convert_conv_groups"]
    E["rewrite_concat_ops"]
    F["rewrite_unpack_output /<br/>rewrite_stridedslice_output /<br/>convert_nop_split_to_identity"]
    G["rewrite_split_ops"]
    H["bypass_memory_only_ops"]
    I["其他算子改写"]
    J["remove_passthrough_tensor"]
    K["remove_SplitSliceRead"]
    L["后续图处理与调度"]

    A --> B --> C --> D --> E --> F --> G --> H --> I --> J --> K --> L
```

**图解：**

1. 先进行静态优化和算子支持性检查。
2. 在 Pre-processing 阶段执行 `convert_conv_groups()`。
3. 先处理 Concat。
4. 再处理 Split 相关操作。
5. 之后处理 memory-only 操作和其他算子改写。
6. 在后续阶段移除或吸收 `SplitSliceRead`。
7. 再进入后续图处理、调度和内存规划。

### 8.2 为什么 SplitSliceRead 要最后处理

源码中有明确注释：

```python
# Removal of SplitSliceRead, need to be done after optimisation
# has been performed, since ifm/ofm_shapes are of importance
# to this function
```

也就是说，移除 SplitSliceRead 时需要依赖 IFM/OFM Shape 信息。

因此 Vela 将这一步放在其他相关优化之后，而不是创建 SplitSliceRead 后马上删除。

这也说明图优化是一个有先后依赖的过程，不能只看某一个函数的输入输出就推断整个优化链。

源码：[`tflite_optimise_graph()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py#L2778-L2895)。

---

## 9. 内存布局与 NPU 后端影响

### 9.1 Concat 输出仍然可能需要完整 Buffer

这是一个容易误解的地方。

Concat 被拆成多个 Slice Write，并不意味着 Concat 输出 Tensor 一定被删除。

**[源码证据]** 在 Scheduler 创建调度表示时，如果：

```python
ps.primary_op.memory_function == Op.ConcatSliceWrite
```

则会设置：

```python
op.requires_full_ofm = True
```

也就是说，ConcatSliceWrite 对应的 OFM 在调度阶段被要求作为完整 OFM 处理。

因此，在 Vela 这条实现路径中，不能仅凭 Concat 被改写为多个局部写入，就声称完整的 Concat 输出 Buffer 一定被消除。

源码：[`scheduler.py::create_scheduler_representation()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/scheduler.py#L443-L508)。

### 9.2 SplitSliceRead 被吸收后，Split 输出 Tensor 可以不再作为独立输入

当消费者直接读取原始 Tensor 的子区域时：

```text
原来：
C -> SplitSliceRead -> S1 -> Conv

改写后：
C -> Conv（通过 read_offset/read_shape 读取指定区域）
```

图中不再需要独立的 S1 到 Conv 的连接。

这有利于减少中间 Tensor 和独立读取操作。

但是否最终减少实际 Buffer 分配，需要结合 Tensor 生命周期和内存规划结果验证，不能仅根据图结构直接下结论。

### 9.3 NHCWB16 布局的对齐限制

Vela 对 Concat 和 Split 的 NHCWB16 使用有专门限制。

NHCWB16 将 Channel 按 16 个 Channel 为一组进行组织，因此局部写入或读取的 Channel 起始偏移需要满足对齐要求。

**Concat：**

当 Concat 轴为 Channel 时，只有所有 `write_offset.depth` 都是 16 的倍数，才允许输出使用 NHCWB16。

**Split：**

如果 Split 的输入 Tensor 有任何消费者，其 Channel 读取偏移不是 16 的倍数，则需要避免在该输入 Tensor 上使用 NHCWB16。

例如：

| 操作 | Channel 偏移 | NHCWB16 |
|---|---:|---|
| Concat 输入 A | 0 | 对齐 |
| Concat 输入 B | 16 | 对齐 |
| Split 输出 S0 | 0 | 对齐 |
| Split 输出 S1 | 16 | 对齐 |
| Split 输出 S2 | 24 | 不对齐 |

对于偏移 24 的读取，Vela 会避免使用 NHCWB16，转而保留 Linear Format。

源码：

[`graph_optimiser_util.py::check_format_restrictions()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/graph_optimiser_util.py#L43-L157)。

### 9.4 量化和数值处理

ConcatSliceWrite 使用 1×1 AvgPool NOP，但不能因此认为它完全不受量化配置影响。

Vela 的后端转换代码对该特殊操作进行了专门处理：

- `get_rounding_mode()` 对 `memory_function == Op.ConcatSliceWrite` 且 Kernel 为 1×1 的 AvgPool 设置 `NATURAL` rounding。
- `use_zero_point_0()` 对 ConcatSliceWrite 有单独的例外处理，不走普通 AvgPool 的 zero-point 处理分支。

这说明 Vela 在后端数值参数生成时识别了 ConcatSliceWrite 的特殊语义。

不要把它描述成普通的 AveragePool 计算，也不要在没有完整数值验证的情况下自行推断其量化处理等价于所有其他 AvgPool 路径。

源码：

- [`high_level_command_to_npu_op.py::get_rounding_mode()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/high_level_command_to_npu_op.py#L132-L152)
- [`high_level_command_to_npu_op.py::use_zero_point_0()`](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/high_level_command_to_npu_op.py#L284-L326)

---

## 10. 优化收益分析

必须把通用直接抵消和 Vela 实际改写分开讨论。

### 10.1 通用直接抵消的收益

如果 Concat 和 Split 完全互逆，并且 Concat 输出没有其他消费者：

| 优化对象 | 优化前 | 优化后 |
|---|---|---|
| Concat 节点 | 存在 | 删除 |
| Split 节点 | 存在 | 删除 |
| 中间 Tensor C | 存在 | 删除 |
| Split 输出 S0/S1 | 独立 Tensor | 直接复用 A/B 引用 |
| 数据复制 | 可能需要拼接/拆分 | 不需要这两个中间数据处理步骤 |
| 内存 | 可能需要 C 和 Split 输出 Buffer | 具备减少这些 Buffer 的可能 |

这里的 Buffer 收益仍取决于内存规划和别名规则。

### 10.2 Vela 实际改写的收益

| 优化对象 | Vela 实际处理 |
|---|---|
| Concat | 改写为多个 ConcatSliceWrite |
| Split | 改写为 SplitSliceRead |
| SplitSliceRead | 条件满足时移动到消费者 |
| Split 输出 Tensor | 消费者吸收时不再作为独立输入 |
| Concat 输出 Tensor | Scheduler 仍要求完整 OFM |
| NPU 执行 | 由后续 Pass、调度和命令生成决定 |

可以确认的收益：

1. Concat 不再以原始多输入拼接形式保留，而是转成局部写入描述。
2. Split 不再以原始多输出拆分形式保留，而是转成局部读取描述。
3. 符合条件时，SplitSliceRead 可以直接被消费者吸收。
4. 可以避免单独生成部分 Split 输出 Tensor 的数据处理路径。

目前没有通过模型编译实验和硬件运行数据证明具体减少了多少 SRAM、DMA 或执行周期。

### 10.3 不应该直接得出的结论

以下结论不能仅凭当前源码成立：

- Concat 和 Split 一定会同时消失；
- Concat 输出 Buffer 一定被删除；
- 所有 Split 都能融合进消费者；
- 所有 Split 输出都不再需要物理存储；
- Concat/Split 一定不会生成额外 NPU 操作；
- DMA 传输量一定减少；
- 推理时间一定下降。

---

## 11. 限制与注意事项

### 11.1 通用直接抵消的限制

如果拆分轴、分段长度、顺序或数据语义不匹配，不能直接抵消。

例如：

```text
Concat:
    A: 16 Channels
    B: 32 Channels

Split:
    S0: 24 Channels
    S1: 24 Channels
```

虽然总 Channel 数仍然是 48，但 Split 的边界已经改变：

```text
S0 = A 的 16 Channels + B 的前 8 Channels
S1 = B 的剩余 24 Channels
```

此时：

```text
S0 != A
S1 != B
```

因此不能将 Split 输出简单替换为原始输入。

### 11.2 Vela 的消费者吸收限制

以下情况会阻止 `SplitSliceRead` 移入消费者：

- 消费者在 CPU 上执行；
- 消费者是 Memcpy；
- 消费者是 memory-only 操作；
- 消费者是 Transpose；
- 消费者自身是 SplitSliceRead；
- 输入 Stride 倍数不为 1；
- Shape 不兼容；
- Elementwise 存在不满足要求的 Broadcast。

此时 Vela 会使用带读取偏移的 AvgPool NOP 保留切片读取语义。

### 11.3 Unpack 不能混入同一条改写路径

虽然 `Op.is_split_op()` 包含 Unpack，但 `rewrite_split_ops()` 明确排除 `Op.Unpack`。

分析源码时必须区分：

- Split / SplitV；
- Slice / StridedSlice；
- Unpack / UnpackReshaped。

不能因为它们在语义上都与拆分有关，就认定它们全部走同一个实现函数。

---

## 12. 对自研 NPU 图编译器的设计启示

### 12.1 将 Concat/Split 表示成 Tensor 区域操作

图编译器内部可以考虑将 Concat 和 Split 统一表示为：

- 输入 Tensor；
- 输出 Tensor；
- Axis；
- Region Offset；
- Region Shape；
- Stride；
- Layout；
- Quantization。

这样后续优化不必始终把 Concat/Split 当成独立计算算子。

### 12.2 支持 Slice Read 下沉到消费者

当消费者支持从输入 Tensor 的局部区域读取时，可以将：

```text
Tensor -> Split -> Consumer
```

转换成：

```text
Tensor -> Consumer（携带 Region 信息）
```

这要求后端的算子描述、地址生成和 Tiling 支持局部读取。

对于自研 NPU，需要确认：

- Conv2D 能否从输入 Tensor 的子区域读取；
- Elementwise 能否支持带偏移的两个输入；
- DMA 是否需要额外搬运；
- Tensor Layout 是否允许该偏移；
- 是否影响 IFM Block 和 Stripe 的边界计算。

### 12.3 区分逻辑 Tensor 和物理 Buffer

Concat 输出是一个逻辑 Tensor，但其数据可以由多个生产者分别写入不同区域。

Split 输出也是逻辑 Tensor，但其数据可能只是原 Tensor 的一个视图或区域。

因此，图编译器应该允许：

- 一个逻辑 Tensor 对应完整 Buffer；
- 一个 Tensor View 描述父 Tensor 的子区域；
- 消费者直接读取 Tensor View；
- 在必要时才物化独立 Buffer。

但不能让 View 的生命周期、别名关系和写入依赖变得不明确。

### 12.4 设计两级优化

建议自研图编译器区分：

**第一级：代数抵消**

识别完全互逆的 Concat/Split，直接重连原始 Tensor 引用。

**第二级：区域读写优化**

对于不能直接抵消的 Concat/Split，将其转换成 Slice Write/Read，并尝试向生产者或消费者传播区域信息。

两级优化解决的问题不同：

- 代数抵消：消除冗余的图结构。
- 区域读写优化：减少独立的数据处理和中间 Tensor 物化。

---

## 13. 结论

Concat-and-Split 优化的本质，是识别 Tensor 拼接和拆分之间的数据区域关系，避免不必要的数据重新组织。

对于完全互逆的 Concat/Split，可以将 Split 输出直接替换为原始输入 Tensor；如果 Concat 输出还有其他消费者，则只能消除 Split 分支，不能删除仍被使用的 Concat。

Vela 5.0.0 的传统 Python TFLite 优化路径采用的是更通用的实现：

1. Concat → 多个 `ConcatSliceWrite`。
2. Split → 多个 `SplitSliceRead`。
3. 尝试将 `SplitSliceRead` 移入下游消费者。
4. 无法移动时，保留 NOP AvgPool 形式的区域读取。

**最重要的区别：Vela 源码证明了 Slice Write/Read 改写和消费者吸收机制，但没有证明它实现了通用的 Concat→Split 直接抵消 Pass。**

---

## 14. 参考资料与源码位置

### 14.1 核心源码

| 文件 | 函数 / 内容 | 作用 |
|---|---|---|
| `ethosu/vela/tflite_graph_optimiser.py` | `rewrite_concat_ops()` | Concat 改写 |
| `ethosu/vela/tflite_graph_optimiser.py` | `rewrite_split_ops()` | Split 改写 |
| `ethosu/vela/tflite_graph_optimiser.py` | `remove_SplitSliceRead()` | 将切片读取移动到消费者或创建 NOP |
| `ethosu/vela/tflite_graph_optimiser.py` | `tflite_optimise_graph()` | 图优化调用顺序 |
| `ethosu/vela/tflite_graph_optimiser.py` | `convert_conv_groups()` | Grouped Conv 拆分和拼接 |
| `ethosu/vela/operation.py` | `get_concat_inputs_axis()` | 提取 Concat 输入和 Axis |
| `ethosu/vela/operation.py` | `get_split_inputs_axis()` | 提取 Split 输入、输出、Axis 和区域 |
| `ethosu/vela/graph_optimiser_util.py` | `create_avg_pool_for_concat()` | 创建 ConcatSliceWrite |
| `ethosu/vela/graph_optimiser_util.py` | `move_splitsliceread_to_consumer()` | 将区域读取移动到消费者 |
| `ethosu/vela/graph_optimiser_util.py` | `check_format_restrictions()` | NHCWB16 格式限制 |
| `ethosu/vela/scheduler.py` | `create_scheduler_representation()` | ConcatSliceWrite 的 OFM 内存要求 |
| `ethosu/vela/high_level_command_to_npu_op.py` | `get_rounding_mode()` / `use_zero_point_0()` | ConcatSliceWrite 的量化和舍入处理 |

### 14.2 在线源码

- [Vela 仓库及目标分支](https://github.com/nxp-imx/ethos-u-vela/tree/lf-6.18.20_2.0.0)
- [TFLite Graph Optimiser](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/tflite_graph_optimiser.py)
- [Graph Optimiser Utility](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/graph_optimiser_util.py)
- [Operation Definition](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation.py)
- [Scheduler](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/scheduler.py)
- [Operation Utilities](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/operation_util.py)
- [High Level Command to NPU Operation](https://github.com/nxp-imx/ethos-u-vela/blob/lf-6.18.20_2.0.0/ethosu/vela/high_level_command_to_npu_op.py)

---

## 15. 待验证事项

以下内容尚未通过实际模型编译或实验验证：

- [ ] 构造 Concat → SplitV → Conv2D 的最小 TFLite 模型，检查 Vela 优化前后的 NNG。
- [ ] 检查 ConcatSliceWrite 是否与前序生产者在 Pass Packing 中合并。
- [ ] 检查 SplitSliceRead 被吸收到 Conv2D 后，最终 NPU Operation 的 IFM 地址、Shape 和偏移。
- [ ] 检查无法吸收时生成的 AvgPool NOP 是否形成独立命令。
- [ ] 比较优化前后 Scratch Buffer 的实际分配。
- [ ] 检查 NHCWB16 与 NHWC 两种布局下的实际编译结果。
- [ ] 通过 TFLite Reference Kernel 与 Vela 输出比较验证数值一致性。
- [ ] 通过实际模型性能报告确认执行周期、内存和数据搬运的变化。

以上事项完成之前，不给出具体性能提升比例，也不将推断描述成已验证的硬件行为。
