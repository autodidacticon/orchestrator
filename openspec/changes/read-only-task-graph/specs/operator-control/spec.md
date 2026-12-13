## ADDED Requirements

### Requirement: Read-only task graph viewer

The daemon SHALL serve a browser viewer at `/graph` with a directed dependency map of the active graph. Only its static assets SHALL be public when authentication is enabled. The viewer SHALL obtain all run data from an operator-class `GET /v1/graph` snapshot. Viewer reads SHALL preserve run state and the idle timer.

#### Scenario: Open a milestone

- **WHEN** an operator opens a graph containing milestones
- **THEN** the map initially shows one milestone and its status, preferring an unfinished milestone
- **AND** the operator can choose another starting node, including a task or external node in a disconnected component

#### Scenario: Expand immediate prerequisites

- **WHEN** an operator activates a collapsed card with prerequisites by pointer or keyboard
- **THEN** its immediate prerequisites appear in the selected layout, with newly revealed cards initially collapsed
- **AND** cards with prerequisites show a plus sign in the upper-right corner when collapsed and a minus sign when expanded
- **AND** collapsing one branch hides descendants reachable only through that branch and preserves other open branches

#### Scenario: Trace a shared prerequisite in Tree or Horizontal

- **WHEN** multiple visible tasks depend on the same visible prerequisite in Tree or Horizontal
- **THEN** exactly one card represents the prerequisite below its dependents in Tree or to their right in Horizontal
- **AND** every connection points from the dependent task to its prerequisite, including dashed connections and those spanning multiple levels
- **AND** hovering over or focusing a card highlights its direct connections
- **AND** Folder can still show the prerequisite under each dependent

#### Scenario: Switch graph layouts

- **WHEN** an operator switches layouts by pointer or keyboard
- **THEN** the default Tree view places each level on one row below its parents, Folder indents prerequisites below their parent and Horizontal places them to its right
- **AND** the starting node, expanded branches and inspected node are preserved

#### Scenario: Expand and collapse all prerequisites

- **WHEN** an operator chooses Expand all
- **THEN** the viewer opens all reachable branches under the current starting node and status filter
- **AND** for large graphs the viewer may limit automatic expansion of repeated occurrences while keeping each distinct branch expanded and additional copies individually expandable
- **WHEN** the operator chooses Collapse all
- **THEN** the viewer returns to the starting card with the same layout, filter and zoom mode

#### Scenario: Inspect a node

- **WHEN** an operator selects a node with the keyboard or pointer
- **THEN** the viewer identifies its ID, title when available, kind and current state and lists its direct prerequisites and dependents with their IDs and states
- **AND** external satisfaction follows the graph flag and a submitted gated milestone displays as awaiting review

#### Scenario: Follow status changes

- **WHEN** a task changes status while the viewer is visible, even at the same graph revision
- **THEN** the viewer automatically updates the task's visible cards, node details, relationship badges and status matches
- **AND** it retains the layout, zoom mode, filter, open branches and selection where still visible
- **AND** an unchanged snapshot requires no graph body transfer or redraw

#### Scenario: Resume live updates

- **WHEN** a graph read fails temporarily
- **THEN** the viewer keeps the last graph visible, indicates that it is reconnecting and retries with backoff
- **AND** automatic checks pause when the tab is hidden and resume immediately when it becomes visible
- **AND** a request for operator authentication hides the graph and stops automatic retries until the operator responds

#### Scenario: Refresh the view

- **WHEN** a task changes state or the daemon accepts a new revision
- **THEN** refreshing shows the latest active revision and overlay, retains the selected ID if it still exists, and preserves open prerequisite paths that still exist
- **AND** an unloaded graph, a loaded empty graph and a failed request have distinguishable messages

#### Scenario: Read from a protected daemon

- **WHEN** a browser opens the viewer on a protected daemon
- **THEN** the static shell contains no run data and the snapshot requires the operator bearer token
- **AND** the snapshot contains only revision, node identity, title, kind, dependencies, state, prerequisite satisfaction and milestone gate flags

### Requirement: Graph zoom and status filtering

The viewer SHALL support zoom and status filtering in every layout. Switching layouts or refreshing the snapshot SHALL retain the manual zoom level or Fit mode and the selected status.

#### Scenario: Zoom the graph

- **WHEN** an operator uses the manual zoom buttons
- **THEN** only the graph scales, in 25 percentage point steps between 50% and 200%
- **AND** activating the displayed percentage restores 100%

#### Scenario: Fit all visible branches

- **WHEN** an operator activates Fit before or after Expand all
- **THEN** the graph scales down as needed to show all visible cards within the panel, including below 50% zoom
- **AND** the viewer keeps the graph fitted as branches, filters, layouts or window dimensions change
- **AND** activating Fit again restores the previous manual zoom, while manual zoom controls exit Fit

#### Scenario: Find nodes by status

- **WHEN** an operator chooses a displayed status
- **THEN** the viewer searches the starting node and all its prerequisites, including collapsed branches
- **AND** each match appears once, with dashed borders on nonmatching ancestors
- **AND** Tree and Horizontal show all paths to matches while Folder shows one shortest path per match
- **AND** the viewer shows the match count or an empty result with a clear filter action
- **AND** choosing All statuses restores the previously expanded branches
