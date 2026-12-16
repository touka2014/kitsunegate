// Only pair messages produced by this generation's own healthy latency handoff.
// A failed command, a different backend or a real outage must stay visible.
export function plannedHandoff(generation, pool, from, to, log, record) {
  const pending = (generation.handoffs ??= new Set());
  const lines = [];
  let disabling = false;
  let completed = false;
  const change = {
    accept(line) {
      const message = line.replace(/^\[WARNING\]\s+\(\d+\)\s+:\s+/, '');
      const up =
        message ===
        'Server ' +
          pool +
          '/' +
          to +
          ' is UP/READY (leaving forced maintenance).';
      const down =
        disabling &&
        message.startsWith(
          'Server ' + pool + '/' + from + ' is going DOWN for maintenance. ',
        ) &&
        /maintenance\. [1-9]\d* active and \d+ backup servers left\. \d+ sessions active, \d+ requeued, \d+ remaining in queue\.$/.test(
          message,
        );
      if ((!up && !down) || lines.some((entry) => entry.up === up))
        return false;
      lines.push({ up, line });
      if (completed && lines.length === 2) finish();
      return true;
    },
    disabling() {
      disabling = true;
    },
    commit() {
      completed = true;
      if (lines.length === 2) finish();
      else timer = setTimeout(finish, 500).unref();
    },
    cancel: finish,
  };
  pending.add(change);
  let timer;
  function finish() {
    if (!pending.delete(change)) return;
    clearTimeout(timer);
    if (completed) {
      try {
        record(lines.length === 2 ? lines.map((entry) => entry.line) : []);
        if (lines.length === 2) return;
      } catch {
        log('Could not record the route change.');
      }
    }
    for (const { line } of lines) log(line);
  }
  return change;
}

export function handleRouteMessage(generation, line) {
  for (const change of generation?.handoffs ?? []) {
    if (change.accept(line.trim())) return true;
  }
  return false;
}
