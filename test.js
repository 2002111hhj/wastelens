"use strict";
/* WasteLens logic tests. Run: node test.js */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseCsv, analyse, resultsCsv } = require("./logic.js");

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
  near(soup.cutPerDay, 9.4);
  near(rice.tomorrowPrep, 50);
  near(rice.cutPerDay, 0);
  assert.strictEqual(rice.soldOut, true);
  near(r.totals.cutPerDay, 9.4);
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
  near(r.dishes[0].cutPerDay, 30);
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
  assert.strictEqual(rows.length, 30);
  const r = analyse(rows);
  assert.strictEqual(r.totals.dishCount, 6);
  assert.strictEqual(r.totals.worstDish, "Vegetable soup");
  assert.ok(r.totals.cutPerDay > 0, "plan should cut some prep");
  for (const d of r.dishes) assert.ok(d.tomorrowPrep <= d.avgPrepared, d.dish);
  const csv = resultsCsv(r);
  assert.ok(csv.startsWith("dish,days,"));
  assert.strictEqual(csv.trim().split("\n").length, 7);
  console.log(
    "      sample: leftover rate " + (r.totals.leftoverRate * 100).toFixed(1) +
    "%, leftover " + r.totals.leftoverPerDay + " kg/day, prep cut " +
    r.totals.cutPerDay + " kg/day (" + (r.totals.cutShare * 100).toFixed(1) + "% of daily prep)"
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
  assert.ok(d.co2eSavedPerDay > 0);
});

console.log("\nAll " + passed + " tests passed.");
