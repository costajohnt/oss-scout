/**
 * The `size`-long slice of `items` for rotation cursor `offset` (#324, #333):
 * run N starts at `N * size` and wraps, so consecutive runs walk the whole
 * list instead of re-reading the first `size` entries forever. Returns the
 * whole list when it already fits.
 */
export function rotatingWindow<T>(
  items: readonly T[],
  size: number,
  offset: number,
): T[] {
  if (items.length <= size) return [...items];
  const start = (offset * size) % items.length;
  return Array.from(
    { length: size },
    (_, i) => items[(start + i) % items.length] as T,
  );
}
