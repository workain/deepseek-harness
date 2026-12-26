---
kind: upgrade-guide
description: "插件管理器拒绝安装、更新或移除由 harness-control 设定版本的组合包，ManagementError 新增 managed-version 错误码。"
---

# 插件管理器拒绝受管组合包

[English](guide.md) | 中文

## 变更

`installBundle`、`updateBundle` 与 `removeBundle` 拒绝 `@deepseek-ai/dsh-official-bundles` 的 `MANAGED_BUNDLES` 点名的组合包：`@workain/dsh-forge`、`@workain/forge-application-channel`、`@workain/forge-hc-enable` 与 `@workain/dsh-regulation-request`。结果以新的 `ManagementError['code']` 值 `managed-version` 失败，`PackageResult.unmet` 也可能带有该值。`listBundles()` 返回这些组合包时，`removable` 为 `false`，且没有 `update`。此前插件管理器像对待其他第三方组合包一样对待它们。

`setBundleEnabled` 仍可关闭与开启它们，`dsh plugin add` 仍可安装它们。Host 包不再包含 `@workain/dsh-forge`。

受影响的是在插件页面或通过 `plugin_manager` 工具安装或更新这些组合包的用户，以及对 `ManagementError['code']` 做穷尽 switch 的代码。

## 迁移

1. 在 harness-control 中设定这些组合包的版本。在没有 harness-control 的 Host 上，运行 `dsh plugin add <package>`。
2. 如果代码对 `ManagementError['code']` 或 `PackageResult['unmet']` 做穷尽 switch，需要处理 `managed-version`。
3. 打开插件页面：受管组合包显示其版本与开关，不提供更新或移除。
