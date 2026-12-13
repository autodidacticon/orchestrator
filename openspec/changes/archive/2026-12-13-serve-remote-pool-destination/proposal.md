## Why

The unified run command must select a pool that can serve remote clones. Operators need to see demand before a replica joins, and a worker sharing a pool credential needs private ownership of its assignment.

## What Changes

- Validate remote access, the advertised API URL, origin publication, prepare settings and commit policy before starting pool dispatch.
- Keep queued work visible to autoscaling regardless of a single replica’s advertised slots or inventory.
- Bind exact claim replay to a private process receipt and require the launch token alongside the worker credential for release and usage.
- Exercise the deployed worker loop, including recovery, with separate processes and a temporary bare origin.

## Impact

A worker using an exact claim on a selected remote pool responds to a receipt challenge. Existing unselected pull deployments keep their claim protocol. Verification placement stays independently configurable.
