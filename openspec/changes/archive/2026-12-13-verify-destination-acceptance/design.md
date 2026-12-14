# Installed destination acceptance

## Context

This record describes the installed Codex behavior verified for GH-273. A shared process environment cannot reliably identify which host thread issued an MCP request.

## Goals / Non-Goals

Bind batch requests and child bootstrap to the issuing thread and retain compatibility with per-chat environments. Keep the worker credential and existing dispatch gates independent of thread identification.

## Decisions

- Read the host's `_meta.threadId` on each request. Fall back to the per-chat `CODEX_THREAD_ID` when metadata is absent. Refuse an operation that needs an identity if both are missing.
- Compare Desktop's completed workers with the three launch IDs and published results. Verify that C starts only after A and B publish.

## Risks / Trade-offs

The December 13 run used a direct MCP client with the installed build. The Desktop capture demonstrates visibility. The publication record establishes ordering. The December 2 controls cover parent inference separately. The linked fixtures in [tasks.md](tasks.md) preserve those distinctions.
