// Fills the missing days of a daily chart series with zero, so every UTC calendar day from
// `from` to `to` (inclusive) has one point. Points that fall on the same day are added together.
// The series is returned unchanged when it is empty (so the chart still shows its empty message)
// or when its keys are not days ("2026-12-08", or a midnight-UTC timestamp), e.g. hourly data.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 3700; // about 10 years: stops a bad key from producing a huge series
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MIDNIGHT_UTC = /^\d{4}-\d{2}-\d{2}T00:00(:00(\.0+)?)?Z$/;

function toDayKey(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value !== "string" || !(DAY_KEY.test(value) || MIDNIGHT_UTC.test(value))) return null;
  const day = value.slice(0, 10);
  const time = Date.parse(`${day}T00:00:00Z`);
  // Rejects impossible dates such as 2026-02-30
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(day) ? day : null;
}

const dayStart = (dayKey) => Date.parse(`${dayKey}T00:00:00Z`);

export function fillDailyGaps(series, { from, to = new Date() } = {}) {
  if (!Array.isArray(series) || series.length === 0) return series;

  const totals = new Map();
  for (const point of series) {
    const day = toDayKey(point?.key);
    if (!day) return series;
    totals.set(day, (totals.get(day) || 0) + (Number(point?.value) || 0));
  }

  const days = [...totals.keys()].sort();
  const fromDay = toDayKey(from);
  const toDay = toDayKey(to);
  const start = Math.min(dayStart(days[0]), fromDay ? dayStart(fromDay) : Infinity);
  const end = Math.max(dayStart(days[days.length - 1]), toDay ? dayStart(toDay) : -Infinity);
  if ((end - start) / DAY_MS > MAX_DAYS) return series;

  const filled = [];
  for (let time = start; time <= end; time += DAY_MS) {
    const key = new Date(time).toISOString().slice(0, 10);
    filled.push({ key, value: totals.get(key) || 0 });
  }
  return filled;
}
