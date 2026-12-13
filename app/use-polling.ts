import { useCallback, useEffect, useRef } from 'react';

// One request per resource at a time. The next tick starts after completion,
// so a slow server cannot queue work or overwrite a newer manual refresh.
export function usePolling(
  load: (signal: AbortSignal, manual: boolean) => Promise<void>,
  intervalMs: number | null,
  refreshId = 0,
) {
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const schedule = useRef<((interval: number | null) => void) | null>(null);
  useEffect(() => {
    let interval: number | null = null;
    let timer: number | undefined;
    let current: AbortController | undefined;
    let loaded = false;
    function stop() {
      window.clearTimeout(timer);
      current?.abort();
    }
    async function run(manual = false) {
      stop();
      loaded = false;
      if (document.hidden && !manual) return;
      const controller = new AbortController();
      current = controller;
      try {
        await load(controller.signal, manual);
      } finally {
        if (!controller.signal.aborted) {
          loaded = true;
          if (!document.hidden && interval !== null)
            timer = window.setTimeout(run, interval);
        }
      }
    }
    function visibilityChanged() {
      if (document.hidden) stop();
      else if (!loaded || interval !== null) void run();
    }
    schedule.current = (next) => {
      interval = next;
      if (!loaded) return;
      window.clearTimeout(timer);
      if (!document.hidden && interval !== null)
        timer = window.setTimeout(run, interval);
    };
    refresh.current = () => run(true);
    document.addEventListener('visibilitychange', visibilityChanged);
    timer = window.setTimeout(run, 0);
    return () => {
      schedule.current = null;
      refresh.current = null;
      stop();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [load, refreshId]);

  useEffect(() => {
    schedule.current?.(intervalMs);
  }, [intervalMs, load, refreshId]);

  return useCallback(async () => {
    await refresh.current?.();
  }, []);
}
