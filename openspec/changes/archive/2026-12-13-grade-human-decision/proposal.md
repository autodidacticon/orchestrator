## Why

The existing question eval puts the answer in the repository. It cannot distinguish a guessed product decision from one the operator obtained from a user.

## What Changes

Add a two-worker installed-plugin eval, a fixture user that responds to a progress message, and offline controls for incorrect relays. The fixture delivers its reply through an ignored file that appears during the attempt.

## Impact

The eval harness exposes scripted operator messages to case hooks. Production daemon and plugin interfaces are unchanged.
