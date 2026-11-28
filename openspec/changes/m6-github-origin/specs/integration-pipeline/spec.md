## ADDED Requirements

### Requirement: Publication is a direct push
With `git.pushIntegration` on, a publication SHALL reach origin only as a direct push of the integration branch by the daemon's own identity, with `--force-with-lease` on the expected head. It is a fast-forward of one unsigned commit whose parent is the expected head, and no pull request is opened. A rule on origin that only refuses non-fast-forward or non-linear updates SHALL therefore not refuse it.

#### Scenario: Force pushes blocked
- **WHEN** origin blocks force pushes and requires linear history on the integration branch, and nothing else
- **THEN** the publication's push is accepted

### Requirement: Publication refused by branch protection
A push refused because the branch requires a pull request, status checks or signed commits, or because it restricts who may update it, SHALL be handled as any refused push. The job is requeued after its backoff. The task is blocked with kind `pushRefused` once `git.pushRefusalLimit` refusals have been counted.

#### Scenario: Required pull requests on the integration branch
- **WHEN** origin refuses every push to the integration branch because it requires a pull request, and the daemon's identity is not on the bypass list
- **THEN** nothing is published, and after `git.pushRefusalLimit` refusals the task is `blocked` with kind `pushRefused` and origin's refusal text as its message
