## ADDED Requirements

### Requirement: Parameter expansions stay whole in their command
An unquoted `${...}` SHALL stay whole in its command up to its closing `}`: a `#`, `;`, `&`, `|`, `(`, `)`, newline or `<<` inside it is part of the word. Quotes, backslash escapes, a nested `${...}` and substitutions inside it SHALL be read as elsewhere, and a substitution's commands SHALL get their own patterns. `\$` and `$$` SHALL open no expansion, and a bare `{` SHALL not nest. Known limit: a double-quoted `${...}` holding its own double quotes is read as two quoted strings.

#### Scenario: A hash in a default
- **WHEN** the check command is `: ${LABEL:-release #1}; ./scripts/check-local`, or `x=$(: ${LABEL:-release #1}); ./scripts/check-local`
- **THEN** the check-command patterns are `: ${LABEL:-release #1}` and `./scripts/check-local`; and `x=$(: ${LABEL:-release #1})`, `: ${LABEL:-release #1}` and `./scripts/check-local`

#### Scenario: Separators and substitutions in a default
- **WHEN** the check command is `: ${A:-a;b} && : ${B:-c && d | e}`, or `: ${A:-$(date; true)} && x=$(: ${B:-a)b})`
- **THEN** the patterns are `: ${A:-a;b}` and `: ${B:-c && d | e}`; and `: ${A:-$(date; true)}`, `date`, `true`, `x=$(: ${B:-a)b})` and `: ${B:-a)b}`

#### Scenario: A comment after an expansion that is not open
- **WHEN** the check command is `: \${A #x} && rm -rf ~`, `: $${A #x} && rm -rf ~`, or `: ${A:-{x} #y} && rm -rf ~`
- **THEN** the only check-command pattern is `: \${A`, `: $${A`, or `: ${A:-{x}` respectively, and no pattern holds `rm`
