function validWakeInterval(value) {
  return Number.isInteger(value) && value >= 30 && value <= 120;
}

export function resolveWakePolicy({ explicitStrategy, explicitInterval, hubConfig = {}, localConfig = {}, timeout }) {
  const strategy = hubConfig.codex_wake_strategy;
  const interval = hubConfig.codex_wake_interval_seconds;
  return {
    strategy: explicitStrategy
      ?? (strategy === 'quiet' || strategy === 'auto_finish' || strategy === 'notify'
        ? strategy
        : ['quiet', 'auto_finish', 'notify'].includes(localConfig.codex_wake_strategy) ? localConfig.codex_wake_strategy : 'auto_finish'),
    interval_seconds: explicitInterval
      ?? (validWakeInterval(interval)
        ? interval
        : validWakeInterval(localConfig.codex_wake_interval_seconds) ? localConfig.codex_wake_interval_seconds : 120),
    budget_seconds: timeout,
    deadline_ms: Date.now() + timeout * 1000,
  };
}

export function wakeWaitSeconds(interval, deadline, startedAt) {
  return Math.min(interval, Math.max(0, Math.floor((deadline - startedAt) / 1000)));
}

export function wakeWaitResult(view, { jobId, interval, seconds, startedAt, deadline, now }) {
  const pending = view.status === 'queued' || view.status === 'running';
  let reason;
  if (!view.id || !view.status) reason = 'result_unavailable';
  else if (pending && !seconds) reason = 'budget_exhausted';
  else if (pending && now - startedAt < seconds * 1000 - 100) reason = 'wait_returned_early';
  else if (pending && (seconds < interval || now >= deadline)) reason = 'budget_exhausted';
  return {
    ...view,
    id: view.id ?? jobId,
    wake_wait: {
      action: reason ? 'manual' : pending ? 'checkpoint' : 'finished',
      ...(reason && { reason }),
      elapsed_ms: now - startedAt,
    },
  };
}
