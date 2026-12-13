'use client';

import { useEffect, useRef, useState } from 'react';
import { Gauge, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';

type Source = 'cloudflare' | 'cachefly' | 'custom';
type Transfer = {
  mbps: number;
  bytes: number;
  durationMs: number;
  reason: 'limit' | 'time' | 'eof';
};
export type SpeedReport = {
  source: Source;
  download: Transfer | null;
  upload: Transfer | null;
  idleMs: number | null;
  loadedMs: number | null;
  loadedSamples: number;
  errors: Partial<
    Record<'download' | 'upload' | 'idleMs' | 'loadedMs', string>
  >;
};

export function NodeSpeedDialog({
  name,
  t,
  onClose,
  measure,
}: {
  name: string;
  t: (key: string) => string;
  onClose: () => void;
  measure: (
    options: {
      source: Source;
      url?: string;
      downloadMB: number;
      uploadMB: number;
    },
    signal: AbortSignal,
  ) => Promise<SpeedReport>;
}) {
  const [source, setSource] = useState<Source>('cloudflare');
  const [url, setUrl] = useState('');
  const [downloadMB, setDownloadMB] = useState(50);
  const [uploadMB, setUploadMB] = useState(10);
  const downloadSizes =
    source === 'cachefly' ? [10, 50, 100] : [10, 50, 100, 250];
  const [report, setReport] = useState<SpeedReport | null>(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function start() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setReport(null);
    setError('');
    setRunning(true);
    try {
      const result = await measure(
        {
          source,
          url: source === 'custom' ? url.trim() : undefined,
          downloadMB,
          uploadMB,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) setReport(result);
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRunning(false);
    }
  }

  const metrics = report && [
    {
      label: '下载速度',
      value: report.download?.mbps,
      unit: 'Mbps',
      transfer: report.download,
      largerSizeAvailable: downloadMB < downloadSizes[downloadSizes.length - 1],
      error: report.errors.download,
    },
    {
      label: '上传速度',
      value: report.upload?.mbps,
      unit: 'Mbps',
      transfer: report.upload,
      largerSizeAvailable: uploadMB < 50,
      error: report.errors.upload,
    },
    {
      label: '空载延迟',
      value: report.idleMs,
      unit: 'ms',
      error: report.errors.idleMs,
    },
    {
      label: '上传时延迟',
      value: report.loadedMs,
      samples: report.loadedSamples,
      unit: 'ms',
      error:
        report.errors.loadedMs ||
        (report.upload && !report.loadedSamples
          ? t('上传期间未获得完整延迟样本')
          : undefined),
    },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('节点测速')}</DialogTitle>
          <DialogDescription>
            <span translate="no" className="break-all font-medium">{name}</span>
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="node-speed-source">{t('下载测速源')}</Label>
            <select
              id="node-speed-source"
              value={source}
              disabled={running}
              onChange={(e) => {
                setSource(e.target.value as Source);
                if (e.target.value === 'cachefly' && downloadMB > 100)
                  setDownloadMB(100);
                setReport(null);
                setError('');
              }}
              className="h-10 w-full rounded-lg border border-input bg-background px-3 text-sm"
            >
              <option value="cloudflare">Cloudflare</option>
              <option value="cachefly">CacheFly</option>
              <option value="custom">{t('自定义下载地址')}</option>
            </select>
          </div>
          {source === 'custom' && (
            <div className="space-y-1.5">
              <Label htmlFor="node-speed-url">{t('文件直链')}</Label>
              <Input
                id="node-speed-url"
                type="url"
                required
                maxLength={4096}
                disabled={running}
                value={url}
                placeholder="https://example.org/test.bin"
                onChange={(e) => {
                  setUrl(e.target.value);
                  setReport(null);
                  setError('');
                }}
              />
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            {[
              {
                id: 'download',
                label: '下载上限',
                sizes: downloadSizes,
                value: downloadMB,
                change: setDownloadMB,
              },
              {
                id: 'upload',
                label: '上传上限',
                sizes: [2, 10, 25, 50],
                value: uploadMB,
                change: setUploadMB,
              },
            ].map(({ id, label, sizes, value, change }) => (
              <div key={id} className="space-y-1.5">
                <Label htmlFor={'speed-' + id}>{t(label)}</Label>
                <select
                  id={'speed-' + id}
                  value={value}
                  disabled={running}
                  onChange={(e) => {
                    change(Number(e.target.value));
                    setReport(null);
                    setError('');
                  }}
                  className="h-10 w-full rounded-lg border border-input bg-background px-3 text-sm"
                >
                  {sizes.map((size) => (
                    <option value={size} key={size}>
                      {size} MB
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('下载和上传各限时 30 秒。上传和延迟通过 Cloudflare 测量。')}
          </p>
          {running && (
            <output className="block text-sm text-muted-foreground">
              {t('等待或测速中…')}
            </output>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {metrics && (
            <dl aria-live="polite" className="grid grid-cols-2 gap-2">
              {metrics.map((metric) => (
                <div
                  key={metric.label}
                  className="min-w-0 rounded-lg border p-3"
                >
                  <dt className="text-xs text-muted-foreground">
                    {t(metric.label)}
                  </dt>
                  <dd className="mt-1 font-semibold tabular-nums">
                    {metric.value == null
                      ? '—'
                      : `${metric.value.toFixed(metric.unit === 'ms' ? 0 : 2)} ${metric.unit}`}
                  </dd>
                  {metric.transfer && (
                    <dd className="text-xs text-muted-foreground">
                      {(metric.transfer.bytes / 1e6).toFixed(2)} MB ·{' '}
                      {(metric.transfer.durationMs / 1000).toFixed(2)} s
                    </dd>
                  )}
                  {metric.error && (
                    <dd className="mt-1 break-words text-xs text-muted-foreground">
                      {metric.error}
                    </dd>
                  )}
                  {metric.transfer?.reason === 'time' && (
                    <dd className="text-xs text-muted-foreground">
                      {t('达到时限')}
                    </dd>
                  )}
                  {metric.transfer?.reason === 'eof' && (
                    <dd className="text-xs text-muted-foreground">
                      {t('已到达文件末尾')}
                    </dd>
                  )}
                  {metric.transfer && metric.transfer.durationMs < 3000 && (
                    <dd className="text-xs text-muted-foreground">
                      {t(
                        metric.largerSizeAvailable
                          ? '采样不足 3 秒，可提高上限'
                          : '采样不足 3 秒',
                      )}
                    </dd>
                  )}
                  {metric.samples !== undefined && (
                    <dd className="text-xs text-muted-foreground">
                      {t('有效样本数')} · {metric.samples}
                    </dd>
                  )}
                </div>
              ))}
            </dl>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t(running ? '取消' : '关闭')}
            </Button>
            <Button type="submit" disabled={running}>
              {running ? <Loader2 className="animate-spin" /> : <Gauge />}
              {t('开始测速')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
