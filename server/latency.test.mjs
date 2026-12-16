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
