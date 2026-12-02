## MODIFIED Requirements

### Requirement: Suite reproduction of an import racing a reload

The graph import route SHALL report acceptance of the written revision when a concurrent reload also observes the same graph file. An import with rejection reasons SHALL remain a rejection.

#### Scenario: Import answered not accepted on demand

- **WHEN** a graph import proposes an incompatible change while a scheduler tick also reloads the file
- **THEN** the route reports rejection reasons and the previously accepted graph remains active.

#### Scenario: Concurrent reload observes the same file timestamp

- **WHEN** the graph import route and the scheduler reload the same newly written graph concurrently
- **THEN** the file source exposes only a completed timestamp and revision pair, and the import returns the accepted revision for a compatible graph.

#### Scenario: Operator MCP imports under a ticking daemon

- **WHEN** an operator MCP slice test imports a graph or issues and the answer is `accepted: false` with no reasons
- **THEN** the test counts the import as accepted only once the status tool's `graphRev` equals the answer's `rev`, waiting up to 5 seconds
