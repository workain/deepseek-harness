---
kind: upgrade-guide
description: "订阅用量耗尽报告为 QUOTA，而不是瞬时 RATE_LIMIT。"
---

# 订阅用量耗尽报告 QUOTA

[English](guide.md) | 中文

## 变更

包含精确 code `subscription_rate_limited` 的提供方失败报告为 `QUOTA`，而不是 `RATE_LIMIT`，包括 HTTP 429 响应。默认 normal 重试策略会立即停止，不再重试五次。`subscription_busy` 和普通 HTTP 429 速率限制仍可进行有限次数重试。失败消息保留提供方的恢复建议。已有 Session 记录不变。

## 迁移

1. 将外部失败 code 筛选器中把订阅用量耗尽视为 `RATE_LIMIT` 的逻辑更新为接受 `QUOTA`。默认重试行为不需要配置变更；显式配置的重试策略仍然有效。
2. 确认新的订阅耗尽请求在默认策略下以 `QUOTA` 结束，且没有 `llm/retry` 事件。按照提供方建议等待用量重置，或选择其他组的模型。
