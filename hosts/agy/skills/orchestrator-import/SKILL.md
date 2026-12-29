---
name: orchestrator-import
description: Import an epic or parent issue from Linear, Jira, or GitHub Issues into the orchestrator's run graph for this repository, from an Antigravity session. Use when the user wants to turn a tracker epic, parent issue, project milestone, GitHub milestone, or list of issues into an orchestrated run.
---

# Import an epic into the run graph (Antigravity host)

You turn a tracker epic into a graph the orchestrator can run. The mapping is done by the
operator server's `import_issues` tool (`call_mcp_tool` (`ServerName`: `orchestrator_operator` or `<plugin>_orchestrator_operator`, `ToolName`: `"import_issues"`)); your job
is to fetch the issues with the tracker tools already in this session and hand over
normalized records.

Pass `repo`, set to the absolute path of this session's working directory, on every
operator tool call. A plugin install starts the operator server in the plugin's own
directory, so the server cannot tell which project this session is in: without `repo` (and
before any call has passed it) a call is refused with an error naming the argument. Passing it
on every call keeps the right project even after the server restarts.

## 1. Check the prerequisites

- A tracker connector must be available: a Linear or Atlassian (Jira) MCP server, which in
  Antigravity is an `mcpServers.linear` or `mcpServers.atlassian` entry in `mcp_config.json`
  (or an enabled Linear or Atlassian plugin) invoked through `call_mcp_tool`; a GitHub MCP
  server; or the `gh` CLI for GitHub Issues: run
  `gh auth status` in the shell and treat success as the connector. If none is available,
  stop and tell the user: "No tracker connector is available in this session; register the
  Linear or Atlassian MCP server, a GitHub MCP server, or log in with `gh auth login`, and run
  the import again." Do not call `import_issues`. When more than one is available, use the
  one the user's root belongs to (a GitHub URL or `#123` means GitHub).
- The orchestrator daemon must be running for this repository. Call `start` with the mode
  the `orchestrator-run` skill's section 1 chooses: `mode: "spawn"` when no daemon is running
  and `orchestrator.yaml` sets no `runner.mode` (this host has no session workers), and no
  `mode` otherwise. It is idempotent and returns the run directory, the graph path, and the
  resolved configuration.
  Report the toolchain in one line: the check command and the integration branch with the
  source of each, and the worker kind (`config.runnerKind`) with its model and effort; for an
  `agy` run also the commit policy (for example "detected: npm test on main; workers agy
  gemini-4-neon at medium (default); agent commits"), for an `opencode` run also the
  permission and the commit policy, and for a
  `codex` run also the sandbox and the commit policy (for example "detected: npm test on main;
  workers codex gpt-6-astra at medium (file); sandbox workspace-write, daemon commits"). When
  `needsConfig` names `checkCommand`, follow the `orchestrator-run` skill's section 1b (read
  `AGENTS.md` (or `CLAUDE.md` when there is no `AGENTS.md`), the README, and the root
  manifests; set it with `configure` when it is stated unambiguously, otherwise ask) before
  continuing, so that the first submission is not held.
- **Worker profile.** When the `start` result has `confirmProfile` true and
  `config.model.source` or `config.effort.source` is `default`, the imported tasks will be
  held: the daemon does not launch them until their model and effort are set. Ask the user for
  the model and effort before the import, naming the value shown as one option (in `spawn`
  mode skip a key whose `applied` is false), and apply the answer with `configure`, as the
  Worker profile paragraph of the `orchestrator-run` skill says.

## 2. Fetch the root and everything it references

Identify the root from the user's input: an issue key such as `ENG-123`, a URL, or a title.

**Issue ownership.** Call `status` and preserve an existing `tracker.assignee` for this
backend/workspace unless the user requests a different account. Otherwise resolve the
connected account by default; a user-specified bot account is an override. Linear: resolve
`get_user` with `query: "me"` (or GraphQL `viewer { id }`) to a user id. Jira: use current-user
info to resolve the Jira `accountId`; resolve an explicit account through user lookup.
GitHub: `gh api user --jq .login` or the connector's authenticated-user lookup returns the
login. Persist the concrete identity as `tracker.assignee`, never `me`, `@me`, an email,
or a display name. If it cannot be resolved to an assignable account, report the problem
and stop the import; do not silently disable ownership.

Fetch each issue's complete assignee list: Linear `assignee.id`, Jira
`fields.assignee.accountId`, and every GitHub `assignees.nodes.login` (follow pagination).
Normalize an explicitly unassigned issue as `assignees: []`; an omitted field, partial
result, or permission failure is unknown ownership, not an empty list. Fetch missing fields
before importing; if they remain unreadable, stop and report why. Root milestones have no
assignee field and may omit it. Do not filter out other people's issues from the fetched
set: they must remain external dependencies so their unfinished work still gates the graph.

For **Linear**: fetch the root issue; fetch its child issues (sub-issues); for every child,
read its relations and collect the issues that block it (`blockedBy`). For every blocker that
is not itself a child, fetch that issue too so you know its state. If the root is a project
milestone rather than an issue, treat the issues assigned to the milestone as the children. For a Linear project-milestone root, the root record's `url` is the project's URL, its `id`
is a short key the user confirms that is safe in a URL path and a git branch name (letters,
digits, `-`), and its `state` is `open`; the daemon only stores the root's state and never
acts on it.

For **Jira**: fetch the root (an epic or any parent); fetch the issues whose parent is the root
(or whose epic link is the root); for every child, read the issue links of type "is blocked
by"; fetch each blocker outside the child set.

For **GitHub**: the root is an issue (`#123`, `owner/repo#123`, or its URL) or a milestone
(by name or URL). Query the GraphQL API through `gh api graphql` (or the GitHub MCP server).
For an issue root fetch its `subIssues` as the children; for a milestone root fetch the issues
in the milestone. For every child read `blockedBy` and collect the blockers; fetch each blocker
outside the child set for its state. One query shape covers every issue (follow every `pageInfo` cursor, on every connection, until `hasNextPage` is false):

```
query($owner:String!, $repo:String!, $n:Int!) { repository(owner:$owner, name:$repo) { issue(number:$n) {
  number url title body state stateReason updatedAt
  assignees(first:100) { nodes { login } pageInfo { hasNextPage endCursor } }
  labels(first:50) { nodes { name } pageInfo { hasNextPage endCursor } }
  milestone { number url title state }
  parent { number url repository { nameWithOwner } }
  subIssues(first:100) { nodes { number url title body state stateReason updatedAt assignees(first:100) { nodes { login } pageInfo { hasNextPage endCursor } } labels(first:50) { nodes { name } pageInfo { hasNextPage endCursor } } repository { nameWithOwner } } pageInfo { hasNextPage endCursor } }
  blockedBy(first:50) { nodes { number url title body state stateReason updatedAt assignees(first:100) { nodes { login } pageInfo { hasNextPage endCursor } } labels(first:50) { nodes { name } pageInfo { hasNextPage endCursor } } repository { nameWithOwner } } pageInfo { hasNextPage endCursor } }
} } }
```

If the root has no sub-issues (or the milestone no issues), say so and stop: this skill does
not parse task lists or "blocked by" text in issue bodies, and an empty epic is not imported.
A re-import after the run has published tasks needs no special handling: send the tracker's
current states as they are. The daemon accepts a published task becoming a closed (done)
external node; a task the tracker shows reopened is not reopened by import but with `reopen`.
Repositories on plans without sub-issues or dependencies need the parent to be a milestone.

## 3. Build normalized records

One record per issue you fetched, including the root:

```
{ id, title, description?, state, blockedBy: [ids], parent?: id, labels?, priority?, url?, assignees? }
```

- `id` is the tracker key (`ENG-123`, `PROJ-45`).
- `state` is one of `open`, `inProgress`, `done`, `cancelled`. A `done` or `cancelled` child
  becomes an external node that already counts as satisfied: it neither holds the milestone
  nor blocks a dependant. Map tracker states: anything unstarted or backlog is `open`;
  started or in review is `inProgress`; completed is `done`; cancelled, duplicate, or
  won't-do is `cancelled`.
- `parent` is the root id for each child.
- `assignees` is the complete list of concrete vendor identities read above. Any owner other
  than `tracker.assignee` makes an open/in-progress issue external (`assignedAsExternal`),
  even with `options.inProgress: task`. An in-progress issue solely assigned to the target
  stays a task on re-import; unassigned in-progress issues follow `options.inProgress`.
  Existing assignments are never overwritten.
- `description` is the raw text. Acceptance criteria are parsed from a heading named
  "Acceptance criteria" (configurable with `options.criteriaHeading`). A heading named
  "Scope" (configurable with `options.scopeHeading`) lists the path globs the task's work
  stays within, one per bullet, such as `src/api/**` or `package.json`; the orchestrator
  never runs two tasks with overlapping scopes at the same time. Leave it out when the
  issue does not say. In a repository with an `openspec/` root, a task that changes a spec
  records it in an OpenSpec change directory named after the task, never in
  `openspec/specs` (the brief tells the worker so), so its Scope lists
  `openspec/changes/<name>/**`, not `openspec/specs/<capability>/spec.md`. When you write
  or suggest an issue's Scope, use the change directory; when an issue's Scope lists a file
  under `openspec/specs/`, tell the user and suggest the change directory instead.
- `priority` is a number where a lower number is more urgent; the orchestrator uses it to
  break ties between ready tasks with equally long chains behind them. Linear: send the
  issue's `priority` field as is (its 0, meaning none, is dropped). Jira: send the position
  of the issue's priority in the site's priority list, counted from the most urgent as 1.
  GitHub: the number from a label `P0`..`P4` or `priority:<n>`, otherwise omit it; the label
  stays in `labels`. Omit it when the tracker has no priority.
- GitHub records differ in three ways. `id` is `GH-<number>` for an issue in the tracker's
  repository, `GH-<owner>-<repo>-<number>` for an issue in another repository, and `GH-M<number>`
  for a milestone root (GitHub's own key, `owner/repo#123`, is not usable: ids travel through
  URL paths and git branch names); always set `url`, which is what the run skill acts on.
  `state` is `open` for an open issue, `inProgress` for an open issue carrying the in-progress
  label when one is configured, `done` for a closed issue whose `stateReason` is `COMPLETED`,
  and `cancelled` for `NOT_PLANNED` or `DUPLICATE`. `parent` is the root's id for every child.
- `labels` are passed through. Three label shapes choose the worker for the task:
  `runner:<kind>` (`claude-code`, `codex`, `opencode`, or `agy`), `model:<name>` (for example
  `model:gemini-4-neon`, `model:gpt-6-astra`, or `model:opencode/big-pickle`), and
  `effort:<level>` (`low`, `medium`, `high`, `xhigh`, `max`, or `ultra`, which only codex runs
  as such; `claude-code` and `opencode` run `ultra` as `max`, and `agy` runs `max` and `ultra`
  as `xhigh`). Without them
  a task runs with the run's defaults (the run's runner kind, and that kind's default model at
  `medium`, changeable with `configure`). A label whose value is not recognised is left as a
  plain label and reported under `ignoredLabels`.
- A fourth label, `profile-policy:exact` (the prefix is case-insensitive; `exact` is the only
  value), is the exact-task escape hatch. It stays in `labels`, sets `profilePolicy: exact`
  beside the task's runner, model and effort without changing them, and keeps that profile
  exact in every mode: a pull worker on another runner is told the task is incompatible and
  never runs a translated profile, and the task stays available to a matching worker. Use it
  when the runner or model is a hard requirement (a required tool, a provider restriction,
  compliance); a plain `runner:` label is a preference that pull-mode provider equivalence may
  translate once the operator enables it (it is off by default). Any other `profile-policy:`
  value is never ignored: the import fails naming the issue and the label, and the active
  graph is left unchanged. Correct the label on the issue and import again; deleting it would
  make the task portable.
- Import keeps the provider request exactly as the issue states it. Whichever host or model
  runs this session, and whatever the run's mode, never rewrite a `runner:`, `model:` or
  `effort:` label, or a task payload, to another provider's equivalent: two hosts importing the
  same issue produce the same selectors. A nested OpenCode selector such as
  `model:openrouter/deepseek/deepseek-v4.1-flash-1017` is kept whole. Translation happens later,
  and only in a `pull` run whose `runner.profileEquivalence.mode` is `pull-equivalent` (pull
  substitution, with a warning); `spawn` and `mixed` runs launch the requested profile (spawn
  preservation). Whether a worker can take a translated task depends on the model inventory in
  its execution profile (run skill, section 1c), never on this session's model.

## 4. Import

Call `import_issues` with `{ root, issues, tracker, options? }`. Options: `criteriaHeading`,
`scopeHeading`, `inProgress` (`external` by default: issues a human is working on are not
taken over; set `task` to orchestrate them), `gated` (the root milestone waits for human
review, default true).

Always include the resolved `assignee` in `tracker`. Pass the backend kind: `{ kind: "linear" }` when you fetched through the Linear tools,
`{ kind: "atlassian" }` through the Atlassian tools, `{ kind: "github" }` through `gh` or a
GitHub MCP server, plus `workspace` naming the Linear workspace (its URL key), the Jira site,
or the GitHub repository as `owner/repo`. For GitHub also pass `inProgressLabel` when the
repository uses a label for work in progress: GitHub has no started state, so this label is
both how an open issue reads as in progress at import and what the run skill adds when a task
starts. When no label was given and the repository has one that looks like it (`in-progress`,
`in progress`, `status: in progress`), offer it to the user before importing; without one, in
progress is simply not mirrored. The daemon records the tracker and from then on mirrors the
run back through the `orchestrator-run` skill: issues move to in progress, done, or
cancelled, and comments appear where a human is needed.

Only when the `outbox` tool's `policy.refreshMs` is above 0 (it is 0 by default, and then you send no
`tracker.observed` and the import is exactly as before), also pass `tracker.observed`, so the first
refresh finds nothing changed: for every issue you read,
the root, its children and every external blocker, the tracker's own identity for it (for a project
or milestone root, that project or milestone, not a synthetic key; for GitHub `owner/repo#<number>`)
mapped to `{ updated, state, revision, title, description, parent, priority, blockers, labels, assignees }`, exactly as
the `run` skill's refresh section defines it: the last-updated value, the state, the tracker's
revision when it returns one, the title and description as held, the parent's identity when the issue is a child of the root, the
priority as the import maps it, and the blocker identities, labels and assignees as lists. Take them from the reads you already made for this import, not from a new
read, and send no hash: the daemon makes one signature of each and compares later reads itself.

## 5. Report

Show the user the assignment account and `assignedAsExternal` (issues left to their existing
owners), then the summary: counts of tasks, external nodes, and milestones; any
`ignoredLabels` (say which issue's `runner:`, `model:`, or `effort:` label was not recognised
and that the task will use the run default); the tasks missing acceptance criteria, which
will block at ready until someone adds them; any unknown external blockers; and whether the
graph was accepted by the daemon. If the import was rejected as an incompatible reload, show
the reasons and suggest cancelling the affected tasks first. If the import failed on a `profile-policy:` label, show the issue and label
from the error and ask the user to correct it on the tracker (or confirm removing it, which
makes the task portable) before importing again.

**Held tasks.** Call `status` after the import. When `status.profiles` has an entry with
`held: true`, tell the user how many tasks it holds (its `tasks`) and that the daemon will not
launch them, ask for the keys in `missing`, naming the entry's value as one option, and apply
the answer with `configure` (`model` and `effort` for the kind in force, or the `claude`,
`codex`, `opencode`, or `agy` object for another kind). Never choose the values from the model of
this session, and never without the user's answer.

**Unavailable runners.** In a `spawn` or `mixed` run the same `status` also has
`runnerAvailability`. When its `unavailable` list is not empty, a task's requested runner is
provably missing on this machine, and the daemon holds the task before launch without spending
an attempt. Tell the user which runner, model and effort are held, for how many tasks, and the
`alternatives` (each with the `selectors` that would request it), and say that none is applied.
The remedies are the run skill's missing-runner alternatives (the `runnerUnavailable` item).

Then offer to run it with the `orchestrator-run` skill.
