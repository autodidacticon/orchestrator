## ADDED Requirements

### Requirement: Verifier environment allowlists
The verifier loop SHALL give the check and prepare commands only the variables of its own environment that the built-in verifier list or `ORCH_VERIFIER_ENV` names, never a name in `CHECK_DENIED_ENV`, and its git commands only those the built-in git list or `ORCH_GIT_ENV` names, with `GIT_SSH_COMMAND` from `ORCH_GIT_SSH_KEY_FILE` and `ORCH_GIT_KNOWN_HOSTS_FILE` when set. A malformed list is a refused setting (exit 2).

#### Scenario: Check without the loop's secrets
- **WHEN** the loop's environment holds an unrelated secret, `ANTHROPIC_API_KEY` and `ORCH_GIT_SSH_KEY_FILE`, and the check is `env`
- **THEN** the check's environment holds none of them and no `GIT_SSH_COMMAND`

#### Scenario: Malformed list
- **WHEN** `ORCH_VERIFIER_ENV` is `x;y`
- **THEN** the loop refuses its settings with an error naming `ORCH_VERIFIER_ENV`
