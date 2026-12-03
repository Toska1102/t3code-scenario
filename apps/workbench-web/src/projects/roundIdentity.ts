/**
 * Stable display ordinal for an archived round. Explicit values win, and a legacy row without
 * one anchors to the nearest explicit ordinal below it, so prepending new rounds never
 * renumbers history.
 */
export function roundOrdinalAt<R extends { readonly ordinal?: number | undefined }>(
  rounds: readonly R[],
  index: number,
): number {
  const explicit = rounds[index]?.ordinal;
  if (explicit !== undefined) return explicit;
  for (let below = index + 1; below < rounds.length; below += 1) {
    const anchor = rounds[below]?.ordinal;
    if (anchor !== undefined) return anchor + (below - index);
  }
  return rounds.length - index;
}

export function currentRoundOrdinal<R extends { readonly ordinal?: number | undefined }>(
  rounds: readonly R[],
): number {
  return rounds.length > 0 ? roundOrdinalAt(rounds, 0) + 1 : 1;
}
