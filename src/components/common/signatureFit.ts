import type { PointGroup } from 'signature_pad'

/**
 * The strokes moved and scaled so the signature fills a `width` x `height` area (keeping its shape),
 * leaving a margin. Used to carry a signature between the small pad and the full-screen one.
 */
export function fitStrokes(data: PointGroup[], width: number, height: number, margin = 0.12): PointGroup[] {
  const pts = data.flatMap((g) => g.points)
  if (!pts.length || width <= 0 || height <= 0) return data
  const minX = Math.min(...pts.map((p) => p.x)), maxX = Math.max(...pts.map((p) => p.x))
  const minY = Math.min(...pts.map((p) => p.y)), maxY = Math.max(...pts.map((p) => p.y))
  const bw = Math.max(maxX - minX, 1), bh = Math.max(maxY - minY, 1)
  const s = Math.min((width * (1 - 2 * margin)) / bw, (height * (1 - 2 * margin)) / bh)
  const ox = (width - bw * s) / 2 - minX * s
  const oy = (height - bh * s) / 2 - minY * s
  return data.map((g) => ({ ...g, points: g.points.map((p) => ({ ...p, x: p.x * s + ox, y: p.y * s + oy })) }))
}
