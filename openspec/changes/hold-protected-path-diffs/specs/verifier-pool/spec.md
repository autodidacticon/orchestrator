## ADDED Requirements

### Requirement: Verified results and protected paths
A `verified` result SHALL be held instead of published when integration-pipeline "Protected paths hold a green job" applies. After an accept at an unchanged head the daemon SHALL publish the stored verified commit with no new offer; a moved head SHALL offer the job again.

#### Scenario: Accept at an unchanged head
- **WHEN** the operator accepts a held remote job and the integration head has not moved
- **THEN** the stored verified commit is published and the job is not offered again
