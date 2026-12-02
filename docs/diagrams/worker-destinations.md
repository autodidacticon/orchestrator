# How a run reaches its workers

```mermaid
flowchart TD
    R["CLI or host run"] --> S{"Persisted routing?"}
    S -->|Exclusive selection| D{"Destination"}
    S -->|Legacy work| L{"Effective legacy mode"}
    S -->|Fresh run| C["Resolve destination from arguments, file and session"]
    C --> D
    D -->|headless| H["Daemon starts the agent"]
    D -->|this-session| N["Owning native session claims"]
    D -->|remote-pool| P["Pool worker claims"]
    L -->|spawn| H
    L -->|pull| W["Eligible existing worker claims"]
    L -->|mixed| M{"First event on parked launch"}
    M -->|Worker claims| W
    M -->|Claim window elapses| H
```

A restart retains each held worker's lease. The mixed timer measures from the original parking time.
