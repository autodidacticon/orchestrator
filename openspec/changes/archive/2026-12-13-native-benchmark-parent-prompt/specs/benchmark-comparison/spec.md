## ADDED Requirements

### Requirement: Native matched replay parent input

The native matched replay SHALL give the dispatch parent scoped routing arguments and the installed work skill's direct batch invocation and fresh child prompt sections verbatim. It SHALL omit the fixture's coding requirements from the dispatch prompt and preserve the requirements supplied to the solo agent and the coding workers in both task graphs.

#### Scenario: Grouped or split ledger replay

- **WHEN** the host selects this-session and starts a measured parent turn
- **THEN** the prompt includes the selected repository, bounded capacity, wait budget and both installed sections, with no ledger coding specification
- **AND** the solo prompt and worker task graphs retain the original fixture requirements for their respective assignments.
