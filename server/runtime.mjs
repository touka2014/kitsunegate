import fs from 'node:fs';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { probeThroughNode } from './probes.mjs';
import { latencyChoice } from './latency.mjs';
import { handleRouteMessage, plannedHandoff } from './route-log.mjs';
import { measureNodeSpeed, speedOptions } from './speedtest.mjs';
import {
  alive,
  discard,
  inspectUpgrade,
  listen,
  prepare,
} from './generation.mjs';
import path from 'node:path';

import {
  db,
  databasePath,
  addEvent,
  addRuntimeLog,
  addTrafficSamples,
  cleanupMonitoringData,
  getLatestTrafficTotals,
  getSettings,
  getNode,
  getRawStateForEngine,
  getRoutingGroups,
  pruneProbeSummaries,
  recordNodeHealth,
  needsXrayMigration,
  finishXrayMigration,
} from './database.mjs';

import {
  advanceMonotonicCounter,
  parseHAProxyActiveSessionBytes,
} from './monitoring.mjs';

const runtimeDirectory = path.resolve(
  process.env.KITSUNEGATE_RUNTIME_DIR ??
    process.env.RELAYDECK_RUNTIME_DIR ??
    'runtime',
);
const generatedDirectory = path.join(runtimeDirectory, 'generated');
const executableName = process.platform === 'win32' ? 'xray.exe' : 'xray';
const bundledExecutable = path.join(runtimeDirectory, 'bin', executableName);

const haproxySocketPath =
  process.env.HAPROXY_SOCKET ??
  (process.platform === 'win32'
    ? path.join(generatedDirectory, 'haproxy.sock')
    : '/run/kitsunegate/haproxy.sock');

fs.mkdirSync(generatedDirectory, { recursive: true });

function executablePath() {
  if (process.env.XRAY_BIN) return path.resolve(process.env.XRAY_BIN);
  if (fs.existsSync(bundledExecutable)) return bundledExecutable;
  return null;
}

function haproxyExecutablePath() {
  if (process.env.HAPROXY_BIN) return path.resolve(process.env.HAPROXY_BIN);
  for (const candidate of ['/usr/sbin/haproxy', '/usr/local/sbin/haproxy']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function haproxyName(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function freshMetrics(initial = {}) {
  return {
    bytesIn: Number(initial.bytesIn ?? 0),
    bytesOut: Number(initial.bytesOut ?? 0),
    activeConnections: 0,
    totalConnections: Number(initial.totalConnections ?? 0),
    speedIn: 0,
    speedOut: 0,
    previousBytesIn: Number(initial.bytesIn ?? 0),
    previousBytesOut: Number(initial.bytesOut ?? 0),
    previousAt: Date.now(),
    nodeConnections: new Map(),
    roundRobin: 0,
  };
}

function logLevel(line) {
  if (/^\[(?:alert|emerg|crit)\]|has no server available/i.test(line)) return 'error';
  if (/\[warning\] core: Xray [\d.]+ started\s*$/i.test(line)) return 'info';
  const severity = /\[(debug|info|warning|error)\]/i.exec(line);
  if (severity) return severity[1].toLowerCase();
  if (/fatal|error/i.test(line)) return 'error';
  if (/warn/i.test(line)) return 'warning';
  if (/debug|trace/i.test(line)) return 'debug';
  return 'info';
}

class RelayRuntime {
  constructor() {
    this.coreProcess = null;
    this.haproxyProcess = null;
    this.servers = new Map();
    this.metrics = new Map();
    this.status = 'stopped';
    this.version = null;
    this.lastError = null;
    this.startedAt = null;
    this.queue = Promise.resolve();
    this.retired = new Set();
    this.healthTimer = null;
    this.sampleTimer = null;
    this.cleanupTimer = null;
    this.cleanupContinuation = null;
    this.maintenance = {
      cleanup: { lastSuccess: null, failures: 0, error: null },
      backup: { lastSuccess: null, failures: 0, error: null },
    };
    this.nextBackupCheck = 0;
    this.backupTask = null;
    this.sampling = false;
    this.lastProbeAt = new Map();
    this.selectedByGroup = new Map();
    this.routeUpdates = new Map();
    this.groupTests = new Map();
    this.nodeTests = new Map();
    this.speedQueue = Promise.resolve();
    this.speedCooldowns = new Map();
    this.speedNodes = new Set();
    this.speedGeneration = new AbortController();
    this.haproxyVersion = null;
    this.useHAProxy = false;
    this.lastMetricsErrorAt = 0;
    this.recoveryTimer = null;
    this.recoveryAttempts = [];
    this.lastExit = null;
  }

  writeLog(source, level, message) {
    const clean = String(message)
      .split(String.fromCharCode(27))
      .map((part, index) => (index ? part.replace(/^\[[0-9;]*m/, '') : part))
      .join('')
      .trim();
    if (!clean) return;
    try {
      addRuntimeLog(source, level, clean);
    } catch (error) {
      // Keep a failed log write from terminating the proxy supervisor.
      if (!this.lastLogFailure || Date.now() - this.lastLogFailure >= 30000) {
        this.lastLogFailure = Date.now();
        console.error(
          'Runtime log write failed:',
          error.code ?? 'storage unavailable',
        );
      }
    }
  }

  async start() {
    try {
      if (needsXrayMigration()) {
        const rejected = await inspectUpgrade(
          getRawStateForEngine(),
          executablePath(),
          generatedDirectory,
        );
        finishXrayMigration(rejected);
      }
      await this.reload('Application startup');
    } catch (error) {
      this.status = 'error';
      this.lastError = error.message;
      this.writeLog('engine', 'error', error.message);
    }
    this.healthTimer = setInterval(
      () =>
        void this.runScheduledHealthChecks().catch((error) => {
          this.writeLog(
            'engine',
            'error',
            `Scheduled health check failed: ${error.message}`,
          );
        }),
      5000,
    );
    this.applySettings();
    this.runMaintenance();
    this.cleanupTimer = setInterval(() => this.runMaintenance(), 60_000);
    void this.sampleTraffic().catch((error) =>
      this.writeLog(
        'engine',
        'error',
        `Traffic sampling failed: ${error.message}`,
      ),
    );
  }

  reportMaintenance(name, error, timestamp = new Date().toISOString()) {
    const status = this.maintenance[name];
    const previous = status.error;
    status.error = error;
    status.failures = error ? status.failures + 1 : 0;
    if (!error) status.lastSuccess = timestamp;
    if (previous === error) return;
    const message = error
      ? `Monitoring ${name} failed: ${error}`
      : `Monitoring ${name} recovered`;
    console.error(message);
    this.writeLog('engine', error ? 'error' : 'info', message);
  }

  runMaintenance() {
    this.runCleanup();
    if (this.backupTask || Date.now() < this.nextBackupCheck) return;
    this.startBackup();
  }

  runCleanup() {
    if (this.cleanupContinuation || this.stopping) return;
    try {
      if (cleanupMonitoringData()) {
        this.cleanupContinuation = setImmediate(() => {
          this.cleanupContinuation = null;
          this.runCleanup();
        });
      } else this.reportMaintenance('cleanup', null);
    } catch (error) {
      this.reportMaintenance('cleanup', error.message);
    }
  }

  startBackup() {
    const script = fileURLToPath(new URL('./backup.mjs', import.meta.url));
    this.backupTask = promisify(execFile)(process.execPath, [script, databasePath], {
      timeout: 15 * 60_000,
      windowsHide: true,
    }).then(({ stdout }) => {
      this.reportMaintenance('backup', null, stdout.trim());
      this.nextBackupCheck = Date.now() + 6 * 3600_000;
    }).catch((error) => {
      this.reportMaintenance('backup', error.stderr?.trim() || error.message);
      this.nextBackupCheck = Date.now() + 3600_000;
    }).finally(() => {
      this.backupTask = null;
    });
  }

  applySettings() {
    clearInterval(this.sampleTimer);
    const { metricsSampleIntervalSeconds } = getSettings();
    this.sampleTimer = setInterval(
      () =>
        void this.sampleTraffic().catch((error) => {
          this.writeLog(
            'engine',
            'error',
            `Traffic sampling failed: ${error.message}`,
          );
        }),
      metricsSampleIntervalSeconds * 1000,
    );
    return getSettings();
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.speedGeneration.abort(new Error('Proxy runtime stopped.'));
    clearInterval(this.healthTimer);
    clearInterval(this.sampleTimer);
    clearInterval(this.cleanupTimer);
    clearImmediate(this.cleanupContinuation);
    await this.backupTask;
    await this.queue;
    for (const entry of this.servers.values()) entry.server.close();
    this.servers.clear();
    const generations = [this.generation, ...this.retired];
    this.generation = null;
    this.retired.clear();
    await Promise.all(generations.map(discard));
    this.status = 'stopped';
  }

  groups(groupId) {
    const groups = getRoutingGroups(groupId);
    for (const group of groups)
      for (const node of group.nodes) {
        node.adapter_port =
          this.generation?.ports.get(node.id) ?? node.adapter_port;
      }
    return groups;
  }

  async retire(gen) {
    gen.retired = true;
    // A crashed core cannot finish any streams. Its surviving peer can
    // still hold a shared listening FD until the next traffic sample.
    // Close it now so a second failure cannot strand that listener.
    if (!alive(gen.core) || (gen.haproxy && !alive(gen.haproxy))) {
      await discard(gen).catch((error) =>
        this.writeLog('engine', 'warning', error.message),
      );
      return;
    }
    this.retired.add(gen);
    const finish = () => {
      if (this.retired.delete(gen))
        void discard(gen).catch((error) =>
          this.writeLog('engine', 'warning', error.message),
        );
    };
    gen.finish = finish;
    if (alive(gen.haproxy)) {
      gen.haproxy.once('exit', finish);
      // Stop accepting on the old frontends while retaining the statistics socket
      // until the last established stream has closed and its bytes are recorded.
      try {
        for (const id of gen.frontends) {
          const reply = await this.haproxyCommand(
            'shutdown frontend pool_' + haproxyName(id),
            2000,
            gen,
          );
          if (/error|unknown|can't|not found/i.test(reply))
            throw new Error(reply.trim());
        }
        gen.draining = true;
      } catch (error) {
        this.writeLog(
          'haproxy',
          'warning',
          'Could not collect draining counters: ' + error.message,
        );
        gen.haproxy.kill('SIGUSR1');
      }
    } else if (!gen.clients) finish();
  }

  // Serialize recovery with saves. A manual reload or a newer generation
  // supersedes the failed one, even if the timer has already fired.
  scheduleRecovery(failed) {
    if (this.stopping || failed !== this.generation || this.recoveryTimer) return;
    const delays = [1000, 3000, 10000, 30000, 60000];
    const now = Date.now();
    this.recoveryAttempts = this.recoveryAttempts.filter(at => now - at < 300000);
    const delay = delays[this.recoveryAttempts.length];
    if (!delay) {
      this.lastError = 'Automatic recovery stopped after repeated proxy failures. Review logs and reload the engine.';
      this.writeLog('engine', 'error', this.lastError);
      return;
    }
    this.recoveryTimer = setTimeout(() => {
      this.queue = this.queue.then(async () => {
        this.recoveryTimer = null;
        if (this.stopping || failed !== this.generation || this.status !== 'error') return;
        this.recoveryAttempts.push(Date.now());
        try {
          await this.apply('Automatic recovery', undefined, () => true);
          if (this.status === 'running') {
            this.writeLog('engine', 'warning', 'Proxy processes recovered after unexpected exit.');
          }
        } catch {
          // Core validation failures can contain credentials.
          this.writeLog('engine', 'error', 'Automatic recovery could not start the proxy processes.');
          this.scheduleRecovery(failed);
        }
      });
    }, delay);
    this.recoveryTimer.unref();
  }

  reload(reason, mutate, requiresReload = () => true) {
    const task = this.queue.then(() =>
      this.apply(reason, mutate, requiresReload),
    );
    this.queue = task.catch(() => {});
    return task;
  }

  async apply(reason, mutate, requiresReload) {
    if (this.stopping) throw new Error('Engine is shutting down.');
    // Stage the SQL mutation synchronously, snapshot its candidate, then release
    // the database before starting any asynchronous subprocess or listener work.
    let groups, settings, candidateResult;
    const previousSettings = getSettings();
    db.exec('SAVEPOINT candidate');
    try {
      candidateResult = mutate?.();
      settings = getSettings();
      if (requiresReload(previousSettings, settings))
        groups = getRawStateForEngine();
    } finally {
      db.exec('ROLLBACK TO candidate; RELEASE candidate');
    }
    const commit = () => {
      db.exec('BEGIN');
      try {
        const result = mutate?.();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    };
    if (!groups) return commit();
    const previous = this.generation;
    const balancer =
      process.env.KITSUNEGATE_BALANCER ?? process.env.RELAYDECK_BALANCER;
    const haproxyBinary =
      balancer === 'builtin' ? null : haproxyExecutablePath();
    if (balancer === 'haproxy' && !haproxyBinary)
      throw new Error('Required HAProxy binary is missing.');
    const choices = new Map();
    for (const group of groups) {
      if (group.enabled && group.mode === 'latency_best') {
        const choice = latencyChoice(group, this.selectedByGroup.get(group.id));
        choices.set(group.id, choice);
        group.latencyNodeId = choice?.id;
      }
    }
    const gen = await prepare(groups, {
      directory: generatedDirectory,
      socketPath: haproxySocketPath,
      binary: executablePath(),
      haproxyBinary,
      previous,
      drainingListener: () =>
        [...this.retired].findLast((g) => g.draining && alive(g.haproxy)),
      editedNodeId: candidateResult?.sourceType ? candidateResult.id : null,
      logLevel: settings.logLevel,
      log: (source, line, gen) => {
        if (source === 'haproxy' && handleRouteMessage(gen, line)) return;
        this.writeLog(source, logLevel(line), line);
      },
      onExit: (generation, source, code, signal, pid) => {
        if (this.generation === generation && !this.stopping) {
          this.speedGeneration.abort(new Error('Proxy runtime stopped.'));
          this.status = 'error';
          this.sampleGap = true;
          this.lastExit = {source, code, signal, at: new Date().toISOString()};
          const version = source === 'haproxy' ? generation.haproxyVersion : generation.version;
          this.lastError = `${source} pid=${pid} version=${version} exited code=${code} signal=${signal ?? 'none'}`;
          console.error(this.lastError);
          this.writeLog(source, 'error', this.lastError);
          this.scheduleRecovery(generation);
        }
      },
    });
    const listeners = new Map();
    const added = [];
    const changedRoutes = [];
    let result;
    try {
      if (!haproxyBinary)
        for (const group of groups.filter((g) => g.enabled)) {
          const key = group.listen_host + ':' + group.listen_port;
          let entry = this.servers.get(key);
          if (!entry) {
            entry = this.createGroupServer(group);
            added.push(entry);
            await listen(entry.server, group.listen_port, group.listen_host);
          }
          listeners.set(key, { entry, group });
        }
      if (!alive(gen.core) || (haproxyBinary && !alive(gen.haproxy)))
        throw new Error(
          'Configuration rejected: candidate core exited before activation.',
        );
      // The old generation can finish probes during asynchronous validation.
      // Reconcile changed health without waiting for the next network probe.
      if (previous && haproxyBinary) {
        const latest = new Map(
          getRoutingGroups().flatMap((group) =>
            group.nodes.map((node) => [node.id, node.health_status]),
          ),
        );
        for (const group of groups) {
          if (
            group.enabled &&
            group.nodes.some(
              (node) =>
                node.enabled &&
                latest.has(node.id) &&
                latest.get(node.id) !== node.health_status,
            )
          )
            changedRoutes.push(group.id);
        }
      }
      result = commit();
    } catch (error) {
      for (const entry of added) entry.server.close();
      await discard(gen);
      throw error;
    }
    for (const [key, entry] of this.servers)
      if (!listeners.has(key)) entry.server.close();
    this.servers.clear();
    for (const [key, { entry, group }] of listeners) {
      entry.group = group;
      this.servers.set(key, entry);
    }
    this.speedGeneration.abort(new Error('Proxy configuration changed. Run the speed test again.'));
    this.speedGeneration = new AbortController();
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.generation = gen;
    this.selectedByGroup = choices;
    pruneProbeSummaries(groups);
    const activeIds = new Set(gen.frontends);
    for (const id of this.lastProbeAt.keys())
      if (!activeIds.has(id)) this.lastProbeAt.delete(id);
    this.routeUpdates.clear();
    this.groupTests.clear();
    this.nodeTests.clear();
    this.coreProcess = gen.core;
    this.haproxyProcess = gen.haproxy;
    this.useHAProxy = !!haproxyBinary;
    this.version = gen.version;
    this.haproxyVersion = gen.haproxyVersion;
    this.metrics = new Map(
      groups
        .filter((g) => g.enabled)
        .map((g) => {
          const m =
            this.metrics.get(g.id) ??
            freshMetrics(getLatestTrafficTotals(g.id));
          return [g.id, m];
        }),
    );
    this.status = 'running';
    this.lastError = null;
    this.startedAt = new Date().toISOString();
    if (changedRoutes.length)
      await Promise.all(changedRoutes.map((id) => this.syncRoutes(id)));
    if (previous) await this.retire(previous);
    this.writeLog('engine', 'info', reason + ' applied.');
    void this.testAll().catch((error) =>
      this.writeLog('engine', 'warning', error.message),
    );
    return mutate ? result : this.getStatus();
  }

  createGroupServer(initialGroup) {
    const entry = { group: initialGroup };

    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      const group = entry.group,
        generation = this.generation,
        metrics = this.metrics.get(group.id);
      if (!generation || !metrics) {
        client.destroy();
        return;
      }
      const node = this.selectNode(group, metrics);
      if (!node) {
        this.writeLog(
          'balancer',
          'error',
          `${group.name} has no available nodes; rejected connection from ${client.remoteAddress ?? 'unknown'}.`,
        );
        client.destroy();
        return;
      }
      const upstream = net.createConnection({
        host: '127.0.0.1',
        port: node.adapter_port,
      });
      generation.clients++;
      metrics.activeConnections += 1;
      metrics.totalConnections += 1;
      metrics.nodeConnections.set(
        node.id,
        (metrics.nodeConnections.get(node.id) ?? 0) + 1,
      );
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        generation.clients--;
        if (generation.retired && !generation.clients) generation.finish();
        metrics.activeConnections = Math.max(0, metrics.activeConnections - 1);
        const remaining = (metrics.nodeConnections.get(node.id) ?? 1) - 1;
        if (remaining > 0) metrics.nodeConnections.set(node.id, remaining);
        else metrics.nodeConnections.delete(node.id);
      };
      client.on('data', (chunk) => {
        metrics.bytesIn += chunk.length;
      });
      upstream.on('data', (chunk) => {
        metrics.bytesOut += chunk.length;
      });
      upstream.on('error', (error) => {
        this.writeLog(
          'balancer',
          'error',
          `${group.name} → ${node.name} connection failed: ${error.message}`,
        );
        client.destroy();
      });
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => {
        if (!upstream.readableEnded) client.destroy();
        finish();
      });
      client.pipe(upstream);
      upstream.pipe(client);
    });
    server.on('error', (error) =>
      this.writeLog('balancer', 'error', error.message),
    );
    entry.server = server;
    return entry;
  }

  haproxyCommand(command, timeoutMs = 2000, generation = this.generation) {
    if (!this.useHAProxy || !this.haproxyProcess) return Promise.resolve('');
    return new Promise((resolve, reject) => {
      let output = '';
      const socket = net.createConnection({ path: generation.socket });
      const timeout = setTimeout(
        () => socket.destroy(new Error('HAProxy Runtime API timed out')),
        timeoutMs,
      );
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.end(`${command}\n`));
      socket.on('data', (chunk) => {
        output += chunk;
      });
      socket.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      socket.on('close', () => {
        clearTimeout(timeout);
        resolve(output);
      });
    });
  }

  async syncRoutes(groupId) {
    const generation = this.generation;
    const previous = this.routeUpdates.get(groupId) ?? Promise.resolve();
    const task = previous
      .then(async () => {
        if (generation !== this.generation || this.status !== 'running') return;
        const group = this.groups(groupId)[0];
        if (!group?.enabled) return;
        const latencyMode = group.mode === 'latency_best';
        const choice = latencyMode
          ? latencyChoice(group, this.selectedByGroup.get(groupId))
          : null;
        if (!this.useHAProxy) {
          if (latencyMode) this.selectedByGroup.set(groupId, choice);
          return;
        }
        const pool = 'pool_' + haproxyName(groupId);
        const nodes = group.nodes.filter(
          (node) =>
            node.enabled &&
            (group.mode !== 'fixed' || node.id === group.selected_node_id),
        );
        const allowed = nodes.filter(
          (node) =>
            node.health_status !== 'unhealthy' &&
            (!latencyMode || node.id === choice?.id),
        );
        const setEnabled = async (node, enabled) => {
          const command = enabled ? 'enable' : 'disable';
          const reply = await this.haproxyCommand(
            `${command} server ${pool}/${haproxyName(node.id)}`,
            2000,
            generation,
          );
          if (reply.trim()) throw new Error(reply.trim());
        };

        // Enabling a server starts HAProxy's checks. Keep the old healthy route
        // until HAProxy reports the replacement is accepting connections.
        const previousId = this.selectedByGroup.get(groupId)?.id;
        const from = nodes.find((node) => node.id === previousId);
        const to = allowed[0];
        const change =
          latencyMode &&
          from &&
          to &&
          from.id !== to.id &&
          from.health_status === 'healthy' &&
          to.health_status === 'healthy'
            ? plannedHandoff(
                generation,
                pool,
                haproxyName(from.id),
                haproxyName(to.id),
                (line) => this.writeLog('haproxy', 'warning', line),
                (lines) =>
                  addEvent({
                    groupId,
                    nodeId: to.id,
                    type: 'route.changed',
                    message: [
                      `Lowest latency: ${from.name} (${from.latency_ms} ms) → ${to.name} (${to.latency_ms} ms)`,
                      ...lines,
                    ].join('\n'),
                  }),
              )
            : null;
        let committed = false;
        try {
          // Only a healthy old route may stay in service while a replacement
          // starts. HAProxy's adapter check cannot detect an upstream failure.
          const failed = nodes.filter(
            (node) => node.health_status === 'unhealthy',
          );
          await Promise.all([
            ...allowed.map((node) => setEnabled(node, true)),
            ...failed.map((node) => setEnabled(node, false)),
          ]);
          if (latencyMode && choice && nodes.length > 1) {
            const stats = await this.haproxyCommand(
              'show stat',
              2000,
              generation,
            );
            const [header, ...rows] = stats.trim().split(/\r?\n/);
            const fields = header.replace(/^#\s*/, '').split(',');
            const ready = rows.some((row) => {
              const values = row.split(',');
              return (
                values[fields.indexOf('pxname')] === pool &&
                values[fields.indexOf('svname')] === haproxyName(choice.id) &&
                /^UP\b/.test(values[fields.indexOf('status')])
              );
            });
            if (!ready) return;
          }
          if (generation !== this.generation) return;
          change?.disabling();
          await Promise.all(
            nodes
              .filter(
                (node) =>
                  node.health_status !== 'unhealthy' && !allowed.includes(node),
              )
              .map((node) => setEnabled(node, false)),
          );
          if (latencyMode && generation === this.generation)
            this.selectedByGroup.set(groupId, choice);
          committed = generation === this.generation;
        } finally {
          if (committed) change?.commit();
          else change?.cancel();
        }
      })
      .catch((error) => {
        if (generation === this.generation)
          this.writeLog(
            'haproxy',
            'warning',
            `Route update failed for ${groupId}: ${error.message}`,
          );
      });
    this.routeUpdates.set(groupId, task);
    try {
      await task;
    } finally {
      if (this.routeUpdates.get(groupId) === task)
        this.routeUpdates.delete(groupId);
    }
  }

  async refreshHAProxyMetrics() {
    if (!this.useHAProxy || this.status !== 'running') return false;
    const current = this.generation;
    const connections = new Map();
    try {
      for (const gen of [current, ...this.retired]) {
        if (!gen.haproxy || (gen.retired && !gen.draining)) continue;
        const output = await this.haproxyCommand('show stat', 3000, gen);
        const sessions = parseHAProxyActiveSessionBytes(
          await this.haproxyCommand('show sess all', 3000, gen),
        );
        if (!output.trim())
          throw new Error('Empty HAProxy statistics response');
        const [header, ...lines] = output.trim().split(/\r?\n/);
        const col = Object.fromEntries(
          header
            .replace(/^#\s*/, '')
            .split(',')
            .map((key, i) => [key, i]),
        );
        let open = 0;
        for (const line of lines) {
          const fields = line.split(',');
          if (fields[col.svname] !== 'FRONTEND') continue;
          const proxy = fields[col.pxname],
            id = proxy.slice('pool_'.length);
          if (!proxy.startsWith('pool_')) continue;
          const active = Number(fields[col.scur]);
          open += active;
          connections.set(id, (connections.get(id) ?? 0) + active);
          const metrics = this.metrics.get(id);
          if (!metrics) continue;
          const inFlight = sessions.get(proxy);
          const prev = gen.counters.get(id) ?? {
            input: 0,
            output: 0,
            connections: 0,
          };
          const input = advanceMonotonicCounter(
            prev.input,
            Number(fields[col.bin]) + (inFlight?.bytesIn ?? 0),
          );
          const out = advanceMonotonicCounter(
            prev.output,
            Number(fields[col.bout]) + (inFlight?.bytesOut ?? 0),
          );
          const total = Number(fields[col.stot]);
          metrics.bytesIn += input.delta;
          metrics.bytesOut += out.delta;
          metrics.totalConnections += Math.max(0, total - prev.connections);
          gen.counters.set(id, {
            input: input.current,
            output: out.current,
            connections: total,
          });
        }
        if (gen.draining && !open) gen.finish();
      }
      if (current !== this.generation) return false;
      for (const [id, m] of this.metrics)
        m.activeConnections = connections.get(id) ?? 0;
      this.lastMetricsErrorAt = 0;
      return true;
    } catch (error) {
      if (
        !this.lastMetricsErrorAt ||
        Date.now() - this.lastMetricsErrorAt >= 30000
      ) {
        this.writeLog(
          'haproxy',
          'warning',
          'Failed to read statistics: ' + error.message,
        );
        this.lastMetricsErrorAt = Date.now();
      }
      return false;
    }
  }

  selectNode(group, metrics) {
    group = this.groups(group.id)[0] ?? group;
    const enabled = group.nodes.filter((node) => node.enabled);
    const candidates = enabled.filter(
      (node) => node.health_status !== 'unhealthy',
    );
    if (!candidates.length) return null;
    if (group.mode === 'fixed')
      return (
        candidates.find((node) => node.id === group.selected_node_id) ?? null
      );
    if (group.mode === 'fallback')
      return [...candidates].sort((a, b) => a.priority - b.priority)[0];
    if (group.mode === 'latency_best') {
      const previous = this.selectedByGroup.get(group.id);
      const current = candidates.find((node) => node.id === previous?.id);
      if (current) return current;
      const choice = latencyChoice(group, null);
      this.selectedByGroup.set(group.id, choice);
      return candidates.find((node) => node.id === choice?.id) ?? null;
    }
    if (group.algorithm === 'random') {
      const total = candidates.reduce((sum, node) => sum + node.weight, 0);
      let pick = Math.random() * total;
      return (
        candidates.find((node) => (pick -= node.weight) <= 0) ?? candidates[0]
      );
    }
    if (group.algorithm === 'roundrobin') {
      const total = candidates.reduce((sum, n) => sum + n.weight, 0);
      const slot = metrics.roundRobin % total;
      metrics.roundRobin = (slot + 1) % total;
      let end = 0;
      return candidates.find((n) => {
        end += n.weight;
        return slot < end;
      });
    }
    return [...candidates].sort(
      (a, b) =>
        ((metrics.nodeConnections.get(a.id) ?? 0) + 1) / a.weight -
        ((metrics.nodeConnections.get(b.id) ?? 0) + 1) / b.weight,
    )[0];
  }

  async measureSpeed(id, options, clientSignal) {
    const settings = speedOptions(options);
    const node = getNode(id);
    const port = this.generation?.ports.get(id);
    if (!port || !node.enabled || !alive(this.generation.core))
      throw Object.assign(new Error('The node has no active Xray adapter.'), { statusCode: 409 });
    if (this.speedNodes.has(id) || this.speedNodes.size >= 4)
      throw Object.assign(new Error('Speed test busy. Try again shortly.'), { statusCode: 409 });

    const signal = AbortSignal.any([clientSignal, this.speedGeneration.signal, AbortSignal.timeout(85000)]);
    this.speedNodes.add(id);
    const run = this.speedQueue.then(async () => {
      signal.throwIfAborted();
      const measurements = await measureNodeSpeed(port, settings, signal, {
        cooldowns: this.speedCooldowns,
      });
      return { nodeId: id, source: settings.source, ...measurements };
    }).finally(() => this.speedNodes.delete(id));
    this.speedQueue = run.catch(() => {});
    return run;
  }

  async testNode(id, sync = true, draft, knownGroup, scheduled = false) {
    const group = knownGroup ?? this.groups(getNode(id).groupId)[0];
    if (draft) return this.probeNode(group, id, draft);
    let pending = this.nodeTests.get(id);
    if (!pending) {
      pending = this.probeNode(group, id, undefined, scheduled).finally(() => {
        if (this.nodeTests.get(id) === pending) this.nodeTests.delete(id);
      });
      this.nodeTests.set(id, pending);
    }
    const result = await pending;
    if (sync) await this.syncRoutes(group.id);
    return result;
  }

  async probeNode(group, id, draft, scheduled = false) {
    const generation = this.generation;
    const node = group?.nodes.find((item) => item.id === id);
    if (!group || !node) throw new Error('Node not found.');
    // A save can replace or delete this node while its probe is in flight.
    const checkedNode = getNode(id);
    const options = draft ?? group;
    if (
      !group.enabled ||
      !node.enabled ||
      !generation?.ports.has(id) ||
      !alive(generation.core)
    )
      return {
        ...checkedNode,
        probe: {
          ok: false,
          statusCode: null,
          latencyMs: null,
          url: options.probe_urls[0],
          error:
            !group.enabled || !node.enabled
              ? 'Group or node is disabled'
              : 'Xray adapter is unavailable',
        },
      };
    let probe;
    const attempts = [];
    for (const probeUrl of options.probe_urls) {
      probe = await probeThroughNode(
        node,
        probeUrl,
        options.probe_timeout,
      );
      attempts.push(probe);
      if (probe.ok) break;
    }
    if (generation !== this.generation || !alive(generation.core) || draft)
      return { ...checkedNode, probe: { ...probe, attempts } };
    const error = !probe.ok && attempts.length > 1
      ? attempts.map((attempt, i) => 'target ' + (i + 1) + ': ' + attempt.error).join(' · ')
      : probe.error;
    return recordNodeHealth(id, { ...probe, error, attempts }, scheduled);
  }

  async testGroup(id, draft, scheduled = false) {
    if (draft) return this.performGroupTest(id, draft);
    if (this.groupTests.has(id)) return this.groupTests.get(id);
    const pending = this.performGroupTest(id, undefined, scheduled).finally(
      () => this.groupTests.get(id) === pending && this.groupTests.delete(id),
    );
    this.groupTests.set(id, pending);
    return pending;
  }

  async performGroupTest(id, draft, scheduled = false) {
    const generation = this.generation;
    const group = this.groups(id)[0];
    if (!group) throw new Error('Proxy group not found.');
    const started = Date.now();
    const settled = await Promise.allSettled(
      group.nodes
        .filter((node) => node.enabled)
        .map((node) => this.testNode(node.id, false, draft, group, scheduled)),
    );
    if (!draft && generation === this.generation) await this.syncRoutes(id);
    const results = settled.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    return {
      groupId: id,
      groupName: group.name,
      durationMs: Date.now() - started,
      probeUrl: (draft ?? group).probe_urls.join(' · '),
      results,
    };
  }

  async testAll() {
    const groups = getRoutingGroups().filter((group) => group.enabled);
    return Promise.all(groups.map((group) => this.testGroup(group.id)));
  }

  async runScheduledHealthChecks() {
    if (this.status !== 'running') return;
    const now = Date.now();
    for (const group of getRoutingGroups().filter((item) => item.enabled)) {
      const last = this.lastProbeAt.get(group.id) ?? 0;
      if (now - last >= group.probe_interval * 1000) {
        this.lastProbeAt.set(group.id, now);
        void this.testGroup(group.id, undefined, true).catch((error) => {
          this.writeLog(
            'engine',
            'error',
            `Scheduled check for proxy group “${group.name}” failed: ${error.message}`,
          );
        });
      }
    }
  }

  async sampleTraffic() {
    if (this.sampling) return;
    this.sampling = true;
    try {
      if (
        this.status !== 'running' ||
        (this.useHAProxy && (await this.refreshHAProxyMetrics()) === false)
      ) {
        this.sampleGap = true;
        return;
      }
      const timestamp = Date.now();
      const samples = [];
      for (const [groupId, metrics] of this.metrics) {
        const intervalMs = Math.max(100, timestamp - metrics.previousAt);
        const seconds = intervalMs / 1000;
        const speedIn =
          Math.max(0, metrics.bytesIn - metrics.previousBytesIn) / seconds;
        const speedOut =
          Math.max(0, metrics.bytesOut - metrics.previousBytesOut) / seconds;
        samples.push({ groupId, metrics, intervalMs, speedIn, speedOut });
      }
      if (!this.sampleGap)
        addTrafficSamples(samples, new Date(timestamp).toISOString());
      for (const { metrics, speedIn, speedOut, intervalMs } of samples) {
        metrics.speedIn = speedIn;
        metrics.speedOut = speedOut;
        metrics.previousBytesIn = metrics.bytesIn;
        metrics.previousBytesOut = metrics.bytesOut;
        metrics.previousAt = timestamp;
        metrics.intervalMs = intervalMs;
      }
      this.sampleGap = false;
    } finally {
      this.sampling = false;
    }
  }

  getMetrics() {
    return Object.fromEntries(
      [...this.metrics].map(([groupId, value]) => [
        groupId,
        {
          bytesIn: value.bytesIn,
          bytesOut: value.bytesOut,
          speedIn: value.speedIn,
          speedOut: value.speedOut,
          activeConnections: value.activeConnections,
          totalConnections: value.totalConnections,
        },
      ]),
    );
  }

  getStatus() {
    return {
      status: this.status,
      mode: this.status === 'running' ? 'real' : 'unavailable',
      xray: this.status === 'running',
      haproxy: this.status === 'running' && this.useHAProxy,
      balancer:
        this.status === 'running'
          ? this.useHAProxy
            ? 'haproxy'
            : 'builtin'
          : null,
      version: this.version,
      haproxyVersion: this.haproxyVersion,
      startedAt: this.startedAt,
      lastError: this.lastError,
      maintenance: this.maintenance,
      lastExit: this.lastExit,
      recoveryPending: Boolean(this.recoveryTimer),
      configPath: this.generation?.coreFile ?? null,
    };
  }
}

export const runtime = new RelayRuntime();
