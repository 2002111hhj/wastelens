# WasteLens — Canteen Leftover Planner

By AZU. Built for Arbiter Hacks, Theme track: **Rethinking Waste**.
Live: https://2002111hhj.github.io/wastelens/

## The problem

Campus canteens decide tomorrow's cooking quantities by habit. Dishes that
regularly come back half-eaten keep getting cooked at the same volume.
The records needed to fix this already exist in most kitchens — how much
was prepared, how much was served — but nobody turns them into tomorrow's
numbers. WasteLens does that one job for the canteen prep manager.

## How it works

1. **Input.** One CSV row per dish per day:
   `date,dish,category,prepared_kg,served_kg`. `date` and `category`
   (`meat` / `non-meat`) are optional; `leftover_kg` can replace
   `served_kg`. Paste, upload, or start from the built-in sample.
2. **Validation.** Rows that cannot be right are rejected with the line
   number. Any invalid row invalidates the whole input: previous results
   are cleared and the download is disabled. Editing the input after an
   analysis marks the results **STALE** and disables the old download
   until you re-analyse.
3. **Plan.** Per dish: exact kilograms to cook on the plan date (the day
   after the latest record, shared by the whole table), the suggested
   prep cut versus an average day, and a **Manual check** flag with
   reasons and evidence line numbers when evidence is thin (no
   same-weekday history, low sample, zero served, unknown category).
   A high-risk dish never shows a bare 0 kg headline.
4. **Service safety.** Conservative / Balanced / Tight adjusts the buffer
   live, so the manager sees the waste-versus-shortage tradeoff.
5. **Backtest.** A prior-only backtest replays the loaded history: for
   each dish-day with enough earlier records it predicts using only
   earlier data, and compares the WasteLens rule against the naive
   baseline (cook the prior average prepared). It reports MAE, simulated
   leftover, and shortage dish-days for both — including where the rule
   trades more shortage risk for less leftover.
6. **CO2e scenario.** Suggested cuts are converted with US EPA WARM v16
   (December 2023) source-reduction factors: non-meat 0.76 and meat
   15.10 MTCO2e per short ton (x 1000/907.18474 for kg CO2e per kg).
   The meat factor is EPA's meat-only weighted proxy (beef + poultry),
   so this is a scenario estimate, not a measurement. Dishes with
   unknown category are excluded and flagged.

## The formula

```
tomorrow_prep_kg = min(weekday-forecast served x adaptive buffer,
                       average prepared per day)
```

Rounded to 0.1 kg. The weekday forecast uses same-weekday history shrunk
toward the average (clamped 0.7-1.3x); the buffer is 3-15% growing with
demand variability, adjusted by the service-safety level. The cap is not
a guarantee about future leftovers.

## Sample numbers (invented demo data)

The built-in sample is **invented**: 6 dishes, four weeks Mon-Sat
(2026-11-16 to 2026-12-11, 138 records, with Saturday history), labelled
in the page as synthetic demo, not a live pilot. On it: leftover rate
24.6% (53.6 kg/day), plan date Saturday 2026-12-12, suggested prep cut
67.2 kg versus an average day (Saturday demand is lower; this is a
suggestion, not a measured saving), WARM v16 scenario 381.9 kg CO2e/day,
manual check 0/6. Backtest over 102 dish-days: MAE naive 8.8 kg vs rule
1.9 kg per dish-day; simulated leftover naive 8.8 vs rule 1.6
kg/dish-day; shortage dish-days naive 0 vs rule 29 — the honest tradeoff
the service-safety control exists for. Because the sample is invented,
the backtest validates the method, not a real kitchen. No real-world
waste reduction is claimed; the next step is a one-week weighed trial
with a real canteen, recording actual discarded kg and shortage counts.

## Run it

No build step, no dependencies, no server, no account. Open
`index.html` (it loads `logic.js`) or use the live link above. All
computation happens in the browser; kitchen data never leaves the page.

Tests: `node test.js` — 18 tests covering ranking, formula and cap,
input variants, invalid-row rejection, valid-to-invalid clearing, shared
plan date and fallback flags, review/manual-check flags, impossible
dates, WARM category scenario and unknown exclusion, service-safety
ordering, and the prior-only backtest against the naive baseline.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The app: headline numbers, prep-cut chart, backtest chart, plan table, CSV in/out |
| `logic.js` | Core logic (parse, validate, plan, backtest, WARM scenario). No dependencies |
| `sample-canteen-week.csv` | Invented demo data: 6 dishes x 23 serving days over four weeks |
| `test.js` | Node test suite for `logic.js` |
| `proof/` | Desktop and mobile screenshots of the running app |

## Limits

- One canteen counter, per-dish daily weights. No inventory, pricing,
  or nutrition.
- Weekday-adjusted average with an adaptive buffer; no weather, exams,
  or menu-change modelling. Thin history falls back to the average and
  is flagged for manual check.
- Weights are taken as given; eyeballed served weights inherit their
  error into the plan.
- Sold-out dishes are held flat, never increased, by design.
