import { useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api } from './api';

type Component = 'xray' | 'haproxy';
type Result = {
  current: string;
  latest: string;
  branchLatest: string | null;
  updateAvailable: boolean;
  branchUpdateAvailable: boolean;
  checkedAt: string;
};
type Check = { busy?: boolean; error?: boolean; result?: Result };
type Engine = {
  version: string | null;
  haproxyVersion?: string | null;
  lastExit?: {
    source: string;
    at: string;
    code: number | null;
    signal: string | null;
  } | null;
  status: string;
};

export function useUpdateChecks() {
  const [checks, setChecks] = useState<Partial<Record<Component, Check>>>({});
  async function check(component: Component) {
    setChecks((prev) => ({
      ...prev,
      [component]: { busy: true, result: prev[component]?.result },
    }));
    try {
      const result = await api<Result>('/updates/' + component, {
        method: 'POST',
        signal: AbortSignal.timeout(16000),
      });
      setChecks((prev) => ({ ...prev, [component]: { result } }));
    } catch {
      setChecks((prev) => ({ ...prev, [component]: { error: true } }));
    }
  }
  return { checks, check };
}

const components = {
  xray: {
    name: 'Xray',
    url: 'https://github.com/XTLS/Xray-core/releases/latest',
  },
  haproxy: { name: 'HAProxy', url: 'https://www.haproxy.org/' },
};

export function ComponentUpdates({
  engine,
  updates,
  language,
}: {
  engine: Engine;
  updates: ReturnType<typeof useUpdateChecks>;
  language: string;
}) {
  return (
    <section className="panel mb-4 p-5 text-sm">
      <h2 className="font-semibold">组件更新</h2>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        手动查询官方发布信息，结果缓存 10 分钟。检查不会安装组件或重启服务。
      </p>
      <div className="mt-4 grid gap-5 xl:grid-cols-2">
        {(['xray', 'haproxy'] as const).map((id) => {
          const { name, url } = components[id];
          const version =
            id === 'xray' ? engine.version : engine.haproxyVersion;
          const installed = version?.match(/\b\d+\.\d+\.\d+[^\s]*/)?.[0];
          const { busy, error, result } = updates.checks[id] ?? {};
          const info =
            installed?.split('-')[0] === result?.current ? result : undefined;
          return (
            <article key={id} className="min-w-0 rounded-xl border p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-semibold">{name}</h3>
                  <div className="mt-1 break-all font-mono text-xs text-muted-foreground">
                    {installed ?? '未启用'}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!installed || busy}
                  onClick={() => void updates.check(id)}
                >
                  <RefreshCw className={busy ? 'animate-spin' : ''} />
                  {busy ? '正在检查' : '检查更新'}
                </Button>
              </div>
              <div aria-live="polite">
                {error && (
                  <p className="mt-3 text-xs text-rose-700">
                    暂时无法获取版本，请稍后重试。
                  </p>
                )}
                {info && (
                  <div className="mt-3 space-y-1.5 border-t pt-3 text-xs">
                    <p className="flex items-center gap-2 font-medium">
                      {info.updateAvailable ? (
                        <ArrowUpCircle className="size-4 text-blue-600" />
                      ) : (
                        <CheckCircle2 className="size-4 text-emerald-600" />
                      )}
                      {info.updateAvailable ? '上游有新版本' : '未发现更新版本'}
                    </p>
                    <div className="flex flex-wrap justify-between gap-1">
                      <span>上游稳定版</span>
                      <strong>{info.latest}</strong>
                    </div>
                    {id === 'haproxy' && (
                      <div className="flex flex-wrap justify-between gap-1">
                        <span>当前系列最新补丁</span>
                        <strong
                          className={
                            info.branchUpdateAvailable ? 'text-blue-700' : ''
                          }
                        >
                          {info.branchLatest ?? '—'}
                        </strong>
                      </div>
                    )}
                    <p className="text-muted-foreground">
                      <span>上次检查</span>{' '}
                      {new Date(info.checkedAt).toLocaleString(language)}
                    </p>
                  </div>
                )}
              </div>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">
                {id === 'xray'
                  ? '自行构建时，请同时更新安装脚本中的版本和各平台 SHA-256，再重建镜像。'
                  : '容器使用 Debian 软件包。上游版本仅供参考，发行版可能已回移补丁。升级前请核对软件包修订号。'}
              </p>
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                官方发布页 <ExternalLink className="size-3" />
              </a>
            </article>
          );
        })}
      </div>
      {engine.lastExit && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>最近一次异常退出</span>
          <span>
            {engine.lastExit.source} ·{' '}
            {new Date(engine.lastExit.at).toLocaleString(language)} ·{' '}
            {engine.lastExit.signal ?? engine.lastExit.code}
          </span>
          {engine.status === 'running' && (
            <span className="text-emerald-700">已恢复运行</span>
          )}
        </div>
      )}
    </section>
  );
}
