## Why

The shared-budget fixture holds answers outside each disposable Git repository. The previous agent processes could still read the evaluator checkout through the host filesystem.

## What Changes

Run each live arm, including its plugin and all descendants, in a clean Linux container with explicit public mounts. Transfer its published Git objects back to the evaluator and execute graded candidate code separately from held checks. Provide a bounded read-access regression across all model roles.

## Impact

Live comparisons require a local Docker engine and a prepared image. Scripted comparison records and the existing accounting format remain compatible.
