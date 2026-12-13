## ADDED Requirements

### Requirement: OpenCode native workers in assigned worktrees

The OpenCode host SHALL dispatch ready local launches from the bound parent chat on supported versions. Before prompting, it SHALL check the child parent, directory, permission rules, requested model and variant. It SHALL bind submission, cancellation and measured usage to the actual child ID.

#### Scenario: Work the next wave

- **WHEN** an OpenCode 1.18.30 operator selects this-session and dependent work becomes ready
- **THEN** the server plugin prompts visible children in their assigned worktrees without needing a parent model request to dispatch.

#### Scenario: Reject an unsupported host

- **WHEN** the host version lacks verified worktree isolation and quiet completion
- **THEN** the host describes the limitation before claiming or editing and retains the requested destination.
