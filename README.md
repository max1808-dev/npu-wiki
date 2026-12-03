# NPU Wiki

[在线阅读](https://max1808-dev.github.io/npu-wiki/)

用 Obsidian 打开仓库根目录进行编辑。推送到 `main` 后，GitHub Actions 会转换笔记、构建站点并发布到 GitHub Pages。

## 本地预览

```sh
python -m pip install -r requirements.txt
python scripts/export_wiki.py
python -m mkdocs serve
```

编辑笔记后重新运行导出脚本。脚本从根目录的总览和 Software Stack 笔记以及主题目录读取 Markdown 和附件，将 Obsidian 双链转换为站内链接。构建日志会列出缺失或重名且无法确定目标的链接，这些链接在网页上显示为普通文字。

## 页面可见性

在 Obsidian 的页面属性里添加 `private`，把属性类型设为「复选框」。勾选后，页面会从公开站点、导航、搜索和静态讨论目录中移除。未勾选或没有这个属性的页面默认公开。也可以在 Markdown 文件开头设置：

```yaml
---
private: true
---
```

如果文件已有 YAML 属性区，把 `private: true` 加到现有的两条分隔线之间。

这个开关只控制 GitHub Pages 导出。公开 Git 仓库中的源文件和提交历史仍然可访问，图片和 PDF 也有独立的发布路径。只想在本地保留的笔记和附件，请放到仓库根目录的 `_private/`。Git 默认忽略该目录，站点也会跳过它。已经提交或发布过的内容可能留在历史记录或缓存中。
