# 为什么需要多级 IR，而不是一个计算图一直转换到机器指令？

> 文档状态：Draft  
> 版本：v0.2  
> 主题：深度学习编译器的多级中间表示（Multi-level IR）  
> 主要依据：*The Deep Learning Compiler: A Comprehensive Survey*，Section 3、Section 4.1、Section 4.2、Section 4.2.2、Section 4.2.3  
> 文档目的：解释为什么深度学习编译器通常采用多个抽象层次的 IR，单一计算图表示的局限是什么，以及高层 IR 如何逐步 Lowering 到面向硬件的低层 IR。

---

## Change History

| 版本 | 日期 | 修改内容 |
|---|---|---|
| Draft v0.1 | 2026-12-10 | 初始版本：分析多级 IR 的必要性、高低层 IR 的职责差异、逐级 Lowering、第三方编译基础设施复用，以及 MCU + 自研 NPU 的工程映射 |
| Draft v0.2 | 2026-12-10 | 细节打磨：补充 IFM/OFM/CSE/DCE 首次出现全称，细化 Section 4.2.1 引用并补全证据表中的 MLIR 条目 |

---

## 1. 问题引入

### 1.1 既然已经有计算图，为什么不直接把它转换成机器指令？

先看一个简单的模型：

```mermaid
flowchart TB
    X["IFM Tensor"] --> C["Conv2D"]
    W["Weight Tensor"] --> C
    C --> T["中间 Tensor"]
    T --> R["ReLU"]
    R --> Y["Output Tensor"]
```

这张计算图已经表达了：

- 模型包含哪些算子；
- 每个算子的输入和输出；
- Tensor 的生产者和消费者关系；
- Conv2D 与 ReLU 之间的数据依赖。

自然会产生一个问题：

**既然计算图已经描述了模型的计算关系，编译器能不能一直在这张图上做转换，最后直接把它变成机器指令？为什么还需要多级 IR？**

从理论上说，编译器可以设计一种非常复杂的 IR，让同一种表示同时容纳模型算子、循环、访存、硬件资源和机器指令。多级 IR 并不是理论上唯一可能的方案。

但论文所总结的主流深度学习编译器架构采用了多级 IR：高层 IR 位于前端，低层 IR 位于后端。原因是模型级表达与硬件级执行实现具有不同的抽象层次，需要保留的信息和适合执行的优化也不同。

### 1.2 本文要回答的核心问题

1. 高层计算图表达了什么，又没有表达什么？
2. 为什么图级优化最好在高层 IR 上进行？
3. 为什么硬件优化需要更细粒度的低层 IR？
4. 为什么不能过早把模型算子降成循环和机器级操作？
5. 多级 IR 如何复用 Halide、Polyhedral Model 和 LLVM 等编译基础设施？
6. 这种分层对 MCU + 自研 NPU 编译器意味着什么？

---

## 2. 先区分两种完全不同的描述：计算语义与执行实现

### 2.1 高层计算图描述“要计算什么”

例如：

```text
Y = ReLU(Conv2D(X, W))
```

在高层 Graph IR 中，编译器可以看到：

- `Conv2D` 是卷积算子；
- `ReLU` 是激活算子；
- `X`、`W` 是 Conv2D 的输入；
- Conv2D 的结果是 ReLU 的输入。

这属于**模型计算语义**。

此时计算图通常还没有确定：

- Conv2D 的循环嵌套顺序；
- 每次处理多少个输出像素；
- 每次处理多少个输出 Channel；
- IFM（输入特征图，Input Feature Map）和 Weight 如何切分；
- 数据放在哪一级存储；
- 哪些循环并行；
- 最终使用哪些目标指令。

### 2.2 低层表示描述“具体如何执行”

要执行 Conv2D，编译器需要把卷积语义具体化。下面是一个概念性循环表达：

```text
for oh:
    for ow:
        for oc:
            acc = bias[oc]
            for kh:
                for kw:
                    for ic:
                        acc += IFM[...] * Weight[...]
            OFM[oh, ow, oc] = acc  // OFM: 输出特征图 (Output Feature Map)
```

这已经明确了：

- 迭代变量；
- 循环范围；
- 数据索引；
- 乘法与累加；
- 输出写入位置。

再进一步面向某个目标硬件，还要决定：

- 哪些循环维度映射到并行计算单元；
- 是否执行 Tiling；
- IFM、Weight、OFM 分别放在哪里；
- 如何组织 Load、Compute、Store；
- 如何使用硬件 Intrinsic；
- 如何生成目标指令或设备命令。

### 2.3 两种表示的核心区别

| 比较项 | 高层计算图 / Graph IR | 低层 IR |
|---|---|---|
| 主要描述 | 模型计算语义 | 更细粒度的计算与执行实现 |
| 典型对象 | Operator、Tensor、依赖关系、控制流 | 循环、索引、访存、硬件相关操作 |
| 典型例子 | `Conv2D(X, W)` | 循环、Tile、Load、MAC、Store |
| 主要优化 | 图重写、算子融合、CSE（公共子表达式消除）、DCE（死代码消除） | Tiling、循环变换、并行化、访存优化 |
| 硬件相关性 | 论文定义中主要为硬件无关 | 面向目标硬件，反映硬件特征 |
| 主要阶段 | Frontend | Backend |

**关键点：高层 IR 中一个 Conv2D 节点，并不等于最终的一条机器指令。它代表一个具有明确数学语义的算子，具体实现可能展开成大量循环、访存和硬件操作。**

---

## 3. 原因一：不同优化需要不同抽象层次的信息

这是多级 IR 最直接的原因。

### 3.1 图级优化需要保留 Operator 和 Tensor 语义

考虑下面的计算图：

```mermaid
flowchart TB
    X["IFM"] --> C["Conv2D"]
    W["Weight"] --> C
    C --> T["中间 Tensor"]
    T --> R["ReLU"]
    R --> Y["Output"]
```

在高层 IR 中，编译器能直接识别：

- `C` 是 Conv2D；
- `R` 是 ReLU；
- `T` 是 Conv2D 的输出；
- `T` 是 ReLU 的输入。

因此，前端可以在图级分析 Conv2D 和 ReLU 的连接关系，判断是否满足算子融合条件。

### 3.2 如果过早降低成循环，模型算子边界就不再天然存在

把 Conv2D 和 ReLU 展开后，可能形成类似下面的循环：

```text
for oh:
    for ow:
        for oc:
            acc = ...
            ...
            value = max(acc, 0)
            output[...] = value
```

这里 ReLU 已经表现为循环体中的 `max` 操作。通用低层编译器仍可能优化循环和表达式，但模型级的 Conv2D、ReLU 算子边界，以及它们之间的 Tensor 关系，不再以原来的形式显式存在。

如果后续还要进行模型级分析，就可能需要：

- 从低层表达中重新识别原来的算子语义；
- 依赖额外元数据保存算子边界；
- 或者在 Lowering 之前先完成这些图级优化。

因此，通常先在高层 IR 上完成适合模型语义的优化，再逐步 Lowering。

### 3.3 不同层次适合的优化

| 优化问题 | 更自然的表示层次 | 原因 |
|---|---|---|
| Conv2D 与 ReLU 是否可融合 | Graph IR | 需要识别算子及其 Tensor 连接关系 |
| 是否存在重复计算 | Graph IR | 需要分析计算图中的共享表达式 |
| 是否存在无用节点 | Graph IR | 需要分析图输出和依赖关系 |
| 卷积循环如何分块 | Loop / Schedule 类低层表示 | 需要操作循环迭代空间 |
| 循环顺序如何调整 | Loop / Schedule 类低层表示 | 需要明确循环嵌套和数据访问 |
| 数据映射到何种硬件资源 | Hardware-specific IR / 后端表示 | 需要目标硬件资源信息 |

**结论：不是所有优化都应该放在同一层 IR 中。优化所需的信息决定了适合使用的表示层次。**

---

## 4. 原因二：硬件优化需要计算图没有直接表达的信息

### 4.1 Graph IR 没有告诉后端数据如何映射到硬件

高层计算图中的：

```text
OFM = Conv2D(IFM, Weight)
```

只描述卷积的输入、输出和计算语义。它没有直接说明目标 NPU 的资源使用方式。

假设目标 NPU 具有：

- 容量有限的片上 SRAM；
- 固定规模的 MAC 阵列；
- DMA 数据搬运单元；
- IFM、Weight 和 Accumulator 局部 Buffer。

后端需要进一步回答：

| 后端问题 | 需要确定的内容 |
|---|---|
| Tiling | IFM、Weight、OFM 如何切块 |
| Loop Mapping | 循环维度如何映射到 MAC 阵列 |
| Memory Allocation | Tile 放入哪些 SRAM Buffer |
| Data Fetching | 数据何时从外部存储搬入片上存储 |
| Parallelization | 哪些计算可以并行 |
| Latency Hiding | 如何让数据搬运与计算重叠 |

这些信息不是模型计算图天然包含的。

### 4.2 具体例子：Conv2D 的输出分块

假设完整 OFM 无法一次放入 NPU 的局部存储。编译器可以将 OFM 切成多个 Tile：

```mermaid
flowchart TB
    A["完整 OFM"] --> B["OFM Tile 0"]
    A --> C["OFM Tile 1"]
    A --> D["OFM Tile 2"]
    A --> E["OFM Tile 3"]
```

每个 OFM Tile 对应所需的 IFM 区域和 Weight 数据。后端还要决定：

1. 当前 Tile 需要读取哪部分 IFM；
2. 当前 Tile 需要哪些 Weight；
3. IFM 和 Weight 放入哪个 SRAM Buffer；
4. 当前 Tile 的 MAC 计算如何组织；
5. 结果何时写回；
6. 下一 Tile 的数据能否提前搬运。

这些决策属于硬件相关的执行规划，不是简单地修改 Graph IR 中的节点名称就能完成。

### 4.3 论文对低层 IR 的要求

论文 Section 3 明确指出：

- 低层 IR 用于不同硬件目标上的硬件相关优化和代码生成；
- 低层 IR 应足够细粒度，以反映硬件特征；
- 低层 IR 应能表达硬件相关优化；
- 低层 IR 应允许后端使用成熟的第三方工具链，例如 Halide、Polyhedral Model 和 LLVM。

因此，低层 IR 的价值在于提供适合目标硬件优化的表达接口。

---

## 5. 原因三：避免过早 Lowering，保留后续仍需要的语义信息

### 5.1 过早 Lowering 的问题

高层 IR 中的 Tensor 通常携带 Shape、数据类型、Layout 等信息；算子节点携带 Conv2D、Pooling、Add 等模型语义。

当这些对象被 Lowering 成更细粒度的循环、地址计算和指令后，原来的高层结构可能不再显式存在。

例如：

| 高层信息 | Lowering 后可能呈现的形式 | 后续影响 |
|---|---|---|
| 算子类型 | 循环、算术表达式和访存操作 | 模型级算子识别更困难 |
| Tensor 依赖 | 地址、偏移和读写关系 | 图级生产者—消费者分析更困难 |
| Shape 语义 | 循环边界和索引表达式 | Shape 级变换更困难 |
| Layout 语义 | 具体索引到地址的计算 | Layout 级分析更困难 |
| 算子融合边界 | 多个算子已展开成低层操作 | 需要重新识别或依赖额外元数据 |

这并不是说 Lowering 后信息必然全部丢失。编译器可以通过类型、属性或元数据保留部分信息。

但如果某类优化依赖清晰的模型语义，通常应当在这些语义仍然明确的高层 IR 阶段完成。

### 5.2 这也是为什么前端与后端分工

论文 Section 3 对前后端的分工是：

- Frontend：基于高层 IR，执行硬件无关的转换和优化；
- Backend：将高层 IR 转换成低层 IR，执行硬件相关优化、代码生成和编译。

这不是说前端永远不能知道硬件，也不是说后端完全不理解模型，而是强调两者主要处理的抽象层次不同。

---

## 6. 原因四：多级 IR 可以复用不同层次的成熟编译基础设施

论文 Section 3 和 Section 4.2 讨论了多种低层 IR 设计。它们针对不同的执行表达和优化问题。

### 6.1 Halide-based IR

论文介绍 Halide 的核心思想是分离 Compute 和 Schedule：

- Compute 描述计算内容；
- Schedule 描述计算如何组织执行。

这使后端能够探索不同的循环组织和调度策略，而不必改变计算定义。

适合讨论的优化包括循环分块、循环顺序和并行执行等。

### 6.2 Polyhedral-based IR

Polyhedral Model 使用数学方法描述循环迭代空间及其依赖关系。

论文指出，它可以应用多种变换，例如：

- Fusion；
- Tiling；
- Sinking；
- Mapping。

与 Halide 相比，Polyhedral Model 可以表达形状更灵活的多面体迭代域，但其灵活性也会增加与某些调优机制集成的难度。

### 6.3 LLVM IR

LLVM IR 是通用低层程序表示。深度学习编译器可以将低层表示进一步 Lowering 到 LLVM IR，复用 LLVM 的优化器和代码生成器。

但论文特别指出：

**如果直接把高层深度学习计算降到 LLVM IR，传统编译器可能生成质量不佳的代码。**

论文介绍了两种应对方式：

1. 在 LLVM IR 之前的更高层表示中执行目标相关的循环变换，例如使用 Halide-based IR 或 Polyhedral-based IR；
2. 向优化 Pass 提供额外的目标硬件信息。

论文指出，很多深度学习编译器会结合这两种方式，只是侧重点不同。

### 6.4 三类基础设施的分工

| 表示 / 工具 | 主要关注 | 典型用途 |
|---|---|---|
| Halide-based IR | 计算定义与执行 Schedule 分离 | 循环和调度优化 |
| Polyhedral-based IR | 迭代空间、依赖和仿射变换 | Fusion、Tiling、Mapping |
| LLVM IR | 低层程序和目标代码 | 通用低层优化、指令选择和代码生成 |

多级 IR 使深度学习编译器能够在适当阶段使用适合该层次的工具，而不是要求一个 Graph IR 同时完成所有工作。

---

## 7. 单一 IR 与多级 IR 的设计比较

### 7.1 方案 A：一种计算图表示一直承担所有工作

```mermaid
flowchart TB
    A["深度学习模型"] --> B["单一 Graph IR"]
    B --> C["不断改写同一种表示"]
    C --> D["混入循环、索引和访存"]
    D --> E["混入硬件资源与指令信息"]
    E --> F["机器指令"]
```

理论上可以设计一种非常复杂的 IR 同时容纳这些信息，但它需要同时表达：

- 模型算子和 Tensor；
- 图依赖和控制流；
- 循环和迭代空间；
- 内存访问和数据布局；
- 硬件资源和并行映射；
- 目标指令和寄存器操作。

这会带来一些潜在工程问题：

1. **表示复杂**：不同抽象层次的对象混在同一套表示中。
2. **优化耦合**：图级优化和机器级优化需要处理大量无关属性。
3. **语义边界不清晰**：节点可能同时承载模型语义和硬件实现语义。
4. **工具复用困难**：不容易直接接入面向循环、访存或机器指令的工具链。
5. **扩展成本增加**：增加新硬件或新优化时，可能需要扩展同一套复杂表示。

以上是根据论文多级 IR 架构得出的**[工程分析]**。论文并没有通过实验断言所有单一 IR 设计必然失败。

### 7.2 方案 B：多级 IR 逐步 Lowering

```mermaid
flowchart TB
    A["模型"] --> B["High-level Graph IR"]
    B --> C["图级优化"]
    C --> D["Tensor / Compute 表示"]
    D --> E["Loop / Schedule 表示"]
    E --> F["Hardware-specific IR"]
    F --> G["LLVM IR 或专用 Target IR"]
    G --> H["目标代码"]
```

上图是为了说明抽象层次的**[示意流程]**，不是论文规定每个编译器必须实现这些固定数量、固定名称的 IR。

| 抽象层次 | 主要表达 | 适合的优化 |
|---|---|---|
| Graph IR | Operator、Tensor、依赖、控制流 | 图重写、算子融合、CSE、DCE |
| Tensor / Compute 表示 | Tensor 计算规则和索引表达 | 计算表达变换、算子分解 |
| Loop / Schedule 表示 | 循环、迭代空间、执行顺序 | Tiling、Loop Fusion、并行化 |
| Hardware-specific IR | 硬件资源、访存和计算映射 | Buffer 分配、数据搬运、Intrinsic Mapping |
| LLVM IR / Target IR | 低层操作和目标相关指令表达 | 低层优化、指令选择、代码生成 |

真正需要的是多个抽象层次，而不是必须存在五套互不相关的 IR。

---

## 8. 多级 IR 不等于多个完全独立的编译器

### 8.1 多级抽象与多套 IR 框架是两回事

需要区分：

- **多级抽象（Multi-level Abstraction）**：编译器内部存在多个抽象层次；
- **多套独立 IR**：每个层次都使用完全不同、彼此不相关的表示系统。

论文没有要求每个抽象层次必须使用独立 IR 框架。

### 8.2 MLIR Dialect 的思路

论文 Section 4.2 介绍 MLIR：

- MLIR 受到 LLVM 的影响；
- 具有灵活的类型系统；
- 支持多个抽象层次；
- 使用 Dialect 表达不同层次的操作；
- 支持不同 Dialect 之间的转换；
- 可以创建新的 Dialect，连接新的低层编译器。

概念上可以表示为：

```mermaid
flowchart TB
    A["模型级 Dialect"] --> B["Tensor / 算子级 Dialect"]
    B --> C["循环 / 计算级 Dialect"]
    C --> D["LLVM Dialect"]
    D --> E["目标代码"]
```

**图解：**

- 不同 Dialect 表达不同抽象层次的操作。
- Lowering Pass 将较高层操作转换成较低层操作。
- 多个 Dialect 可以在统一编译基础设施中协作。
- 图中的 Dialect 名称是概念示意，不代表论文规定的固定转换链。

因此，多级 IR 不意味着维护多个完全独立的编译器。可以通过统一 IR 框架和多个 Dialect 实现多层抽象。

---

## 9. 对 MCU + 自研 NPU 编译器的工程映射

> 本节属于**[工程映射示例]**，是根据论文架构映射到 MCU + 自研 NPU 的设计分析，不是论文对某款自研 NPU 的具体实现描述。

### 9.1 从模型算子到 NPU 命令，中间需要哪些信息？

假设模型局部结构为：

```text
Input
  |
Conv2D
  |
ReLU
  |
Output
```

一个可能的编译过程如下：

```mermaid
flowchart TB
    A["TFLite / ONNX 模型"]
    A --> B["Graph IR<br/>Conv2D / ReLU / Tensor"]
    B --> C["图优化<br/>融合机会、Shape 推导"]
    C --> D["Compute 表示<br/>卷积计算规则"]
    D --> E["Schedule 表示<br/>循环、Tile、执行顺序"]
    E --> F["NPU Hardware IR<br/>SRAM / DMA / MAC 映射"]
    F --> G["NPU 命令或自定义指令"]
    G --> H["MCU Runtime / Driver"]
    H --> I["自研 NPU"]
```

### 9.2 每一级具体解决什么问题？

| 阶段 | 需要回答的问题 | 典型产物 |
|---|---|---|
| Graph IR | 模型有哪些算子？Tensor 如何连接？ | 优化后的计算图 |
| Compute 表示 | Conv2D 的数学计算规则是什么？ | Tensor 计算表达 |
| Schedule 表示 | 如何组织循环、切 Tile 和安排执行顺序？ | 循环和调度描述 |
| NPU Hardware IR | Tile 放在哪里？DMA 何时搬运？如何映射 MAC？ | NPU 执行计划或硬件操作 |
| 命令生成 | 如何通过芯片接口表达执行任务？ | NPU 命令流或自定义指令 |

### 9.3 为什么不能简单地把 Graph IR 的 Conv2D 节点替换成一条 NPU 指令？

因为 Graph IR 中：

```text
Conv2D(IFM, Weight) -> OFM
```

没有直接告诉 NPU：

- IFM 的具体 SRAM 地址；
- Weight 的具体 SRAM 地址；
- 每个 Tile 的 Shape；
- DMA 源地址和目的地址；
- MAC 阵列如何分配输入和权重；
- 当前计算完成后如何切换 Buffer；
- 下一批数据何时搬运。

这些信息需要经过后端分析、规划和生成。

因此，Graph IR 的职责是准确表达模型计算；后端的职责是把模型计算逐步映射成芯片能够执行的操作。

### 9.4 对自研编译器的设计建议

可以考虑以下抽象层次：

1. **Graph IR**：表达模型算子、Tensor、Shape、Layout 和控制流。
2. **Compute IR**：表达算子的数学计算规则。
3. **Schedule IR**：表达循环、Tiling、并行策略和执行顺序。
4. **NPU Hardware IR**：表达 SRAM、DMA、MAC 阵列和 Buffer 映射。
5. **Target IR / Command IR**：表达最终设备命令或自定义指令。

不要求一定实现五套独立 IR。可以使用统一 IR 框架、多种 Dialect，或者分阶段数据结构实现。关键是每个阶段的抽象层次和职责必须清楚。

---

## 10. 常见误区

### 10.1 多级 IR 是不是为了增加编译步骤？

不是。多级 IR 的目的不是增加步骤，而是让不同阶段使用适合当前优化任务的表示。

### 10.2 Lowering 后高层信息一定全部丢失吗？

不一定。编译器可以通过类型、属性、元数据或其他机制保留信息。但如果后续优化依赖高层语义，最好在这些语义仍然明确的阶段完成相应优化。

### 10.3 一个 Graph IR 能不能同时表达循环和硬件操作？

可以设计成这样，但表示会承担多种抽象层次的职责。论文讨论的主流设计是使用高层 IR 和低层 IR 分担这些工作。

### 10.4 LLVM 能不能直接编译 Conv2D？

LLVM 可以处理 Lowering 后的循环、算术和访存表达，也可以通过扩展支持目标指令。但论文指出，直接把深度学习计算降到 LLVM IR 可能生成质量不佳的代码。因此深度学习编译器通常还需要在更高层表示中做目标相关循环变换，或向优化 Pass 提供硬件信息。

### 10.5 多级 IR 是否等于前端、后端各自只有一种 IR？

不是。一个阶段内部可以有多个 IR 或多个 Lowering 层次。论文强调的是高层 IR 主要位于前端、低层 IR 主要位于后端，而不是规定 IR 的数量只能是两个。

---

## 11. 本专题结论

深度学习编译器采用多级 IR，而不是只用一个计算图一直转换到机器指令，核心原因是：

1. **抽象层次不同**：高层计算图表达模型语义，低层 IR 表达更细粒度的计算和硬件实现。
2. **优化所需信息不同**：图级优化需要 Operator、Tensor 和依赖关系；硬件优化需要循环、访存、并行和资源映射。
3. **避免过早 Lowering**：在高层语义仍然明确时完成适合模型级的优化，再逐步降低抽象层次。
4. **复用成熟工具链**：Halide、Polyhedral Model 和 LLVM 分别提供不同层次的表达与优化能力。
5. **适配不同硬件后端**：同一高层模型表示可以交给不同后端，生成适合不同目标硬件的实现。

**最重要的结论：多级 IR 的本质不是把一个模型人为拆成更多编译步骤，而是让编译器在每个抽象层次保留合适的信息，并使用适合该层次的优化方法。**

对于自研 NPU，不能只把 Graph IR 中的 `Conv2D` 节点替换成一条 NPU 指令。后端还需要完成计算表达、Tiling、存储规划、DMA 调度和硬件映射，最后才能生成 NPU 命令或指令序列。

---

## 12. 参考资料与证据边界

### 12.1 主要论文依据

Mingzhen Li et al., *The Deep Learning Compiler: A Comprehensive Survey*, 2020.

- **Section 3 — Common Design Architecture of DL Compilers**
  - IR 横跨 Frontend 和 Backend；
  - High-level IR 位于 Frontend，Low-level IR 位于 Backend；
  - 前端基于高层 IR 执行硬件无关转换和优化；
  - 后端基于低层 IR 执行硬件相关优化、代码生成和编译；
  - 后端可 Lowering 到 LLVM IR，或采用定制编译 Pass；
  - Auto-scheduling、Auto-tuning、JIT 和 AOT。
- **Section 4.1 — High-level IR**
  - Graph IR 的计算、控制流、算子和数据依赖表达。
- **Section 4.2.1 — Implementation of Low-Level IR**
  - Halide-based IR；
  - Polyhedral-based IR；
  - 其他自定义低层 IR（如 Glow、MLIR）。
- **Section 4.2.2 — Code Generation based on Low-Level IR**
  - Lowering 到 LLVM IR；
  - 直接降到 LLVM IR 可能产生质量不佳的代码；
  - 在 LLVM 之前的更高层 IR 中进行目标相关循环变换；
  - 向优化 Pass 提供硬件信息；
  - JIT / AOT。
- **Section 4.2.3 — Discussion**
  - 低层 IR 是更细粒度的模型表示，反映模型在不同硬件上的具体实现。

### 12.2 证据标签

| 论点 | 证据类型 | 说明 |
|---|---|---|
| 高层 IR 位于前端、低层 IR 位于后端 | [论文明确说明] | Section 3 |
| 高层 IR 表达计算、控制流和算子数据依赖 | [论文明确说明] | Section 3、4.1 |
| 低层 IR 应足够细粒度以反映硬件特征 | [论文明确说明] | Section 3、4.2 |
| 后端可使用 Halide、Polyhedral Model、LLVM 等工具链 | [论文明确说明] | Section 3、4.2.1 |
| MLIR 通过 Dialect 支持多抽象层次与灵活转换 | [论文明确说明] | Section 4.2.1 |
| 直接 Lowering 到 LLVM IR 可能产生质量不佳的代码 | [论文明确说明] | Section 4.2.2 |
| 在 LLVM 之前做目标相关循环变换或提供硬件信息 | [论文明确说明] | Section 4.2.2 |
| 单一 IR 可能造成表示复杂、优化耦合 | [推断] | 根据多级 IR 的职责划分作出的工程分析，不是论文实验结论 |
| MCU + 自研 NPU 的 Graph / Compute / Schedule / Hardware IR 分层 | [示例] | 根据论文架构结合嵌入式 NPU 编译需求构造 |
| Conv2D 的逐级 Lowering 流程 | [示例] | 用于解释抽象层次，不代表某个编译器的真实 IR 序列 |

### 12.3 分析边界

本文依据论文的通用架构解释多级 IR 的必要性。论文没有规定所有深度学习编译器都必须采用相同数量、相同名称或相同边界的 IR。

本文中的 Compute IR、Schedule IR、NPU Hardware IR 是用于说明自研 NPU 编译器分层的概念性工程映射，不应误认为论文指定的标准 IR 名称。

---

## 13. 后续待研究问题

- Halide 的 Compute 与 Schedule 分离具体如何实现？
- TVM 的 Tensor Expression 和 Schedule 分别承担什么职责？
- Split、Reorder、Fuse、Compute-at 分别如何改变执行计划？
- Polyhedral Model 如何描述循环迭代空间和依赖？
- MLIR 的 Dialect Conversion 和 Lowering Pass 如何组织？
- 自研 NPU 是否需要独立的 NPU Hardware IR，还是可以通过 MLIR Dialect 实现？
