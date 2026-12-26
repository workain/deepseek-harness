---
kind: upgrade-guide
description: "The plugin manager refuses to install, update, or remove the bundles whose version harness-control sets, and ManagementError gains the managed-version code."
---

# The plugin manager refuses managed bundles

English | [中文](guide.zh.md)

## Change

`installBundle`, `updateBundle`, and `removeBundle` refuse the bundles that `MANAGED_BUNDLES` in `@deepseek-ai/dsh-official-bundles` names: `@workain/dsh-forge`, `@workain/forge-application-channel`, `@workain/forge-hc-enable`, and `@workain/dsh-regulation-request`. The result fails with the new `ManagementError['code']` value `managed-version`, which `PackageResult.unmet` can carry too. `listBundles()` returns these bundles with `removable: false` and without `update`. Before, the plugin manager treated them like any other third-party bundle.

`setBundleEnabled` still turns them off and on, and `dsh plugin add` still installs them. The Host package no longer contains `@workain/dsh-forge`.

This affects people who installed or updated these bundles on the Plugins page or through the `plugin_manager` tool, and code that switches exhaustively over `ManagementError['code']`.

## Migration

1. Set the version of these bundles in harness-control. On a Host without harness-control, run `dsh plugin add <package>`.
2. If code switches exhaustively over `ManagementError['code']` or `PackageResult['unmet']`, handle `managed-version`.
3. Open the Plugins page: a managed bundle shows its version and the switch, and offers no update or removal.
