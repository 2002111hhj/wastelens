"use strict";
/*
 * WasteLens core logic. No dependencies.
 * Works in the browser (window.WasteLens) and in Node (module.exports).
 *
 * Input CSV columns (header row required, names case-insensitive):
 *   dish, prepared_kg, served_kg   -- or leftover_kg instead of served_kg
 *   date is optional; when present it sets serving days and lets the
 *   forecast adjust for tomorrow's weekday.
 *
 * Recommendation formula, stated plainly:
 *   tomorrow_prep_kg = min( weekday-forecast served * adaptive buffer,
 *                           average prepared per day )
 *   rounded to the nearest 0.1 kg. The weekday factor uses same-weekday
 *   history shrunk toward the average (clamped 0.7-1.3x); the buffer is
 *   3-15%, growing with demand variability. The cap means the plan
 * never recommends cooking more than the kitchen already cooks on
 * average, so following it cannot increase leftovers versus today.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.WasteLens = api;
})(typeof self !== "undefined" ? self : this, function () {
  const SAFETY_BUFFER = 1.05;

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  // Minimal CSV splitter: handles quoted fields and commas inside quotes.
  function splitCsvLine(line) {
    const cells = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; }
          else inQuotes = false;
        } else cur += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === ",") { cells.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  /*
   * Parse CSV text into validated rows.
   * Returns { rows, errors } where errors are human-readable strings
   * naming the line number. Bad rows are rejected, never guessed at.
   */
  function parseCsv(text) {
    const errors = [];
    const rows = [];
    if (!text || !text.trim()) {
      return { rows, errors: ["Input is empty. Paste CSV data or load the sample."] };
    }
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let header = null;
    let idx = null;

    for (let ln = 0; ln < lines.length; ln++) {
      const raw = lines[ln];
      if (!raw.trim() || raw.trim().startsWith("#")) continue;
      const cells = splitCsvLine(raw);
      const lineNo = ln + 1;

      if (!header) {
        header = cells.map((c) => c.toLowerCase().replace(/\s+/g, "_"));
        idx = {
          dish: header.indexOf("dish"),
          prepared: header.indexOf("prepared_kg"),
          served: header.indexOf("served_kg"),
          leftover: header.indexOf("leftover_kg"),
          date: header.indexOf("date"),
        };
        if (idx.dish < 0 || idx.prepared < 0 || (idx.served < 0 && idx.leftover < 0)) {
          errors.push(
            "Header must include dish, prepared_kg, and served_kg (or leftover_kg). " +
            "Found: " + cells.join(", ")
          );
          return { rows, errors };
        }
        continue;
      }

      const dish = (cells[idx.dish] || "").trim();
      const prepared = Number(cells[idx.prepared]);
      const hasServed = idx.served >= 0 && cells[idx.served] !== "" && cells[idx.served] != null;
      const hasLeftover = idx.leftover >= 0 && cells[idx.leftover] !== "" && cells[idx.leftover] != null;
      const servedIn = hasServed ? Number(cells[idx.served]) : null;
      const leftoverIn = hasLeftover ? Number(cells[idx.leftover]) : null;
      const date = idx.date >= 0 ? (cells[idx.date] || "").trim() : "";

      if (!dish) { errors.push("Line " + lineNo + ": dish name is missing, row skipped."); continue; }
      if (!Number.isFinite(prepared)) {
        errors.push("Line " + lineNo + " (" + dish + "): prepared_kg is not a number, row skipped.");
        continue;
      }
      if (prepared <= 0) {
        errors.push("Line " + lineNo + " (" + dish + "): prepared_kg must be above 0, row skipped.");
        continue;
      }
      if (!hasServed && !hasLeftover) {
        errors.push("Line " + lineNo + " (" + dish + "): neither served_kg nor leftover_kg given, row skipped.");
        continue;
      }
      if ((hasServed && !Number.isFinite(servedIn)) || (hasLeftover && !Number.isFinite(leftoverIn))) {
        errors.push("Line " + lineNo + " (" + dish + "): served/leftover value is not a number, row skipped.");
        continue;
      }
      if ((hasServed && (servedIn < 0 || servedIn > prepared)) ||
          (hasLeftover && (leftoverIn < 0 || leftoverIn > prepared))) {
        errors.push("Line " + lineNo + " (" + dish + "): served/leftover cannot be below 0 or above prepared_kg (" + prepared + "), row skipped.");
        continue;
      }
      if (hasServed && hasLeftover && Math.abs(servedIn + leftoverIn - prepared) > 0.05) {
        errors.push("Line " + lineNo + " (" + dish + "): served_kg + leftover_kg does not equal prepared_kg, row skipped.");
        continue;
      }

      const served = hasServed ? servedIn : round1(prepared - leftoverIn);
      const leftover = hasLeftover ? leftoverIn : round1(prepared - servedIn);
      rows.push({ dish, prepared, served, leftover, date });
    }

    if (!header) errors.push("No header row found. Expected: dish,prepared_kg,served_kg");
    else if (rows.length === 0 && errors.length === 0) errors.push("No data rows found under the header.");
    return { rows, errors };
  }

  /*
   * Aggregate validated rows per dish and compute the plan.
   * Returns { dishes, totals } with dishes ranked by leftover rate,
   * worst first. Ties break on leftover kg, then name.
   */
  function analyse(rows) {
    const byDish = new Map();
    for (const r of rows) {
      if (!byDish.has(r.dish)) {
        byDish.set(r.dish, { dish: r.dish, prepared: 0, served: 0, leftover: 0, dates: new Set(), entries: 0, series: [] });
      }
      const d = byDish.get(r.dish);
      d.prepared += r.prepared;
      d.served += r.served;
      d.leftover += r.leftover;
      d.entries += 1;
      if (r.date) d.dates.add(r.date);
      d.series.push(r);
    }

    const dishes = [...byDish.values()].map((d) => {
      // Serving days: distinct dates when given, otherwise row count.
      const days = d.dates.size > 0 ? d.dates.size : d.entries;
      const avgPrepared = d.prepared / days;
      const avgServed = d.served / days;
      const avgLeftover = d.leftover / days;
      const leftoverRate = d.prepared > 0 ? d.leftover / d.prepared : 0;
      // Weekday-aware demand forecast: served on the same weekday as
      // tomorrow (day after the latest record) vs overall average,
      // shrunk toward 1 when evidence is thin. Adaptive buffer grows
      // with demand variability (coefficient of variation), capped.
      const dated = d.series.filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date));
      let weekdayFactor = 1, forecastDay = null;
      if (dated.length >= 3) {
        const maxDate = dated.map((r) => r.date).sort().pop();
        const next = new Date(maxDate + "T00:00:00Z");
        next.setUTCDate(next.getUTCDate() + 1);
        forecastDay = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][next.getUTCDay()];
        const same = dated.filter((r) => new Date(r.date + "T00:00:00Z").getUTCDay() === next.getUTCDay());
        if (same.length && avgServed > 0) {
          const sameAvg = same.reduce((a, r) => a + r.served, 0) / same.length;
          const raw = sameAvg / avgServed;
          const weight = same.length / (same.length + 2); // shrink thin evidence
          weekdayFactor = Math.min(1.3, Math.max(0.7, 1 + (raw - 1) * weight));
        }
      }
      const servedVals = d.series.map((r) => r.served);
      const mean = servedVals.reduce((a, b) => a + b, 0) / servedVals.length;
      const sd = Math.sqrt(servedVals.reduce((a, b) => a + (b - mean) ** 2, 0) / servedVals.length);
      const cv = mean > 0 ? sd / mean : 0;
      const buffer = 1 + Math.min(0.15, Math.max(0.03, cv * 0.5));
      const forecastServed = avgServed * weekdayFactor;
      const tomorrowPrep = round1(Math.min(forecastServed * buffer, avgPrepared));
      const cutPerDay = round1(Math.max(0, avgPrepared - tomorrowPrep));
      return {
        dish: d.dish,
        days,
        totalPrepared: round1(d.prepared),
        totalServed: round1(d.served),
        totalLeftover: round1(d.leftover),
        avgPrepared: round1(avgPrepared),
        avgServed: round1(avgServed),
        avgLeftover: round1(avgLeftover),
        leftoverRate,
        tomorrowPrep,
        cutPerDay,
        soldOut: leftoverRate === 0,
        weekdayFactor: Math.round(weekdayFactor * 100) / 100,
        bufferPct: Math.round((buffer - 1) * 1000) / 10,
        forecastDay,
        // Illustrative factors, labelled as estimates in the UI:
        // 2.5 kg CO2e per kg food not cooked-and-wasted.
        co2eSavedPerDay: round1(cutPerDay * 2.5),
      };
    });

    dishes.sort((a, b) =>
      b.leftoverRate - a.leftoverRate ||
      b.totalLeftover - a.totalLeftover ||
      a.dish.localeCompare(b.dish)
    );

    const totalPrepared = dishes.reduce((s, d) => s + d.totalPrepared, 0);
    const totalLeftover = dishes.reduce((s, d) => s + d.totalLeftover, 0);
    const leftoverPerDay = dishes.reduce((s, d) => s + d.avgLeftover, 0);
    const cutPerDay = dishes.reduce((s, d) => s + d.cutPerDay, 0);
    const preparedPerDay = dishes.reduce((s, d) => s + d.avgPrepared, 0);

    return {
      dishes,
      totals: {
        dishCount: dishes.length,
        totalPrepared: round1(totalPrepared),
        totalLeftover: round1(totalLeftover),
        leftoverRate: totalPrepared > 0 ? totalLeftover / totalPrepared : 0,
        leftoverPerDay: round1(leftoverPerDay),
        preparedPerDay: round1(preparedPerDay),
        cutPerDay: round1(cutPerDay),
        // Share of today's daily prep the plan would not cook.
        cutShare: preparedPerDay > 0 ? cutPerDay / preparedPerDay : 0,
        worstDish: dishes.length ? dishes[0].dish : null,
        co2eSavedPerDay: round1(cutPerDay * 2.5),
        forecastDay: dishes.length ? dishes[0].forecastDay : null,
      },
    };
  }

  function resultsCsv(result) {
    const head = "dish,days,avg_prepared_kg,avg_served_kg,avg_leftover_kg,leftover_rate_pct,tomorrow_prep_kg,cut_kg_per_day";
    const lines = result.dishes.map((d) => [
      '"' + d.dish.replace(/"/g, '""') + '"',
      d.days,
      d.avgPrepared.toFixed(1),
      d.avgServed.toFixed(1),
      d.avgLeftover.toFixed(1),
      (d.leftoverRate * 100).toFixed(1),
      d.tomorrowPrep.toFixed(1),
      d.cutPerDay.toFixed(1),
    ].join(","));
    return [head, ...lines].join("\n") + "\n";
  }

  return { parseCsv, analyse, resultsCsv, SAFETY_BUFFER };
});
