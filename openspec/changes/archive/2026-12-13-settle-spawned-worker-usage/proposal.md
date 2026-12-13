## Why

A graph can finish while its workers are still writing terminal usage. Removing the benchmark container at coordinator exit loses the accounting needed to compare the pair.

## What Changes

Keep the isolated daemon and its workers alive through settlement, subject to the original arm limits. Charge each launch from its durable accounting row. Treat incomplete Codex turn sequences as unknown.

## Impact

Affects the live comparison harness, its scripted Docker regression, and the spawned Codex usage reader.
