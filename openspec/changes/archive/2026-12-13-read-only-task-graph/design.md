# Read-only task graph

## Context

This record describes the viewer shipped on `main` at `c652d9e5`. Operators need to follow dependencies while task states change independently of graph revisions.

## Goals / Non-Goals

Show the active graph, relationships and live status without changing the run or refreshing its idle timer. Graph editing and worker control stay outside the viewer.

## Decisions

- Serve static files at `/graph`. Read the projected graph and status overlay through the operator route `GET /v1/graph` so the page can load before authentication without disclosing run data.
- Start at one milestone. Tree and Horizontal share a layout that gives each task one card and draws edges towards prerequisites. Folder keeps repeated occurrences so operators can follow each path independently.
- Track view state in the browser. Conditional reads cover status changes within a revision. An unchanged snapshot needs no redraw, and a failed refresh leaves the last usable view in place.

## Risks / Trade-offs

Repeated paths can grow quickly in Folder, so automatic expansion limits copies while keeping individual branches accessible. The graph route tests check access and state preservation. The layout and live refresh tests cover shared prerequisites, selection recovery and updates at the same revision.
