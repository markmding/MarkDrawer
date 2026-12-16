// MARK#EZVE.COM
/** Dev-only timing helpers. Stripped from release builds by `import.meta.env.DEV`. */

export function mark(name: string): void {
  if (!import.meta.env.DEV || typeof performance === 'undefined') return
  performance.mark(`markdrawer:${name}`)
}

export function debugTime<T>(label: string, fn: () => T): T {
  if (!import.meta.env.DEV || typeof performance === 'undefined') return fn()
  const start = performance.now()
  const result = fn()
  const elapsed = performance.now() - start
  // Only surface work that could actually be felt during typing.
  if (elapsed > 5) console.debug(`[markdrawer] ${label}: ${elapsed.toFixed(1)}ms`)
  return result
}

export function debugSince(name: string, startMark: string, endMark: string): void {
  if (!import.meta.env.DEV || typeof performance === 'undefined') return
  try {
    const measure = performance.getEntriesByName(`markdrawer:${name}`, 'measure')[0]
    if (measure) performance.clearMeasures(`markdrawer:${name}`)
    performance.measure(`markdrawer:${name}`, `markdrawer:${startMark}`, `markdrawer:${endMark}`)
    const entry = performance.getEntriesByName(`markdrawer:${name}`, 'measure')[0]
    console.debug(`[markdrawer] ${name}: ${entry.duration.toFixed(1)}ms`)
  } catch {
    // A missing mark is harmless in dev.
  }
}
