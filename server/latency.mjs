// A failed route is replaced immediately. A faster route must win two
// separate probes and respect the minimum time on the current route.
export function latencyChoice(group, previous, now = Date.now()) {
  const available = group.nodes.filter(
    (node) => node.enabled && node.health_status !== 'unhealthy',
  );
  // An unexpected HTTP status still has an elapsed time. It cannot win.
  const latency = (node) =>
    node.consecutive_failure > 0 ? Infinity : (node.latency_ms ?? Infinity);
  const best = available.reduce(
    (winner, node) =>
      !winner || latency(node) < latency(winner) ? node : winner,
    null,
  );
  if (!best) return null;
  const current = available.find((node) => node.id === previous?.id);
  // A single timeout clears the latest latency before the fall threshold.
  // It is neither a fresh win for a challenger nor a confirmed failure.
  if (current?.health_status === 'healthy' && latency(current) === Infinity)
    return { id: current.id, since: previous.since };
  if (!current || (latency(current) === Infinity && latency(best) !== Infinity))
    return { id: best.id, since: now };
  if (
    best === current ||
    latency(current) <= latency(best) + group.latency_tolerance
  )
    return { id: current.id, since: previous.since };
  const repeated = previous.challenger === best.id;
  const fresh = previous.sample !== best.last_checked_at;
  const wins = repeated ? previous.wins + Number(fresh) : 1;
  if (fresh && wins >= 2 && now - previous.since >= 60_000)
    return { id: best.id, since: now };
  return {
    id: current.id,
    since: previous.since,
    challenger: best.id,
    sample: best.last_checked_at,
    wins,
  };
}
