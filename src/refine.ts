/**
 * Refinement: shrink a declared cell's set to the observed point.
 *
 * A column whose last write came from an ANCESTOR layer describes state that
 * was realized earlier (inserted by setup or verified by a previous step) —
 * its set already collapsed to the point recorded in `Observations`, so the
 * verification compares against that point. A column written by the definition's
 * OWN layer is the current step's expectation — its declared rule stands, and
 * observations are used only for row identity.
 *
 * Definitions without layers (hand-built fixtures, JSON payloads) keep their
 * declared cells — the safe direction.
 */

import type { ManifestCell, ManifestDefinition } from "./types.js"
import { currentLayerId, lastWriteFor } from "./layers.js"
import type { Observations } from "./observe.js"

export function refineCell(
  definition: ManifestDefinition,
  observations: Observations,
  entryKey: string,
  column: string,
  declared: ManifestCell,
): ManifestCell {
  const ownLayerId = currentLayerId(definition)
  const lastWrite = lastWriteFor(definition, entryKey, column)

  if (!ownLayerId || !lastWrite || lastWrite.layerId === ownLayerId) {
    return declared
  }

  const observed = observations.value(entryKey, column)
  if (!observed.found) return declared
  return observed.value as ManifestCell
}
