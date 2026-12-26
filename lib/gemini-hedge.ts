/**
 * Protection against slow or stuck Gemini requests.
 *
 * Gemini sometimes leaves one request hanging for 10+ seconds while an identical
 * one returns in about 2 seconds. If a call has not answered after
 * HEDGE_AFTER_MS we start a second copy and use whichever answers first. Normal
 * calls never trigger it, so it costs no extra quota unless something is stuck.
 *
 * Set GEMINI_HEDGE_AFTER_MS in .env.local to change it (default 3500 ms).
 */
export const HEDGE_AFTER_MS = Number(process.env.GEMINI_HEDGE_AFTER_MS ?? process.env.BETA_HEDGE_AFTER_MS ?? 3500);

export function hedged<T>(label: string, make: () => Promise<T>, afterMs = HEDGE_AFTER_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t0 = Date.now();
    let settled = false;
    let launched = 0;
    let failed = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const launch = () => {
      launched++;
      make().then(
        (v) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (launched > 1) console.warn(`[gemini] ${label} answered after ${Date.now() - t0} ms (second attempt was needed)`);
          resolve(v);
        },
        (err) => {
          failed++;
          if (settled) return;
          if (launched < 2) {
            // First attempt failed outright: retry once straight away.
            if (timer) clearTimeout(timer);
            console.warn(`[gemini] ${label} failed, retrying once:`, String(err?.message ?? err).slice(0, 120));
            launch();
          } else if (failed >= launched) {
            settled = true;
            reject(err);
          }
        },
      );
    };

    launch();
    timer = setTimeout(() => {
      if (!settled && launched < 2) {
        console.warn(`[gemini] ${label} still waiting after ${afterMs} ms, starting a second attempt`);
        launch();
      }
    }, afterMs);
  });
}

/** Waits for `p`, but gives up after `ms` and returns `fallback` (errors also return the fallback). */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}