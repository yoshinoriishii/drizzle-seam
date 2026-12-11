import type { GeneratedTokenMarker } from "./types.js"

export function validateGeneratedToken(
  value: string,
  spec: GeneratedTokenMarker,
): { ok: boolean; message?: string } {
  const opts = spec.options
  if (!opts) return { ok: true }

  if (opts.minLength !== undefined && value.length < opts.minLength) {
    return {
      ok: false,
      message: `token length ${value.length} < minLength ${opts.minLength}`,
    }
  }
  if (opts.maxLength !== undefined && value.length > opts.maxLength) {
    return {
      ok: false,
      message: `token length ${value.length} > maxLength ${opts.maxLength}`,
    }
  }
  if (opts.pattern !== undefined) {
    const re = new RegExp(opts.pattern)
    if (!re.test(value)) {
      return { ok: false, message: `token does not match pattern ${opts.pattern}` }
    }
  }
  return { ok: true }
}
