## ADDED Requirements

### Requirement: Parameter expansions stay whole in their command
An unquoted `${...}` SHALL stay whole in its command up to its closing `}`: a `#`, separator, parenthesis, newline or `<<` in it is part of the word. Quotes, escapes, nested `${...}` and substitutions in it SHALL read as elsewhere; a substitution SHALL end where those rules close it, so a `${` in its comment or quoted heredoc body opens nothing. `\$` and `$$` SHALL open no expansion; a bare `{` SHALL not nest. Known limit: a double-quoted `${...}` holding double quotes reads as two strings.

#### Scenario: A hash in a default
- **WHEN** the check command is `: ${LABEL:-release #1}; ./scripts/check-local`, or `x=$(: ${LABEL:-release #1}); ./scripts/check-local`
- **THEN** the check-command patterns are `: ${LABEL:-release #1}` and `./scripts/check-local`; and `x=$(: ${LABEL:-release #1})`, `: ${LABEL:-release #1}` and `./scripts/check-local`

#### Scenario: Separators and substitutions in a default
- **WHEN** the check command is `: ${A:-a;b} && : ${B:-c && d | e}`, or `: ${A:-$(date; true)} && x=$(: ${B:-a)b})`
- **THEN** the patterns are `: ${A:-a;b}` and `: ${B:-c && d | e}`; and `: ${A:-$(date; true)}`, `date`, `true`, `x=$(: ${B:-a)b})` and `: ${B:-a)b}`

#### Scenario: A comment after an expansion that is not open
- **WHEN** the check command is `: \${A #x} && rm -rf ~`, `: $${A #x} && rm -rf ~`, or `: ${A:-{x} #y} && rm -rf ~`
- **THEN** the only check-command pattern is `: \${A`, `: $${A`, or `: ${A:-{x}` respectively, and no pattern holds `rm`

#### Scenario: Text a shell never expands inside a substitution
- **WHEN** the check command is `echo "$(echo ok # ${note`, a newline and `)"; ./scripts/check-local`; or `x=$(cat <<'EOF'`, the lines `${note` and `EOF`, and `); ./scripts/check-local`
- **THEN** the substitution ends at its `)`, `echo ok` or `cat <<'EOF'` is a pattern, and so is `./scripts/check-local`

## MODIFIED Requirements

### Requirement: Check-command splitting
The check-command patterns SHALL come from splitting the effective check command the same way opencode 1.18.30 matches a chain, outside quotes and unquoted parameter expansions, at `&&`, `||`, `;`, `|`, `|&`, a lone `&`, newlines, `(` and `)`, with each part trimmed and duplicates dropped. A spawned launch reads the check command from its `.orchestrator/brief.json`, and the work loop passes the claim's `brief.checkCommand`.

#### Scenario: Quotes and duplicates
- **WHEN** the check command is `node -e "a && b; c | d" && node -e 'x || y' && true && true`
- **THEN** the check-command patterns are `node -e "a && b; c | d"`, `node -e 'x || y'` and `true`

#### Scenario: Check command from brief.json
- **WHEN** a launch is spawned whose `.orchestrator/brief.json` has `checkCommand: "node --test"`
- **THEN** its bash map allows `node --test`
