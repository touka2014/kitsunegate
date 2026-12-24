import test from 'node:test';
import assert from 'node:assert/strict';
import { latencyChoice } from './latency.mjs';
import { renderHAProxyConfig } from './engine.mjs';

function group() {
  return {
    id: 'pool',
    enabled: true,
    mode: 'latency_best',
    latency_tolerance: 100,
    selected_node_id: 'slow',
    nodes: [
      { id: 'slow', enabled: true, latency_ms: 450, last_checked_at: '1' },
      { id: 'fast', enabled: true, latency_ms: 200, last_checked_at: '1' },
    ],
  };
}

test('latency selection requires fresh consecutive wins and dwell, with immediate failover', () => {
  const g = group();
  const [slow, fast] = g.nodes;
  let choice = latencyChoice(g, { id: slow.id, since: 0 }, 10000);
  assert.equal(choice.id, slow.id);
  assert.equal(latencyChoice(g, choice, 61000).id, slow.id);
  fast.last_checked_at = '2';
  choice = latencyChoice(g, choice, 30000);
  assert.equal(choice.id, slow.id);
  fast.latency_ms = 350;
  choice = latencyChoice(g, choice, 60000);
  fast.latency_ms = 200;
  fast.last_checked_at = '3';
  choice = latencyChoice(g, choice, 75000);
  assert.equal(choice.id, slow.id);
  fast.last_checked_at = '4';
  choice = latencyChoice(g, choice, 90000);
  assert.equal(choice.id, fast.id);
  fast.health_status = 'unhealthy';
  assert.equal(latencyChoice(g, choice, 90001).id, slow.id);
  slow.health_status = 'unhealthy';
  assert.equal(latencyChoice(g, choice), null);
});

test('selection stays within eligible nodes and initial ranking ignores failed samples', () => {
  let seed = 20261216;
  const pick = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  for (let i = 0; i < 10000; i++) {
    const nodes = Array.from({ length: pick(12) }, (_, id) => ({
      id: String(id),
      enabled: !!pick(2),
      health_status: ['unknown', 'healthy', 'unhealthy'][pick(3)],
      consecutive_failure: pick(2),
      latency_ms: pick(3) ? pick(1000) : null,
      last_checked_at: '1',
    }));
    const eligible = nodes.filter(
      (n) => n.enabled && n.health_status !== 'unhealthy',
    );
    const group = { nodes, latency_tolerance: 100 };
    const selected = latencyChoice(
      group,
      { id: String(pick(12)), since: 0 },
      65000,
    );
    if (!eligible.length) assert.equal(selected, null);
    else assert.ok(eligible.some((n) => n.id === selected.id));
    const ranked = eligible.filter(
      (n) => !n.consecutive_failure && n.latency_ms !== null,
    );
    if (ranked.length) {
      ranked.sort((a, b) => a.latency_ms - b.latency_ms);
      assert.equal(latencyChoice(group, null).id, ranked[0].id);
    }
  }
});

test('an isolated timeout does not bypass the fall threshold or dwell time', () => {
  const g = group();
  const [active, alternate] = g.nodes;
  active.health_status = 'healthy';
  active.latency_ms = null;
  const previous = { id: active.id, since: 100, challenger: alternate.id, wins: 1 };
  const waiting = latencyChoice(g, previous, 101);
  assert.deepEqual(waiting, { id: active.id, since: 100 });
  active.health_status = 'unhealthy';
  assert.equal(latencyChoice(g, waiting, 102).id, alternate.id);
});

test('latency listeners initially serve only the chosen node, independent of fixed mode', () => {
  const config = renderHAProxyConfig([group()]);
  assert.match(config, /server slow .* disabled/);
  assert.doesNotMatch(config, /server fast .* (disabled|backup)/);
});

test('a fast HTTP failure breaks a winning streak without bypassing the fall threshold', () => {
  const g = group();
  const [current, candidate] = g.nodes;
  current.health_status = candidate.health_status = 'healthy';
  let choice = latencyChoice(g, { id: current.id, since: 0 }, 80000);
  candidate.consecutive_failure = 1;
  candidate.latency_ms = 5;
  candidate.last_checked_at = '2';
  choice = latencyChoice(g, choice, 90000);
  assert.deepEqual(choice, { id: current.id, since: 0 });
  candidate.consecutive_failure = 0;
  candidate.last_checked_at = '3';
  choice = latencyChoice(g, choice, 100000);
  assert.equal(choice.id, current.id);
  current.consecutive_failure = 1;
  candidate.last_checked_at = '4';
  assert.equal(latencyChoice(g, choice, 110000).id, current.id);
  current.health_status = 'unhealthy';
  assert.equal(latencyChoice(g, choice, 110000).id, candidate.id);
});
