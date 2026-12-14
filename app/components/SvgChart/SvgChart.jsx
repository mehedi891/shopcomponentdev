import { useEffect, useId, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";

// Lightweight SVG charts (line, bar, area) for one data series of { key, value } points.
// Replaces @shopify/polaris-viz. The chart draws only after it has measured its width in the
// browser, so the server renders an empty box of the same height (no hydration mismatch).

const DEFAULT_HEIGHT = 200;
const MARGIN = { top: 10, right: 12, bottom: 26 };
const FONT_SIZE = 11;
const CHAR_WIDTH = 6.4; // rough width of an 11px character, used to size axis labels
const MAX_Y_TICKS = 5;
const COLORS = {
  grid: "#e3e3e3",
  baseline: "#c9c9c9",
  text: "#616161",
  hoverBand: "rgba(0, 0, 0, 0.05)",
};

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const textWidth = (s) => String(s).length * CHAR_WIDTH;

function nextNiceStep(step) {
  const pow = 10 ** Math.floor(Math.log10(step));
  const m = Math.round(step / pow);
  return (m < 2 ? 2 : m < 5 ? 5 : 10) * pow;
}

// Y axis from zero (or the lowest negative value) to a round number above the highest value,
// with at most MAX_Y_TICKS ticks. Counts get whole-number ticks only.
function buildYScale(values, integerOnly) {
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  if (max === min) return { lo: 0, hi: 1, ticks: [0, 1] };

  let step = 10 ** Math.floor(Math.log10((max - min) / MAX_Y_TICKS));
  if (integerOnly) step = Math.max(1, step);
  while (Math.ceil(max / step) - Math.floor(min / step) > MAX_Y_TICKS - 1) {
    step = nextNiceStep(step);
  }

  const ticks = [];
  for (let i = Math.floor(min / step); i <= Math.ceil(max / step); i++) {
    ticks.push(Number((i * step).toPrecision(12)));
  }
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks };
}

// A bar from the baseline (yBase) to the value (yValue), rounded on the value end.
function barPath(cx, w, yValue, yBase, radius) {
  const h = Math.abs(yBase - yValue);
  if (h < 0.5) return "";
  const x0 = cx - w / 2;
  const x1 = cx + w / 2;
  const r = Math.min(radius, w / 2, h);
  const dir = yValue < yBase ? 1 : -1; // 1: bar grows up, -1: grows down (negative value)
  return (
    `M${x0},${yBase}V${yValue + dir * r}` +
    `Q${x0},${yValue} ${x0 + r},${yValue}H${x1 - r}` +
    `Q${x1},${yValue} ${x1},${yValue + dir * r}V${yBase}Z`
  );
}

const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
};

const SvgChart = ({
  type = "line",
  data,
  color = "#000",
  seriesName = "",
  formatX = String,
  formatTooltipX,
  formatY = String,
  formatValue,
  emptyText = "No data found",
  ariaLabel = "Chart",
  height = DEFAULT_HEIGHT,
}) => {
  const wrapRef = useRef(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState(null);
  const gradientId = `svgchart-${useId().replace(/:/g, "")}`;

  const points = useMemo(
    () =>
      (Array.isArray(data) ? data : []).map((d) => ({
        key: d?.key,
        value: Number(d?.value) || 0,
      })),
    [data],
  );
  const n = points.length;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return undefined;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // New data (another date range or component): drop the hovered point.
  useEffect(() => setActive(null), [points]);

  const tooltipX = formatTooltipX || formatX;
  const valueText = formatValue || formatY;

  // Geometry
  const { lo, hi, ticks } = buildYScale(
    points.map((p) => p.value),
    points.every((p) => Number.isInteger(p.value)),
  );
  const yLabels = ticks.map((t) => formatY(t));
  const left = Math.max(28, Math.ceil(Math.max(...yLabels.map(textWidth))) + 10);
  const plotW = Math.max(0, width - left - MARGIN.right);
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const band = n ? plotW / n : 0;
  const y = (v) => MARGIN.top + plotH * (1 - (v - lo) / (hi - lo));
  const x = (i) => {
    if (type === "bar") return left + band * (i + 0.5);
    if (n === 1) return left + plotW / 2;
    return left + (plotW * i) / (n - 1);
  };
  const baseY = y(clamp(0, lo, hi));

  // Show as many x labels as fit without overlapping.
  const xLabels = points.map((p) => formatX(p.key));
  const slot = Math.max(0, ...xLabels.map(textWidth)) + 16;
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / slot))));
  const xAnchor = (i) => {
    if (type === "bar" || n === 1) return "middle";
    if (i === 0) return "start";
    if (i === n - 1) return "end";
    return "middle";
  };

  const linePath = points.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join("");
  const areaPath = n > 1 ? `${linePath}L${x(n - 1)},${baseY}L${x(0)},${baseY}Z` : "";
  const barWidth = clamp(band * 0.6, 1, 40);

  const indexAt = (clientX) => {
    const px = clientX - wrapRef.current.getBoundingClientRect().left;
    if (type === "bar") return clamp(Math.floor((px - left) / band), 0, n - 1);
    if (n === 1) return 0;
    return clamp(Math.round(((px - left) / plotW) * (n - 1)), 0, n - 1);
  };

  const onPointer = (e) => {
    if (n && width) setActive(indexAt(e.clientX));
  };

  const onKeyDown = (e) => {
    if (!n) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      setActive((a) => clamp((a ?? (delta > 0 ? -1 : n)) + delta, 0, n - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(n - 1);
    } else if (e.key === "Escape") {
      setActive(null);
    }
  };

  const activePoint = active != null && active < n ? points[active] : null;
  const ready = n > 0 && width > 0;

  let tooltip = null;
  if (ready && activePoint) {
    // Beside the hovered point or bar (never on top of it), on the side with more room.
    const px = x(active);
    const onRight = px < left + plotW / 2;
    const gap = type === "bar" ? barWidth / 2 + 8 : 12;
    const pointY = type === "bar" ? Math.min(y(activePoint.value), baseY) : y(activePoint.value);
    tooltip = (
      <div
        aria-hidden="true"
        style={{
          position: "absolute",
          left: onRight ? px + gap : px - gap,
          top: clamp(pointY, 22, height - 22),
          transform: `translate(${onRight ? "0" : "-100%"}, -50%)`,
          background: "#fff",
          border: `1px solid ${COLORS.grid}`,
          borderRadius: 8,
          boxShadow: "0 4px 12px rgba(0, 0, 0, 0.12)",
          padding: "6px 10px",
          fontSize: 12,
          lineHeight: "16px",
          whiteSpace: "nowrap",
          pointerEvents: "none",
          zIndex: 1,
        }}
      >
        <div style={{ color: COLORS.text }}>{tooltipX(activePoint.key)}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: color, flex: "none" }} />
          {seriesName && <span>{seriesName}</span>}
          <strong>{valueText(activePoint.value)}</strong>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      style={{ position: "relative", width: "100%", height, touchAction: "pan-y" }}
      role={n ? "group" : undefined}
      tabIndex={n ? 0 : undefined}
      aria-label={n ? `${ariaLabel}. ${n} data points. Use the arrow keys to read each value.` : undefined}
      onKeyDown={onKeyDown}
      onBlur={() => setActive(null)}
      onPointerMove={onPointer}
      onPointerDown={onPointer}
      onPointerLeave={() => setActive(null)}
    >
      {n === 0 && (
        <div
          style={{
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: COLORS.text,
            fontSize: 13,
          }}
        >
          {emptyText}
        </div>
      )}

      {ready && (
        <svg width={width} height={height} aria-hidden="true" style={{ display: "block", fontFamily: "inherit" }}>
          {type === "area" && (
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.28} />
                <stop offset="100%" stopColor={color} stopOpacity={0.02} />
              </linearGradient>
            </defs>
          )}

          {ticks.map((t, i) => (
            <g key={t}>
              <line
                x1={left}
                x2={width - MARGIN.right}
                y1={y(t)}
                y2={y(t)}
                stroke={t === 0 ? COLORS.baseline : COLORS.grid}
                strokeDasharray={t === 0 ? undefined : "3 3"}
              />
              <text x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={FONT_SIZE} fill={COLORS.text}>
                {yLabels[i]}
              </text>
            </g>
          ))}

          {activePoint && type === "bar" && (
            <rect x={left + band * active} y={MARGIN.top} width={band} height={plotH} fill={COLORS.hoverBand} />
          )}
          {activePoint && type !== "bar" && (
            <line x1={x(active)} x2={x(active)} y1={MARGIN.top} y2={MARGIN.top + plotH} stroke={COLORS.baseline} />
          )}

          {type === "bar" &&
            points.map((p, i) => (
              <path key={i} d={barPath(x(i), barWidth, y(p.value), baseY, 4)} fill={color} />
            ))}

          {type === "area" && areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}

          {type !== "bar" && n > 1 && (
            <path
              d={linePath}
              fill="none"
              stroke={color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {type !== "bar" && (activePoint || n === 1) && (
            <circle
              cx={x(activePoint ? active : 0)}
              cy={y((activePoint || points[0]).value)}
              r={4}
              fill={color}
              stroke="#fff"
              strokeWidth={2}
            />
          )}

          {points.map((p, i) =>
            i % labelEvery === 0 ? (
              <text
                key={i}
                x={x(i)}
                y={MARGIN.top + plotH + 17}
                textAnchor={xAnchor(i)}
                fontSize={FONT_SIZE}
                fill={COLORS.text}
              >
                {xLabels[i]}
              </text>
            ) : null,
          )}
        </svg>
      )}

      {tooltip}

      <span style={visuallyHidden} aria-live="polite">
        {activePoint ? `${tooltipX(activePoint.key)}: ${valueText(activePoint.value)}` : ""}
      </span>
    </div>
  );
};

SvgChart.propTypes = {
  type: PropTypes.oneOf(["line", "bar", "area"]),
  data: PropTypes.arrayOf(
    PropTypes.shape({
      key: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
      value: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
    }),
  ),
  color: PropTypes.string,
  seriesName: PropTypes.string,
  formatX: PropTypes.func,
  formatTooltipX: PropTypes.func,
  formatY: PropTypes.func,
  formatValue: PropTypes.func,
  emptyText: PropTypes.string,
  ariaLabel: PropTypes.string,
  height: PropTypes.number,
};

export default SvgChart;
