## Why

Local pull runs accept both native and shell workers. Reinterpreting a stored mode as an exclusive destination on restart can strand a held launch or remove a mixed run's timer.

## What Changes

Preserve legacy routing for active launches, translate unambiguous legacy choices, and return a destination choice for fresh local pull. Document the command, YAML and protocol transition, including older clients and deployments.

## Impact

Extends the run-worker-destination and destination-dispatch changes. Covers operator interfaces, startup, host workflows and deployment manifests.
