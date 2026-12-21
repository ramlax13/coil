---
name: Report a problem
about: Share a repeatable problem in Coil, including what arrived at the receiver
---

<!--
For a possible security issue, use the private reporting instructions in SECURITY.md.
This form creates a public issue on a public repository. Leave out stream keys, passwords,
private addresses, customer material and raw logs. Review any exported diagnostics.
-->

## What happened?

What did you expect, what happened instead, and how often can you repeat it?

## Setup

- Coil version and commit from build.json or Git
- Operating system, CPU and GPU if relevant
- FFmpeg version and encoder
- Video size, frame rate, audio tracks and captions if relevant

## How to reproduce

Describe the smallest route you can reproduce with test signals. For example,
SRT main and RTMP standby → Backup switch → H.264 encoder → UDP output.

1.
2.
3.

## What the receiver saw

For delivery problems, include the receiver model or software, when picture and sound changed,
any gap or slate, and whether the output reconnected. For failover, include the configured loss
and return holds and the selection shown in Coil. Say which measurements came from the receiver.

## Evidence

A reviewed **Activity → Save diagnostics** export, a redacted screenshot or a test-only pipeline
can help. Check addresses and filenames before sharing.
