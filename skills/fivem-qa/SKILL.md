---
name: fivem-qa
description: Prove a FiveM feature works in the real game by building it, restarting the resource and replaying a scenario. Use after changing FiveM code, when a scenario fails, or when a feature has no scenario yet.
---

# FiveM QA

`scripts/qa.sh` builds the code, resets the test database, restarts the resource and replays scenarios in a real FiveM client. It prints one line per passing scenario and the reason for each failure. Everything runs without AI, so let the script do the work and read only what it prints.

Run it from the repository root, on the Windows machine with the game (Git Bash):

```bash
bash <this skill>/scripts/qa.sh                  # every scenario in qa/
bash <this skill>/scripts/qa.sh qa/chest.json    # one scenario
```

| Exit | Meaning | Next |
| --- | --- | --- |
| 0 | green: all scenarios passed | The feature is done |
| 1 | red: a scenario failed | Fix the feature |
| 2 | could not run: build, database, restart or connection | Fix what it prints; the feature is untested |

When a connection fails, or before you add an export for a test to read, see [references/connections.md](references/connections.md): how the tool reaches the game, and what to check per connection.

If it says `.env.qa` is missing, copy `scripts/env.qa.example` to `.env.qa` in the repository root and ask the user for the values.

## After changing a feature

1. Run the one scenario that covers the feature. No scenario yet: write it first (below).
2. Red: read the printed reason. Only if that is not enough, open the one screenshot named in `qa-report/result.json` for the failed step.
3. Fix the code and run again. A scenario describes agreed behaviour, so change it only when the user changed that behaviour, and say so.
4. Run the whole folder once at the end. Done means exit 0 on the whole folder.

The same step red three times with different fixes: stop and tell the user what you tried and what the step printed.

## Writing a scenario

A scenario is JSON in `qa/`, one per feature. Each step calls a tool of the `fivem` MCP server and may state what it must return.

1. Play the feature once by hand with the MCP tools, to learn the real names, coordinates and labels.
2. Write those calls down as `setup`, `steps` and `cleanup`. The fields are explained in the fivem-mcp README under "Replaying scenarios without AI"; `examples/loot-chest/scenario.json` there is a complete example.
3. Break the feature on purpose and run the scenario. It must go red at the step that checks the result. Restore the code; it must go green.

What keeps a scenario trustworthy:

- **Check data, then pictures.** Assert the result with `bridge call_export` or `db_query`. Screenshots are evidence for people.
- **Wait on a condition.** Use `expect` with `withinMs` on calls that only read.
- **Teleport with `settle: true`** instead of walking.
- **Start from a known state.** Put everything the test depends on in `setup`; the database dump covers the rest.
- **Read menus with `nui_read`.** It costs far fewer tokens than a screenshot.

## Test server only

These tools run any server command and any native. `.env.qa` holds passwords and points at the test server and test database; keep it out of git.
