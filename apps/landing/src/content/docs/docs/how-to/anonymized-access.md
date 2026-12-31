---
title: Use the anonymized endpoint
description: Give an assistant read access with the names and other details stella finds replaced.
sidebar:
  order: 2
---

Besides the standard server, stella serves a second, read-only surface:

```text
https://api.stll.app/mcp-anonymized
```

Connect to it exactly like the [standard endpoint](/docs/get-started/connect-ai-assistant/).

## What it does

Before a response leaves the server, stella replaces the names and identifying
details it finds for your workspace's people and companies with consistent
placeholders. Accuracy is not 100%. Use it when the assistant does not need
the real names.

## What it does not do

- Write tools are not available on this surface.
- Public information (published court decisions, legislation) is served as
  published; anonymization applies to your tenant data, not to public
  records.
