# WasteLens — Canteen Leftover Planner

By AZU. Built for Arbiter Hacks V1, Theme track: **Rethinking Waste**.

## The problem

Campus canteens decide tomorrow's cooking quantities by habit. Dishes that
regularly come back half-eaten keep getting cooked at the same volume, so a
fixed share of every day's prep is thrown away. The records needed to fix
this already exist in most kitchens — how much was prepared, how much was
served — but nobody turns them into tomorrow's numbers.

WasteLens does that one job. Feed it prepared-vs-served records and it
returns, per dish: the leftover rate, a ranking of where the waste is, and
the exact kilograms to cook tomorrow.

## How it works

1. **Input.** One CSV row per dish per day:
   `date,dish,prepared_kg,served_kg`. The `date` column is optional, and
   `leftover_kg` can replace `served_kg`. Paste the CSV, upload a file, or
   start from the built-in sample week.
2. **Validation.** Rows that cannot be right — zero or negative prepared
   weight, served above prepared, missing or non-numeric values,
   served + leftover not matching prepared — are rejected with the line
   number and the reason. Nothing is silently corrected.
3. **Ranking.** Dishes are aggregated across days and ranked by leftover
   rate (leftover kg ÷ prepared kg), worst first, shown as a bar chart.
4. **Prep plan.** Each dish gets a concrete tomorrow quantity in kg, plus
   the cut versus a typical day now. The plan downloads as CSV for the
   kitchen noticeboard or spreadsheet.

## The formula

```
tomorrow_prep_kg = min(weekday-forecast served × adaptive buffer,
                       average prepared per day)
```

Rounded to the nearest 0.1 kg. The forecast adjusts average served for
tomorrow's weekday (same-weekday history, shrunk toward the average
when evidence is thin, clamped 0.7–1.3×); the buffer is 3–15%,
growing with demand variability (half the coefficient of variation).
The cap keeps the recommendation at or below the current average. It is
not a guarantee about future leftovers, which also depend on demand, menu
changes and execution. The plan date is shared by the whole table: the day
after the latest valid record date. A dish without enough same-weekday
history falls back to its overall average and is flagged, as are
zero-served, sold-out and low-sample (under 3 days) dishes, which need
human review before use. Any invalid row invalidates the whole input:
previous results are cleared and the plan download is disabled until the
input is valid again. The page and the exported CSV both state the data
source (invented demo sample vs user-provided records) and the plan date.

On the built-in sample week (invented demo data, see below) the tool finds
a 20.6% overall leftover rate (45 kg/day) and a suggested prep reduction
of 39.5 kg/day, 18.1% of daily prep. That is a recommendation computed
from the loaded data, not a measured waste saving. The CO2e figure
(98.8 kg/day at an example 2.5 kg CO2e per kg) is an illustrative
conversion only.

## Run it

No build step, no dependencies, no server, no account.

- Open `index.html` in any modern browser (it loads `logic.js` from the
  same folder), or
- serve the folder with any static host, e.g. GitHub Pages.

All computation happens in the browser. Kitchen data never leaves the page.

Run the logic tests with Node:

```
node test.js
```

Fourteen tests cover leftover-rate calculation, ranking order, the prep
formula and its cap, the `leftover_kg` input variant, all-leftover and
sold-out edge cases, rejection of invalid rows with line numbers, quoted
dish names, per-day averaging, the weekday forecast, and the shipped
sample file end to end, the valid-to-invalid
clearing regression (no stale plan, download blocked), the shared plan
date with fallback flags, human-review flags, and impossible-date
rejection.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The app: chart, prep plan, CSV paste/upload, plan download |
| `logic.js` | Core logic (parse, validate, aggregate, recommend). No dependencies; runs in browser and Node |
| `sample-canteen-week.csv` | Invented demo data: 6 dishes × 5 days |
| `test.js` | Node test suite for `logic.js` |
| `proof/` | Desktop and mobile screenshots of the running app |

## Sample data honesty

`sample-canteen-week.csv` and the sample week preloaded in the page are
**invented numbers** written to look like a plausible canteen week. They
are not measurements from a real kitchen, and no real-world waste
reduction is claimed. Suggested prep reduction is a recommendation
derived from whatever data is loaded, not measured waste reduction, and
the CO2e number is an example conversion; the page says so next to the
numbers and labels the data source.

## Limits

- One scenario only: a single canteen counter with per-dish daily weights.
  No inventory, pricing, or nutrition.
- The forecast is a weekday-adjusted average with an adaptive 3-15%
  buffer. It does not model weather, exams week, or menu changes, and
  with under two weeks of history the weekday adjustment stays close
  to the plain average by design.
- Weights are taken as given. If served weights are eyeballed rather than
  weighed, the plan inherits that error.
- Sold-out, zero-served and low-sample dishes are flagged for human
  review; sold-out dishes are held flat rather than increased, by design.

## Devpost submission checklist (remaining)

Deadline: **2026-12-21 13:00 Beijing time** (2026-12-21 00:00 EST).

- [x] Working demo, chart-first, English-only
- [x] Sample data labelled as invented; no measured-impact claims
- [x] Logic tests passing (`node test.js`)
- [x] Desktop + mobile proof screenshots in `proof/`
- [ ] Publish this folder as a **public GitHub repository** (required;
      a private repo or missing repo invalidates the entry)
- [ ] Enable GitHub Pages or another static host; put the live link in
      the Devpost entry and at the top of this README
- [ ] Record and upload the **2–3 minute demo video** (outline below);
      paste the video link into Devpost
- [ ] Devpost entry text: problem, what it does, how it was built,
      formula, limits, sample-data honesty note (draft from this README)
- [ ] Register / confirm entry on the Theme "Rethinking Waste" track
- [ ] Final check before submitting: repo public, video plays, live
      link opens, entry saved before the deadline

### Video outline (2–3 minutes, English narration + captions)

| Time | On screen | Say |
| --- | --- | --- |
| 0:00–0:15 | App already open, headline numbers visible | "One in five kilograms this canteen cooks gets thrown away. WasteLens turns last week's kitchen records into tomorrow's cooking quantities." |
| 0:15–0:45 | Leftover-rate bar chart, cursor on the worst dish | Walk the ranking: vegetable soup loses over 40%, greens over a third, tomato egg is fine. The waste is concentrated in two dishes, not spread evenly. |
| 0:45–1:20 | Prep plan table | Tomorrow's exact kilograms per dish and the cut. State the formula out loud: weekday forecast plus an adaptive buffer, capped at what the kitchen cooks now. Say plainly that the cap is not a guarantee about future leftovers and that the reduction figure is a suggested prep reduction, not measured waste saved. |
| 1:20–1:50 | Paste a few rows of different CSV data live, click Analyse | Show it is real input, not a mockup: numbers and chart update. Then paste one broken row (served above prepared) and show the rejection message with the line number. |
| 1:50–2:15 | Download the plan CSV, open it | The output is a file the kitchen can pin up or drop into a spreadsheet. No account, no server, data stays in the browser. |
| 2:15–2:35 | Back to headline numbers | Honest close: sample data is invented, the suggested prep reduction and example CO2e conversion are not measured savings, next step is a one-week trial with a real canteen's weighed records. |

Recording notes: real screen capture of the running app, captions in
English, mute-test the cut before uploading (the numbers on screen should
carry the story without sound).
