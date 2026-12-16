import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { overviewErrors } from './monitoring.mjs';
import { activityCleanup, queryActivity } from './activity.mjs';
import { historyRequest } from './history.mjs';
import { createUpdateChecker } from './component-updates.mjs';
import { probeOptions } from './probes.mjs';

import {
  addRuntimeLog,
  createGroup,
  createNode,
  deleteGroup,
  deleteNode,
  db,
  databasePath,
  getNodeConfig,
  getRuntimeLogs,
  getSettings,
  getState,
  getTrafficTrend,
  updateSettings,
  updateGroup,
  updateNode,
} from './database.mjs';

import { runtime } from './runtime.mjs';

const port = Number(
  process.env.KITSUNEGATE_API_PORT ?? process.env.RELAYDECK_API_PORT ?? 8787,
);
const allowedOrigin =
  process.env.KITSUNEGATE_WEB_ORIGIN ??
  process.env.RELAYDECK_WEB_ORIGIN ??
  'http://localhost:3000';

const apiSocket = process.env.KITSUNEGATE_API_SOCKET;
const serviceStartedAt = new Date().toISOString();
const cleanup = activityCleanup(db, serviceStartedAt);
let initializing = true;
let localAuthorization;
if (!apiSocket) {
  const passwordFile = path.join(path.dirname(databasePath), '.admin-password');
  let password = process.env.KITSUNEGATE_ADMIN_PASSWORD;
  if (!password) {
    try {
      fs.writeFileSync(
        passwordFile,
        crypto.randomBytes(24).toString('base64url'),
        { flag: 'wx', mode: 0o600 },
      );
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    password = fs.readFileSync(passwordFile, 'utf8').trim();
    console.log('Local dashboard password file: ' + passwordFile);
  }
  localAuthorization =
    'Basic ' +
    Buffer.from(
      (process.env.KITSUNEGATE_ADMIN_USER || 'kitsunegate') + ':' + password,
    ).toString('base64');
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Cache-Control': 'no-store',
  });
  response.end(status === 204 ? '' : JSON.stringify(payload));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024)
      throw new Error('Request body exceeds the 1 MB limit.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Request body contains invalid JSON.');
  }
}

// Long ranges aggregate hundreds of thousands of rows. Share the in-flight
// query across dashboards and keep synchronous SQLite work off the API loop.
const historyCache = new Map();
const historyTtl = new Map([
  ['30m', 1000],
  ['1h', 1000],
  ['6h', 15_000],
  ['12h', 30_000],
  ['24h', 60_000],
  ['7d', 300_000],
]);
const pendingWindows = new Map();
async function loadHistory(range) {
  if (typeof range === 'object') {
    const key = JSON.stringify(range);
    if (pendingWindows.has(key)) return pendingWindows.get(key);
    if (pendingWindows.size >= 3)
      throw Object.assign(
        new Error('Too many concurrent history queries. Try again shortly.'),
        { statusCode: 429 },
      );
    const result = queryHistory(range).finally(() =>
      pendingWindows.delete(key),
    );
    pendingWindows.set(key, result);
    return result;
  }
  const ttl = historyTtl.get(range);
  if (!ttl) return getTrafficTrend(range);
  const cached = historyCache.get(range);
  if (cached && cached.expires > Date.now()) return cached.result;
  const entry = { expires: Infinity };
  // Share short-range reads across tabs for at most one sampling tick.
  const result =
    range === '30m' || range === '1h'
      ? Promise.resolve(getTrafficTrend(range))
      : queryHistory(range);
  entry.result = result
    .then((result) => {
      entry.expires = Date.now() + ttl;
      return result;
    })
    .catch((error) => {
      if (historyCache.get(range) === entry) historyCache.delete(range);
      throw error;
    });
  historyCache.set(range, entry);
  return entry.result;
}

async function queryHistory(range) {
  const script = fileURLToPath(new URL('./history-query.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [script, databasePath, JSON.stringify(range)],
    { timeout: 60000, windowsHide: true },
  );
  return JSON.parse(stdout);
}

const checkUpdate = createUpdateChecker();

const server = http.createServer(async (request, response) => {
  if (
    request.method === 'GET' &&
    ['/readyz', '/readyz?maintenance=1'].includes(request.url)
  ) {
    const { status, maintenance } = runtime.getStatus();
    const degraded = Object.values(maintenance).some((task) => task.error);
    const ready =
      !initializing && status === 'running' && !(request.url.includes('?') && degraded);
    return sendJson(response, ready ? 200 : 503, {
      ready,
      maintenance: degraded ? 'degraded' : 'ok',
    });
  }
  const origin = request.headers.origin;
  const host = request.headers.host;
  const sameProxyOrigin =
    apiSocket && origin === `${request.headers['x-forwarded-proto']}://${host}`;
  const sameLocalOrigin =
    !apiSocket &&
    ['http://localhost:3000', 'http://127.0.0.1:3000'].includes(origin);
  if (
    origin &&
    origin !== allowedOrigin &&
    !sameProxyOrigin &&
    !sameLocalOrigin
  )
    return sendJson(response, 403, { error: 'Untrusted request origin.' });
  if (request.method === 'OPTIONS') return sendJson(response, 204, {});
  if (!apiSocket && request.headers.authorization !== localAuthorization) {
    response.setHeader('WWW-Authenticate', 'Basic realm="KitsuneGate"');
    return sendJson(response, 401, {
      error: 'Management credentials required.',
    });
  }
  if (
    ['POST', 'PUT', 'DELETE'].includes(request.method) &&
    request.headers['content-type']?.split(';')[0].toLowerCase() !==
      'application/json'
  )
    return sendJson(response, 415, {
      error: 'Use application/json for management writes.',
    });
  if (initializing) {
    response.setHeader('Retry-After', '2');
    return sendJson(response, 503, { error: 'Proxy engine is starting.' });
  }
  let url;
  try {
    url = new URL(request.url ?? '/', 'http://127.0.0.1');
  } catch {
    return sendJson(response, 400, { error: 'Invalid request URL.' });
  }
  const segments = url.pathname.split('/').filter(Boolean);

  try {
    if (
      request.method === 'POST' &&
      /^\/api\/updates\/(xray|haproxy)$/.test(url.pathname)
    ) {
      const component = segments[2];
      const engine = runtime.getStatus();
      const installed =
        component === 'xray' ? engine.version : engine.haproxyVersion;
      if (!installed)
        return sendJson(response, 409, { error: 'Component not active.' });
      try {
        const result = await checkUpdate(component, installed);
        return sendJson(response, 200, result);
      } catch {
        return sendJson(response, 502, {
          error: 'Could not read the official release listing.',
        });
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/state') {
      const dashboard = url.searchParams.get('view') === 'dashboard';
      const events = !dashboard || url.searchParams.get('events') === '1';
      const state = getState({ dashboard, events });
      const metrics = runtime.getMetrics();
      const engine = runtime.getStatus();
      const runtimeLogs = getRuntimeLogs({ limit: 50 });
      return sendJson(response, 200, {
        ...state,
        engine,
        overviewErrors: overviewErrors(runtimeLogs, engine),
        groups: state.groups.map((group) => ({
          ...group,
          nodes: group.nodes.map((n) => ({
            ...n,
            adapterPort: runtime.generation?.ports.get(n.id) ?? n.adapterPort,
          })),
          stats: {
            ...group.stats,
            connections: metrics[group.id]?.activeConnections ?? 0,
            throughputMbps: Number(
              (
                (((metrics[group.id]?.speedIn ?? 0) +
                  (metrics[group.id]?.speedOut ?? 0)) *
                  8) /
                1_000_000
              ).toFixed(2),
            ),
            speedInMbps: Number(
              (((metrics[group.id]?.speedIn ?? 0) * 8) / 1_000_000).toFixed(3),
            ),
            speedOutMbps: Number(
              (((metrics[group.id]?.speedOut ?? 0) * 8) / 1_000_000).toFixed(3),
            ),
            bytesIn: metrics[group.id]?.bytesIn ?? 0,
            bytesOut: metrics[group.id]?.bytesOut ?? 0,
            totalConnections: metrics[group.id]?.totalConnections ?? 0,
          },
        })),
        settings: getSettings(),
        runtimeLogs: events ? runtimeLogs : [],
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/metrics/history') {
      return sendJson(
        response,
        200,
        await loadHistory(historyRequest(url.searchParams)),
      );
    }
    if (request.method === 'POST' && url.pathname === '/api/activity/query') {
      const result = await queryActivity(
        databasePath,
        await readBody(request),
        serviceStartedAt,
      );
      return sendJson(response, 200, result);
    }
    if (
      request.method === 'POST' &&
      url.pathname === '/api/activity/cleanup/preview'
    ) {
      return sendJson(response, 200, cleanup.preview(await readBody(request)));
    }
    if (
      request.method === 'POST' &&
      url.pathname === '/api/activity/cleanup/confirm'
    ) {
      return sendJson(response, 200, cleanup.confirm(await readBody(request)));
    }
    if (request.method === 'GET' && url.pathname === '/api/logs') {
      return sendJson(response, 200, {
        logs: getRuntimeLogs({
          limit: url.searchParams.get('limit') ?? 300,
          level: url.searchParams.get('level') ?? 'all',
          source: url.searchParams.get('source') ?? 'all',
          search: url.searchParams.get('search') ?? '',
        }),
      });
    }
    if (request.method === 'PUT' && url.pathname === '/api/settings') {
      const input = await readBody(request);
      const settings = await runtime.reload(
        'Settings updated',
        () => updateSettings(input),
        (a, b) => a.logLevel !== b.logLevel,
      );
      runtime.applySettings();
      historyCache.clear();
      runtime.runMaintenance();
      return sendJson(response, 200, settings);
    }
    if (request.method === 'GET' && url.pathname === '/api/engine/preview') {
      return sendJson(response, 200, {
        haproxy: runtime.generation?.haConfig ?? '',
        xray: runtime.generation?.coreConfig ?? '',
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/groups') {
      const input = {
        ...(await readBody(request)),
        id: 'grp_' + crypto.randomUUID(),
      };
      const result = await runtime.reload('Proxy group added', () =>
        createGroup(input),
      );
      return sendJson(response, 201, result);
    }
    if (request.method === 'POST' && url.pathname === '/api/groups/test-all') {
      return sendJson(response, 200, { groups: await runtime.testAll() });
    }
    if (request.method === 'POST' && url.pathname === '/api/engine/reload') {
      return sendJson(response, 200, await runtime.reload('Manual reload'));
    }
    if (segments[0] === 'api' && segments[1] === 'groups' && segments[2]) {
      const groupId = segments[2];
      if (request.method === 'PUT' && segments.length === 3) {
        const input = await readBody(request);
        const result = await runtime.reload(
          'Proxy group configuration updated',
          () => updateGroup(groupId, input),
        );
        return sendJson(response, 200, result);
      }
      if (request.method === 'DELETE' && segments.length === 3) {
        const result = await runtime.reload('Proxy group deleted', () =>
          deleteGroup(groupId),
        );
        return sendJson(response, 200, result);
      }
      if (request.method === 'POST' && segments[3] === 'nodes') {
        const {
          sourceType,
          uri,
          manual,
          json,
          name,
          weight,
          priority,
          enabled,
        } = await readBody(request);
        const input = {
          id: 'node_' + crypto.randomUUID(),
          sourceType,
          uri,
          manual,
          json,
          name,
          weight,
          priority,
          enabled,
        };
        const result = await runtime.reload('Proxy node added', () =>
          createNode(groupId, input),
        );
        return sendJson(response, 201, result);
      }
      if (request.method === 'POST' && segments[3] === 'test') {
        const { draft } = await readBody(request);
        const options = draft
          ? probeOptions(draft.probeUrls, draft.probeTimeout)
          : undefined;
        return sendJson(
          response,
          200,
          await runtime.testGroup(groupId, options),
        );
      }
    }
    if (segments[0] === 'api' && segments[1] === 'nodes' && segments[2]) {
      const nodeId = segments[2];
      if (request.method === 'GET' && segments[3] === 'config') {
        return sendJson(response, 200, getNodeConfig(nodeId));
      }
      if (request.method === 'PUT' && segments.length === 3) {
        const input = await readBody(request);
        const result = await runtime.reload(
          'Proxy node configuration updated',
          () => updateNode(nodeId, input),
        );
        return sendJson(response, 200, result);
      }
      if (request.method === 'DELETE' && segments.length === 3) {
        const result = await runtime.reload('Proxy node deleted', () =>
          deleteNode(nodeId),
        );
        return sendJson(response, 200, result);
      }
      if (request.method === 'POST' && segments[3] === 'test') {
        return sendJson(response, 200, await runtime.testNode(nodeId));
      }
      if (
        request.method === 'POST' &&
        segments[3] === 'speedtest' &&
        segments.length === 4
      ) {
        const options = await readBody(request);
        if (!options || typeof options !== 'object' || Array.isArray(options))
          return sendJson(response, 400, {
            error: 'Invalid speed test options.',
          });
        const client = new AbortController();
        if (response.destroyed) return;
        response.once('close', () => client.abort());
        const result = await runtime.measureSpeed(
          nodeId,
          options,
          client.signal,
        );
        if (!response.destroyed) sendJson(response, 200, result);
        return;
      }
    }
    return sendJson(response, 404, { error: 'Endpoint not found.' });
  } catch (error) {
    if (response.destroyed) return;
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = [400, 409, 429].includes(error?.statusCode)
      ? error.statusCode
      : /不存在|not found/i.test(message)
        ? 404
        : /占用|无效|请输入|必须|至少|支持|格式|限制|缺少|没有找到|无法识别|configuration rejected|invalid|require|must|at least|supported|limit|missing|recognize|already (in use|used)|EADDRINUSE|exceeds/i.test(
              message,
            )
          ? 400
          : 500;
    addRuntimeLog(
      'api',
      status >= 500 ? 'error' : 'warning',
      `${request.method} ${url.pathname}：${message}`,
    );
    return sendJson(response, status, { error: message });
  }
});

if (apiSocket) {
  // The directory is private to this container, shared only with nginx.
  fs.rmSync(apiSocket, { force: true });
  process.umask(0o077);
  server.listen(apiSocket, () => {
    if (process.env.KITSUNEGATE_WEB_GID) {
      fs.chownSync(
        apiSocket,
        process.getuid(),
        Number(process.env.KITSUNEGATE_WEB_GID),
      );
      fs.chmodSync(apiSocket, 0o660);
    }
    console.log('KitsuneGate management socket ready.');
  });
} else
  server.listen(port, '127.0.0.1', () =>
    console.log('KitsuneGate API on loopback port ' + port),
  );

await runtime.start();
initializing = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(
    signal,
    () =>
      void runtime.stop().finally(() => server.close(() => process.exit(0))),
  );
}
