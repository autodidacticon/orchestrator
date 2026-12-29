## ADDED Requirements

### Requirement: Scope glob matching
A file path relative to the repository root SHALL match a scope glob when the whole path matches it, or when it lies beneath a directory the glob matches. A leading `./` SHALL be ignored. A file is inside a scope when it matches any of its globs. The overlap rule compares static prefixes and does not decide this.

#### Scenario: Double star
- **WHEN** the scope is `src/api/**`, where `**` as a whole segment matches any number of segments and `*` matches within one segment
- **THEN** `src/api/a.ts` and `src/api/v1/b.ts` match, and `src/ui/b.ts` and `src/apis/a.ts` do not

#### Scenario: Literal path
- **WHEN** the scope is `docs/README.md`
- **THEN** `docs/README.md` matches and `docs/README.md.bak` and `docs/other.md` do not

#### Scenario: Brace pattern
- **WHEN** the scope is `src/{api,ui}/*.ts`, where `{a,b}` matches any of its comma-separated alternatives
- **THEN** `src/api/a.ts` and `src/ui/b.ts` match, and `src/db/c.ts` and `src/api/v1/d.ts` do not

#### Scenario: Directory covers its files
- **WHEN** the scope is `src/api`
- **THEN** `src/api/a.ts` matches

#### Scenario: Bracket class
- **WHEN** the scope is `src/[ab]*.ts`, where `[ab]` matches one listed character, `[a-c]` a range and `[!ab]` any other
- **THEN** `src/a1.ts` matches and `src/c1.ts` does not

#### Scenario: Repository root
- **WHEN** the scope is `.`
- **THEN** every file matches

#### Scenario: Many brace groups
- **WHEN** a glob holds thirty consecutive `{a,b}` groups
- **THEN** a file matches exactly when its path begins with thirty letters, each `a` or `b`, and the answer comes at once, without expanding the alternatives

#### Scenario: Double star beside a brace group
- **WHEN** the scope is `src/{api/,ui/}**/leaf`, `src/{**,api}/leaf` or `src/**{/leaf,.ts}`
- **THEN** each brace alternative is read as if the group were expanded: `**` is a whole segment where a `/` or a glob boundary lies on both sides, so `src/api/leaf` and `src/ui/a/b/leaf` match the first, `src/leaf` the second and third, and `src/apix/leaf` does not match the first; where an alternative puts other characters beside `**`, as `.ts` does, it is read as `*`, so `src/x.ts` matches the third and `src/a/x.ts` does not
