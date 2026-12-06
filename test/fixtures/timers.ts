// A stand-in for `setTimeout` of node:timers/promises, for
// `jest.mock('node:timers/promises', ...)`: Jest's fake timers do not reach
// that module, only the global timers this one is built on.
export function setTimeout<T>(
  ms: number,
  value?: T,
  options: { signal?: AbortSignal } = {},
): Promise<T | undefined> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = global.setTimeout(() => resolve(value), ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
}
