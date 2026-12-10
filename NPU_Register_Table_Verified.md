# NPU 寄存器表

> 根据提供的图片逐项转录。表格列顺序与图片一致，并用合并单元格保留模块、寄存器和偏移地址的分组关系。

<table>
<thead>
<tr>
<th>模块</th><th>寄存器</th><th>偏移地址</th><th>字段</th><th>位域</th><th>宽度（bit）</th><th>描述</th>
</tr>
</thead>
<tbody>
<tr><td rowspan="9">CTRL</td><td>CLK_PWR</td><td>0x0000</td><td>-</td><td>31:0</td><td>32</td><td>时钟控制</td></tr>
<tr><td>IRQ</td><td>0x0001</td><td>-</td><td>31:0</td><td>32</td><td>中断控制</td></tr>
<tr><td>RESET</td><td>0x0002</td><td>-</td><td>31:0</td><td>32</td><td>复位控制</td></tr>
<tr><td rowspan="6">RELOAD</td><td rowspan="6">0x0003</td><td>IFM_DMA_EN</td><td>5</td><td>1</td><td>IFM 数据搬运使能</td></tr>
<tr><td>WGT_DMA_EN</td><td>4</td><td>1</td><td>权重数据搬运使能</td></tr>
<tr><td>BIA_DMA_EN</td><td>3</td><td>1</td><td>偏置数据搬运使能</td></tr>
<tr><td>QM_DMA_EN</td><td>2</td><td>1</td><td>QMULT 数据搬运使能</td></tr>
<tr><td>QS_DMA_EN</td><td>1</td><td>1</td><td>QSFT 数据搬运使能</td></tr>
<tr><td>OFM_DMA_EN</td><td>0</td><td>1</td><td>OFM 数据搬运使能</td></tr>
<tr><td rowspan="2">STATUS</td><td rowspan="2">STATUS</td><td rowspan="2">0x0100</td><td>-</td><td>31:1</td><td>31</td><td>Reserved 状态位</td></tr>
<tr><td>busy flag</td><td>0</td><td>1</td><td>计算busy位</td></tr>
<tr><th colspan="7">Tensor</th></tr>
<tr><td rowspan="3">T_IFM</td><td>IFM_BADDR</td><td>0x1000</td><td>IFM_BADDR</td><td>31:0</td><td>32</td><td>IFM 总线基地址</td></tr>
<tr><td>IFM_LEN</td><td>0x1001</td><td>IFM_LEN</td><td>31:0</td><td>24</td><td>IFM 字节数</td></tr>
<tr><td>IFM_SRAM_CTRL</td><td>0x1002</td><td>IFM_SRAM_OFF</td><td>23:0</td><td>24</td><td>IFM 片内 SRAM 地址偏移</td></tr>
<tr><td rowspan="3">T_WEIGHT</td><td>WGT_BADDR</td><td>0x1010</td><td>WGT_BADDR</td><td>31:0</td><td>32</td><td>权重总线基地址</td></tr>
<tr><td>WGT_LEN</td><td>0x1011</td><td>WGT_LEN</td><td>31:0</td><td>24</td><td>权重字节数</td></tr>
<tr><td>WGT_SRAM_CTRL</td><td>0x1012</td><td>WGT_SRAM_OFF</td><td>23:0</td><td>24</td><td>权重片内 SRAM 地址偏移</td></tr>
<tr><td rowspan="3">T_BIAS</td><td>BIA_BADDR</td><td>0x1020</td><td>BIA_BADDR</td><td>31:0</td><td>32</td><td>偏置总线基地址</td></tr>
<tr><td>BIA_LEN</td><td>0x1021</td><td>BIA_LEN</td><td>31:0</td><td>24</td><td>偏置字节数</td></tr>
<tr><td>BIA_SRAM_CTRL</td><td>0x1022</td><td>BIA_SRAM_OFF</td><td>23:0</td><td>24</td><td>偏置片内 SRAM 地址偏移</td></tr>
<tr><td rowspan="3">T_QUANT_MULT</td><td>QM_BADDR</td><td>0x1030</td><td>QM_BADDR</td><td>31:0</td><td>32</td><td>QMULT 总线基地址</td></tr>
<tr><td>QM_LEN</td><td>0x1031</td><td>QM_LEN</td><td>31:0</td><td>24</td><td>QMULT 字节数</td></tr>
<tr><td>QM_SRAM_CTRL</td><td>0x1032</td><td>QM_SRAM_OFF</td><td>23:0</td><td>24</td><td>QMULT SRAM 偏移</td></tr>
<tr><td rowspan="3">T_QUANT_SHIFT</td><td>QS_BADDR</td><td>0x1040</td><td>QS_BADDR</td><td>31:0</td><td>32</td><td>QSFT 总线基地址</td></tr>
<tr><td>QS_LEN</td><td>0x1041</td><td>QS_LEN</td><td>31:0</td><td>24</td><td>QSFT 字节数</td></tr>
<tr><td>QS_SRAM_CTRL</td><td>0x1042</td><td>QS_SRAM_OFF</td><td>23:0</td><td>24</td><td>QSFT SRAM 偏移</td></tr>
<tr><td rowspan="3">T_OFM</td><td>OFM_BADDR</td><td>0x1050</td><td>OFM_BADDR</td><td>31:0</td><td>32</td><td>OFM 回写总线基地址</td></tr>
<tr><td>OFM_LEN</td><td>0x1051</td><td>OFM_LEN</td><td>31:0</td><td>24</td><td>OFM 字节数</td></tr>
<tr><td>OFM_SRAM_CTRL</td><td>0x1052</td><td>OFM_SRAM_OFF</td><td>23:0</td><td>24</td><td>OFM SRAM 偏移</td></tr>
<tr><th colspan="7">Config</th></tr>
<tr><td rowspan="2">C_IFM</td><td rowspan="2">IFM_SIZE</td><td rowspan="2">0x2000</td><td>IN_H</td><td>31:16</td><td>16</td><td>输入高</td></tr>
<tr><td>IN_W</td><td>15:0</td><td>16</td><td>输入宽</td></tr>
<tr><td rowspan="2">C_OFM</td><td rowspan="2">OFM_SIZE</td><td rowspan="2">0x2001</td><td>OUT_H</td><td>31:16</td><td>16</td><td>输出高</td></tr>
<tr><td>OUT_W</td><td>15:0</td><td>16</td><td>输出宽</td></tr>
<tr><td rowspan="2">C_CHN</td><td rowspan="2">IFM_OFM_CHN</td><td rowspan="2">0x2002</td><td>IN_C</td><td>31:16</td><td>16</td><td>输入通道数</td></tr>
<tr><td>OUT_C</td><td>15:0</td><td>16</td><td>输出通道数</td></tr>
<tr><td rowspan="2">C_WGT</td><td rowspan="2">WGT_SIZE</td><td rowspan="2">0x2003</td><td>WGT_H</td><td>15:8</td><td>8</td><td>核高；池化层表示窗口高；</td></tr>
<tr><td>WGT_W</td><td>7:0</td><td>8</td><td>核宽；池化时表示窗口宽；</td></tr>
<tr><td rowspan="2">C_STRIDE</td><td rowspan="4">STRIDE_DIL</td><td rowspan="4">0x2010</td><td>STRIDE_H</td><td>15:12</td><td>4</td><td>纵向步长</td></tr>
<tr><td>STRIDE_W</td><td>11:8</td><td>4</td><td>横向步长</td></tr>
<tr><td rowspan="2">C_DIL</td><td>DIL_H</td><td>7:4</td><td>4</td><td>纵向膨胀</td></tr>
<tr><td>DIL_W</td><td>3:0</td><td>4</td><td>横向膨胀</td></tr>
<tr><td rowspan="4">C_PAD</td><td rowspan="4">C_PAD</td><td rowspan="4">0x2011</td><td>PAD_TOP</td><td>31:24</td><td>8</td><td>图上侧 padding 数</td></tr>
<tr><td>PAD_BOTTOM</td><td>23:16</td><td>8</td><td>图下侧 padding 数</td></tr>
<tr><td>PAD_LEFT</td><td>15:8</td><td>8</td><td>图左侧 padding 数</td></tr>
<tr><td>PAD_RIGHT</td><td>7:0</td><td>8</td><td>图右侧 padding 数</td></tr>
<tr><td rowspan="2">C_ZP</td><td rowspan="2">C_ZP</td><td rowspan="2">0x2012</td><td>IN_ZP</td><td>31:24</td><td>8</td><td>输入零点</td></tr>
<tr><td>OUT_ZP</td><td>23:16</td><td>8</td><td>输出零点</td></tr>
<tr><td rowspan="2">C_ACT</td><td rowspan="2">C_ACT</td><td rowspan="2">0x2013</td><td>ACT_MIN</td><td>15:8</td><td>8</td><td>输出 clamp 下界</td></tr>
<tr><td>ACT_MAX</td><td>7:0</td><td>8</td><td>输出 clamp 上界</td></tr>
</tbody>
</table>

## 转录核对说明

- 已按图片逐项核对模块、寄存器名称、偏移地址、字段名、位域、宽度和描述。
- 图片中 `IFM_LEN`、`WGT_LEN` 等长度寄存器的位域显示为 `31:0`，宽度显示为 `24`；此处按图片原样保留，没有自行修正。
- `STATUS` 是模块列和寄存器列中的名称，偏移地址为 `0x0100`；它不是一个独立的全宽分组标题。
- `Tensor` 和 `Config` 按图片中的全宽分隔行呈现。
