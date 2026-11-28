# Desktop native pull acceptance — 2026-11-28

The installed `orchestrator-codex@orchestrator` preview (package 0.7.0, implementation
base `63f74bd`) was loaded after the user refreshed Desktop. The actual operator
connection exposed all 34 tools, including `attach_session`, `launch_bind_child` and
`launch_usage`. Each child's runtime metadata reports `0.171.0-alpha.13.2`.

The fixture ran in a disposable repository with capacity two, a 10-second lease TTL,
daemon commits and a real Git verifier. Its registry entry resolved to temporary storage
inside the existing writable roots. No production task was claimed or changed.

| Task | Launch | Child | Profile |
| --- | --- | --- | --- |
| A | `4d449d3f-71a4-4192-a8b0-61de9ba3b31c` | `01a22295-ad04-70c0-a9f4-d97be307ac34` | gpt-6.2-sol / low |
| B | `c5d41fef-a0cd-4da8-824b-8689a0c7e49b` | `01a22295-e91a-7352-aefc-bf24d3952918` | gpt-6.2-astra / medium |
| C | `019421ff-479e-4b50-bc73-a9859907cbb1` | `01a22298-98a4-7d70-b9f5-31eb1c232fe8` | gpt-6.2-sol / low |

A and B ran concurrently. A stayed live while B submitted and finished; B's completion
did not revoke A. A's hold exceeded multiple lease TTLs. C was admitted only after A/B
integration and used a third fresh child. A confirmed its worktree write probe passed;
all three children validated their brief and submitted acceptance evidence through the plugin.
The integrated files are exactly `a\n`, `b\n` and `c\n`. All three usage collections
succeeded; repeating C's collection returned `recorded: false`. Each history has exactly
one turn start and one turn completion, and its runtime profile matches the launch.
The daemon reported finished with no live workers and was stopped after collection.

## Visual evidence

The user supplied this screenshot at 08:40:35 America/Chicago:

![Desktop Subagents panel with A, B and C as separate completed entries](desktop-native-2026-11-28.png)

It shows separate `Desktop167 a launch1`, `Desktop167 b launch1` and
`Desktop167 c launch1` entries. `Active · 0` matches the completed fixture.
`Done · 5` includes the two older `Probe 167` entries from the previous investigation;
this fixture created exactly three children for three launches.

The screenshot verifies the completed list, not the earlier live-state rendering or
clicking into individual child activity. Computer Use explicitly disallowed inspecting
`com.openai.codex`, so no automated Desktop screenshot or navigation is claimed.
The user's screenshot and the durable runtime mapping together establish one visible
native child per launch.

## Issue found and fixed

This Desktop host's `spawn_agent` result contains only `task_name`; it does not return
the child thread UUID expected by the original skill. The workflow now keeps those
identifiers separate. Each child reports its own `CODEX_THREAD_ID`, and the coordinator
binds it before acknowledging that the child may edit or submit. Missing identity or
acknowledgement is bounded at 60 seconds and releases safely with keep. This also avoids
a fast submission racing ahead of binding.

The installed skill was updated during the walkthrough. Fresh child C explicitly waited
for acknowledgement, then completed normally without a second turn. The native skill
contract test and strict OpenSpec validation passed. The final host regression run passed
29 tests across three files, with six unrelated opt-in tests skipped. The sanitized accompanying JSON
contains mappings, profiles, token counts and event kinds, without launch credentials
or conversation text.
