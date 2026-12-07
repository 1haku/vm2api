// Shared inbound budget for the gateway and both slot kernels.
export const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024 * 1024

/** Accept stored JSON or a live snapshot; copy only scalar ingress metrics. */
export function normalizeRequestBodyMetrics(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { expected_bytes, received_bytes, read_ms, parse_ms, complete, error_code } = value
  if (expected_bytes != null && (!Number.isSafeInteger(expected_bytes) || expected_bytes < 0)) return null
  if (!Number.isSafeInteger(received_bytes) || received_bytes < 0) return null
  if (![read_ms, parse_ms].every((n) => Number.isFinite(n) && n >= 0)) return null
  if (typeof complete !== 'boolean' || (error_code != null && typeof error_code !== 'string')) return null
  return {
    expected_bytes: expected_bytes ?? null,
    received_bytes,
    read_ms,
    parse_ms,
    complete,
    error_code: error_code ?? null,
  }
}
