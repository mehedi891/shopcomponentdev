// Label formatters for SvgChart.

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MIDNIGHT_UTC = /^\d{4}-\d{2}-\d{2}T00:00(:00(\.0+)?)?Z$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

// Formats a chart key. Day keys ("2026-12-08", or midnight UTC) are UTC calendar days, so they
// are shown in UTC: the same day everywhere. Other date-times use the viewer's time zone.
// Anything that isn't a date is returned unchanged.
export function formatDateKey(key, { long = false } = {}) {
  if (typeof key !== "string") return String(key ?? "");

  if (DAY_KEY.test(key) || MIDNIGHT_UTC.test(key)) {
    const date = new Date(`${key.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return key;
    return date.toLocaleDateString(
      undefined,
      long
        ? { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }
        : { month: "short", day: "numeric", timeZone: "UTC" },
    );
  }

  if (ISO_DATETIME.test(key)) {
    const date = new Date(key);
    if (Number.isNaN(date.getTime())) return key;
    return date.toLocaleString(
      undefined,
      long
        ? { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }
        : { month: "short", day: "numeric", hour: "numeric" },
    );
  }

  return key;
}

// Axis numbers: 1,250 / 12.5K / 0.5
export function formatCompactNumber(value) {
  const n = Number(value) || 0;
  return n.toLocaleString(
    undefined,
    Math.abs(n) >= 10000 ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: 2 },
  );
}
