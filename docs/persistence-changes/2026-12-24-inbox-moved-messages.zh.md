---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-24-inbox-moved-messages

[English](2026-12-24-inbox-moved-messages.md) | 中文

## 概述

为仅改变待处理消息顺序的 inbox splice 添加可选的 moved: true 元数据。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-inbox-moved-messages
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-27-retry-control-input"
    after: "bf276dbdc09ebdd53a2af59aea44d2496bdd2f3e113a7d60d0316ffbcd02f222"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 splice 不含此标志，含义不变。一次移动是一条普通的已取消 splice，其插入的消息正是被移除的消息，仅顺序不同；因此旧读取方可以根据未改变的必填字段重建相同的待处理列表，并忽略此标志。它们会将这些消息视为以相同标识移除后重新插入。新读取方通过此标志识别消息的标识与内容均未改变。事件判别值、必填字段和 Session 格式版本均不变。

<a id="verification"></a>
## 验证

针对 inbox、inbox-move 与 session-pending-submissions 的测试：53 个通过。包含带标记 splice 的已存储日志也能由此前的 inbox 读取方恢复，并按移动后的顺序运行。

<a id="dev-note"></a>
## 开发备注

无。
