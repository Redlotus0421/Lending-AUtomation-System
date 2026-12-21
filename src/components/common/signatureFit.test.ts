import { describe, expect, it } from 'vitest'
import type { PointGroup } from 'signature_pad'
import { fitStrokes } from './signatureFit'

const group = (pts: [number, number][]): PointGroup => ({
  penColor: '#000', dotSize: 0, minWidth: 1, maxWidth: 3, velocityFilterWeight: 0.6, compositeOperation: 'source-over',
  points: pts.map(([x, y], i) => ({ x, y, pressure: 0.5, time: i * 10 })),
} as PointGroup)

describe('fitStrokes', () => {
  it('scales a small signature up to fill the large pad, keeping its shape and centred', () => {
    const out = fitStrokes([group([[10, 10], [110, 30]])], 1000, 500, 0.1)
    const [a, b] = out[0].points
    // 100 x 20 box: width-limited at 800 px → scale 8
    expect(b.x - a.x).toBeCloseTo(800)
    expect(b.y - a.y).toBeCloseTo(160)
    expect((a.x + b.x) / 2).toBeCloseTo(500)
    expect((a.y + b.y) / 2).toBeCloseTo(250)
    // the time of each point is kept (stroke width follows the drawing speed)
    expect(out[0].points.map((p) => p.time)).toEqual([0, 10])
  })
  it('shrinks a large signature into the small pad without cutting it', () => {
    const out = fitStrokes([group([[0, 0], [900, 300]]), group([[450, 150]])], 600, 220, 0.08)
    const pts = out.flatMap((g) => g.points)
    for (const p of pts) {
      expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(600)
      expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(220)
    }
    expect(out).toHaveLength(2)
  })
  it('leaves an empty signature alone', () => {
    expect(fitStrokes([], 100, 100)).toEqual([])
  })
})
