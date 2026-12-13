## Why

The Codex adapter needs a measured contract for delivering a later ready batch to the initiating Desktop chat. Claim availability, visible child activity and a new parent model turn are separate host capabilities.

## What Changes

- Specify what an active wait, a completed turn and a disconnected session can deliver.
- Require durable recovery and idempotent claims across a timeout or disconnect.
- Record the installed Desktop experiment and its limits. Production adapter implementation follows separately.

## Impact

The change adds a host-integration contract and a repeatable fixture. It adds no public endpoint or production dispatch code.
