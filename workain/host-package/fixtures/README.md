# Test fixtures copied from released plugins

| File | Copy of | sha256 |
|---|---|---|
| `ai-analyst-preset.cordis.patch.yml` | `workain/dsh-workain-plugins` `packages/ai-analyst-preset/cordis.patch.yml` at `cc929f6c05f972649c30d07ce11023ba84a288ca` (`@workain/dsh-ai-analyst-preset` 0.1.0) | `1f36c13e9fdf1e603b43fd227a647c883fce811950c8741192032b90438cab40` |

The «AI-аналитик» preset row left `roles.patch.yml` in harness-control#2443 S6. It now ships as a plugin release. Its
behaviour, though, rests on this tree's core: `excludeGlobalTools` (`tools.isolate()`) and the persona's
`complete`. So the specs that prove it stay here and read this byte-identical copy:

- `packages/preset/agent-preset-registry/tests/analyst-preset.spec.ts`
- `packages/experimental/workain-org-scope/tests/http.host.spec.ts` (over HTTP)

Drift is caught from the other side: the plugin repository's
`packages/ai-analyst-preset/tests/preset.spec.ts` pins the row field by field. Refresh this copy, and the commit
and sha256 above, with every release of the preset that changes its row.
