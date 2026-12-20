"use strict";
/* WasteLens logic tests. Run: node test.js */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseCsv, analyse, resultsCsv, evaluateInput } = require("./logic.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("PASS  " + name);
}
function near(actual, expected, eps = 0.001) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected}, got ${actual}`);
}

// 1. Leftover rate + ranking, worst first
check("leftover rate and ranking", () => {
  const { rows, errors } = parseCsv(
    "dish,prepared_kg,served_kg\nSoup,30,18\nRice,60,54\nGreens,20,10\n"
  );
  assert.deepStrictEqual(errors, []);
  const r = analyse(rows);
  assert.deepStrictEqual(r.dishes.map((d) => d.dish), ["Greens", "Soup", "Rice"]);
  near(r.dishes[0].leftoverRate, 0.5);
  near(r.dishes[1].leftoverRate, 0.4);
  near(r.totals.leftoverRate, 28 / 110);
  assert.strictEqual(r.totals.worstDish, "Greens");
});

// 2. Prep recommendation: forecast served + adaptive buffer (3% floor
// for zero-variance demand), capped at avg prepared
check("prep recommendation formula and cap", () => {
  const { rows } = parseCsv(
    "date,dish,prepared_kg,served_kg\n" +
    "2026-12-07,Soup,30,20\n2026-12-08,Soup,30,20\n" + // avg served 20 -> 21.0
    "2026-12-07,Rice,50,50\n2026-12-08,Rice,50,50\n"   // sold out -> capped at 50
  );
  const r = analyse(rows);
  const soup = r.dishes.find((d) => d.dish === "Soup");
  const rice = r.dishes.find((d) => d.dish === "Rice");
  near(soup.tomorrowPrep, 20.6); // 20 x 1.03 buffer floor
  near(soup.suggestedPrepReductionPerDay, 9.4);
  near(rice.tomorrowPrep, 50);
  near(rice.suggestedPrepReductionPerDay, 0);
  assert.strictEqual(rice.soldOut, true);
  near(r.totals.suggestedPrepReductionPerDay, 9.4);
});

// 3. leftover_kg column works instead of served_kg
check("leftover_kg input variant", () => {
  const { rows, errors } = parseCsv("dish,prepared_kg,leftover_kg\nSoup,30,12\n");
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(rows[0].served, 18);
  assert.strictEqual(rows[0].leftover, 12);
});

// 4. Edge: all leftover -> recommend 0, full cut
check("all leftover edge case", () => {
  const { rows } = parseCsv("dish,prepared_kg,served_kg\nSoup,30,0\n");
  const r = analyse(rows);
  near(r.dishes[0].leftoverRate, 1);
  near(r.dishes[0].tomorrowPrep, 0);
  near(r.dishes[0].suggestedPrepReductionPerDay, 30);
});

// 5. Invalid rows rejected with line numbers, valid rows kept
check("invalid rows rejected with messages", () => {
  const { rows, errors } = parseCsv(
    "dish,prepared_kg,served_kg\n" +
    "Rice,60,54\n" +        // ok
    "Soup,0,0\n" +          // zero prepared
    "Greens,20,25\n" +      // served above prepared
    "Noodles,abc,10\n" +    // not a number
    ",20,10\n" +            // missing dish
    "Egg,20,-1\n"           // negative served
  );
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(errors.length, 5);
  assert.ok(errors[0].includes("Line 3"), errors[0]);
  assert.ok(errors.every((e) => e.includes("row skipped")));
});

// 6. served + leftover inconsistent with prepared is rejected
check("inconsistent served+leftover rejected", () => {
  const { rows, errors } = parseCsv("dish,prepared_kg,served_kg,leftover_kg\nSoup,30,20,5\n");
  assert.strictEqual(rows.length, 0);
  assert.strictEqual(errors.length, 1);
});

// 7. Empty input and bad header produce clear errors, no crash
check("empty input and bad header", () => {
  assert.ok(parseCsv("").errors.length > 0);
  assert.ok(parseCsv("foo,bar\n1,2\n").errors[0].includes("Header must include"));
  const empty = analyse([]);
  assert.strictEqual(empty.dishes.length, 0);
  near(empty.totals.leftoverRate, 0);
});

// 8. Quoted dish names with commas; multi-day averaging by date
check("quoted names and per-day averaging", () => {
  const { rows, errors } = parseCsv(
    'date,dish,prepared_kg,served_kg\n2026-12-07,"Soup, tomato",30,15\n2026-12-08,"Soup, tomato",30,21\n'
  );
  assert.deepStrictEqual(errors, []);
  const r = analyse(rows);
  assert.strictEqual(r.dishes[0].dish, "Soup, tomato");
  assert.strictEqual(r.dishes[0].days, 2);
  near(r.dishes[0].avgServed, 18);
  near(r.dishes[0].tomorrowPrep, 19.5); // 18 x (1+cv/2), cv=0.167
});

// 9. Shipped sample file parses clean and produces a sane plan
check("sample file end to end", () => {
  const text = fs.readFileSync(path.join(__dirname, "sample-canteen-week.csv"), "utf8");
  const { rows, errors } = parseCsv(text);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(rows.length, 138);
  const r = analyse(rows);
  assert.strictEqual(r.totals.dishCount, 6);
  assert.strictEqual(r.totals.worstDish, "Vegetable soup");
  assert.ok(r.totals.suggestedPrepReductionPerDay > 0, "plan should cut some prep");
  for (const d of r.dishes) assert.ok(d.tomorrowPrep <= d.avgPrepared, d.dish);
  const csv = resultsCsv(r);
  assert.ok(csv.startsWith("plan_target_date,plan_weekday,data_source,dish,days,"));
  assert.strictEqual(csv.trim().split("\n").length, 7);
  console.log(
    "      sample: leftover rate " + (r.totals.leftoverRate * 100).toFixed(1) +
    "%, leftover " + r.totals.leftoverPerDay + " kg/day, suggested prep reduction " +
    r.totals.suggestedPrepReductionPerDay + " kg/day (" + (r.totals.suggestedPrepReductionShare * 100).toFixed(1) + "% of daily prep)"
  );
});

// 10. Weekday forecast: Saturdays serve less, next day is Saturday
check("weekday-aware forecast shrinks thin evidence", () => {
  const rows = [];
  // 2026-12-05 Sat .. 2026-12-11 Fri; served 10 on Sat, 20 other days
  const days = [["2026-12-05",10],["2026-12-06",20],["2026-12-07",20],
    ["2026-12-08",20],["2026-12-09",20],["2026-12-10",20],["2026-12-11",20]];
  for (const [date, served] of days)
    rows.push({ dish: "Soup", prepared: 25, served, leftover: 25 - served, date });
  const d = analyse(rows).dishes[0];
  assert.strictEqual(d.forecastDay, "Saturday");
  assert.ok(d.weekdayFactor <= 0.85, "factor " + d.weekdayFactor);
  assert.ok(d.tomorrowPrep < 18, "prep " + d.tomorrowPrep);
  assert.strictEqual(d.co2eIllustrativePerDay, null); // no category -> WARM scenario excluded
});


// 11. Blocker regression: valid -> invalid clears result, blocks download
check("valid then invalid input clears result and blocks download", () => {
  const good = evaluateInput("dish,prepared_kg,served_kg\nSoup,30,18\n", "User-provided records (pasted)");
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.canDownload, true);
  assert.ok(good.result);
  const bad = evaluateInput(
    "dish,prepared_kg,served_kg\nSoup,30,18\nRice,60,99\n",
    "User-provided records (pasted)"
  );
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.result, null);
  assert.strictEqual(bad.canDownload, false);
  assert.ok(bad.errors.some((e) => e.includes("Line 3")));
  const again = evaluateInput("dish,prepared_kg,served_kg\nSoup,30,18\n", "User-provided records (pasted)");
  assert.strictEqual(again.canDownload, true);
});

// 12. One shared target date for the whole table; fallback is flagged
check("shared target date and forecast fallback flags", () => {
  const { rows, errors } = parseCsv(
    "date,dish,prepared_kg,served_kg\n" +
    "2026-12-07,Soup,30,20\n2026-12-08,Soup,30,20\n2026-12-09,Soup,30,20\n" +
    "2026-12-11,Rice,50,40\n" // latest date overall -> target 2026-12-12 for both
  );
  assert.deepStrictEqual(errors, []);
  const r = analyse(rows, { sourceLabel: "Invented demo sample week" });
  assert.strictEqual(r.totals.targetDate, "2026-12-12");
  assert.ok(r.dishes.every((d) => d.targetDate === "2026-12-12" && d.forecastDay === "Saturday"));
  const rice = r.dishes.find((d) => d.dish === "Rice");
  assert.strictEqual(rice.forecastFallback, true);
  assert.ok(rice.reviewReasons.some((x) => x.includes("fallback")));
  const csv = resultsCsv(r);
  assert.ok(csv.includes("2026-12-12,Saturday"));
  assert.ok(csv.includes("Invented demo sample week"));
  assert.ok(csv.includes("review_flag"));
});

// 13. Zero-served, sold-out and low-sample dishes need human review
check("review flags for zero served, sold out, low sample", () => {
  const { rows } = parseCsv(
    "dish,prepared_kg,served_kg\nUnsold,10,0\nPopular,10,10\nSoup,30,18\n"
  );
  const r = analyse(rows);
  const unsold = r.dishes.find((d) => d.dish === "Unsold");
  const popular = r.dishes.find((d) => d.dish === "Popular");
  assert.ok(unsold.needsReview && unsold.reviewReasons.some((x) => x.includes("zero served")));
  assert.ok(popular.needsReview && popular.reviewReasons.some((x) => x.includes("sold out")));
  assert.ok(r.dishes.every((d) => d.reviewReasons.some((x) => x.includes("low sample"))));
  assert.strictEqual(r.totals.targetDate, null); // no dates -> average fallback
  assert.ok(r.dishes.every((d) => d.forecastFallback));
});

// 14. Impossible calendar dates are rejected, not rolled over
check("invalid calendar date rejected", () => {
  const { rows, errors } = parseCsv("date,dish,prepared_kg,served_kg\n2026-02-31,Soup,30,18\n");
  assert.strictEqual(rows.length, 0);
  assert.ok(errors[0].includes("real YYYY-MM-DD"));
});

// 15. EPA WARM v16 scenario by category; unknown excluded + manual check
check("WARM scenario by category, unknown excluded", () => {
  const csv = "date,dish,category,prepared_kg,served_kg\n" +
    "2026-12-07,Soup,non-meat,30,17\n2026-12-08,Soup,non-meat,30,18\n2026-12-09,Soup,non-meat,30,16\n" +
    "2026-12-07,Chicken,meat,35,32\n2026-12-08,Chicken,meat,35,33\n2026-12-09,Chicken,meat,35,31\n" +
    "2026-12-07,Mystery,,20,10\n2026-12-08,Mystery,,20,10\n2026-12-09,Mystery,,20,10\n";
  const r = evaluateInput(csv, "t").result;
  const soup = r.dishes.find((d) => d.dish === "Soup");
  const chicken = r.dishes.find((d) => d.dish === "Chicken");
  const mystery = r.dishes.find((d) => d.dish === "Mystery");
  near(soup.warmFactorKgPerKg, 0.76 * 1000 / 907.18474, 0.001);
  near(chicken.warmFactorKgPerKg, 15.10 * 1000 / 907.18474, 0.001);
  assert.strictEqual(mystery.warmScenarioKgPerDay, null);
  assert.strictEqual(mystery.manualCheck, true);
  assert.ok(mystery.evidenceLines.length === 3);
  assert.strictEqual(r.totals.warmUnknownDishCount, 1);
  assert.ok(r.totals.manualCheckCount >= 1);
  assert.ok(evaluateInput("dish,category,prepared_kg,served_kg\nX,alien,10,5\n", "t").errors[0].includes("category must be"));
});

// 16. Service safety levels order the suggested cut
check("service safety levels", () => {
  const text = fs.readFileSync(path.join(__dirname, "sample-canteen-week.csv"), "utf8");
  const cut = (lvl) => evaluateInput(text, "s", { serviceLevel: lvl }).result.totals.suggestedPrepReductionPerDay;
  assert.ok(cut("tight") >= cut("balanced") && cut("balanced") >= cut("conservative"));
});

// 17. Backtest is prior-only and beats naive on the sample; Saturday history exists
check("backtest vs naive average on four-week sample", () => {
  const text = fs.readFileSync(path.join(__dirname, "sample-canteen-week.csv"), "utf8");
  const r = evaluateInput(text, "Invented demo sample - four weeks").result;
  assert.strictEqual(r.totals.targetDate, "2026-12-12");
  assert.strictEqual(r.totals.forecastFallbackDishCount, 0); // Saturday history present
  const b = r.backtest;
  assert.ok(b.evaluatedDays > 50, "evaluated " + b.evaluatedDays);
  assert.ok(b.ruleMae < b.naiveMae, b.ruleMae + " vs " + b.naiveMae);
  assert.ok(b.ruleLeftoverPerDay < b.naiveLeftoverPerDay);
  assert.ok(b.daily.length > 10);
  console.log("      backtest: " + b.evaluatedDays + " dish-days, MAE naive " + b.naiveMae +
    " vs rule " + b.ruleMae + " kg, simulated leftover naive " + b.naiveLeftoverPerDay +
    " vs rule " + b.ruleLeftoverPerDay + " kg/dish-day, shortage dish-days naive " +
    b.naiveShortageDays + " vs rule " + b.ruleShortageDays);
});

// 18. Manual check instead of a bare 0 kg headline case
check("manual check flags zero-prep dish with reasons", () => {
  const r = evaluateInput("dish,category,prepared_kg,served_kg\nUnsold,non-meat,10,0\n", "t").result;
  assert.strictEqual(r.dishes[0].tomorrowPrep, 0);
  assert.strictEqual(r.dishes[0].manualCheck, true);
  assert.ok(r.dishes[0].manualCheckReasons.length > 0);
  assert.ok(resultsCsv(r).includes("Manual check:"));
});

// 19. Split batches for one dish-day must not change the plan or backtest
check("split batches aggregate by dish and date", () => {
  const head = "date,dish,category,prepared_kg,served_kg\n";
  const base = head +
    "2026-12-05,Soup,non-meat,30,20\n2026-12-06,Soup,non-meat,30,20\n" +
    "2026-12-07,Soup,non-meat,30,20\n2026-12-08,Soup,non-meat,30,20\n" +
    "2026-12-09,Soup,non-meat,30,20\n2026-12-10,Soup,non-meat,30,20\n" +
    "2026-12-11,Soup,non-meat,30,20\n2026-12-12,Soup,non-meat,30,20\n";
  const split = head +
    "2026-12-05,Soup,non-meat,12,8\n2026-12-05,Soup,non-meat,18,12\n" +
    "2026-12-06,Soup,non-meat,30,20\n2026-12-07,Soup,non-meat,30,20\n" +
    "2026-12-08,Soup,non-meat,30,20\n2026-12-09,Soup,non-meat,30,20\n" +
    "2026-12-10,Soup,non-meat,30,20\n2026-12-11,Soup,non-meat,10,5\n" +
    "2026-12-11,Soup,non-meat,20,15\n2026-12-12,Soup,non-meat,30,20\n";
  const a = evaluateInput(base, "t").result;
  const b = evaluateInput(split, "t").result;
  near(b.dishes[0].tomorrowPrep, a.dishes[0].tomorrowPrep);
  near(b.dishes[0].tomorrowPrep, 20.6);
  assert.strictEqual(b.dishes[0].days, 8);
  assert.strictEqual(b.dishes[0].evidenceLines.length, 10);
  assert.deepStrictEqual(b.backtest, a.backtest);
  assert.deepStrictEqual(b.totals, a.totals);
});

console.log("\nAll " + passed + " tests passed.");
