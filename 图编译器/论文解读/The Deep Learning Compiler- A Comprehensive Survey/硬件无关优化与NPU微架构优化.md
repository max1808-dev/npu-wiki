# 哪些优化属于硬件无关优化，哪些必须了解 NPU 的微架构？

> 文档类型：技术 Wiki  
> 状态：Draft  
> 版本：v0.3  
> 分析对象：深度学习编译器前端优化与后端硬件相关优化；以 *The Deep Learning Compiler: A Comprehensive Survey* 为主要依据  
> 文档目的：区分不依赖具体目标硬件即可成立的模型/计算图优化，与必须利用目标 NPU 的计算、存储、数据搬运和并行执行特征才能完成的优化；进一步解释两者之间的灰色地带及其对自研 NPU 编译器的影响。

---

## Change History

| 版本 | 日期 | 修改内容 |
|---|---|---|
| Draft v0.1 | 2026-12-10 | 初稿：依据论文 Section 4.3 和 Section 4.4 区分硬件无关与硬件相关优化，补充 NPU 微架构映射、边界案例和工程分析 |
| Draft v0.2 | 2026-12-10 | 新增 Cost Model 与 Auto-tuning 专题：解释成本模型的作用、三类成本模型、参数化、搜索策略、加速机制，并给出面向自研 NPU 的成本建模框架 |
| Draft v0.3 | 2026-12-10 | 整合文档结构：将 Cost Model 与 Auto-tuning 专题并入正文第 8–10 节，统一收口文末总结、参考资料与待研究问题；将 `\\[ ... \\]` / `\$ ... \$` 公式统一为 `$$ ... $$` / `$ ... $` |

---

## 1. 概述：为什么需要区分硬件无关与硬件相关优化？

深度学习编译器面对一个模型时，需要完成两类性质不同的工作：

1. **先判断模型计算本身有没有冗余，能否在不依赖具体芯片的情况下简化。**
2. **再判断简化后的计算应该如何映射到某一颗具体芯片，才能充分利用它的计算单元、存储层次和数据搬运能力。**

例如，模型中存在：

```text
Conv2D → ReLU
```

编译器可以从计算语义出发，判断 Conv2D 和 ReLU 是否满足融合条件。这种判断主要涉及算子语义、数据依赖和数值正确性，不需要先知道 NPU 有多少个 MAC。

但如果要进一步决定：

- Conv2D 每次计算多少个 Output Channel；
- IFM 和 Weight 如何切 Tile；
- Tile 放入哪块 SRAM；
- DMA 何时搬入下一批数据；
- MAC 阵列如何分配计算；
- 数据搬运如何与计算重叠；

就必须知道目标 NPU 的具体硬件结构。

**核心区别：硬件无关优化回答“计算图本身怎样更合理”；硬件相关优化回答“在这颗芯片上怎样执行更高效”。**

论文 *The Deep Learning Compiler: A Comprehensive Survey* 对这一划分给出了明确的架构依据：

- Section 4.3：Frontend Optimizations，讨论基于高层 IR 的硬件无关优化；
- Section 4.4：Backend Optimizations，讨论硬件相关优化、自动调优和优化算子库；
- Section 4.4.1：列出五类常见硬件相关优化。

本 Wiki 按照论文的分类解释，并进一步映射到 NPU 微架构。对论文没有明确规定的工程边界，会标注为 **[推断]** 或 **[工程示例]**。

---

## 2. 先建立整体分层：前端与后端分别做什么？

### 2.1 编译器整体流程

```mermaid
flowchart TB
    A["模型定义<br/>TFLite / ONNX 等"] --> B["Frontend：高层 Graph IR"]
    B --> C["硬件无关图优化"]
    C --> D["优化后的计算图"]
    D --> E["Lowering：转换为低层 IR"]
    E --> F["Backend：目标硬件优化"]
    F --> G["代码 / Kernel / NPU 命令生成"]
    G --> H["目标硬件执行"]
```

**图解：**

- 前端主要处理模型算子、Tensor、Shape 和数据依赖。
- 前端优化主要消除模型计算图中的冗余，简化算子关系。
- Lowering 将高层计算表达转换成更适合执行和硬件映射的低层表示。
- 后端根据具体 CPU、GPU 或 NPU 的硬件特征，选择执行方式并生成目标代码。

这是一种论文所描述的常见架构示意，不代表所有编译器都采用完全相同的阶段名称或严格单向的 Pass 顺序。

### 2.2 论文给出的分类依据

论文 Section 4.3.4 指出，前端基于高层 IR 执行硬件无关优化，常见优化可以归纳为三个层次：

1. Node-level；
2. Block-level；
3. Dataflow-level。

论文 Section 4.4 则指出，后端通常包括：

- Hardware-specific optimizations；
- Auto-tuning；
- Optimized kernel libraries。

其中 Section 4.4.1 进一步列出五类硬件相关优化：

1. Hardware Intrinsic Mapping；
2. Memory Allocation and Fetching；
3. Memory Latency Hiding；
4. Loop-oriented Optimization Techniques；
5. Parallelization。

因此，本文首先按论文的前端/后端分类建立主框架，再讨论实际工程中的交叉情况。

---

## 3. 第一类：硬件无关优化（Hardware-independent Optimizations）

### 3.1 什么叫硬件无关？

这里的“硬件无关”不是说优化永远不考虑任何硬件因素，而是指：

**优化成立的主要依据来自模型计算语义、算子关系、Tensor 属性和数据依赖，不需要知道某颗 NPU 的 MAC 阵列规模、SRAM 容量、DMA 带宽或流水线结构。**

例如：

```text
X + 0 = X
```

如果编译器能够证明某个计算表达确实满足这个恒等关系，就可以进行代数简化。这个正确性判断不依赖 NPU 有多少个 MAC。

但要注意：一个优化的“正确性”可能硬件无关，其“是否值得执行”仍可能受到目标硬件影响。后文会专门解释这种情况。

### 3.2 论文中的三层前端图优化

```mermaid
flowchart TB
    A["Hardware-independent<br/>Frontend Graph Optimizations"]
    A --> B["Node-level"]
    A --> C["Block-level"]
    A --> D["Dataflow-level"]

    B --> B1["Nop Elimination<br/>Node Replacement"]
    C --> C1["Algebraic Simplification"]
    C --> C2["Operator Fusion"]
    C --> C3["Operator Sinking"]
    D --> D1["CSE"]
    D --> D2["DCE / DSE"]
    D --> D3["Static Memory Planning"]
    D --> D4["Layout Transformation"]
```

论文明确把这三层归入前端硬件无关优化。下面逐类说明其主要依据，以及是否存在需要硬件信息的部分。

### 3.3 Node-level：节点级优化

节点级优化只需要分析一个算子节点及其输入输出。

论文 Section 4.3.1 讨论的主要方法包括：

| 优化 | 解决的问题 | 主要依据 | 是否需要 NPU 微架构 |
|---|---|---|---|
| Nop Elimination | 删除没有实际作用的节点，例如零 Padding | 算子语义和参数 | 不需要 |
| Node Replacement | 用等价但成本更低的节点替换原节点 | 算子语义和等价关系 | 正确性判断通常不需要；成本选择可能需要目标信息 |
| Zero-dim-tensor Elimination | 消除特定零维/空维输入条件下无有效工作的节点 | Shape、算子语义 | 不需要 |

#### 示例：零 Padding

```mermaid
flowchart LR
    A["Input"] --> P["Padding<br/>四边均为 0"]
    P --> C["Conv2D"]
    C --> Y["Output"]
```

如果 Padding 的语义确实是恒等映射：

```mermaid
flowchart LR
    A["Input"] --> C["Conv2D"]
    C --> Y["Output"]
```

删除 Padding 的正确性来自算子语义和参数，不需要了解 NPU 的 SRAM、DMA 或 MAC 阵列。

**具体减少了什么？**

- 计算图少一个节点；
- 后续不再需要为该节点保留独立处理；
- 但是否减少物理数据复制或 DMA，取决于原后端是否真的为该节点生成了数据处理操作，不能仅凭图节点消失作出结论。

### 3.4 Block-level：块级优化

论文 Section 4.3.2 讨论三类主要优化。

#### 3.4.1 Algebraic Simplification（代数简化）

包括：

- Algebraic Identification；
- Strength Reduction；
- Constant Folding。

主要依赖数学关系、算子语义和常量信息。

例如，论文讨论了矩阵转置与 GEMM 的关系：

$$
A^T B^T = (BA)^T
$$

在满足矩阵维度和算子语义条件时，可以调整 GEMM 的输入顺序，减少输入侧的 Transpose 操作。

这类变换的正确性不依赖某个 NPU 的阵列规模。

但要注意：**变换后哪种表达在目标硬件上更快，可能依赖硬件。** 例如不同 Layout 下的 GEMM 性能可能差异很大。

#### 3.4.2 Operator Fusion（算子融合）

例如：

```mermaid
flowchart LR
    X["IFM"] --> C["Conv2D"]
    W["Weight"] --> C
    C --> T["中间 Tensor"]
    T --> R["ReLU"]
    R --> Y["OFM"]
```

融合后：

```mermaid
flowchart LR
    X["IFM"] --> F["Conv2D + ReLU"]
    W["Weight"] --> F
    F --> Y["OFM"]
```

从计算语义角度，编译器可以判断两个算子能否组合，并检查中间结果是否还有其他消费者。

但融合是否真正高效，可能需要硬件信息：

- NPU 是否支持在累加输出路径上执行 ReLU；
- 是否有可配置的 Activation 单元；
- 融合后的算子是否仍能映射到现有 MAC 阵列；
- 融合后是否增加寄存器或片上 Buffer 压力；
- 是否会降低并行度。

因此，**融合合法性判断可以主要是硬件无关的；融合收益评估和最终实现通常需要目标后端信息。**

#### 3.4.3 Operator Sinking（算子下沉）

论文举例说明，可以将 Transpose 移到 BatchNorm、ReLU、Sigmoid、Channel Shuffle 等操作之后，以便让相似操作靠近，创造更多代数简化机会。

操作能否移动，首先取决于算子语义及其维度、布局约束；移动后是否有性能收益，则可能依赖目标硬件的数据布局和访存行为。

### 3.5 Dataflow-level：数据流级优化

论文 Section 4.3.3 讨论四类主要优化。

| 优化 | 主要解决的问题 | 正确性/识别主要依据 | 是否需要 NPU 微架构 |
|---|---|---|---|
| CSE | 不同位置重复计算同一表达式 | 表达式、输入和依赖关系等价 | 不需要；是否值得共享可能需要成本信息 |
| DCE | 删除结果不影响模型输出的无用节点 | 全图数据依赖和可观察副作用 | 不需要 |
| DSE | 删除写入后永远不会被使用的存储操作 | 写入/读取关系 | 不需要 |
| Static Memory Planning | 复用生命周期不重叠的 Tensor Buffer | Tensor 生命周期、大小、别名和读写关系 | 逻辑生命周期分析不需要；映射到具体 SRAM 时需要硬件信息 |
| Layout Transformation | 为计算图选择布局并插入转换节点 | Tensor Layout、算子支持和布局约束 | 常常需要目标信息；论文将其放在前端图优化讨论，但布局选择具有硬件相关性 |

#### 3.5.1 CSE：公共子表达式消除

如果两个分支计算的是相同表达式，且输入值和语义属性一致，可以共享已有计算结果。

判断是否为同一表达式，主要依赖计算图和算子语义，不需要知道 NPU 的 MAC 数量。

但共享结果会影响 Tensor 生命周期，因此最终内存代价需要由内存规划阶段评估。

#### 3.5.2 DCE：死代码消除

如果某个计算结果不影响任何模型输出，也没有可观察副作用，就可以删除相应的计算分支。

这主要是全图数据依赖分析，不需要 NPU 微架构信息。

#### 3.5.3 Static Memory Planning：静态内存规划

论文将其放在前端 Dataflow-level 优化中。其核心是根据 Tensor 生命周期复用内存。

例如：

```mermaid
flowchart TB
    A["阶段 1：产生 T1"] --> B["阶段 2：最后使用 T1<br/>同时产生 T2"]
    B --> C["阶段 3：最后使用 T2<br/>产生 T3"]
    B --> D["T1 之后不再存活"]
    C --> E["T2 之后不再存活"]
```

若两个 Tensor 的生命周期不重叠，逻辑上可以考虑共享存储空间。

但需要区分两个层次：

- **生命周期与复用关系分析**：根据计算图依赖和 Tensor 大小完成，通常不需要知道具体 NPU 的 SRAM Bank 结构。
- **物理存储分配**：决定放入哪一级 SRAM、哪个 Bank、地址如何分配、是否满足对齐和端口限制，则需要目标硬件信息。

因此，静态内存规划不是完全不涉及硬件的简单图变换；论文把它放在前端图优化分类中，描述的是图级静态 Buffer 复用问题。面向具体 NPU 的物理存储映射还需要后端完成。

#### 3.5.4 Layout Transformation：布局变换

论文在 Section 4.3.3 讨论 Layout Transformation：编译器选择 Tensor 的数据布局，并在图中插入布局转换节点；实际转换在后端执行时完成。

这里存在一个重要边界：

- 如果只是在抽象层面传播、比较 Layout 约束，可能不需要完整的 NPU 微架构；
- 如果要选择适合某个 NPU 的布局，例如适配其 MAC 阵列、通道分块和数据通路，则必须了解目标硬件特征。

论文明确指出，不同硬件可能偏好不同 Layout，布局转换自身也会消耗内存和计算资源。

### 3.6 硬件无关优化总结

| 优化类别 | 主要依据 | 通常不需要知道的 NPU 信息 |
|---|---|---|
| 节点消除 | 算子语义、参数、Shape | MAC 数量、SRAM 容量、DMA 带宽 |
| 代数简化 | 数学等价关系、常量 | 阵列维度、Bank 数量 |
| CSE | 表达式等价和数据依赖 | DMA 通道数、流水线级数 |
| DCE / DSE | 全图使用关系 | MAC 吞吐率、SRAM 端口 |
| 融合合法性分析 | 算子语义、数据依赖 | 微架构细节通常不是正确性判断的前提 |

注意：上表描述的是优化正确性或基本识别所需的信息，不代表这些优化的性能收益完全与硬件无关。

---

## 4. 第二类：必须了解目标硬件的优化（Hardware-specific Optimizations）

### 4.1 为什么后端必须知道 NPU 微架构？

假设两个 NPU 都支持 Conv2D，但它们的硬件结构不同：

- NPU-A：MAC 阵列为 8×8，片上 SRAM 较小；
- NPU-B：MAC 阵列为 16×16，片上 SRAM 较大；
- 两者 DMA 带宽、SRAM Bank 数量、数据通路和流水线也可能不同。

同一个 Conv2D，不能假设它们使用相同的 Tile 大小、数据分块方式和 DMA 调度。

```mermaid
flowchart TB
    A["同一个 Conv2D Graph"] --> B["NPU-A Backend"]
    A --> C["NPU-B Backend"]
    B --> D["8×8 MAC<br/>小容量 SRAM<br/>A 的 DMA 特征"]
    C --> E["16×16 MAC<br/>大容量 SRAM<br/>B 的 DMA 特征"]
    D --> F["A 的 Tile / Buffer / DMA 计划"]
    E --> G["B 的 Tile / Buffer / DMA 计划"]
```

这就是硬件相关优化的核心：同一计算语义，需要根据不同微架构生成不同执行方案。

### 4.2 论文 Section 4.4.1 的五类硬件相关优化

```mermaid
flowchart TB
    A["Backend Hardware-specific Optimizations"]
    A --> B["Hardware Intrinsic Mapping"]
    A --> C["Memory Allocation & Fetching"]
    A --> D["Memory Latency Hiding"]
    A --> E["Loop-oriented Optimizations"]
    A --> F["Parallelization"]
```

下面严格按照论文的五类方法展开。

### 4.3 Hardware Intrinsic Mapping（硬件 Intrinsic 映射）

#### 解决什么问题？

通用低层 IR 中的一组操作，可能无法自动映射到目标硬件上最高效的专用指令或计算单元。

Hardware Intrinsic Mapping 将符合特定模式的低层操作映射到硬件 Intrinsic，或已经高度优化的 Kernel。

论文中的例子包括：

- TVM 的 extensible tensorization；
- Glow 对量化等硬件相关操作的支持；
- Halide / TVM 将特定 IR 模式映射到不同架构的 SIMD 指令。

#### 需要了解哪些硬件信息？

- 支持哪些 Intrinsic / 专用指令；
- 指令的数据类型和向量宽度；
- 输入输出数据布局；
- 对齐和操作数约束；
- 指令的吞吐率、延迟及适用计算模式。

需要区分：Intrinsic 的功能和编码属于 ISA / 编程接口层信息；吞吐率、流水线占用和资源竞争则属于微架构层信息。要做正确映射，至少需要接口约束；要做性能优化，还需要微架构性能特征。

### 4.4 Memory Allocation and Fetching（内存分配与数据获取）

#### 解决什么问题？

NPU / GPU 等加速器通常具有多级存储：

- 外部 DRAM；
- 片上 SRAM；
- 局部 Buffer；
- 计算单元附近的寄存器或专用存储。

不同存储层的容量、访问延迟和带宽不同。

后端需要决定：

- 哪些数据放在片上；
- 哪些数据留在外部内存；
- 如何从外部内存搬入片上 Buffer；
- 如何在不同计算阶段复用存储；
- 如何安排协作式数据获取。

论文以 GPU 的 Shared Memory 和 Local Memory 为例，介绍 TVM 的 memory scope 调度机制；还提到加速器可以通过类似机制实现特殊 Buffering。

#### NPU 后端必须了解的信息

| 硬件信息 | 为什么需要 |
|---|---|
| SRAM 总容量和各 Buffer 容量 | 判断 Tile 能否放入片上存储 |
| SRAM Bank 数量、深度、位宽 | 进行物理地址和 Bank 映射 |
| 读写端口和访问限制 | 避免资源冲突或无法满足并发访问 |
| 外部内存带宽 | 估计数据搬运成本 |
| DMA 通道、最大传输长度和对齐限制 | 生成合法且高效的数据搬运计划 |
| Buffer 组织方式 | 决定 IFM、Weight、Accumulator 等数据放置方式 |

#### 一个具体例子：IFM Tile 能否放进 SRAM？

假设 NPU 的 IFM Buffer 容量有限。后端需要根据 IFM Tile 的 Shape 和数据位宽计算占用空间：

$$
S_{\text{IFM}} =
H_{\text{tile}} \times W_{\text{tile}} \times C_{\text{tile}} \times Bytes_{\text{element}}
$$

还要考虑 Padding、对齐、双缓冲和其他并行占用。

如果 Tile 超出可用 Buffer 容量，就必须减小 Tile、改变切分方式，或采用其他数据搬运策略。

**这不是仅凭计算图就能决定的。必须知道 NPU 的实际存储结构和容量。**

### 4.5 Memory Latency Hiding（内存延迟隐藏）

#### 解决什么问题？

计算单元在等待数据时可能空闲。后端希望在当前计算执行期间，提前获取下一批数据，或者交错安排多个执行流，以减少计算单元等待内存的时间。

论文特别讨论了具有 Decoupled Access-Execute（DAE）架构的 TPU-like 加速器：后端需要进行调度和细粒度同步，才能得到正确且高效的代码。

论文还介绍 TVM 的 virtual threading schedule primitive：将虚拟线程的操作交错成单一指令流，并插入必要的内存屏障，以形成更好的执行流水线。

#### 需要了解哪些微架构信息？

- DMA 与计算单元是否可以并行工作；
- 数据访问和计算是否解耦；
- DMA 是否支持多笔在途事务；
- Buffer 是否支持双缓冲或多缓冲；
- 计算与 DMA 之间如何同步；
- 是否有硬件队列、事件或屏障机制；
- 数据到达与计算消费之间的依赖关系。

#### 具体示例：DMA 与 MAC 重叠

```mermaid
flowchart TB
    subgraph T1["时间段 1"]
        A1["DMA：搬运 Tile 0"]
        B1["MAC：空闲等待"]
    end
    subgraph T2["时间段 2"]
        A2["DMA：搬运 Tile 1"]
        B2["MAC：计算 Tile 0"]
    end
    subgraph T3["时间段 3"]
        A3["DMA：搬运 Tile 2"]
        B3["MAC：计算 Tile 1"]
    end
    T1 --> T2 --> T3
```

这个例子表示一种可能的重叠执行方式，并不表示所有 NPU 都支持这样的并发。

如果 NPU 只有一个共享 Buffer，或者 DMA 与 MAC 无法并行访问存储，那么上述重叠可能无法实现。

**因此，Memory Latency Hiding 必须了解真实的 DMA、Buffer、计算单元和同步机制。**

### 4.6 Loop-oriented Optimization Techniques（面向循环的优化）

论文列举五种关键技术：

1. Loop Fusion；
2. Sliding Windows；
3. Tiling；
4. Loop Reordering；
5. Loop Unrolling。

这些技术本身是通用编译技术，但后端选择具体变换方式和参数时，往往需要了解目标硬件。

#### 4.6.1 Loop Fusion（循环融合）

将具有相同迭代边界的循环合并，以改善数据复用。

例如：

```text
for i:
    A[i] = f(X[i])

for i:
    Y[i] = g(A[i])
```

可以在合法条件下合并：

```text
for i:
    A_tmp = f(X[i])
    Y[i] = g(A_tmp)
```

可能减少中间结果存储和重复访存。

但如果要决定融合后是否能让数据留在 NPU 的局部 Buffer 中，就需要了解 Buffer 容量和访存结构。

#### 4.6.2 Sliding Windows（滑动窗口）

论文描述的核心思想是：需要时才计算数据，并在仍可复用期间暂存结果。

它通过交错两个循环的计算来复用数据，但会在并行度和数据复用之间进行权衡。

用于 NPU 时，需要了解：

- 局部 Buffer 容量；
- 数据复用窗口大小；
- 计算阵列消耗数据的速度；
- 数据读写带宽和访问冲突。

#### 4.6.3 Tiling（分块）

将循环划分为外层 Tile 循环和内层 Tile 内循环：

```text
for tile:
    for element_in_tile:
        compute()
```

Tiling 的目的之一是让 Tile 能放入目标存储层，从而改善数据局部性。

论文明确指出 Tile 大小与硬件相关，许多深度学习编译器通过 Auto-tuning 搜索 Tiling 模式和尺寸。

**NPU 的 Tile 大小不能只由算子 Shape 决定，还要考虑：**

- SRAM 容量；
- MAC 阵列维度；
- 数据位宽；
- DMA 带宽；
- Buffer 数量；
- 对齐和 Bank 访问限制。

#### 4.6.4 Loop Reordering（循环重排）

改变嵌套循环的执行顺序，以优化内存访问和空间局部性。

但循环重排必须保证不存在被破坏的迭代依赖。

对于 NPU，最优循环顺序还取决于：

- 数据 Layout；
- MAC 阵列的数据消费顺序；
- SRAM Bank 组织；
- IFM / Weight / OFM 的复用方式。

#### 4.6.5 Loop Unrolling（循环展开）

将循环体复制多份，减少循环控制开销，并为指令级并行创造机会。

但展开过多也可能：

- 增加代码体积；
- 增加寄存器压力；
- 加剧局部存储需求；
- 无法带来更多有效并行度。

因此，需要结合目标处理器的寄存器资源、指令吞吐和计算单元结构选择展开因子。

### 4.7 Parallelization（并行化）

#### 解决什么问题？

现代处理器和加速器通常具有多线程、SIMD 或专用并行计算单元。后端需要把可并行的计算映射到这些资源上，以提高硬件利用率。

论文讨论了：

- CPU 线程级并行；
- SIMD 向量化；
- GPU Block / Thread 映射；
- 多层级 Tiling 和 Striding 中的层次并行。

#### NPU 后端需要了解的信息

- MAC 阵列的行列规模；
- 每周期可执行的乘加数量；
- 输入和权重的分发方式；
- Channel / Pixel / Kernel 等维度如何映射；
- 阵列是否支持部分激活或部分累加；
- 并行任务之间的存储冲突；
- 计算单元和 DMA 的并行关系。

例如，NPU MAC 阵列为 8×8 时，后端可能考虑如何将输出 Channel 和空间维度映射到阵列；如果另一颗 NPU 是 16×16，映射方案和 Tile 参数就可能不同。

这类决策不能只根据 Graph IR 得出。

---

## 5. 哪些优化处于两者之间？不能简单贴上“硬件无关”标签

前面两类看起来很清楚，但实际编译器中存在一些跨层优化。

### 5.1 Operator Fusion：正确性可以硬件无关，收益依赖硬件

例如 Conv2D + ReLU：

- 是否数学等价、是否有额外消费者：主要是图语义问题；
- NPU 是否有融合 Activation 路径：硬件能力问题；
- 融合后是否减少外部内存访问：后端实现问题；
- 融合是否导致 Tile 变小或 Buffer 压力变大：微架构和资源问题。

因此不能简单说“算子融合完全不需要硬件信息”。

### 5.2 Static Memory Planning：生命周期分析与物理分配不同

- Tensor 生命周期分析：由计算图依赖决定；
- Buffer 复用合法性：还要检查读写、别名和原地操作约束；
- 物理 SRAM 分配：需要 SRAM 容量、Bank、端口、对齐和访问限制。

论文将 Static Memory Planning 放在前端 Dataflow-level 优化中，但实际 NPU 物理存储映射必然需要目标硬件信息。

### 5.3 Layout Transformation：布局语义与目标布局选择不同

- Layout 是否等价、转换节点如何表示：可以在抽象 IR 层处理；
- 选择 NPU 最合适的 Layout：需要了解 NPU 数据通路和计算阵列；
- 真正执行数据重排：由后端生成具体实现；
- 转换开销是否值得：需要目标硬件性能模型或实测。

论文明确指出，不同硬件可能偏好不同 Layout，且转换本身会消耗资源。

### 5.4 Auto-tuning：搜索机制通用，搜索空间必须描述硬件

论文 Section 4.4.2 指出，Auto-tuning 的参数化包括：

- Data and target；
- Optimization options。

其中 Target 参数描述硬件特征和约束。例如 GPU 的 Shared Memory 和 Register Size。

所以：

- 搜索算法、成本模型框架可以跨硬件复用；
- 候选 Tile、并行度、Memory Scope 等参数范围必须结合目标硬件；
- 最优配置通常不能跨不同微架构直接复用。

### 5.5 边界案例总结

| 优化 | 硬件无关部分 | 需要硬件信息的部分 |
|---|---|---|
| Operator Fusion | 数学等价、依赖关系、消费者检查 | 融合支持、资源压力、实际收益 |
| Static Memory Planning | Tensor 生命周期和逻辑复用关系 | 物理 SRAM / Bank / 地址映射 |
| Layout Transformation | Layout 表示、语义合法性 | 目标 Layout 选择、重排代价 |
| Loop Fusion | 循环依赖合法性 | 是否改善目标硬件的数据复用 |
| Tiling | 迭代空间切分的通用机制 | Tile 大小、存储层级和阵列映射 |
| Auto-tuning | 搜索框架和算法 | Target 参数、搜索空间、成本评估 |

---

## 6. 面向自研 NPU：后端到底需要掌握哪些微架构参数？

如果要为自研 NPU 开发编译器，后端不能只知道“芯片支持 Conv2D、Pooling、Elementwise”。还需要知道这些算子在硬件内部如何执行。

### 6.1 计算阵列参数

| 参数 | 对编译器的影响 |
|---|---|
| MAC 阵列行数、列数 | 决定计算映射和并行 Tile 规模 |
| 每周期 MAC 能力 | 估算计算吞吐 |
| 支持的数据精度 | 决定量化和算子映射方式 |
| IFM / Weight 分发结构 | 决定数据维度映射和复用方式 |
| Accumulator 位宽和容量 | 决定累加范围及分块策略 |
| 激活与量化单元能力 | 决定算子融合和输出处理方式 |

### 6.2 存储系统参数

| 参数 | 对编译器的影响 |
|---|---|
| SRAM 总容量 | 判断整体 Tile 和 Buffer 规划是否可行 |
| IFM / Weight / ACC Buffer 容量 | 决定不同数据块的分配 |
| Bank 数量和组织 | 决定地址映射及 Bank 冲突规避 |
| 读写端口数量 | 决定并发访问能力 |
| 数据位宽和对齐要求 | 决定数据布局和 DMA 参数 |
| Buffer 是否双缓冲 | 决定是否可以重叠搬运与计算 |

### 6.3 DMA 与互连参数

| 参数 | 对编译器的影响 |
|---|---|
| DMA 通道数 | 决定可并行搬运任务数 |
| 最大 Burst / 传输长度 | 决定 DMA 分块方式 |
| DMA 带宽 | 影响搬运成本和计算/访存平衡 |
| 地址对齐限制 | 决定数据地址和 Tile 边界 |
| AXI 数据宽度及 outstanding 能力 | 影响实际访存吞吐 |
| DMA 与计算是否并发 | 决定是否能够隐藏访存延迟 |

### 6.4 执行与同步参数

| 参数 | 对编译器的影响 |
|---|---|
| 命令队列深度 | 决定可提交的在途任务数量 |
| Compute 与 DMA 是否解耦 | 决定任务调度模型 |
| Buffer 切换机制 | 决定双缓冲或多缓冲调度 |
| 完成事件和同步机制 | 决定依赖等待和命令顺序 |
| 是否支持多 Stripe 在途 | 决定跨 Stripe 的重叠调度 |
| 错误和中断机制 | 影响运行时的任务管理和恢复 |

**说明：** 上述是编译器可能需要的目标硬件信息类别，不代表每项都必须由编译器直接控制，也不代表论文规定了某个 NPU 必须具备这些参数。具体接口取决于芯片架构和软件/硬件协同设计。

---

## 7. 一个完整例子：Conv2D 在硬件无关和硬件相关阶段分别做什么？

假设模型中存在：

```text
IFM → Conv2D → ReLU → OFM
```

### 7.1 前端：硬件无关优化

前端主要回答：

1. Conv2D 的输入、输出 Shape 是什么？
2. ReLU 是否可以与 Conv2D 融合？
3. 中间 Tensor 是否还有其他消费者？
4. 是否存在重复计算？
5. 是否存在无用节点？
6. Tensor 的逻辑 Layout 是什么？

产物是语义正确、结构更简洁的计算图或高层 IR。

### 7.2 后端：针对 NPU 微架构优化

后端需要回答：

1. OFM 按空间维度还是 Channel 维度切 Tile？
2. IFM Tile 和 Weight Tile 分别多大？
3. 每个 Tile 是否能放入 SRAM？
4. Tile 如何映射到 MAC 阵列？
5. IFM、Weight 由哪个 DMA 通道搬运？
6. 当前计算时能否预取下一个 Tile？
7. Accumulator 放在哪里，何时写回？
8. 如何处理尾部不足一个完整 Tile 的情况？

### 7.3 两个阶段的对照

```mermaid
flowchart TB
    A["Conv2D + ReLU 模型图"]
    A --> B["Frontend"]
    B --> C["算子融合 / 图简化"]
    C --> D["优化后的 Conv2D 计算语义"]
    D --> E["Backend：读取 NPU Target 信息"]
    E --> F["Tiling / MAC Mapping"]
    E --> G["SRAM Buffer Planning"]
    E --> H["DMA Scheduling"]
    F --> I["NPU 命令流"]
    G --> I
    H --> I
```

### 7.4 具体收益应该怎样描述？

| 阶段 | 能确认的变化 | 不能直接推断的结果 |
|---|---|---|
| 前端融合 | 图中 Conv2D 和 ReLU 组合关系改变 | 不一定已经减少外部内存读写 |
| 后端 Tiling | 计算被划分成适合目标资源的 Tile | 不一定所有 Tile 都能达到峰值吞吐 |
| Buffer Planning | 数据被分配到具体存储资源 | 不一定没有 Bank 冲突 |
| DMA Scheduling | 生成数据搬运顺序和重叠计划 | 不一定实际 DMA 带宽达到理论值 |
| Parallelization | 计算映射到多个并行资源 | 不一定所有计算单元始终满载 |

这也是为什么不能只看优化后的 Graph IR，就断言 NPU 已经获得某个性能收益。

---

## 8. Cost Model（成本模型）：编译器如何判断哪种执行方案更好？

### 8.1 为什么需要 Cost Model？

前面已经说明，后端会针对同一个算子生成多种执行方案。

以 Conv2D 为例，编译器可能生成多个候选配置：

- 方案 A：较大的 IFM Tile，较少的循环次数；
- 方案 B：较小的 IFM Tile，降低片上 SRAM 占用；
- 方案 C：优先复用 Weight，减少 Weight 的重复搬运；
- 方案 D：优先复用 IFM，减少 IFM 的重复搬运。

这些方案在功能上都可能正确，但执行效率不同。

编译器需要回答：

**在给定模型输入和目标 NPU 的情况下，哪一种配置预计执行时间更短，或者更符合当前优化目标？**

Cost Model 就是用来估计候选执行方案代价的模型。它为 Auto-tuning 提供候选方案的评价依据。

需要区分：

- **Cost Model**：预测一个候选方案的代价；
- **Auto-tuning**：产生、评价并选择候选配置的过程；
- **Benchmark**：在真实目标设备上运行候选方案，测量实际执行时间。

Cost Model 不等于实际运行时间。它的预测是否准确，需要通过真实设备测量验证。

### 8.2 Cost Model 在 Auto-tuning 中的位置

论文 Section 4.4.2 将 Auto-tuning 概括为四个组成部分：

1. Parameterization；
2. Cost Model；
3. Searching Technique；
4. Acceleration。

```mermaid
flowchart TB
    A["模型输入 + Target 硬件信息"] --> B["Parameterization<br/>定义可调参数"]
    B --> C["Searching Technique<br/>生成候选配置"]
    C --> D["Cost Model<br/>评价候选配置"]
    D --> E["选择较优配置"]
    E --> F{"是否继续搜索？"}
    F -->|是| C
    F -->|否| G["输出选定配置"]
    G --> H["生成目标代码 / NPU 命令"]
```

**图解：**

- Parameterization 决定哪些参数可以调整；
- Searching Technique 决定下一轮尝试哪些配置；
- Cost Model 对候选配置进行性能评价；
- 搜索过程根据评价结果继续探索或停止。

如果使用真实硬件测量作为候选评价，测量结果也可以直接作为 Cost Model 的监督数据或评价值。论文所述 Auto-tuning 体系中，成本模型和搜索技术是不同组成部分，不应把两者混为一谈。

### 8.3 论文介绍的三类 Cost Model

论文 Section 4.4.2 将成本模型分为三类：

1. Black-box Model；
2. ML-based Cost Model；
3. Pre-defined Cost Model。

#### 8.3.1 Black-box Model（黑盒模型）

**基本思想：不分析编译任务内部特征，只关注候选配置最终执行时间。**

典型流程：

```mermaid
flowchart TB
    A["候选配置"] --> B["编译生成代码"]
    B --> C["在目标设备执行"]
    C --> D["测量执行时间"]
    D --> E["返回性能结果"]
```

例如，针对 Conv2D 的某个 Tile 配置：

1. 编译器生成对应代码；
2. 在目标 NPU 上运行；
3. 测量执行时间；
4. 将时间作为该候选配置的评价结果。

**优点：**

- 不需要提前建立复杂的硬件性能公式；
- 评价依据是目标设备上的实际运行结果；
- 可以捕捉一些难以准确建模的硬件行为。

**缺点：**

- 每个候选方案都可能需要编译和实际运行；
- 搜索空间较大时，测量开销很高；
- 缺少任务特征指导时，搜索可能效率较低；
- 测量环境中的噪声可能影响结果。

论文指出 Tensor Comprehensions（TC）采用 Black-box Model。

#### 8.3.2 ML-based Cost Model（基于机器学习的成本模型）

**基本思想：利用已经探索过的候选配置及其性能数据，训练模型预测新配置的性能。**

```mermaid
flowchart TB
    A["历史候选配置"] --> C["特征提取"]
    B["历史实测性能"] --> D["训练数据"]
    C --> D
    D --> E["训练 ML Cost Model"]
    E --> F["预测新候选配置性能"]
    F --> G["搜索器选择候选配置"]
    G --> H["真实设备测量"]
    H --> I["更新历史数据"]
    I --> E
```

模型可以学习：

- Tile 大小与执行时间的关系；
- 循环组织方式与数据复用的关系；
- 并行度与硬件利用率的关系；
- 不同输入 Shape 对性能的影响。

论文给出的例子：

| 编译器 | 论文提到的模型 |
|---|---|
| TVM | Gradient Tree Boosting（GBDT） |
| XLA | Feedforward Neural Network（FNN） |

**优点：**

- 可以利用历史测量结果预测尚未实际运行的配置；
- 随着探索数据增加，预测能力可以更新；
- 能够帮助搜索器减少不必要的实测次数。

**缺点：**

- 需要收集训练数据；
- 模型预测可能不准确；
- 目标硬件、算子类型或 Shape 分布发生变化时，可能需要重新训练或校准；
- 训练数据覆盖不足时，模型可能无法正确评价未探索区域。

#### 8.3.3 Pre-defined Cost Model（预定义成本模型）

**基本思想：根据编译任务和目标硬件的特征，预先建立性能估算模型。**

例如，针对一个 NPU Conv2D，工程上可以建立如下估算：

$$
T_{\text{total}} \approx
T_{\text{compute}} +
T_{\text{memory}} +
T_{\text{overhead}}
$$

其中：

- $T_{\text{compute}}$：计算部分的估算时间；
- $T_{\text{memory}}$：数据搬运和存储访问的估算时间；
- $T_{\text{overhead}}$：命令、同步和其他执行开销。

如果计算和数据搬运可以重叠，不能简单地把两者相加；更合理的模型可能需要考虑两者的重叠关系，例如：

$$
T_{\text{steady-state}} \approx
\max(T_{\text{compute}},T_{\text{memory}})
$$

这个公式仅是**简化的工程示意模型**，成立需要计算和搬运能够并行、流水线能够稳定运行，并且没有其他瓶颈。实际模型还需要考虑启动延迟、尾部处理、资源竞争和同步开销。

**优点：**

- 预测过程通常不需要对每个候选方案都实际运行；
- 计算开销较低；
- 可以利用已知的硬件结构解释性能差异；
- 适合在搜索前快速过滤明显不可行或明显低效的配置。

**缺点：**

- 需要投入大量工程工作建立模型；
- 需要针对新的硬件和模型重新校准；
- 如果没有准确描述 DMA、SRAM Bank 冲突、流水线等行为，估算可能偏离真实性能；
- 模型越精细，建立和维护成本通常越高。

论文指出，预定义模型相较 ML 模型具有较低的模型计算开销，但需要为新的模型和硬件重新构建，工程成本较高。

### 8.4 三类 Cost Model 对比

| 对比项 | Black-box | ML-based | Pre-defined |
|---|---|---|---|
| 主要依据 | 真实运行时间 | 历史数据训练出的预测模型 | 预先建立的性能模型 |
| 是否需要真实设备测量 | 评价候选时通常需要 | 训练和校准时需要 | 建模和校准时通常需要 |
| 候选评价开销 | 较高 | 预测开销通常较低 | 模型计算开销通常较低 |
| 是否需要训练数据 | 不一定需要 | 需要 | 不一定采用机器学习训练，但需要硬件参数和校准数据 |
| 对硬件行为的显式理解 | 不要求 | 由特征和数据间接学习 | 通常需要显式建模 |
| 主要风险 | 搜索测量成本高 | 预测误差和数据覆盖不足 | 模型不完整或参数不准确 |
| 论文举例 | TC | TVM、XLA | 通用分类，论文未在此处指定某个具体编译器 |

**重要区别：** Black-box 直接评价运行结果，不代表完全不需要目标硬件；实际测量本身就发生在目标设备上。ML-based 和 Pre-defined 则试图减少对每个候选配置都进行完整实测的需求。

---

## 9. Auto-tuning 的另外三个组成部分

Cost Model 只是 Auto-tuning 的一个部分。论文 Section 4.4.2 还讨论了 Parameterization、Searching Technique 和 Acceleration。

### 9.1 Parameterization（参数化）

参数化是指：先定义编译器允许调整哪些参数，以及这些参数可以取什么值。

论文将其分为两方面。

#### 9.1.1 Data and Target

Data 描述输入数据特征，例如：

- Tensor Shape；
- Batch Size；
- 算子参数；
- 数据类型。

Target 描述目标硬件特征和约束，例如：

- GPU Shared Memory 容量；
- Register Size；
- 目标设备支持的并行资源。

对于 NPU，还可以进一步包括 SRAM 容量、MAC 阵列维度、DMA 能力等。这部分是面向 NPU 的工程扩展，不是论文在此处列出的固定清单。

#### 9.1.2 Optimization Options

优化选项是编译器允许调整的执行策略，例如：

- Loop-oriented Optimization；
- Tile Size；
- Loop Order；
- Parallelization；
- 数据布局和存储 Scope。

论文指出：

- TVM 同时考虑预定义和用户定义的调度及参数；
- TC 和 XLA 更倾向于参数化那些与性能高度相关、且后续容易调整的优化选项。

### 9.2 Searching Technique（搜索技术）

搜索技术决定：从大量候选配置中，如何逐步找到较优配置。

论文介绍了以下方法。

#### 9.2.1 初始化和搜索空间确定

搜索开始前，需要决定：

- 初始配置如何选择；
- 哪些参数可以变化；
- 每个参数允许的范围；
- 哪些配置由于硬件约束而不可行。

初始配置可以来自随机选择、用户指定或历史最优配置。

搜索空间可以由开发者根据领域知识指定，也可以从计算描述中自动提取。

论文指出：

- TVM 允许开发者定义搜索空间，并支持根据计算描述自动提取；
- TC 依赖编译缓存和预定义规则。

#### 9.2.2 Genetic Algorithm（遗传算法，GA）

遗传算法将：

- 一个参数看作一个 Gene；
- 一组参数组成一个 Candidate；
- Candidate 的评价结果作为 Fitness。

通过以下操作产生新的候选：

1. Crossover（交叉）；
2. Mutation（变异）；
3. Selection（选择）。

```mermaid
flowchart TB
    A["初始候选配置"] --> B["评价 Fitness"]
    B --> C["选择候选"]
    C --> D["交叉与变异"]
    D --> E["产生新一代候选"]
    E --> B
    B --> F["达到停止条件"]
    F --> G["输出较优配置"]
```

论文指出 TC 在 Auto-tuning 中采用遗传算法。

#### 9.2.3 Simulated Annealing（模拟退火，SA）

模拟退火允许算法以一定概率接受更差的候选方案，并逐步降低接受差解的概率。

其目的在于避免搜索过早陷入局部最优，并在有限迭代次数内寻找较好的近似解。

论文指出 TVM 采用模拟退火算法。

#### 9.2.4 Reinforcement Learning（强化学习，RL）

强化学习通过与环境交互，根据奖励信号学习如何选择动作。

在 Auto-tuning 中，可以把：

- 当前调度配置视为状态；
- 修改参数视为动作；
- 性能评价视为奖励或反馈。

论文指出，基于 TVM 的 Chameleon 使用强化学习进行 Auto-tuning。

### 9.3 Acceleration（加速 Auto-tuning 本身）

Auto-tuning 本身可能非常耗时，因为它需要生成、编译和评价大量候选配置。

论文讨论了两种加速方向。

#### 9.3.1 Parallelization（并行搜索）

将候选配置的编译和执行分配给多个 CPU 线程、GPU 或不同目标设备并行处理。

论文给出的例子：

- TC：多线程、多 GPU 评估候选配置；
- TVM：支持 Cross-compilation 和 RPC，可以在本地编译，并在多个目标设备上运行不同配置。

#### 9.3.2 Configuration Reuse（配置复用）

如果之前已经为某个算子和配置找到较优结果，就不必每次重新搜索。

可以保存：

- 算子与输入条件；
- 调度配置；
- 编译结果或性能记录；
- 对应的 Target 信息。

论文指出：

- TC 使用 Compilation Cache 保存已知较快的代码版本；
- TVM 使用日志记录调度算子的最优配置，并在后续编译时查询。

论文还特别说明，TVM 对 Halide IR 中的算子（例如 Conv2D）分别进行 Auto-tuning，因此每个算子的最优配置是单独确定的。

这意味着算子级最优配置不必然等于整张计算图的全局最优配置。跨算子融合、内存复用和调度可能改变端到端的最优选择。后一句是基于编译器优化关系的工程推断。

---

## 10. 面向自研 NPU：如何建立第一版 Cost Model？

本节是面向自研 NPU 编译器的工程分析，属于 **[工程建议]**，不是论文规定的实现方案。

### 10.1 不要一开始就建立过于复杂的模型

建议先针对最重要的算子建立可解释的估算模型，例如：

- Conv2D；
- DepthwiseConv2D；
- AveragePool / MaxPool；
- Elementwise Add / Mul；
- Activation。

先让编译器能够比较几个候选 Tile 配置，再逐步加入 DMA、Bank 冲突和流水线因素。

### 10.2 Conv2D 的基础计算量

对于标准 Conv2D（`groups = 1`），设：

- 输入尺寸为 $H \times W \times C_{in}$；
- 输出尺寸为 $H_o \times W_o \times C_{out}$；
- Kernel 尺寸为 $K_h \times K_w$。

忽略边界和特殊优化时，乘加操作数量可估算为：

$$
MACs =
H_o \times W_o \times C_{out}
\times K_h \times K_w \times C_{in}
$$

如果 NPU 的有效 MAC 吞吐率为 $P_{\text{MAC}}$，一个最简单的计算时间下界估算是：

$$
T_{\text{compute}} \geq
\frac{MACs}{P_{\text{MAC}}}
$$

这里的 $P_{\text{MAC}}$ 必须明确单位和计数口径。例如，1 MAC 是否按 1 次操作还是 2 FLOPs 统计，不能混用。

该公式只是理想计算下界，尚未考虑：

- MAC 阵列利用率；
- Tile 尾部浪费；
- 数据分发开销；
- Accumulator 读写；
- 流水线启动和排空；
- 计算资源竞争。

### 10.3 数据搬运量估算

一个基础模型还需要估算 IFM、Weight 和 OFM 的数据量：

$$
Bytes_{\text{IFM}} =
N_{\text{IFM elements}} \times Bytes_{\text{element}}
$$

$$
Bytes_{\text{Weight}} =
N_{\text{Weight elements}} \times Bytes_{\text{element}}
$$

$$
Bytes_{\text{OFM}} =
N_{\text{OFM elements}} \times Bytes_{\text{element}}
$$

理想情况下，可以根据外部内存带宽估算搬运时间：

$$
T_{\text{memory}} \geq
\frac{Bytes_{\text{transferred}}}{BW_{\text{effective}}}
$$

其中 `Bytes_transferred` 必须是实际需要经过相应存储层级的数据量，不能简单地把 IFM、Weight、OFM 各读取一次就当作真实流量。数据复用、重复搬运、缓存命中和 DMA 行为都会改变实际流量。

### 10.4 为什么仅有 MAC 吞吐率和 DMA 带宽还不够？

假设两个候选配置具有相同的 MAC 数量和理论 DMA 带宽，但：

- 配置 A 的访问模式导致多个请求集中到同一个 SRAM Bank；
- 配置 B 的访问分布更均匀。

配置 A 可能出现 Bank 冲突，导致计算单元无法持续获得数据。

因此，更精细的 Cost Model 还要逐步纳入：

- SRAM Bank 访问冲突；
- IFM / Weight / ACC 的读写端口竞争；
- DMA Burst 效率；
- 地址对齐；
- outstanding 事务数量；
- 双缓冲切换开销；
- 命令队列等待；
- 计算与搬运的重叠程度。

这些因素必须以真实 NPU RTL、接口约束或测量结果为依据，不能仅凭理论猜测。

### 10.5 一个分层 Cost Model 结构

```mermaid
flowchart TB
    A["候选执行配置"] --> B["计算模型"]
    A --> C["存储模型"]
    A --> D["DMA 模型"]
    A --> E["调度模型"]

    B --> F["计算时间估算"]
    C --> G["SRAM 访问 / 冲突估算"]
    D --> H["搬运时间估算"]
    E --> I["等待 / 同步 / 重叠估算"]

    F --> J["综合 Cost"]
    G --> J
    H --> J
    I --> J

    J --> K["候选配置排序"]
```

**各子模型的职责：**

| 子模型 | 主要输入 | 输出 |
|---|---|---|
| 计算模型 | MAC 数量、阵列规模、利用率 | 计算时间估算 |
| 存储模型 | Tensor Tile、Bank 组织、端口限制 | 访问代价和冲突估算 |
| DMA 模型 | 搬运字节数、Burst、带宽、事务限制 | 搬运时间估算 |
| 调度模型 | 双缓冲、队列深度、依赖和同步关系 | 等待时间及重叠效果 |
| 综合模型 | 各部分估算结果 | 候选方案的总成本 |

### 10.6 Cost Model 必须与测量结果校准

建议建立如下验证闭环：

```mermaid
flowchart TB
    A["Cost Model 预测候选配置"] --> B["选择候选配置"]
    B --> C["生成 NPU 命令 / 代码"]
    C --> D["真实硬件运行"]
    D --> E["采集实际周期数"]
    E --> F["比较预测值与实测值"]
    F --> G["分析误差来源"]
    G --> H["修正模型参数 / 模型结构"]
    H --> A
```

至少记录：

- 模型和算子 Shape；
- 数据类型和 Layout；
- Tile 配置；
- MAC 理论工作量；
- IFM / Weight / OFM 搬运量；
- DMA 实际传输情况；
- 计算周期；
- 等待周期；
- 总执行周期；
- Cost Model 预测值；
- 预测误差。

如果没有真实硬件测量，就只能称为理论估算或初始模型，不能称为已经验证的性能模型。

---

## 11. 总结

### 11.1 硬件无关与硬件相关优化如何分工？

#### 11.1.1 硬件无关优化主要解决什么？

- 删除无效算子；
- 简化代数表达；
- 合并可融合算子；
- 消除重复计算；
- 删除无用计算；
- 分析 Tensor 生命周期；
- 建立抽象 Layout 约束。

这些优化主要依赖模型语义、Shape、数据依赖和高层 IR。

#### 11.1.2 必须了解 NPU 微架构的优化主要解决什么？

- 将计算映射到 MAC 阵列；
- 决定 Tile 大小和循环组织；
- 分配片上 SRAM 和各类 Buffer；
- 生成 DMA 搬运计划；
- 隐藏内存访问延迟；
- 避免 Bank 冲突和资源争用；
- 安排并行计算与同步；
- 映射专用指令或硬件 Intrinsic。

这些优化必须利用目标 NPU 的计算、存储、互连和执行机制。

#### 11.1.3 最重要的认识

**硬件无关优化不等于完全不考虑硬件；硬件相关优化也不意味着所有图优化都必须推迟到后端。**

更准确的分工是：

- 前端先根据模型语义判断哪些变换正确、哪些计算冗余；
- 后端再根据 NPU 微架构判断这些变换如何实现，以及哪种执行方案真正高效；
- 对融合、布局和内存规划等跨层问题，需要前后端协作，不能简单归为某一侧独立完成。

对于自研 NPU，最关键的工作之一，是建立清晰的 Target 描述：把 MAC 阵列、SRAM、DMA、互连、Buffer 和执行同步机制等信息提供给后端优化器和成本模型。

---

### 11.2 Cost Model 与 Auto-tuning 闭环结论

1. Cost Model 的作用是评价候选执行配置的代价，为 Auto-tuning 提供决策依据。
2. 论文将 Cost Model 分为 Black-box、ML-based 和 Pre-defined 三类。
3. Auto-tuning 不只有 Cost Model，还包括 Parameterization、Searching Technique 和 Acceleration。
4. 搜索算法负责产生候选配置，成本模型负责评价候选配置，两者是不同职责。
5. 对自研 NPU，Cost Model 需要逐步纳入 MAC、SRAM、DMA、Bank 冲突、Buffer 和执行同步等真实硬件特征。
6. 理论估算不能代替真实硬件测量。必须通过测量校准模型，并记录预测误差。
7. 单个算子的最优配置不一定等于整个子图或模型的最优配置；后续还需要考虑算子融合、数据复用和跨算子调度。

**本专题最重要的认识：**

硬件相关优化产生大量候选执行方案；Auto-tuning 负责探索这些方案；Cost Model 负责预测方案代价；真实硬件测量负责验证预测是否可信。四者共同构成后端性能优化闭环。

---

## 12. 参考资料与证据边界

### 12.1 主要论文依据

Mingzhen Li et al., *The Deep Learning Compiler: A Comprehensive Survey*, arXiv:2002.03794v4, 2020.

- **Section 3 — Common Design Architecture of DL Compilers**：Frontend、IR、Backend 的整体架构，以及前后端优化职责划分。
- **Section 4.3 — Frontend Optimizations**：4.3.1 Node-level（节点消除与替换）、4.3.2 Block-level（代数简化、算子融合、算子下沉）、4.3.3 Dataflow-level（CSE、DCE、静态内存规划、布局变换）、4.3.4 Discussion。
- **Section 4.4 — Backend Optimizations**：
  - 4.4.1 Hardware-specific Optimization（Hardware Intrinsic Mapping、Memory Allocation and Fetching、Memory Latency Hiding、Loop-oriented Optimization Techniques、Parallelization）；
  - 4.4.2 Auto-tuning（Parameterization、Cost Model、Searching Technique、Acceleration）；
  - 4.4.3 Optimized Kernel Libraries（DNNL、cuDNN、MIOpen 及专用加速器库）；
  - 4.4.4 Discussion（后端优化的整体职责）。

### 12.2 证据类型

| 论点 | 证据类型 | 说明 |
|---|---|---|
| 前端基于高层 IR 执行硬件无关优化（Node / Block / Dataflow 三层） | [论文明确说明] | Section 3、4.3、4.3.4 |
| 后端包含硬件相关优化（五类）、自动调优（四部分）和优化库 | [论文明确说明] | Section 4.4、4.4.1、4.4.2 |
| Tiling 尺寸与目标硬件相关；Auto-tuning Target 参数包含硬件特征 | [论文明确说明] | Section 4.4.1、4.4.2 |
| Black-box、ML-based、Pre-defined 三类 Cost Model 及 TC/TVM/XLA 例子 | [论文明确说明] | Section 4.4.2 |
| GA、SA、RL 搜索方法、并行搜索与配置复用 | [论文明确说明] | Section 4.4.2 |
| 融合合法性与融合收益评估分开；Static Memory Planning 逻辑分析与物理分配拆分 | [推断] | 根据算子语义和硬件实现职责区分 |
| 跨算子全局最优与算子独立调优的差异 | [推断] | 基于跨算子融合、内存复用与调度关系的工程推断 |
| 自研 NPU 微架构参数清单、Conv2D MACs/带宽公式与分层 Cost Model | [工程示例/建议] | 用于建立 Target 描述与初始估算，不是论文规定清单 |
| 特定 NPU 的 DMA/Compute 重叠、双缓冲、Bank 冲突等真实行为 | [待验证] | 必须以具体 RTL、接口文档与硬件实测为准 |

### 12.3 分析边界

1. 论文中的前端/后端分类是对常见深度学习编译器架构的归纳，不意味着所有编译器都严格按相同阶段执行所有优化。
2. 某些优化具有跨层属性（如 Operator Fusion 的合法性与收益、Static Memory Planning 的逻辑复用与物理分配、Layout Transformation 的抽象表示与目标选择），需前后端协作。
3. 本文的 Conv2D 计算量与搬运量公式是基础估算，`max(T_compute, T_memory)` 仅适用于具备并行重叠条件的简化稳态模型。
4. 本文未检查特定 NPU 的 RTL 或执行硬件实测，因此不提供未经测量的预测精度或性能提升比例。
5. 不同编译器版本的 Auto-tuning 算法和实现可能变化，论文中的实现描述应以论文发表时的版本为准。

## 13. 后续待研究问题

- 如何为自研 NPU 定义统一的 Target 描述和硬件参数接口？
- NPU 的 MAC 阵列维度如何影响 Conv2D 的 Tiling 和 Loop Mapping？
- SRAM Bank 组织、端口数量和读写冲突如何进入 Buffer Planner？
- DMA 带宽、Outstanding 和 Burst 限制如何进入 Cost Model？
- 如何判断 Conv2D + Activation 融合后是否真正减少外部内存访问？
- Static Memory Planning 如何从逻辑 Buffer 复用进一步落实到 SRAM Bank 和地址分配？
- NPU 的双缓冲、DMA/Compute 重叠和命令队列深度如何影响 Memory Latency Hiding？
- 哪些硬件参数适合静态建模，哪些需要 Auto-tuning 或实测获得？
