"use strict";
/*
 * WasteLens core logic. No dependencies.
 * Works in the browser (window.WasteLens) and in Node (module.exports).
 * AZU
 *
 * Input CSV columns (header row required, names case-insensitive):
 *   dish, prepared_kg, served_kg   -- or leftover_kg instead of served_kg
 *   date is optional; when present it sets serving days and lets the
 *   forecast adjust for tomorrow's weekday.
 *   category is optional: meat / non-meat (also nonmeat / non_meat).
 *
 * Recommendation formula, stated plainly:
 *   tomorrow_prep_kg = min( weekday-forecast served * adaptive buffer,
 *                           average prepared per day )
 *   rounded to the nearest 0.1 kg. The weekday factor uses same-weekday
 *   history shrunk toward the average (clamped 0.7-1.3x); the buffer is
 *   3-15%, growing with demand variability. The cap means the plan
 *   never recommends cooking more than the kitchen already cooks on
 *   average. That cap limits the recommendation; it is not a guarantee
 *   about future leftovers, which also depend on demand and execution.
 *
 * CO2e values are WARM v16 source-reduction scenario estimates, not
 * measured reductions. Suggested prep reduction is not a measured saving.
 * The meat factor is an EPA meat-only weighted proxy.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.WasteLens = api;
})(typeof self !== "undefined" ? self : this, function () {
  const SAFETY_BUFFER = 1.05;
  const SERVICE_LEVELS = ["conservative", "balanced", "tight"];

  // EPA WARM v16 source-reduction scenario factors, converted from
  // MTCO2e per short ton to kg CO2e per kg.
  // The meat factor is an EPA meat-only weighted proxy.
  const WARM_FACTORS = {
    "non-meat": (0.76 * 1000) / 907.18474,
    "meat": (15.10 * 1000) / 907.18474,
  };

  function round1(n) {
    return Math.round(n * 10) / 10;
  }
  function round2(n) {
    return Math.round(n * 100) / 100;
  }
  const WEEKDAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
  function isValidIsoDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const d = new Date(value + "T00:00:00Z");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  }
  function addDaysIso(value, days) {
    const d = new Date(value + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function weekdayOfIso(value) {
    return WEEKDAYS[new Date(value + "T00:00:00Z").getUTCDay()];
  }

  function normalizeCategory(value) {
    if (value == null) return null;
    const s = String(value).trim().toLowerCase();
    if (!s) return null;
    if (s === "meat") return "meat";
    if (s === "non-meat" || s === "nonmeat" || s === "non_meat") return "non-meat";
    return "invalid";
  }

  function getServiceLevel(options) {
    const raw = options && options.serviceLevel;
    const s = typeof raw === "string" ? raw.trim().toLowerCase() : "balanced";
    return SERVICE_LEVELS.indexOf(s) >= 0 ? s : "balanced";
  }

  function adjustBuffer(baseBuffer, serviceLevel) {
    if (serviceLevel === "conservative") return Math.min(0.22, baseBuffer + 0.07);
    if (serviceLevel === "tight") return Math.max(0.01, baseBuffer - 0.04);
    return baseBuffer;
  }

  function baseBufferFromServed(servedVals) {
    if (!servedVals.length) return 0.03;
    const mean = servedVals.reduce((a, b) => a + b, 0) / servedVals.length;
    const sd = Math.sqrt(servedVals.reduce((a, b) => a + (b - mean) ** 2, 0) / servedVals.length);
    const cv = mean > 0 ? sd / mean : 0;
    return Math.min(0.15, Math.max(0.03, cv * 0.5));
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
          category: header.indexOf("category"),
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
      if (date && !isValidIsoDate(date)) {
        errors.push("Line " + lineNo + " (" + dish + "): date must be a real YYYY-MM-DD date, row skipped.");
        continue;
      }

      if (!dish) { errors.push("Line " + lineNo + ": dish name is missing, row skipped."); continue; }

      let category = null;
      if (idx.category >= 0) {
        const rawCategory = (cells[idx.category] || "").trim();
        if (rawCategory) {
          const normalizedCategory = normalizeCategory(rawCategory);
          if (normalizedCategory === "invalid") {
            errors.push("Line " + lineNo + " (" + dish + "): category must be meat or non-meat, row skipped.");
            continue;
          }
          category = normalizedCategory;
        }
      }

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
      rows.push({ dish, prepared, served, leftover, date, lineNo, category });
    }

    if (!header) errors.push("No header row found. Expected: dish,prepared_kg,served_kg");
    else if (rows.length === 0 && errors.length === 0) errors.push("No data rows found under the header.");
    return { rows, errors };
  }


  /*
   * Collapse split batches for the same dish on the same date into one
   * dish-day before any averaging, weekday forecast, variability buffer
   * or backtest. Without this, recording one day as two batches changes
   * the recommendation even though the day's totals are identical.
   * Undated rows cannot be matched to a day, so each stays its own entry.
   */
  function aggregateDishDays(rows) {
    const byKey = new Map();
    const out = [];
    (rows || []).forEach((r, i) => {
      const dated = isValidIsoDate(r.date);
      const key = dated ? r.dish + "\u0000" + r.date : "\u0000row" + i;
      let agg = byKey.get(key);
      if (!agg) {
        agg = {
          dish: r.dish,
          date: dated ? r.date : "",
          prepared: 0,
          served: 0,
          leftover: 0,
          lineNo: Number.isFinite(r.lineNo) ? r.lineNo : null,
          lineNos: [],
          categories: [],
        };
        byKey.set(key, agg);
        out.push(agg);
      }
      agg.prepared += r.prepared;
      agg.served += r.served;
      agg.leftover += r.leftover;
      if (Number.isFinite(r.lineNo)) agg.lineNos.push(r.lineNo);
      if (r.category != null && String(r.category).trim() !== "") agg.categories.push(r.category);
    });
    return out;
  }

  /*
   * Aggregate validated rows per dish and compute the plan.
   * Returns { dishes, totals } with dishes ranked by leftover rate,
   * worst first. Ties break on leftover kg, then name.
   */
  function analyse(rows, options) {
    rows = rows || [];
    options = options || {};
    const sourceLabel = options.sourceLabel || "User-provided records";
    const serviceLevel = getServiceLevel(options);
    const validDates = [...new Set(rows.map((r) => r.date).filter(isValidIsoDate))].sort();
    const latestRecordDate = validDates.length ? validDates[validDates.length - 1] : null;
    const targetDate = latestRecordDate ? addDaysIso(latestRecordDate, 1) : null;
    const forecastDay = targetDate ? weekdayOfIso(targetDate) : null;
    const byDish = new Map();
    for (const r of aggregateDishDays(rows)) {
      if (!byDish.has(r.dish)) {
        byDish.set(r.dish, {
          dish: r.dish,
          prepared: 0,
          served: 0,
          leftover: 0,
          dates: new Set(),
          entries: 0,
          series: [],
          categories: new Set(),
          hasUnknownCategoryValue: false,
          lines: [],
        });
      }
      const d = byDish.get(r.dish);
      d.prepared += r.prepared;
      d.served += r.served;
      d.leftover += r.leftover;
      d.entries += 1;
      if (r.date) d.dates.add(r.date);
      d.series.push(r);
      for (const lineNo of r.lineNos || []) d.lines.push(lineNo);
      for (const rawCategory of r.categories || []) {
        const c = normalizeCategory(rawCategory);
        if (c === "meat" || c === "non-meat") d.categories.add(c);
        else d.hasUnknownCategoryValue = true;
      }
    }

    const dishes = [...byDish.values()].map((d) => {
      // Serving days: distinct dates when given, otherwise row count.
      const days = d.dates.size > 0 ? d.dates.size : d.entries;
      const avgPrepared = d.prepared / days;
      const avgServed = d.served / days;
      const avgLeftover = d.leftover / days;
      const leftoverRate = d.prepared > 0 ? d.leftover / d.prepared : 0;

      let category = null;
      let categoryConflict = false;
      if (d.categories.size > 1) {
        category = "unknown";
        categoryConflict = true;
      } else if (d.hasUnknownCategoryValue) {
        category = "unknown";
      } else if (d.categories.size === 1) {
        category = [...d.categories][0];
      }
      const categoryIsUnknown = category == null || category === "unknown";

      // Weekday-aware demand forecast: served on the same weekday as
      // tomorrow (day after the latest record) vs overall average,
      // shrunk toward 1 when evidence is thin. Adaptive buffer grows
      // with demand variability (coefficient of variation), capped.
      const dated = d.series.filter((r) => isValidIsoDate(r.date));
      let weekdayFactor = 1;
      let forecastFallback = false;
      let forecastNote = "";
      if (!targetDate) {
        forecastFallback = true;
        forecastNote = "No valid dates in the table, so the plan uses the overall average instead of a weekday forecast.";
      } else {
        const same = dated.filter((r) => weekdayOfIso(r.date) === forecastDay);
        if (dated.length < 3 || same.length === 0 || avgServed <= 0) {
          forecastFallback = true;
          forecastNote = "Not enough same-weekday history for " + forecastDay +
            ", so this dish falls back to its overall average.";
        } else {
          const sameAvg = same.reduce((a, r) => a + r.served, 0) / same.length;
          const raw = sameAvg / avgServed;
          const weight = same.length / (same.length + 2); // shrink thin evidence
          weekdayFactor = Math.min(1.3, Math.max(0.7, 1 + (raw - 1) * weight));
        }
      }

      const baseBuffer = baseBufferFromServed(d.series.map((r) => r.served));
      const adjustedBuffer = adjustBuffer(baseBuffer, serviceLevel);
      const buffer = 1 + adjustedBuffer;
      const forecastServed = avgServed * weekdayFactor;
      const tomorrowPrep = round1(Math.min(forecastServed * buffer, avgPrepared));
      const suggestedPrepReductionPerDay = round1(Math.max(0, avgPrepared - tomorrowPrep));

      const reviewReasons = [];
      if (d.served === 0) reviewReasons.push("zero served - review before cooking none");
      if (leftoverRate === 0 && d.served > 0) reviewReasons.push("sold out - demand may be understated");
      if (days < 3) reviewReasons.push("low sample (" + days + (days === 1 ? " day" : " days") + ")");
      if (forecastFallback) reviewReasons.push("weekday forecast fallback");
      if (categoryConflict) reviewReasons.push("conflicting categories for this dish");
      if (categoryIsUnknown) reviewReasons.push("category unknown - CO2e scenario excluded");

      const manualCheckReasons = [];
      if (tomorrowPrep === 0) manualCheckReasons.push("tomorrow's prep is 0 kg");
      if (d.served === 0) manualCheckReasons.push("zero served");
      if (forecastFallback) manualCheckReasons.push("weekday forecast fallback");
      if (days < 3) manualCheckReasons.push("fewer than 3 serving days");
      if (categoryIsUnknown) manualCheckReasons.push("category unknown - CO2e scenario excluded");
      const manualCheck = manualCheckReasons.length > 0;

      const warmFactorKgPerKg = categoryIsUnknown ? null : WARM_FACTORS[category];
      const warmScenarioKgPerDay = categoryIsUnknown
        ? null
        : round1(suggestedPrepReductionPerDay * warmFactorKgPerKg);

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
        suggestedPrepReductionPerDay,
        cutPerDay: suggestedPrepReductionPerDay, // legacy alias
        soldOut: leftoverRate === 0,
        weekdayFactor: Math.round(weekdayFactor * 100) / 100,
        bufferPct: Math.round(adjustedBuffer * 1000) / 10,
        forecastDay,
        targetDate,
        forecastFallback,
        forecastNote,
        needsReview: reviewReasons.length > 0,
        reviewReasons,
        category,
        warmFactorKgPerKg,
        warmScenarioKgPerDay,
        // Legacy field now points at the WARM scenario estimate.
        co2eIllustrativePerDay: warmScenarioKgPerDay,
        manualCheck,
        manualCheckReasons,
        evidenceLines: d.lines.slice().sort((a, b) => a - b),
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
    const suggestedPrepReductionPerDay = dishes.reduce((s, d) => s + d.suggestedPrepReductionPerDay, 0);
    const preparedPerDay = dishes.reduce((s, d) => s + d.avgPrepared, 0);
    const warmScenarioKgPerDay = round1(
      dishes.reduce((s, d) => s + (d.warmScenarioKgPerDay == null ? 0 : d.warmScenarioKgPerDay), 0)
    );

    const result = {
      dishes,
      totals: {
        dishCount: dishes.length,
        totalPrepared: round1(totalPrepared),
        totalLeftover: round1(totalLeftover),
        leftoverRate: totalPrepared > 0 ? totalLeftover / totalPrepared : 0,
        leftoverPerDay: round1(leftoverPerDay),
        preparedPerDay: round1(preparedPerDay),
        suggestedPrepReductionPerDay: round1(suggestedPrepReductionPerDay),
        cutPerDay: round1(suggestedPrepReductionPerDay), // legacy alias
        // Share of today's daily prep the plan would not cook.
        suggestedPrepReductionShare: preparedPerDay > 0 ? suggestedPrepReductionPerDay / preparedPerDay : 0,
        cutShare: preparedPerDay > 0 ? suggestedPrepReductionPerDay / preparedPerDay : 0, // legacy alias
        worstDish: dishes.length ? dishes[0].dish : null,
        warmScenarioKgPerDay,
        // Legacy field now points at the WARM scenario estimate.
        co2eIllustrativePerDay: warmScenarioKgPerDay,
        warmUnknownDishCount: dishes.filter((d) => d.warmFactorKgPerKg == null).length,
        manualCheckCount: dishes.filter((d) => d.manualCheck).length,
        serviceLevel,
        forecastDay,
        targetDate,
        latestRecordDate,
        sourceLabel,
        forecastFallbackDishCount: dishes.filter((d) => d.forecastFallback).length,
        reviewDishCount: dishes.filter((d) => d.needsReview).length,
      },
    };
    result.backtest = backtest(rows, options);
    return result;
  }

  /*
   * Prior-only backtest. Each dish is sorted by date then line number.
   * A record is evaluated only when its dish has at least 3 prior records
   * and at least 1 prior record on the same weekday. No later data is used.
   */
  function backtest(rows, options) {
    rows = rows || [];
    options = options || {};
    const serviceLevel = getServiceLevel(options);
    const dated = aggregateDishDays(rows).filter((r) => isValidIsoDate(r.date));
    const groups = new Map();
    for (const r of dated) {
      if (!groups.has(r.dish)) groups.set(r.dish, []);
      groups.get(r.dish).push(r);
    }

    const dishSummaries = [];
    let totalEvaluatedDays = 0;
    let totalNaiveAbs = 0;
    let totalRuleAbs = 0;
    let totalNaiveLeftover = 0;
    let totalRuleLeftover = 0;
    let totalNaiveShortageDays = 0;
    let totalRuleShortageDays = 0;
    const dailyMap = new Map();

    for (const [dishName, records] of groups) {
      records.sort((a, b) =>
        a.date.localeCompare(b.date) ||
        ((Number.isFinite(a.lineNo) ? a.lineNo : 0) - (Number.isFinite(b.lineNo) ? b.lineNo : 0))
      );

      let evaluatedDays = 0;
      let naiveAbsSum = 0;
      let ruleAbsSum = 0;
      let naiveLeftoverSum = 0;
      let ruleLeftoverSum = 0;
      let naiveShortageDays = 0;
      let ruleShortageDays = 0;

      for (let i = 0; i < records.length; i++) {
        const prior = records.slice(0, i);
        if (prior.length < 3) continue;

        const record = records[i];
        const recordWeekday = weekdayOfIso(record.date);
        const sameWeekday = prior.filter((r) => weekdayOfIso(r.date) === recordWeekday);
        if (sameWeekday.length === 0) continue;

        const priorMeanPrepared = prior.reduce((s, r) => s + r.prepared, 0) / prior.length;
        const priorAvgServed = prior.reduce((s, r) => s + r.served, 0) / prior.length;

        let weekdayFactor = 1;
        if (priorAvgServed > 0) {
          const sameAvgServed = sameWeekday.reduce((s, r) => s + r.served, 0) / sameWeekday.length;
          const raw = sameAvgServed / priorAvgServed;
          const weight = sameWeekday.length / (sameWeekday.length + 2);
          weekdayFactor = Math.min(1.3, Math.max(0.7, 1 + (raw - 1) * weight));
        }

        const baseBuffer = baseBufferFromServed(prior.map((r) => r.served));
        const adjustedBuffer = adjustBuffer(baseBuffer, serviceLevel);
        const forecastServed = priorAvgServed * weekdayFactor;
        const naivePrep = priorMeanPrepared;
        const rulePrep = Math.min(forecastServed * (1 + adjustedBuffer), priorMeanPrepared);

        const actualServed = record.served;
        const actualLeftover = Math.max(record.prepared - actualServed, 0);
        const naiveLeftover = Math.max(naivePrep - actualServed, 0);
        const ruleLeftover = Math.max(rulePrep - actualServed, 0);
        const naiveAbsError = Math.abs(naivePrep - actualServed);
        const ruleAbsError = Math.abs(rulePrep - actualServed);
        const naiveShortage = naivePrep < actualServed;
        const ruleShortage = rulePrep < actualServed;

        evaluatedDays += 1;
        naiveAbsSum += naiveAbsError;
        ruleAbsSum += ruleAbsError;
        naiveLeftoverSum += naiveLeftover;
        ruleLeftoverSum += ruleLeftover;
        if (naiveShortage) naiveShortageDays += 1;
        if (ruleShortage) ruleShortageDays += 1;

        if (!dailyMap.has(record.date)) {
          dailyMap.set(record.date, {
            date: record.date,
            actualLeftover: 0,
            naiveLeftover: 0,
            ruleLeftover: 0,
          });
        }
        const day = dailyMap.get(record.date);
        day.actualLeftover += actualLeftover;
        day.naiveLeftover += naiveLeftover;
        day.ruleLeftover += ruleLeftover;
      }

      if (evaluatedDays > 0) {
        dishSummaries.push({
          dish: dishName,
          evaluatedDays,
          naiveMae: round2(naiveAbsSum / evaluatedDays),
          ruleMae: round2(ruleAbsSum / evaluatedDays),
          naiveLeftoverPerDay: round1(naiveLeftoverSum / evaluatedDays),
          ruleLeftoverPerDay: round1(ruleLeftoverSum / evaluatedDays),
          naiveShortageDays,
          ruleShortageDays,
        });
        totalEvaluatedDays += evaluatedDays;
        totalNaiveAbs += naiveAbsSum;
        totalRuleAbs += ruleAbsSum;
        totalNaiveLeftover += naiveLeftoverSum;
        totalRuleLeftover += ruleLeftoverSum;
        totalNaiveShortageDays += naiveShortageDays;
        totalRuleShortageDays += ruleShortageDays;
      }
    }

    if (totalEvaluatedDays === 0) {
      return {
        evaluatedDays: 0,
        naiveMae: 0,
        ruleMae: 0,
        naiveLeftoverPerDay: 0,
        ruleLeftoverPerDay: 0,
        naiveShortageDays: 0,
        ruleShortageDays: 0,
        daily: [],
        dishes: [],
        byDish: [],
      };
    }

    const daily = [...dailyMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        date: d.date,
        actualLeftover: round1(d.actualLeftover),
        naiveLeftover: round1(d.naiveLeftover),
        ruleLeftover: round1(d.ruleLeftover),
      }));

    return {
      evaluatedDays: totalEvaluatedDays,
      naiveMae: round2(totalNaiveAbs / totalEvaluatedDays),
      ruleMae: round2(totalRuleAbs / totalEvaluatedDays),
      naiveLeftoverPerDay: round1(totalNaiveLeftover / totalEvaluatedDays),
      ruleLeftoverPerDay: round1(totalRuleLeftover / totalEvaluatedDays),
      naiveShortageDays: totalNaiveShortageDays,
      ruleShortageDays: totalRuleShortageDays,
      daily,
      dishes: dishSummaries,
      byDish: dishSummaries,
    };
  }

  function resultsCsv(result) {
    const t = result.totals;
    const head = "plan_target_date,plan_weekday,data_source,dish,days,avg_prepared_kg,avg_served_kg,avg_leftover_kg,leftover_rate_pct,suggested_prep_kg,suggested_prep_reduction_kg_per_day,review_flag,category,warm_scenario_kg_co2e_per_day,manual_check,evidence_lines";
    const q = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
    const lines = result.dishes.map((d) => [
      t.targetDate || "not dated (average fallback)",
      t.forecastDay || "",
      q(t.sourceLabel),
      q(d.dish),
      d.days,
      d.avgPrepared.toFixed(1),
      d.avgServed.toFixed(1),
      d.avgLeftover.toFixed(1),
      (d.leftoverRate * 100).toFixed(1),
      d.tomorrowPrep.toFixed(1),
      d.suggestedPrepReductionPerDay.toFixed(1),
      q(d.needsReview ? "Review: " + d.reviewReasons.join("; ") : ""),
      q(d.category == null ? "" : d.category),
      d.warmScenarioKgPerDay == null ? "" : d.warmScenarioKgPerDay.toFixed(1),
      q(d.manualCheck ? "Manual check: " + d.manualCheckReasons.join("; ") : ""),
      q((d.evidenceLines || []).join(";")),
    ].join(","));
    return [head, ...lines].join("\n") + "\n";
  }

  /*
   * Single entry point for the page state. Any invalid row invalidates
   * the whole input: result is null and download is not allowed, so a
   * previous plan can never linger behind new, bad data.
   */
  function evaluateInput(text, sourceLabel, options) {
    const parsed = parseCsv(text);
    if (parsed.errors.length || !parsed.rows.length) {
      return { ok: false, errors: parsed.errors, rows: [], result: null, canDownload: false };
    }
    const opts = Object.assign({}, options || {});
    if (sourceLabel) opts.sourceLabel = sourceLabel;
    else if (!opts.sourceLabel) opts.sourceLabel = "User-provided records";
    const result = analyse(parsed.rows, opts);
    return { ok: true, errors: [], rows: parsed.rows, result, canDownload: true };
  }

  return {
    parseCsv,
    analyse,
    backtest,
    resultsCsv,
    evaluateInput,
    aggregateDishDays,
    SAFETY_BUFFER,
    WARM_FACTORS,
  };
});
