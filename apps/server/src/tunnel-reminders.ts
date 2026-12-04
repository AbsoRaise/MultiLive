const minuteMs = 60_000;
const thresholds = [10, 5, 4, 3, 2, 1];

export function scheduleTunnelReminders(expiresAt: number, notify: (minutes: number) => void) {
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function check() {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return;
    const minutes = Math.ceil(remaining / minuteMs);
    const previous = next;
    while (next < thresholds.length && minutes <= thresholds[next]) next++;
    if (next !== previous) notify(minutes);
    if (next < thresholds.length) timer = setTimeout(check, remaining - thresholds[next] * minuteMs).unref();
  }
  check();
  return () => clearTimeout(timer);
}
