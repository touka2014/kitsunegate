import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  Search,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api } from './api';
import { translateUiText, type UiLanguage } from './i18n';
import type { ProxyGroup } from './kitsunegate-dashboard';
import { usePolling } from './use-polling';

type Entry = {
  id: number;
  source: string;
  groupId?: string;
  level: string;
  message: string;
  count: number;
  firstAt: string;
  createdAt: string;
};
type Cursor = { id: number; at: string };
type Page = { items: Entry[]; next: Cursor | null; start: string };
type Preview = {
  count: number;
  cutoff: string;
  ticket: string | null;
  more: boolean;
};

function localTime(ms: number) {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}

function customRange(value: string) {
  const now = Date.now();
  return {
    range: value,
    start: value === 'custom' ? localTime(now - 3600000) : '',
    end: value === 'custom' ? localTime(now + 60000) : '',
  };
}

function picker(
  label: string,
  value: string,
  options: Record<string, string>,
  change: (v: string) => void,
) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => change(e.target.value)}
      className="h-9 min-w-0 max-w-full rounded-lg border border-input bg-background px-2 text-sm"
    >
      {Object.entries(options).map(([id, text]) => (
        <option key={id} value={id}>
          {text}
        </option>
      ))}
    </select>
  );
}

function exportSummary(items: Entry[]) {
  // Export only known categories and counts. Messages can contain names,
  // addresses, credentials and arbitrary upstream text.
  const rows = items.map(
    ({ source, level, count, firstAt, createdAt, message }) => ({
      category:
        /^(xray|haproxy|engine|api|balancer|sing-box|node\.(checked|summary|recovered)|route\.changed|activity\.cleaned)$/.test(
          source,
        )
          ? source
          : 'other',
      level: /^(debug|info|warning|error|success)$/.test(level)
        ? level
        : 'other',
      count,
      firstAt,
      lastAt: createdAt,
      reason:
        /TLS/i.test(message) && /timed? out|timeout/i.test(message)
          ? 'tls-timeout'
          : undefined,
    }),
  );
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = 'kitsunegate-activity-' + Date.now() + '.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const defaults = {
  kind: 'logs',
  level: 'all',
  source: 'all',
  category: 'all',
  group: '',
  range: 'run',
  search: '',
  fold: true,
  start: '',
  end: '',
};

export function ActivityPanel({
  groups,
  language,
  refreshId,
}: {
  groups: ProxyGroup[];
  language: UiLanguage;
  refreshId: number;
}) {
  const t = (value: string) => translateUiText(value, language);
  const [filters, setFilters] = useState(defaults);
  const [pages, setPages] = useState<Cursor[]>([]);
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const {
    kind,
    range,
    start,
    end,
    level,
    category,
    source,
    group,
    search,
    fold,
  } = filters;
  const events = kind === 'events';
  const valid = range !== 'custom' || Date.parse(start) < Date.parse(end);
  const fmt = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }),
    [language],
  );
  const format = (date: string) => fmt.format(new Date(date));

  function change(values: Partial<typeof defaults>, next: Cursor[] = []) {
    setQuery('');
    setFilters((old) => ({ ...old, ...values }));
    setPages(next);
    setPage(undefined);
    setFailed(false);
    setLoading(true);
  }

  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!valid) return;
    const timer = window.setTimeout(
      () =>
        setQuery(
          JSON.stringify({
            ...filters,
            cursor: pages.at(-1),
            start: start ? new Date(start).toISOString() : undefined,
            end: end ? new Date(end).toISOString() : undefined,
          }),
        ),
      search ? 230 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [filters, pages, search, start, end, valid]);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!query) return;
      try {
        const result = await api<Page>('/activity/query', {
          method: 'POST',
          body: query,
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        if (!signal.aborted) {
          setPage(result);
          setFailed(false);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [query],
  );
  usePolling(
    load,
    failed || (!pages.length && range !== 'custom') ? 5000 : null,
    refreshId,
  );

  const labels: Record<string, string> = {
    'node.checked': t('节点检测'),
    'node.summary': t('探测汇总'),
    'node.recovered': t('已恢复'),
    'route.changed': t('选路切换'),
    'activity.cleaned': t('日志清理'),
  };
  function pagination() {
    return (
      <div className="flex items-center gap-2 tabular-nums">
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={t('上一页')}
          disabled={!pages.length}
          onClick={() => change({}, pages.slice(0, -1))}
        >
          <ChevronLeft />
        </Button>
        <span className="min-w-5 text-center text-sm">{pages.length + 1}</span>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={t('下一页')}
          disabled={!page?.next}
          onClick={() => page?.next && change({}, [...pages, page.next])}
        >
          <ChevronRight />
        </Button>
      </div>
    );
  }
  return (
    <section className="panel overflow-hidden" translate="no">
      <div className="space-y-4 border-b p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs
            value={kind}
            onValueChange={(v) =>
              change({
                kind: String(v),
                level: 'all',
                source: 'all',
                category: 'all',
                group: '',
              })
            }
            className="w-full min-w-0 md:w-auto"
          >
            <TabsList className="grid h-auto w-full grid-cols-2">
              <TabsTrigger className="h-auto whitespace-normal" value="logs">
                {t('核心运行日志')}
              </TabsTrigger>
              <TabsTrigger className="h-auto whitespace-normal" value="events">
                {t('配置与检测事件')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                change({
                  range: 'since',
                  start: new Date().toISOString(),
                  end: '',
                })
              }
            >
              <Clock3 />
              {t('从现在开始看')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              title={t('仅导出本页时间、类型、等级和次数')}
              disabled={!page?.items.length}
              onClick={() => page && exportSummary(page.items)}
            >
              <Download />
              {t('导出脱敏摘要')}
            </Button>
          </div>
        </div>
        <div
          className={
            'grid gap-2 sm:grid-cols-2 ' +
            (events
              ? 'xl:grid-cols-[1fr_1fr_1fr_1fr_2fr]'
              : 'xl:grid-cols-[1fr_1fr_1fr_2fr]')
          }
        >
          {picker(
            t('时间范围'),
            range,
            {
              run: t('本次启动'),
              hour: t('最近一小时'),
              day: t('最近24小时'),
              all: t('全部保留记录'),
              custom: t('自选时间'),
              ...(range === 'since' ? { since: t('从现在开始看') } : {}),
            },
            (value) => change(customRange(value)),
          )}
          {events
            ? picker(
                t('事件类型'),
                category,
                {
                  all: t('所有事件'),
                  checks: t('节点检测'),
                  routes: t('选路切换'),
                  changes: t('配置变更'),
                },
                (v) => change({ category: v }),
              )
            : picker(
                t('全部来源'),
                source,
                {
                  all: t('全部来源'),
                  xray: 'Xray',
                  haproxy: 'HAProxy',
                  engine: t('运行管理器'),
                  api: t('管理 API'),
                  balancer: t('内置均衡器'),
                  'sing-box': 'sing-box',
                },
                (v) => change({ source: v }),
              )}
          {events &&
            picker(
              t('代理组'),
              group,
              {
                '': t('所有代理组'),
                ...Object.fromEntries(groups.map((g) => [g.id, g.name])),
              },
              (v) => change({ group: v }),
            )}
          {picker(
            t('全部等级'),
            level,
            {
              all: t('全部等级'),
              error: 'ERROR',
              warning: 'WARNING',
              info: 'INFO',
              ...(events ? { success: 'SUCCESS' } : { debug: 'DEBUG' }),
            },
            (v) => change({ level: v }),
          )}
          <div className="relative min-w-0">
            <Search className="absolute top-2.5 left-3 size-4 text-slate-400" />
            <Input
              type="search"
              value={search}
              maxLength={200}
              onChange={(e) => change({ search: e.target.value })}
              placeholder={t('搜索错误、节点名、端口或消息内容')}
              aria-label={t('搜索错误、节点名、端口或消息内容')}
              className="pl-9"
            />
          </div>
        </div>
        {range === 'custom' && (
          <div className="flex flex-wrap gap-3">
            {(['start', 'end'] as const).map((k) => (
              <label
                key={k}
                className="grid min-w-0 flex-auto gap-1 text-xs text-muted-foreground"
              >
                {t(k === 'start' ? '开始时间' : '结束时间')}
                <Input
                  className="min-w-0"
                  type="datetime-local"
                  value={filters[k]}
                  onChange={(e) => change({ [k]: e.target.value })}
                />
              </label>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={fold}
                onChange={(e) => change({ fold: e.target.checked })}
              />
              {t('合并本页重复错误和警告')}
            </label>
            {range === 'run' && page && <span>{format(page.start)} →</span>}
            {range === 'since' && start && <span>{format(start)} →</span>}
            {loading && valid && <span>{t('查询中…')}</span>}
          </div>
          {pagination()}
        </div>
      </div>
      {!valid && (
        <p role="alert" className="p-5 text-amber-700">
          {t('结束时间须晚于开始时间')}
        </p>
      )}
      {failed && (
        <p role="alert" className="p-5 text-amber-700">
          {t('日志更新失败，正在重试')}
        </p>
      )}
      {page?.items.length === 0 && (
        <div className="grid justify-items-center gap-2 py-12 text-sm">
          <Search className="size-6 text-slate-400" />
          <strong>{t('没有匹配日志')}</strong>
          <span className="px-4 text-center text-muted-foreground">
            {t('调整来源、等级或搜索关键字后重试。')}
          </span>
        </div>
      )}
      <div className="divide-y">
        {page?.items.map((row) => {
          const [first, ...detail] = row.message.split('\n');
          const name = groups.find((g) => g.id === row.groupId)?.name;
          return (
            <article
              key={row.id}
              className="grid items-start gap-2 px-4 py-3 text-xs sm:px-5 lg:grid-cols-[9rem_12rem_minmax(0,1fr)]"
            >
              <div className="grid gap-1 tabular-nums text-slate-500">
                <time dateTime={row.createdAt}>{format(row.createdAt)}</time>
                {row.count > 1 && (
                  <span>
                    {t('首次出现')} {format(row.firstAt)}
                  </span>
                )}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <strong
                  className={
                    'rounded px-1.5 py-0.5 text-[11px] uppercase ' +
                    (row.level === 'error'
                      ? 'bg-rose-50 text-rose-700'
                      : row.level === 'warning'
                        ? 'bg-amber-50 text-amber-800'
                        : row.level === 'success'
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-blue-50 text-blue-700')
                  }
                >
                  {row.level}
                </strong>
                <span className="break-all font-medium">
                  {labels[row.source] ?? row.source}
                </span>
                {row.count > 1 && (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 font-medium">
                    × {row.count}
                  </span>
                )}
              </div>
              <div className="min-w-0 wrap-anywhere leading-5">
                {name && (
                  <span className="mr-2 font-medium text-blue-700">{name}</span>
                )}
                <span className="font-mono">{first}</span>
                {!!detail.length && (
                  <details className="mt-1 text-slate-500">
                    <summary className="cursor-pointer">
                      {t('诊断详情')}
                    </summary>
                    <pre className="whitespace-pre-wrap break-all">
                      {detail.join('\n')}
                    </pre>
                  </details>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {!!page?.items.length && (pages.length > 0 || page.next) && (
        <div className="flex justify-end border-t p-4">{pagination()}</div>
      )}
    </section>
  );
}

export function LogCleanup({ language }: { language: UiLanguage }) {
  const t = (value: string) => translateUiText(value, language);
  const [kind, setKind] = useState('logs');
  const [before, setBefore] = useState('');
  const [latest, setLatest] = useState(() => localTime(Date.now()));
  const [plan, setPlan] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number>();
  const [failed, setFailed] = useState(false);
  function reset() {
    setPlan(undefined);
    setDone(undefined);
    setFailed(false);
  }
  async function run(confirm: boolean) {
    if (busy || !before || (confirm && !plan?.ticket)) return;
    setBusy(true);
    setFailed(false);
    setDone(undefined);
    try {
      const data = await api<Preview>(
        '/activity/cleanup/' + (confirm ? 'confirm' : 'preview'),
        {
          method: 'POST',
          body: JSON.stringify(
            confirm
              ? { ticket: plan?.ticket }
              : { kind, before: new Date(before).toISOString() },
          ),
        },
      );
      if (confirm) {
        setDone(data.count);
        setPlan(undefined);
      } else setPlan(data);
    } catch {
      setPlan(undefined);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section translate="no" className="panel mb-4 p-5 text-sm">
      <details>
        <summary className="cursor-pointer font-semibold">
          <span className="ml-1 inline-flex items-center gap-2 align-middle">
            <Trash2 className="size-4 text-slate-500" />
            {t('日志清理')}
          </span>
        </summary>
        <p className="mt-3 text-xs leading-5 text-muted-foreground">
          {t(
            '仅清理本次启动前的旧记录。保留故障探测、恢复事件、配置、流量和备份。',
          )}
        </p>
        <fieldset
          disabled={busy || !!plan}
          className="mt-4 flex min-w-0 flex-wrap items-end gap-3"
        >
          <label className="grid min-w-0 gap-1.5 text-xs">
            {t('清理对象')}
            {picker(
              t('清理对象'),
              kind,
              { logs: t('核心运行日志'), checks: t('成功探测记录') },
              (v) => {
                reset();
                setKind(v);
              },
            )}
          </label>
          <label className="grid min-w-0 gap-1.5 text-xs">
            {t('清理此时间之前的记录')}
            <Input
              type="datetime-local"
              className="min-w-0"
              value={before}
              max={latest}
              onFocus={() => setLatest(localTime(Date.now()))}
              onChange={(e) => {
                reset();
                setBefore(e.target.value);
              }}
            />
          </label>
          <Button
            variant="outline"
            disabled={!before || before > latest}
            onClick={() => void run(false)}
          >
            {t('预览清理')}
          </Button>
        </fieldset>
        {plan && (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg bg-amber-50 p-3 text-amber-950">
            <div className="min-w-0 flex-auto text-xs leading-5">
              <span>
                {t('实际截止时间')}{' '}
                {new Date(plan.cutoff).toLocaleString(language)}
              </span>
              <p>
                {t('本次将删除的记录数')} <strong>{plan.count}</strong>
              </p>
              {plan.more && <p>{t('每次最多清理一万条，请分批操作。')}</p>}
              {!!plan.count && <p>{t('删除后无法撤销。请在两分钟内确认。')}</p>}
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={reset}>
              {t('取消')}
            </Button>
            {!!plan.ticket && (
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void run(true)}
              >
                {t('确认清理')}
              </Button>
            )}
          </div>
        )}
        {failed && (
          <p role="alert" className="mt-3 text-destructive">
            {t('操作未完成，请重新预览。')}
          </p>
        )}
        {done !== undefined && (
          <output className="mt-3 block text-emerald-700">
            {t('已删除记录')} {done}
          </output>
        )}
      </details>
    </section>
  );
}
