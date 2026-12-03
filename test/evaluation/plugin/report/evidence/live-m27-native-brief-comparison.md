# Native Codex task brief comparison

All four runs published their assigned components and passed the public suite and all 12 held checks. The input fixture, grader, model and effort matched. The initial M27 candidate removed all three machine-brief reads and all three instances of a launch credential appearing in tool output. Each worker still read the full Markdown brief and the requirements file once.

| Run | Task | Markdown / machine / native brief characters | Schema characters | First-edit input growth | Cached input | Other input | Output |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| M26 | AB | 9,270 / 4,743 / 0 | 6,897 | 8,463 | 179,968 | 16,462 | 2,381 |
| M26 | A | 8,633 / 3,781 / 0 | 6,897 | 7,496 | 169,856 | 20,528 | 1,803 |
| M26 | B | 8,670 / 4,043 / 0 | 6,897 | 7,578 | 181,504 | 10,358 | 2,149 |
| M27 | AB | 9,272 / 0 / 3,611 | 0 | 6,197 | 155,136 | 19,849 | 2,811 |
| M27 | A | 8,635 / 0 / 3,011 | 0 | 5,609 | 163,328 | 26,047 | 2,199 |
| M27 | B | 8,672 / 0 / 3,048 | 0 | 5,529 | 180,992 | 8,638 | 2,367 |

First-edit input growth declined for each worker. Cached and other input varied independently. The coupled bootstrap and brief changes, and one run per arm, limit attribution to either change alone.

These runs used the initial M27 brief wording. After all three workers reread the full documents, the final brief added the actual heartbeat interval and directs the worker to look up a specific source requirement only for ambiguity or a specific Markdown section for recovery. The table measures the earlier wording.

The machine-readable comparison includes coordinator-plus-worker totals, exact document-read and credential-presence counts, published commits, graded outcomes and the fixture identities. [Records and measurement method](live-m27-native-brief-comparison.json)
