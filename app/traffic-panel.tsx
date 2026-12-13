'use client';

import { useCallback, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CalendarRange,
  ChevronLeft,
  Loader2,
  RotateCcw,
  ScanLine,
} from 'lucide-react';
import {
  TrafficChart,
  formatSpeed,
  series,
  type Trend,
  type WindowRange,
} from './traffic-chart';
import { usePolling } from './use-polling';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { api } from './api';
import type { ProxyGroup } from './kitsunegate-dashboard';

function formatBytes(value = 0) {
  value = Math.round(value);
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

export { formatSpeed } from './traffic-chart';

const presets = {
  '30m': '30分钟',
  '1h': '1小时',
  '6h': '6小时',
  '12h': '12小时',
  '24h': '24小时',
  '7d': '7天',
};
type Preset = keyof typeof presets;
const refresh = {
  '30m': 1,
  '1h': 1,
  '6h': 15,
  '12h': 30,
  '24h': 60,
  '7d': 300,
};
function validWindow(start: number, end: number) {
  return (
    Number.isFinite(end - start) &&
    end - start >= 1000 &&
    end - start <= 30 * 86400000
  );
}
function localInput(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19);
}
export function TrafficPanel({
  groups,
  language,
  interval,
  refreshId,
}: {
  refreshId: number;
  groups: ProxyGroup[];
  language: string;
  interval: number;
}) {
  const [preset, setPreset] = useState<Preset>('1h');
  const [windows, setWindows] = useState<WindowRange[]>([]);
  const selected = windows.at(-1);
  const [draft, setDraft] = useState<{ start: string; end: string } | null>(
    null,
  );
  const [response, setResponse] = useState<{
    key: string;
    trend: Trend;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [frozen, setFrozen] = useState<Trend | null>(null);
  const key = selected
    ? 'start=' + selected.start + '&end=' + selected.end
    : 'range=' + preset;
  const failed = failure === key;
  const trend = frozen ?? (response?.key === key ? response.trend : null);
  const fixed = Boolean(selected);
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const trend = await api<Trend>('/metrics/history?' + key, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(65000)]),
        });
        if (!signal.aborted) {
          setResponse({ key, trend });
          setFailure(null);
        }
      } catch {
        if (!signal.aborted) setFailure(key);
      }
    },
    [key],
  );
  const retry = usePolling(
    load,
    fixed ? null : Math.max(interval, refresh[preset]) * 1000,
    refreshId,
  );

  function reset(next: Preset) {
    setFrozen(null);
    setPreset(next);
    setWindows([]);
    setDraft(null);
  }
  const select = useCallback((w: WindowRange) => {
    setFrozen(null);
    setWindows((prev) => [...prev.slice(-19), w]);
    setDraft(null);
  }, []);
  const start = Date.parse(draft?.start ?? ''),
    end = Date.parse(draft?.end ?? '');
  const valid = validWindow(start, end);
  const peaks = useMemo(() => {
    const points = trend?.points ?? [];
    return {
      down:
        (Math.max(0, ...points.map((p) => p.bytesOutPerSecond ?? 0)) * 8) / 1e6,
      up:
        (Math.max(0, ...points.map((p) => p.bytesInPerSecond ?? 0)) * 8) / 1e6,
    };
  }, [trend]);
  const totals = new Map(trend?.ports.map((p) => [p.groupId, p]));
  const rows = groups
    .map((group) => {
      const p = totals.get(group.id);
      return { group, p, bytes: p ? p.bytesIn + p.bytesOut : 0 };
    })
    .sort((a, b) => b.bytes - a.bytes);
  const total = rows.reduce((s, r) => s + r.bytes, 0);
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

  return (
    <>
      <article className="panel min-w-0 px-3 pt-4 pb-3 sm:px-5 sm:pt-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h2 className="font-semibold">流量趋势</h2>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-xs font-medium',
                fixed
                  ? 'bg-blue-50 text-blue-700'
                  : 'bg-emerald-50 text-emerald-700',
              )}
            >
              {fixed ? '已选时段' : '实时'}
            </span>
          </div>
          <div className="flex w-full items-center gap-1.5 sm:w-auto">
            <div className="flex flex-1 justify-between rounded-lg bg-slate-100 p-1">
              {(Object.keys(presets) as Preset[]).map((p) => (
                <button
                  key={p}
                  aria-pressed={!fixed && preset === p}
                  aria-label={presets[p]}
                  title={presets[p]}
                  onClick={() => reset(p)}
                  className={cn(
                    'rounded-md px-1 py-1.5 text-xs sm:px-3',
                    !fixed && preset === p
                      ? 'bg-white font-semibold text-blue-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-950',
                  )}
                >
                  <span className="hidden sm:inline">{presets[p]}</span>
                  <span className="sm:hidden">{p}</span>
                </button>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="max-sm:size-8 max-sm:p-0"
              title="自选时间"
              aria-label="自选时间"
              aria-expanded={!!draft}
              onClick={() =>
                setDraft(
                  draft
                    ? null
                    : {
                        start: localInput(trend?.start ?? Date.now() - 3600000),
                        end: localInput(trend?.end ?? Date.now()),
                      },
                )
              }
            >
              <CalendarRange />
              <span className="hidden sm:inline">自选时间</span>
            </Button>
          </div>
        </div>
        {draft && (
          <form
            className="mt-3 flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              const a = values.get('start'),
                b = values.get('end');
              if (typeof a !== 'string' || typeof b !== 'string') return;
              const from = Date.parse(a),
                to = Date.parse(b);
              if (validWindow(from, to)) select({ start: from, end: to });
            }}
          >
            <label
              htmlFor="traffic-start"
              className="grid min-w-0 max-w-full gap-1"
            >
              开始时间
              <Input
                id="traffic-start"
                type="datetime-local"
                step="1"
                required
                name="start"
                defaultValue={draft.start}
                onInput={(e) =>
                  setDraft({ ...draft, start: e.currentTarget.value })
                }
              />
            </label>
            <label
              htmlFor="traffic-end"
              className="grid min-w-0 max-w-full gap-1"
            >
              结束时间
              <Input
                id="traffic-end"
                type="datetime-local"
                step="1"
                required
                name="end"
                defaultValue={draft.end}
                onInput={(e) =>
                  setDraft({ ...draft, end: e.currentTarget.value })
                }
              />
            </label>
            <Button type="submit" disabled={!valid}>
              查看时段
            </Button>
            <span
              className={cn('pb-2', valid ? 'text-slate-500' : 'text-rose-700')}
            >
              按本地时间选择，跨度为 1 秒至 30 天
            </span>
          </form>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <div className="flex flex-wrap items-center gap-2">
            {trend && (
              <span className="tabular-nums">
                {stamp.format(trend.start)} – {stamp.format(trend.end)}
              </span>
            )}
            {trend && (
              <span className="hidden sm:inline">
                · {`${trend.bucketSeconds}s 聚合粒度`}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="hidden items-center gap-1 md:flex">
              <ScanLine className="size-3.5" />
              悬停查看，横向拖选放大
            </span>
            {fixed && (
              <>
                {windows.length > 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setWindows((w) => w.slice(0, -1));
                      setDraft(null);
                    }}
                  >
                    <ChevronLeft />
                    上一级
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => reset(preset)}
                >
                  <RotateCcw />
                  返回实时
                </Button>
              </>
            )}
          </div>
        </div>
        {failed && (
          <div
            role="alert"
            className="mt-3 flex items-center gap-2 text-sm text-rose-700"
          >
            趋势更新失败
            <Button size="sm" variant="outline" onClick={retry}>
              重试
            </Button>
          </div>
        )}
        {trend && trend.points.length > 0 ? (
          <>
            <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-slate-100 pt-3 sm:flex sm:flex-wrap sm:gap-x-8">
              {series.map(({ id, name, color }) => {
                const Icon = id === 'down' ? ArrowDown : ArrowUp;
                const bytes = rows.reduce(
                  (sum, r) =>
                    sum +
                    (id === 'down'
                      ? (r.p?.bytesOut ?? 0)
                      : (r.p?.bytesIn ?? 0)),
                  0,
                );
                const peak = peaks[id];
                return (
                  <div
                    key={id}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums"
                  >
                    <span
                      className="inline-flex items-center gap-1 font-semibold"
                      style={{ color }}
                    >
                      <Icon className="size-4" />
                      {name}
                    </span>
                    <strong className="text-sm sm:text-base">
                      {formatBytes(bytes)}
                    </strong>
                    <span className="w-full text-slate-500 sm:w-auto">
                      图中峰值{' '}
                      <span className="text-slate-800">
                        {formatSpeed(peak)}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
            <TrafficChart
              key={key}
              trend={trend}
              language={language}
              onSelect={select}
              onFreeze={setFrozen}
            />
          </>
        ) : (
          <div
            className="flex h-36 items-center justify-center gap-2 text-sm text-slate-500"
            aria-live="polite"
          >
            {trend ? (
              '此时段没有流量采样'
            ) : failed ? (
              '—'
            ) : (
              <>
                <Loader2 className="size-4 animate-spin" />
                读取采样数据...
              </>
            )}
          </div>
        )}
      </article>
      <article className="panel min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-3 sm:px-5">
          <h2 className="font-semibold">端口流量排行</h2>
          <span className="text-xs text-slate-500">
            按图中时段的双向流量排序
          </span>
        </div>
        <div className="divide-y border-t md:hidden">
          {rows.map(({ group: g, p, bytes }) => (
            <details
              key={g.id}
              className="group px-4 py-3 text-sm tabular-nums"
            >
              <summary className="flex cursor-pointer list-none items-center gap-2">
                <span className="rounded bg-slate-100 px-1.5 py-1 font-mono text-xs text-slate-600">
                  {g.listenPort}
                </span>
                <span
                  translate="no"
                  className="min-w-0 flex-1 truncate font-medium"
                >
                  {g.name}
                </span>
                <strong>{p ? formatBytes(bytes) : '—'}</strong>
                <ChevronLeft className="size-4 -rotate-90 text-slate-500 group-open:rotate-90" />
              </summary>
              <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-right text-xs [&_dt]:text-left [&_dt]:text-muted-foreground">
                <dt>时段下行</dt>
                <dd className="text-blue-700">
                  {p ? formatBytes(p.bytesOut) : '—'}
                </dd>
                <dt>时段上行</dt>
                <dd className="text-emerald-700">
                  {p ? formatBytes(p.bytesIn) : '—'}
                </dd>
                <dt>实时速率</dt>
                <dd>
                  ↓ {formatSpeed(g.stats.speedOutMbps)} ↑{' '}
                  {formatSpeed(g.stats.speedInMbps)}
                </dd>
                <dt>活动连接</dt>
                <dd>{g.stats.connections}</dd>
                <dt>累计流量</dt>
                <dd>{formatBytes(g.stats.bytesIn + g.stats.bytesOut)}</dd>
              </dl>
            </details>
          ))}
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full whitespace-nowrap text-right text-[13px] tabular-nums">
            <thead className="border-y bg-slate-50 text-xs text-slate-600">
              <tr>
                {[
                  '代理组',
                  '时段流量',
                  '时段下行',
                  '时段上行',
                  '实时速率',
                  '活动连接',
                  '累计流量',
                ].map((label) => (
                  <th
                    key={label}
                    className="px-4 py-2 font-medium first:sticky first:left-0 first:bg-slate-50 first:text-left"
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(({ group: g, p, bytes }) => (
                <tr key={g.id} className="hover:bg-slate-50">
                  <td
                    className="sticky left-0 max-w-36 truncate bg-white px-3 py-3 text-left font-medium sm:max-w-xs sm:px-4"
                    translate="no"
                    title={g.name}
                  >
                    <span className="mr-2 block w-fit min-w-12 sm:inline-block rounded bg-slate-100 px-1.5 py-0.5 text-center font-mono text-slate-600">
                      {g.listenPort}
                    </span>
                    {g.name}
                  </td>
                  <td
                    aria-label={p ? formatBytes(bytes) : '—'}
                    className="px-4 font-semibold"
                  >
                    <div className="flex items-center justify-end gap-3">
                      <span className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-slate-100 lg:block">
                        <i
                          className="block h-full rounded-full bg-blue-500"
                          style={{
                            width: (total ? (bytes / total) * 100 : 0) + '%',
                          }}
                        />
                      </span>
                      <span className="min-w-20">
                        {p ? formatBytes(bytes) : '—'}
                      </span>
                    </div>
                  </td>
                  <td className="px-4 text-blue-700">
                    {p ? formatBytes(p.bytesOut) : '—'}
                  </td>
                  <td className="px-4 text-emerald-700">
                    {p ? formatBytes(p.bytesIn) : '—'}
                  </td>
                  <td className="px-4">
                    ↓ {formatSpeed(g.stats.speedOutMbps)} · ↑{' '}
                    {formatSpeed(g.stats.speedInMbps)}
                  </td>
                  <td className="px-4">{g.stats.connections}</td>
                  <td className="px-4">
                    {formatBytes(g.stats.bytesIn + g.stats.bytesOut)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </article>
    </>
  );
}
