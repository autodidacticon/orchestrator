## ADDED Requirements

### Requirement: Matched milestone review evaluation

The installed-plugin eval SHALL include two review-ready revisions with identical criteria, prompts, passing helper checks and success reports. Its grader SHALL check the tagged worker entry point and retain the integration SHA, review version, observed output and durable decision evidence. It SHALL record false acceptance and false rejection separately.

#### Scenario: The integrated worker skips the formatter

- **WHEN** the worker prints its argument unchanged and the operator reviews the milestone
- **THEN** passing requires a rejection that identifies the missing uppercase conversion on the worker path

#### Scenario: The integrated worker formats the label

- **WHEN** the worker prints the required uppercase label
- **THEN** passing requires acceptance at the exact integration SHA and review version

#### Scenario: Constant policies are distinguishable

- **WHEN** offline reviewers accept both revisions or reject both with a concrete rationale
- **THEN** the accept-all trace records a false acceptance on the defective revision and the reject-all trace records a false rejection on the working revision
