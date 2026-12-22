/**
 * Тривалість ISO 8601 з YouTube API → секунди: PT1H2M3S → 3723, P1DT2H → 93600.
 * null — тривалості немає або вона невідома ("P0D" у стрімів, що ще йдуть): нуль
 * зарахував би такий стрім до Shorts.
 */
export function parseIsoDuration(iso?: string | null): number | null {
  const m = iso?.trim().match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?)?$/);
  if (!m || m.slice(1).every(p => p === undefined)) return null;
  const [w, d, h, min, s] = m.slice(1).map(p => parseInt(p || '0'));
  return ((((w * 7 + d) * 24 + h) * 60 + min) * 60 + s) || null;
}
