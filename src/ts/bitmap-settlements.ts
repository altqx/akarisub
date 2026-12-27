export interface ClosableBitmap {
  close(): void
}

export const collectSettledBitmaps = <T extends ClosableBitmap>(
  results: readonly PromiseSettledResult<T>[]
): T[] | null => {
  const bitmaps: T[] = []
  let failed = false

  for (const result of results) {
    if (result.status === 'fulfilled') {
      bitmaps.push(result.value)
    } else {
      failed = true
    }
  }

  if (!failed) return bitmaps

  for (const bitmap of bitmaps) bitmap.close()
  return null
}
