import { describe, expect, it } from 'vitest'
import { contentBounds, escposRaster, rollDots } from './raster'

describe('ESC/POS raster', () => {
  it('uses the roll width in dots', () => {
    expect([rollDots(58), rollDots(80)]).toEqual([384, 576])
  })
  it('turns black and white pixels into raster bits after a GS v 0 header', () => {
    const w = 16, h = 2
    const gray = Array.from({ length: w * h }, (_, i) => (i < 8 ? 0 : 255))
    const out = escposRaster(gray, w, h)
    expect([...out.slice(0, 8)]).toEqual([0x1d, 0x76, 0x30, 0x00, 2, 0, 2, 0])
    expect([...out.slice(8, 12)]).toEqual([0xff, 0x00, 0x00, 0x00])
  })
  it('sends tall images in bands of 128 rows', () => {
    const out = escposRaster(new Array(8 * 300).fill(255), 8, 300)
    expect(out.length).toBe(3 * 8 + 300)
    expect(out[8 + 128 + 8 + 128 + 6]).toBe(44)
  })
  it('dithers mid grey to about half the dots', () => {
    const w = 64, h = 64
    const out = escposRaster(new Array(w * h).fill(128), w, h)
    let black = 0
    for (const b of out.slice(8)) black += b.toString(2).split('1').length - 1
    expect(Math.abs(black - (w * h) / 2)).toBeLessThan(w * h * 0.08)
  })
  it('crops white margins (Android gives the same box)', () => {
    const w = 100, h = 50
    const gray = new Array(w * h).fill(255)
    for (let y = 10; y <= 20; y++) for (let x = 30; x <= 60; x++) gray[y * w + x] = 0
    expect(contentBounds(gray, w, h)).toEqual([24, 4, 67, 27])
    expect(contentBounds(new Array(w * h).fill(255), w, h)).toEqual([0, 0, w, h])
  })
})
