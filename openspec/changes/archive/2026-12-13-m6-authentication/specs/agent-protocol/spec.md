## ADDED Requirements

### Requirement: Agent environment: no API credentials
No process the daemon or a loop starts for repository code (an agent, a check command, a git hook) SHALL inherit `ORCH_OPERATOR_TOKEN` or `ORCH_WORKER_TOKEN`, on every store kind: `withoutStore` and `childEnv` SHALL remove both names whatever withholding is in force. An agent therefore does not inherit a class token; its own API calls carry its launch token. The daemon's claim environment block sets both names empty, so a pull worker that merges it over its own environment drops them too.

#### Scenario: Credentials removed from a child environment
- **WHEN** the daemon's environment holds both tokens and `childEnv` or `withoutStore` builds a child's environment, with store withholding on and off
- **THEN** neither variable is in the result, and other variables are kept
