---
description: "存储文件夹的大小上限：统计每次写入，删除允许删除的最旧文件，仍不够时拒绝新文件。"
kind: "package-library"
---

# @deepseek-ai/dsh-stored-files

[English](README.md) | 中文

## 概要

当某个存储把文件保存在磁盘上且不能无限增长时，使用 `dsh-stored-files`。存储在每次写入前申请空间，因此 `StoredFiles` 知道其中全部文件的大小。达到上限时，它删除已写完且至少一天前的最旧文件。如果这样仍腾不出足够空间，它什么也不删除，并拒绝写入。`runDaily` 在启动时执行一次清理，之后每天执行一次。这是一个库：它不注册服务，也从不创建文件。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

每个文件夹创建一个 `StoredFiles`，并从第一个字节到结束报告每个文件：

```text
const files = new StoredFiles({ maxBytes: DEFAULT_MAX_BYTES, isPrivate, warn })

if (!files.reserve(path, bytes)) return   // full: do not write, and tell the user so
// … write the bytes; reserve again before each further write …
files.finish(path)                        // complete, may be deleted when old enough
files.drop(path)                          // instead of finish: the file is gone
```

`reload(find)` 统计文件夹中的实际内容。请在启动时调用它，使重启前的文件也计入；此后也要不时调用，因为其他进程可能改动了该文件夹。重新统计期间报告的变更会保留。

```text
const stop = runDaily(() => files.reload(findFiles))
await stop()           // at disposal
```

| 选项 | 含义 |
|---|---|
| `maxBytes` | 文件夹最多容纳的字节数；`0` 表示没有上限。`DEFAULT_MAX_BYTES` 为 2 GiB |
| `isPrivate(folder)` | 该文件夹是否只有所有者可以修改；其他文件夹中的文件不会被删除 |
| `warn(message)` | 接收失败的删除 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `StoredFiles`、`runDaily` 与两个常量 |

文件清单按年龄排序保存在内存中，因此写入从不读取文件夹。删除文件前会再次检查它：符号链接、文件夹以及最近一天内改动过的文件都会保留。本进程仍在写入的文件绝不会被删除。文件已不存在时，删除视为成功；其他失败会被报告，该文件继续计入大小。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.zh.md)——限制命令完整输出的大小。
- [`dsh-spill-local`](../../spill/spill-local/README.zh.md)——限制超大工具结果的大小。

-----

<a id="model-experience"></a>
## 模型体验

通过使用它的存储间接影响模型：输出未保留时，由这些存储说明。

#### KV Cache 影响

不会直接导致失效；请求前缀的任何变更由使用它的存储负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **多个进程使用同一文件夹时各自统计**——每个进程要到下次重新统计才会看到其他进程写入的内容，因此在此之前它们合计可能超过上限。
- **它限制的是一个文件夹，而不是磁盘**——同一磁盘上的其他内容仍可能把磁盘写满。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
