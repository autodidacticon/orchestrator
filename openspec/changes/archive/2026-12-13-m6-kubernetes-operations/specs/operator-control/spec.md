## ADDED Requirements

### Requirement: Container mode: in-flight requests drained
On SIGTERM or SIGINT, a shutdown through the route, or the idle exit, the daemon SHALL drain its API before the server closes: it stops accepting connections at once and closes the idle kept-alive connections; a request reaching it on a kept-alive connection afterwards is not started (its socket is closed unanswered, which a client retries); and every request dispatched before is answered in full, with `connection: close`, a write's answer still waiting for its durability.

#### Scenario: A request in flight at SIGTERM
- **WHEN** a request's headers and half its body have arrived, the daemon receives SIGTERM, and the rest of the body arrives after `shutting down` is logged
- **THEN** the request is answered in full with `connection: close`, a new connection meanwhile gets no answer, the daemon logs `drained` and exits 0 within eight seconds

### Requirement: Container mode: drain and long waits
The drain SHALL NOT wait for a `block` that waits for its answer: the request is parked, and the agent asks again with the same `seq` after the restart. `GET /v1/events?wait=` SHALL end its wait when the drain begins and answer what it has.

#### Scenario: A long poll at SIGTERM
- **WHEN** `GET /v1/events?after=<beyond the last>&wait=60000` is waiting and the daemon receives SIGTERM
- **THEN** it answers 200 with no events before the daemon exits, not after 60 seconds

#### Scenario: A block waiting for its answer
- **WHEN** an agent's `block` is waiting for an operator's answer and the server drains
- **THEN** the drain does not wait for it, and the close cuts its connection

### Requirement: Container mode: drain bound
The drain SHALL run while the tick loop stops and SHALL end at most 5 seconds after the shutdown began, inside the 8-second stop limit; the server then closes every connection still open. A drain cut short SHALL log `drain bound elapsed; cutting the requests still in flight` with the number still running; a complete one logs `drained`.

#### Scenario: A request that does not finish
- **WHEN** a dispatched request is still running when the drain's bound is reached
- **THEN** the drain reports it as still running, and the close cuts its connection
