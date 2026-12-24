---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-24-inbox-moved-messages

English | [中文](2026-12-24-inbox-moved-messages.zh.md)

## Summary

Adds optional moved: true metadata to an inbox splice that only changes the order of pending messages.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing splices omit the flag and keep their meaning. A move is one ordinary canceled splice whose inserted messages are exactly the removed ones in their new order, so older readers rebuild the same pending lists from the unchanged required fields and ignore the flag. They classify the messages as removed and inserted again under the same identities. New readers use the flag to recognize that identities and contents are unchanged. No event discriminator, required field, or Session format version changes.

<a id="verification"></a>
## Verification

Focused inbox, inbox-move, and session-pending-submissions tests: 53 passed. A stored log with a marked splice also restored and ran in the moved order with the preceding inbox reader.

<a id="dev-note"></a>
## Dev Note

None.
