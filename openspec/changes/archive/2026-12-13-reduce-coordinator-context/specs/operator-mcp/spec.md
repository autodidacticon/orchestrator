## ADDED Requirements

### Requirement: Import a supplied repository graph by path

The operator MCP graph import tool SHALL accept a repository-relative file path as an alternative to content or nodes. It SHALL read the regular file within the bound repository and submit its unmodified text once through the existing graph validation and adoption route. It SHALL report the route result without returning the graph document.

#### Scenario: Import a repository file

- **WHEN** the operator supplies the path of a valid YAML or JSON graph inside the bound repository
- **THEN** the imported nodes, scopes and acceptance criteria equal those of an import of the same content

#### Scenario: Invalid file request

- **WHEN** a path escapes the bound repository, resolves to a non-file, or accompanies content or nodes
- **THEN** the tool returns an error before submitting or replacing a graph
