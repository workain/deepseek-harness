---
kind: upgrade-guide
description: "Subscription usage exhaustion is reported as QUOTA instead of transient RATE_LIMIT."
---

# Subscription usage exhaustion reports QUOTA

English | [中文](guide.zh.md)

## Change

Provider failures containing the exact code `subscription_rate_limited` report `QUOTA` instead of `RATE_LIMIT`, including HTTP 429 responses. Default normal retry policy stops immediately for this failure instead of retrying five times. `subscription_busy` and ordinary HTTP 429 rate limits remain eligible for bounded retries. Provider recovery advice remains in the failure message. Existing Session records are unchanged.

## Migration

1. Update external failure-code filters that treat subscription usage exhaustion as `RATE_LIMIT` to accept `QUOTA`. No configuration change is required for default retry behavior; explicitly configured retry policies remain authoritative.
2. Confirm a new exhausted-subscription request ends with `QUOTA` and no `llm/retry` event under the default policy. Wait for usage to reset or select a model from another group, as the provider advises.
