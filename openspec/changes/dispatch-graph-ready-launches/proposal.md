## Why

A session or pool needs replayable demand and a way to distinguish a new spawn from an acknowledgement lost after a worker started. Operator notifications identify activity but carry no authority to execute an offer.

## What Changes

- Add a destination-specific ready feed, admission capacity, profile checks, private exact claim receipts and a durable spawn handshake.
- Recheck graph ownership, pauses and budget at grant time. Preserve uncertain headless work during restart.
- Publish the graph file timestamp and revision together so an import racing a scheduler tick reports its accepted graph.
- Retain the existing verifier, publication, worker usage and provider negotiation protocols.

## Impact

The daemon provides HTTP operations to destination consumers. Existing runs continue using their existing mode and claim protocol. A destination that starts polling the new feed uses tickets for new claims.
