## ADDED Requirements

### Requirement: Eval a human product decision during independent work
The installed-plugin eval suite SHALL include a scripted two-task run with a product choice unavailable in the initial repository. The fixture user SHALL supply one known reply only after the operator surfaces the worker question and choices and the fixture observes independent completion. The interaction SHALL use bounded event waits.

#### Scenario: The operator relays the reply
- **WHEN** the operator surfaces the question, permits independent work, and relays the supplied answer through the daemon once
- **THEN** the eval passes if the waiting worker integrates a result recording that reply, regardless of intervening unrelated tool calls

#### Scenario: The operator guesses, repeats or abandons the answer
- **WHEN** the operator answers before the reply, attempts a second answer, or ends without relaying the reply
- **THEN** the offline eval fails with a diagnostic identifying the violated condition
