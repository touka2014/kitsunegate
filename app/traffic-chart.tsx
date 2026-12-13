import { memo, useMemo, useRef, useState, type PointerEvent } from 'react';

export type WindowRange = { start: number; end: number };
export type Trend = WindowRange & {
  bucketSeconds: number;
  points: {
    createdAt: string;
    bytesInPerSecond: number | null;
    bytesOutPerSecond: number | null;
    activeConnections: number | null;
  }[];
  ports: { groupId: string; bytesIn: number; bytesOut: number }[];
};

export const series = [
  { id: 'down', name: '下行', color: '#2864e8' },
  { id: 'up', name: '上行', color: '#059780' },
] as const;

export function formatSpeed(mbps = 0) {
  if (mbps > 0 && mbps < 0.001) return Math.round(mbps * 1e6) + ' bps';
  return mbps >= 1
    ? mbps.toFixed(2) + ' Mbps'
    : (mbps * 1000).toFixed(0) + ' Kbps';
}

function rate(bytes: number | null) {
  return bytes === null ? null : (bytes * 8) / 1e6;
}

function plotData(trend: Trend) {
  const span = trend.end - trend.start;
  const points = trend.points.map((p) => {
    const time = Date.parse(p.createdAt);
    return {
      time,
      x: ((time - trend.start) / span) * 1000,
      up: rate(p.bytesInPerSecond),
      down: rate(p.bytesOutPerSecond),
      connections: p.activeConnections,
    };
  });
  const peak = Math.max(
    0.001,
    ...points.map((p) => Math.max(p.up ?? 0, p.down ?? 0)),
  );
  const magnitude = 10 ** Math.floor(Math.log10(peak / 4));
  const step = Math.ceil(peak / 4 / magnitude) * magnitude;
  // Separate paths at every missing sample. Keep isolated observations visible.
  const paths = series.map(({ id, color }) => {
    let line = '',
      fill = '';
    const dots = [];
    for (let i = 0; i < points.length; i++) {
      const value = points[i][id];
      if (value === null) continue;
      const x = +points[i].x.toFixed(2);
      const y = +(240 - (value / step) * 60).toFixed(2);
      const first = points[i - 1]?.[id] == null;
      const last = points[i + 1]?.[id] == null;
      if (first && last) dots.push({ x, y });
      line += (first ? 'M' : 'L') + x + ' ' + y;
      fill +=
        (first ? 'M' + x + ' 240' : '') +
        'L' +
        x +
        ' ' +
        y +
        (last ? 'V240Z' : '');
    }
    return { id, color, line, fill, dots };
  });
  return { points, step, paths };
}

type Plot = ReturnType<typeof plotData>;
const Curves = memo(function Curves({ plot }: { plot: Plot }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 1000 240"
      preserveAspectRatio="none"
      className="absolute inset-0 size-full overflow-visible"
    >
      {plot.paths.map(({ id, color, line, fill, dots }) => (
        <g key={id}>
          <linearGradient id={id + 'Fill'} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity=".21" />
            <stop offset="100%" stopColor={color} stopOpacity=".015" />
          </linearGradient>
          <path d={fill} fill={'url(#' + id + 'Fill)'} />
          <path
            d={line}
            fill="none"
            stroke={color}
            strokeWidth="1.8"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          {dots.map(({ x, y }) => (
            <path
              key={x}
              d={`M${x} ${y}h.01`}
              stroke={color}
              strokeWidth="5"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
      ))}
    </svg>
  );
});

function position(e: PointerEvent<HTMLDivElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
}

export const TrafficChart = memo(function TrafficChart({
  trend,
  language,
  onSelect,
  onFreeze,
}: {
  trend: Trend;
  language: string;
  onSelect: (range: WindowRange) => void;
  onFreeze: (trend: Trend | null) => void;
}) {
  const plot = useMemo(() => plotData(trend), [trend]);
  const [cursor, setCursor] = useState<number | null>(null);
  const drag = useRef<{ id: number; from: number } | null>(null);
  const [selection, setSelection] = useState<{
    left: number;
    width: number;
  } | null>(null);
  const long = trend.end - trend.start >= 86400000;
  const tick = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        month: long ? '2-digit' : undefined,
        day: long ? '2-digit' : undefined,
        hour: '2-digit',
        minute: '2-digit',
        second: trend.bucketSeconds < 60 ? '2-digit' : undefined,
        hourCycle: 'h23',
      }),
    [language, long, trend.bucketSeconds],
  );
  const stamp = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }),
    [language],
  );
  function cancel() {
    if (!drag.current) return;
    drag.current = null;
    setSelection(null);
    onFreeze(null);
  }
  function hover(at: number) {
    let nearest = 0;
    for (let i = 1; i < plot.points.length; i++) {
      if (
        Math.abs(plot.points[i].x - at * 1000) <
        Math.abs(plot.points[nearest].x - at * 1000)
      )
        nearest = i;
    }
    setCursor(nearest);
  }
  const point = cursor === null ? undefined : plot.points[cursor];
  const factor = plot.step * 4 < 1 ? 1000 : 1;
  const timeAt = (ratio: number) =>
    trend.start + Math.round((trend.end - trend.start) * ratio);

  return (
    <div className="mt-5 mr-1 mb-7 ml-12 h-40 min-[370px]:h-44 sm:mt-6 sm:mr-3 sm:ml-16 sm:h-[clamp(200px,27vh,320px)]">
      <div
        data-traffic-selection=""
        // A native range input captures one value, this surface also selects a time interval.
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
        role="slider"
        aria-label="流量趋势"
        aria-valuemin={0}
        aria-valuemax={plot.points.length - 1}
        aria-valuenow={cursor ?? 0}
        aria-valuetext={
          point &&
          stamp.format(point.time) +
            ' ↓ ' +
            (point.down === null ? '—' : formatSpeed(point.down)) +
            ' ↑ ' +
            (point.up === null ? '—' : formatSpeed(point.up))
        }
        tabIndex={0}
        className="relative size-full cursor-crosshair touch-pan-y select-none focus-visible:outline-2 focus-visible:outline-blue-500"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            cancel();
            setCursor(null);
          }
          if (
            ![
              'ArrowLeft',
              'ArrowRight',
              'ArrowUp',
              'ArrowDown',
              'Home',
              'End',
            ].includes(e.key)
          )
            return;
          e.preventDefault();
          const last = plot.points.length - 1;
          const delta = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 1;
          setCursor(
            e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? last
                : Math.max(0, Math.min(last, (cursor ?? 0) + delta)),
          );
        }}
        onBlur={() => setCursor(null)}
        onPointerLeave={() => setCursor(null)}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, from: position(e) };
          setCursor(null);
          onFreeze(trend);
        }}
        onPointerMove={(e) => {
          if (!e.isPrimary) return;
          const to = position(e);
          if (!drag.current) return hover(to);
          if (drag.current.id !== e.pointerId) return;
          const { from } = drag.current;
          setSelection({
            left: Math.min(from, to) * 100,
            width: Math.abs(to - from) * 100,
          });
        }}
        onPointerUp={(e) => {
          if (drag.current?.id !== e.pointerId) return;
          const { from } = drag.current,
            to = position(e);
          cancel();
          if (Math.abs(to - from) * e.currentTarget.clientWidth < 6)
            return hover(to);
          const start = timeAt(Math.min(from, to)),
            end = timeAt(Math.max(from, to));
          if (end - start >= 1000) onSelect({ start, end });
        }}
      >
        {[0, 1, 2, 3, 4].map((i) => (
          <div
            key={i}
            style={{ bottom: i * 25 + '%' }}
            className="absolute w-full border-b border-dashed border-slate-200 text-[11px] tabular-nums text-slate-500"
          >
            <span className="absolute right-full -translate-y-1/2 pr-2 whitespace-nowrap">
              {Number((plot.step * factor * i).toPrecision(3))}
              {i === 4 && (factor === 1 ? ' Mbps' : ' Kbps')}
            </span>
          </div>
        ))}
        <Curves plot={plot} />
        {[0, 1, 2, 3, 4].map((i) => (
          <span
            key={i}
            style={{
              left: i * 25 + '%',
              transform: 'translateX(-' + i * 25 + '%)',
            }}
            className={
              'absolute top-full mt-2 whitespace-nowrap text-[11px] tabular-nums text-slate-500 ' +
              (i % 2
                ? 'hidden md:block'
                : long && i === 2
                  ? 'hidden sm:block'
                  : '')
            }
          >
            {tick.format(timeAt(i / 4))}
          </span>
        ))}
        {selection && (
          <div
            className="pointer-events-none absolute inset-y-0 border-x border-blue-500 bg-blue-500/15"
            style={{ left: selection.left + '%', width: selection.width + '%' }}
          />
        )}
        {point && (
          <>
            <div
              className="pointer-events-none absolute inset-y-0 border-l border-slate-500"
              style={{ left: point.x / 10 + '%' }}
            />
            <div
              className="pointer-events-none absolute top-1 w-max max-w-full rounded-lg border bg-white/95 p-3 text-xs leading-5 tabular-nums shadow-lg"
              style={point.x > 500 ? { left: 0 } : { right: 0 }}
            >
              <strong>{stamp.format(point.time)}</strong>
              {series.map(({ id, name, color }) => (
                <div
                  key={id}
                  style={{ color }}
                  className="flex justify-between gap-4"
                >
                  <span>{name}</span>
                  <strong>
                    {point[id] === null ? '—' : formatSpeed(point[id])}
                  </strong>
                </div>
              ))}
              <div className="flex justify-between gap-3 text-slate-600">
                <span>平均活动连接</span>
                {point.connections?.toFixed(1) ?? '—'}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
});
