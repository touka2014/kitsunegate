import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { negotiateSocks } from './probes.mjs';

const cloudflare = 'https://speed.cloudflare.com';
const MB = 1_000_000;

export function speedOptions({
  source = 'cloudflare',
  url,
  downloadMB = 50,
  uploadMB = 10,
} = {}) {
  const sizes = source === 'cachefly' ? [10, 50, 100] : [10, 50, 100, 250];
  if (!sizes.includes(downloadMB) || ![2, 10, 25, 50].includes(uploadMB))
    throw new Error('Invalid speed test size.');
  const options = {
    source,
    downloadBytes: downloadMB * MB,
    uploadBytes: uploadMB * MB,
  };
  if (source === 'cloudflare')
    return { ...options, downloadUrl: new URL('/__down', cloudflare) };
  if (source === 'cachefly')
    return {
      ...options,
      downloadUrl: new URL(
        'https://cachefly.cachefly.net/' + downloadMB + 'mb.test',
      ),
    };
  if (source !== 'custom') throw new Error('Invalid download source.');
  const target =
    typeof url === 'string' && url.length <= 4096 && URL.canParse(url)
      ? new URL(url)
      : null;
  if (
    !target ||
    !['http:', 'https:'].includes(target.protocol) ||
    target.username ||
    target.password
  )
    throw new Error(
      'Invalid download URL. Use a direct HTTP or HTTPS file URL without credentials.',
    );
  target.hash = '';
  return { ...options, downloadUrl: target };
}

// The HTTP client only receives a socket after the selected adapter has opened
// the tunnel (and TLS has verified the destination). DNS also goes via SOCKS.
function measurementAgent(url, adapterPort, signal) {
  const secure = url.protocol === 'https:';
  const client = secure ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (_options, ready) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const socket = net.connect({
      host: '127.0.0.1',
      port: adapterPort,
      signal,
    });
    const timeout = setTimeout(
      () => socket.destroy(new Error('Speed test connection timed out.')),
      8000,
    );
    async function connect() {
      try {
        await once(socket, 'connect');
        await negotiateSocks(
          socket,
          host,
          Number(url.port || (secure ? 443 : 80)),
        );
        if (!secure) return socket;
        const stream = tls.connect({
          socket,
          host,
          servername: net.isIP(host) ? undefined : host,
        });
        await once(stream, 'secureConnect', { signal });
        return stream;
      } finally {
        clearTimeout(timeout);
      }
    }
    connect().then(
      (stream) => ready(null, stream),
      (error) => {
        socket.destroy();
        ready(error);
      },
    );
  };
  return agent;
}

function exchange(
  url,
  agent,
  signal,
  { body, limit = 0, requireFullDownload = false, onStart, onDownload } = {},
) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const headers = {
      'accept-encoding': 'identity',
      'user-agent': 'KitsuneGate (manual node speed test)',
    };
    if (limit) headers.range = 'bytes=0-' + (limit - 1);
    if (body) {
      headers['content-type'] = 'application/octet-stream';
      headers['content-length'] = body.length;
    }
    const req = client.request(url, {
      agent,
      signal,
      method: body ? 'POST' : 'GET',
      headers,
    });
    let start;
    req.once('error', reject);
    req.once('socket', () => {
      start = performance.now();
      onStart?.();
    });
    req.once('response', (res) => {
      const headersAt = performance.now();
      const status = res.statusCode;
      if (
        status < 200 ||
        status >= 300 ||
        res.headers['cf-mitigated'] === 'challenge'
      ) {
        const retry = res.headers['retry-after'];
        const error = new Error(
          'HTTP ' + status + (retry ? ' (Retry-After: ' + retry + ')' : ''),
        );
        error.status = status;
        error.retryAfter = retry;
        reject(error);
        res.destroy();
        return;
      }
      let received = 0;
      if (
        requireFullDownload &&
        (/^text\/html/i.test(res.headers['content-type'] ?? '') ||
          Number(res.headers['content-length']) < limit)
      ) {
        reject(new Error('Download source returned an incomplete test file.'));
        res.destroy();
        return;
      }
      function finish() {
        const bytes = body ? body.length : received;
        if (requireFullDownload && bytes !== limit)
          return reject(
            new Error('Download source returned an incomplete test file.'),
          );
        const end = limit ? performance.now() : headersAt;
        const durationMs = Math.max(0.01, end - start);
        if (limit && !bytes)
          return reject(new Error('Download source returned an empty body.'));
        if (body && !req.writableFinished)
          return reject(new Error('Upload was not completed.'));
        resolve({
          bytes,
          durationMs,
          mbps: (bytes * 0.008) / durationMs,
          start,
          end,
        });
      }
      res.once('error', reject);
      res.on('data', (chunk) => {
        const size = limit
          ? Math.min(limit - received, chunk.length)
          : chunk.length;
        received += size;
        onDownload?.(size);
        if (limit && received >= limit) {
          received = limit;
          finish();
          res.destroy();
        } else if (!limit && received > 65536) {
          reject(new Error('Unexpected speed test response body.'));
          res.destroy();
        }
      });
      res.once('end', finish);
    });
    req.end(body);
  });
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

// The deadline bounds wall time including setup. Throughput starts when the
// first tunneled socket is ready and includes all subsequent request gaps.
async function timedTransfer(scope, durationLimitMs, send) {
  const deadline = AbortSignal.timeout(durationLimitMs);
  const signal = AbortSignal.any([scope, deadline]);
  let start;
  let bytes = 0;
  let reason;
  try {
    reason = await send(
      signal,
      () => {
        start ??= performance.now();
      },
      (n) => {
        bytes += n;
      },
    );
  } catch (error) {
    scope.throwIfAborted();
    if (!deadline.aborted) throw error;
    if (!bytes)
      throw new Error('Time limit reached without any confirmed transfer.');
    reason = 'time';
  }
  const durationMs = Math.max(0.01, performance.now() - start);
  return { bytes, durationMs, mbps: (bytes * 0.008) / durationMs, reason };
}

export async function measureNodeSpeed(
  port,
  { source, downloadUrl, downloadBytes, uploadBytes },
  signal,
  { origin = cloudflare, durationLimitMs = 30000, cooldowns = new Map() } = {},
) {
  const pingUrl = new URL('/__down?bytes=0', origin);
  const postUrl = new URL('/__up', origin);
  const stop = new AbortController();
  const scope = AbortSignal.any([signal, stop.signal]);
  const downloads = measurementAgent(downloadUrl, port, scope);
  const pings = measurementAgent(pingUrl, port, scope);
  const uploads = measurementAgent(postUrl, port, scope);
  const result = {
    download: null,
    upload: null,
    idleMs: null,
    loadedMs: null,
    loadedSamples: 0,
    errors: {},
  };
  const refusals = new Map();
  for (const [key, until] of cooldowns) {
    if (until <= Date.now()) cooldowns.delete(key);
  }
  function rememberRefusal(target, error) {
    if (![403, 429].includes(error.status)) return;
    refusals.set(target.origin, error);
    if (error.status !== 429) return;
    const value = error.retryAfter;
    const until = /^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value);
    cooldowns.set(
      port + '/' + target.origin,
      Number.isFinite(until) ? until : Date.now() + 60000,
    );
  }
  const ping = (s) =>
    exchange(pingUrl, pings, AbortSignal.any([s, AbortSignal.timeout(6000)]));
  async function attempt(metric, target, fn) {
    scope.throwIfAborted();
    const refused = refusals.get(target.origin);
    const until = cooldowns.get(port + '/' + target.origin);
    if (refused || until > Date.now()) {
      result.errors[metric] =
        refused?.message ??
        'HTTP 429 (Retry-After: ' +
          Math.ceil((until - Date.now()) / 1000) +
          ')';
      return null;
    }
    try {
      return await fn();
    } catch (error) {
      scope.throwIfAborted();
      result.errors[metric] = error.message;
      rememberRefusal(target, error);
      return null;
    }
  }
  try {
    result.idleMs = await attempt('idleMs', pingUrl, async () => {
      const samples = [];
      for (let i = 0; i < 3; i++) samples.push((await ping(scope)).durationMs);
      return median(samples);
    });
    result.download = await attempt('download', downloadUrl, () =>
      timedTransfer(
        scope,
        durationLimitMs,
        async (signal, onStart, onDownload) => {
          let remaining = downloadBytes;
          while (remaining > 0) {
            signal.throwIfAborted();
            const url = new URL(downloadUrl);
            const limit =
              source === 'cloudflare'
                ? Math.min(50 * MB, remaining)
                : remaining;
            if (source === 'cloudflare')
              url.searchParams.set('bytes', String(limit));
            const part = await exchange(url, downloads, signal, {
              limit,
              onStart,
              onDownload,
              requireFullDownload: source !== 'custom',
            });
            if (part.bytes < limit) return 'eof';
            remaining -= part.bytes;
          }
          return 'limit';
        },
      ),
    );
    await attempt('upload', postUrl, async () => {
      const done = new AbortController();
      const sampling = AbortSignal.any([scope, done.signal]);
      const points = [];
      const intervals = [];
      let probes = Promise.resolve();
      async function sampleUnderLoad() {
        try {
          while (!sampling.aborted) {
            points.push(await ping(sampling));
            await delay(150, undefined, { signal: sampling });
          }
        } catch (error) {
          if (!sampling.aborted) {
            result.errors.loadedMs = error.message;
            rememberRefusal(pingUrl, error);
          }
        }
      }
      try {
        result.upload = await timedTransfer(
          scope,
          durationLimitMs,
          async (signal, onStart, confirmed) => {
            let remaining = uploadBytes;
            let chunkSize = 256_000;
            while (remaining > 0) {
              signal.throwIfAborted();
              if (refusals.has(postUrl.origin))
                throw refusals.get(postUrl.origin);
              const body = randomBytes(Math.min(remaining, chunkSize));
              let started;
              try {
                const part = await exchange(postUrl, uploads, signal, {
                  body,
                  onStart: () => {
                    onStart();
                    started = performance.now();
                    if (!intervals.length && !sampling.aborted)
                      probes = sampleUnderLoad();
                  },
                });
                confirmed(part.bytes);
                remaining -= part.bytes;
                // Aim for two seconds per acknowledged POST on the measured link.
                chunkSize = Math.max(
                  64_000,
                  Math.min(
                    8 * MB,
                    Math.round((part.bytes * 2000) / part.durationMs),
                  ),
                );
                intervals.push([started, part.end]);
              } catch (error) {
                if (started !== undefined)
                  intervals.push([started, performance.now()]);
                throw error;
              }
            }
            return 'limit';
          },
        );
      } finally {
        done.abort();
        await probes;
        const overlapping = points.filter((p) =>
          intervals.some(([a, b]) => p.start >= a && p.end <= b),
        );
        result.loadedSamples = overlapping.length;
        result.loadedMs = median(overlapping.map((p) => p.durationMs));
      }
    });
    return result;
  } finally {
    stop.abort();
    downloads.destroy();
    pings.destroy();
    uploads.destroy();
  }
}
