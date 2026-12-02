# 基于Nice的自定义NPU指令集

任何访客都可以在下方实时共编。在线修改自动保存到协作文档。

<iframe title="基于Nice的自定义NPU指令集在线编辑器" src="https://cryptpad.fr/pad/#/2/pad/edit/FSI6AWqrjQLlLjqtu0U8E7hY/embed/" style="display:block;width:100%;height:75vh;min-height:32rem;border:1px solid var(--md-default-fg-color--lightest);border-radius:0.2rem;"></iframe>

## 原稿快照

以下为导入时的版本。最新内容以文档编辑器中显示的版本为准。

CPU 通过 Nuclei 提供的 NICE 接口连接自研 NPU。`NPU.CONV2D` 和 `NPU.RELU` 是本项目定义的同步自定义指令，Conv2D 描述符的标志位用于启用融合 ReLU。v1 草案供 CPU 软件和 NPU RTL 联调使用，目标环境为 RV32 小端裸机，描述符和张量位于 CPU 与 NICE 均可访问的非缓存共享 SRAM。

# 指令编码

采用 32 位 R-type 和 `custom-0` 主操作码 `0x0B`。位 `[31:25]` 为 `funct7`，`[24:20]` 为 `rs2=x0`，`[19:15]` 为 `rs1`，`[14:12]` 为 `xd/xs1/xs2=110`，`[11:7]` 为 `rd`，`[6:0]` 为操作码。目标核需确认编码可用，并采用兼容的 NICE 解码配置。 [Nuclei ISA 规范 §30.3](https://www.nucleisys.com/upload/files/doc/Nuclei_RISC-V_ISA_Spec.pdf#page=295)

| 指令 | funct7 | RTL 匹配值 | rd=a0、rs1=a1 的机器码 |
| - | - | - | - |
| `NPU.CONV2D rd, rs1` | `0x01` | `0x0200600B` | `0x0205E50B` |
| `NPU.RELU rd, rs1` | `0x02` | `0x0400600B` | `0x0405E50B` |

两条指令共用匹配掩码 `0xFFF0707F`。`rs1` 传描述符地址。`rd` 是 CPU 的目的寄存器，接收执行状态码。输出张量写到描述符的 `dst_addr`。同步完成由 NICE 多周期响应决定，`rd` 只承载返回值。

# 描述符 ABI

所有字段均为小端 32 位无符号字。描述符基地址按 4 字节对齐，地址字段存共享 SRAM 中的字节地址。C 结构体声明顺序即内存字段顺序。

```c
#include <stdint.h>

typedef struct {
    uint32_t version;                     // +0，固定为 1
    uint32_t flags;                       // +4，bit 0 启用融合 ReLU
    uint32_t src_addr, weight_addr;       // +8, +12
    uint32_t bias_addr, dst_addr;         // +16, +20，bias_addr=0 表示无 bias
    uint32_t in_h, in_w, in_c, out_c;      // +24 至 +36
    uint32_t kernel_h, kernel_w;          // +40, +44
    uint32_t stride_h, stride_w;          // +48, +52
    uint32_t pad_h, pad_w;                // +56, +60，上下及左右对称补零
    uint32_t tile_y, tile_x;              // +64, +68，输出 tile 左上角
    uint32_t tile_h, tile_w;              // +72, +76
} npu_conv2d_v1_t;

typedef struct {
    uint32_t version, flags;             // +0, +4，分别为 1 和 0
    uint32_t src_addr, dst_addr, count;   // +8, +12, +16
} npu_relu_v1_t;

_Static_assert(sizeof(npu_conv2d_v1_t) == 80, "Conv2D ABI");
_Static_assert(sizeof(npu_relu_v1_t) == 20, "ReLU ABI");
```

# 完成与错误处理

v1 只允许一个在途任务。成功响应前，输出写入必须完成并对后续 CPU 读取可见。CPU 在提交前写好描述符和输入，执行期间保持这些区域稳定。硬件访存顺序按目标 SoC 的共享 SRAM 和屏障规则保证，C 封装里的 `memory` clobber 只约束编译器。 [Nuclei ISA 规范 §30.5–30.7](https://www.nucleisys.com/upload/files/doc/Nuclei_RISC-V_ISA_Spec.pdf#page=304)

| `rd` | 含义 |
| - | - |
| `0` | 成功 |
| `1` | 版本或标志位不支持，包括非零的保留标志位 |
| `2` | 参数非法，包括对齐、地址范围、尺寸、tile 越界或不允许的缓冲区重叠 |

参数错误应在任何输出写入前返回。访问范围检查应使用足够宽的地址与长度计算，避免回绕。ICB 读写故障按目标核的 NICE 错误机制报告。执行中故障可能留下部分输出，软件应丢弃该次结果。

# 算子语义

## Conv2D

v1 固定 `batch=1`、`groups=1`、`dilation=1`。输入为有符号 INT8 的 `X[H][W][Cin]`，权重为有符号 INT8 的 `W[Cout][KH][KW][Cin]`，可选 bias 为 INT32 的 `B[Cout]`，输出为 INT32 的 `Y[OH][OW][Cout]`。张量紧密排列，输出和非零 bias 地址须按 4 字节对齐。输出与输入、权重、bias 和描述符分离。

```text
OH = floor((in_h + 2*pad_h - kernel_h) / stride_h) + 1
OW = floor((in_w + 2*pad_w - kernel_w) / stride_w) + 1

对于 tile 内每个输出位置 oy、ox 和每个输出通道 oc：
    acc = B[oc] 或 0
    对每个 ky、kx、ic：
        iy = oy*stride_h + ky - pad_h
        ix = ox*stride_w + kx - pad_w
        x = X[iy][ix][ic]，越界取 0
        acc += x * W[oc][ky][kx][ic]
    y = saturate_int32(acc)
    若 flags.bit0 == 1，令 y = max(y, 0)
    写入 dst_addr + 4*((oy*OW + ox)*out_c + oc)
```

计算采用互相关语义。累加使用有符号 64 位语义，无法保证累加范围的描述符应拒绝。输入、核、通道、步长及 tile 尺寸都须大于零，补零后的输入尺寸须覆盖卷积核。一个 tile 的空间范围须落在输出内，并覆盖全部输出通道。`dst_addr` 指向整张输出张量。

## ReLU

对 `count > 0` 个连续的 INT32 元素执行 `Y[i] = max(X[i], 0)`。输入和输出地址须按 4 字节对齐。支持同地址原地执行及完全分离的缓冲区，部分重叠返回 `2`。输出区域须与描述符分离。

# C 调用封装

```c
static inline uint32_t npu_conv2d(const npu_conv2d_v1_t *desc)
{
    uint32_t status;
    __asm__ volatile (".insn r 0x0b, 0x6, 0x01, %0, %1, x0"
                      : "=r"(status) : "r"(desc) : "memory");
    return status;
}

static inline uint32_t npu_relu(const npu_relu_v1_t *desc)
{
    uint32_t status;
    __asm__ volatile (".insn r 0x0b, 0x6, 0x02, %0, %1, x0"
                      : "=r"(status) : "r"(desc) : "memory");
    return status;
}
```

# 算子示例

以下数组和描述符须放在约定的共享 SRAM。三个示例按顺序执行并各自检查状态码，预期均为 `0`。

## Conv2D

输入为 `3×3×1`，核为 `2×2`，步长为 1，无 padding、无 bias。整个 `2×2` 输出用一个 tile 计算。

```c
int8_t input[9] = {1, 2, 3, 4, 0, 6, 7, 8, 2};
int8_t weights[4] = {1, 0, 0, -1};
int32_t output[4];

npu_conv2d_v1_t conv = {
    .version = 1,
    .src_addr = (uint32_t)(uintptr_t)input,
    .weight_addr = (uint32_t)(uintptr_t)weights,
    .dst_addr = (uint32_t)(uintptr_t)output,
    .in_h = 3, .in_w = 3, .in_c = 1, .out_c = 1,
    .kernel_h = 2, .kernel_w = 2,
    .stride_h = 1, .stride_w = 1,
    .tile_h = 2, .tile_w = 2,
};
uint32_t conv_status = npu_conv2d(&conv);
```

每个窗口取左上角减右下角。四个位置分别为 `1−0`、`2−6`、`4−8` 和 `0−2`，预期 `output = {1, -4, -4, -2}`。

## 独立 ReLU

```c
int32_t activated[4];
npu_relu_v1_t relu = {
    .version = 1,
    .src_addr = (uint32_t)(uintptr_t)output,
    .dst_addr = (uint32_t)(uintptr_t)activated,
    .count = 4,
};
uint32_t relu_status = npu_relu(&relu);
```

预期 `activated = {1, 0, 0, 0}`。设 `relu.dst_addr = relu.src_addr` 可用同一条指令原地更新。

## Conv2D 融合 ReLU

```c
conv.flags = 1;
conv.dst_addr = (uint32_t)(uintptr_t)activated;
uint32_t fused_status = npu_conv2d(&conv);
```

预期 `activated = {1, 0, 0, 0}`，与两条指令顺序执行的输出逐元素一致。融合执行只写回激活后的张量。
