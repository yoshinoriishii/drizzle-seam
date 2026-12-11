/**
 * Layer helpers.
 *
 * An `ManifestDefinition` built by the builders carries its authored
 * change-sets as `layers` (see `./types.ts`): ancestry first, own delta
 * last. These helpers answer the two questions the engine needs:
 *
 * - which commit is the definition's own delta (`currentLayerId`),
 * - which commit last constrained a given column (`lastWriteFor`).
 *
 * During verification, a column whose last write came from an ANCESTOR layer is
 * refined with the observed runtime value (the set collapsed when the
 * ancestor's row was inserted); a column written by the CURRENT layer keeps
 * its declared rule — the step expects that the value changed.
 */

import { randomUUID } from "node:crypto"
import type { ManifestDefinition, ManifestLayer, ManifestLayerWrite } from "./types.js"

export function newLayerId(): string {
  return randomUUID()
}

export function definitionLayers(definition: ManifestDefinition): ReadonlyArray<ManifestLayer> {
  return definition.layers ?? []
}

/** Id of the definition's own delta (the top layer). */
export function currentLayerId(definition: ManifestDefinition): string | undefined {
  return definition.layers?.at(-1)?.id
}

/** Commit position of the definition's own delta within its builder chain. */
export function currentCommitIndex(definition: ManifestDefinition): number | undefined {
  return definition.layers?.at(-1)?.commitIndex
}

/**
 * Entry keys the definition's own delta (top layer) wrote. `undefined` when
 * the definition carries no layers (hand-built) — callers must then treat
 * every entry as delta.
 */
export function currentLayerEntryKeys(definition: ManifestDefinition): Set<string> | undefined {
  const top = definition.layers?.at(-1)
  if (!top) return undefined
  return new Set(top.writes.map((write) => write.entry))
}

export interface LayerWriteRef {
  readonly layerId: string
  readonly source: ManifestLayerWrite["source"]
}

/** The most recent layer write covering `(entryKey, column)`, if any. */
export function lastWriteFor(
  definition: ManifestDefinition,
  entryKey: string,
  column: string,
): LayerWriteRef | undefined {
  const layers = definition.layers
  if (!layers) return undefined
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]
    for (let j = layer.writes.length - 1; j >= 0; j--) {
      const write = layer.writes[j]
      if (write.entry === entryKey && write.columns.includes(column)) {
        return { layerId: layer.id, source: write.source }
      }
    }
  }
  return undefined
}

/**
 * Full write history per column, oldest write first, keyed by
 * `${entryKey}.${column}` — a serialization shape for visualizing which
 * layer wrote each column.
 */
export function columnHistories(
  definition: ManifestDefinition,
): Map<string, Array<{ buildId: string; source: ManifestLayerWrite["source"] }>> {
  const out = new Map<string, Array<{ buildId: string; source: ManifestLayerWrite["source"] }>>()
  for (const layer of definitionLayers(definition)) {
    for (const write of layer.writes) {
      for (const column of write.columns) {
        const key = `${write.entry}.${column}`
        const history = out.get(key) ?? []
        history.push({ buildId: layer.id, source: write.source })
        out.set(key, history)
      }
    }
  }
  return out
}

/** Return `layers` with `commitIndex` stamped onto the top layer. */
export function withCommitIndexOnTop(
  layers: ReadonlyArray<ManifestLayer>,
  commitIndex: number,
): ReadonlyArray<ManifestLayer> {
  const top = layers.at(-1)
  if (!top) return layers
  return [...layers.slice(0, -1), { ...top, commitIndex }]
}
