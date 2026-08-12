---
name: sbek-parallel
description: Run a sbek eval in parallel — split the feature areas across concurrent browsing lanes and judge each area in its own fresh session, all writing into one shared run. Use when a full sequential run is too slow, or when asked to parallelise, fan out, or speed up an eval run.
---

# Running an eval in parallel

A sequential run walks eighteen scenarios end to end, at roughly eight minutes
each. Lanes cut that to the longest single lane — seven scenarios on the
shipped specs, roughly 2.6× faster — and judging overlaps the tail of the
browse instead of queueing behind it. Same specs, same rubrics, same run
directory, same evidence layout, same report — `score` cannot tell which way
the evidence was gathered, and `--lanes 1` is the sequential run.

You are the orchestrator. You plan the lanes, launch the workers, and score
once at the end. **You do not browse or judge yourself** — a worker that is also
the orchestrator loses the fresh context that makes judging trustworthy.

## 1. Plan the lanes

```bash
npx --no-install tsx src/cli.ts lanes --lanes 3
```

The unit is the **area**, never the scenario: scenarios inside an area are
written to follow each other, so an area goes to one lane whole. `--lanes` is
yours to choose — more lanes buy wall clock, fewer are gentler on the app under
test. Ask the operator if they have a preference and default to 3.

You may get back fewer lanes than you asked for. Areas that write the same
app-wide setting are glued into one lane, in spec order, because the specs
already assume that order — in the shipped specs CFP-S4 closes the CFP window
and ABS-S1 reopens it, so `call-for-papers` and `abstract-management` cannot run
at the same time without corrupting each other. That constraint sets the
critical path; extra lanes beyond it would sit idle.

`--json` gives the plan as data if you want to drive the launch yourself.

## 2. Launch the lanes

`lanes` writes a brief per lane and prints a ready command for each. By default
it spawns nothing — print the commands and let the operator place them, or pass
`--dispatch` to spawn them:

```bash
npx --no-install tsx src/cli.ts lanes --lanes 3 --dispatch claude
```

Presets: `print` (default) · `claude` · `codex` · `opencode` · `tmux` · `iterm` ·
`c11`. Anything else is treated as your own command template, with `{brief}`,
`{lane}`, `{run}` and `{cwd}` substituted — so an unlisted harness needs no
change to the kit.

**Every lane needs `SBEK_RUN_DIR` and `SBEK_LANE` in its environment.**
`--dispatch` sets both. If you launch lanes some other way, set them yourself:
without the pin a lane starts its own run directory and the evidence ends up
split in half; without the lane name, claim conflicts cannot name who holds
what.

## 3. Judge as areas complete

```bash
npx --no-install tsx src/cli.ts judge-plan --dispatch claude
```

An area is judgeable the moment every one of its scenarios has evidence, and
that evidence never changes afterwards — so judging finished areas while other
lanes are still browsing is free wall clock. **Re-run `judge-plan` as often as
you like**, including on a timer: each area is claimed at the moment it is
dispatched, so a re-run while a judge is working reports `judge in flight`
rather than starting a second one.

That claim is load-bearing. Judging takes five to ten minutes, and
`judgements/<area>.json` only exists once a judge has *finished* — so anything
that decides what to dispatch by looking for that file will re-dispatch the same
area on every poll for the whole time a judge is working. Three judges, one
path, last writer wins, and nothing says it happened. If you build your own
loop around `judge-plan`, do not reintroduce that check; let the claim do it.

Judges submit through the CLI rather than writing the file themselves:

```bash
npx --no-install tsx src/cli.ts judge-submit --area <slug> --run <dir> --file verdicts.json
```

It validates the schema while the judge can still fix it, and **refuses to
overwrite a judgement another judge already finished**. A refusal means someone
beat you to the area — report it and stop; do not `--force` past it.

A judge that dies holds its claim for 40 minutes, then the area is dispatchable
again. To deliberately re-judge an area that already has a verdict, use
`judge-plan --rejudge`.

Each judge gets one area and submits one judgement. Judges never score.

## 4. Score once

```bash
npx --no-install tsx src/cli.ts score --run <dir>
```

Only after every area has a judgement. Scoring early bakes `cannot_judge` into
the report for areas that were merely still in flight.

## What parallelism costs you

The lanes share one application. That is fine for reads and for edits scoped to
their own records, and it is exactly why the `mutates_global` constraint exists
for the rest. Two things to hold:

- **Never reset or reseed the app mid-run.** Many submissions have a reset
  control. One click destroys every lane's evidence at once. Say so in every
  lane brief — the shipped brief already does.
- **Data will change under a lane** while it works, because other lanes are
  editing too. A lane should report a defect only when its own actions produce a
  wrong result, never because a list grew while it was looking away. Judges see
  only their own area's evidence and are unaffected.

If the app under test cannot tolerate that — or the run is a scored, comparable
one where you want no doubt at all — give each lane its own instance of the app
(its own database) and point the lanes at different URLs, or run sequentially
with `--lanes 1`.

## Recovering

`start_scenario` refuses a scenario another live lane holds, and refuses one
that already has evidence. Both are correct: move to the next scenario. A lane
that dies mid-scenario leaves a claim behind, which the next lane to try that
scenario takes over automatically once the owning process is gone — nothing to
clean up by hand. `judge-plan` prints what is being browsed right now if you
want to see where the run is.
