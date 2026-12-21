package com.lendflow.app.ui.components

import kotlin.math.max
import kotlin.math.min

/** A point of a signature stroke, in pixels of the pad it was drawn on. Plain Kotlin so the fitting math is unit-testable. */
data class SigPoint(val x: Float, val y: Float)

/**
 * The strokes moved and scaled so the signature fills a [width] x [height] area (keeping its shape),
 * leaving [margin] (a fraction of each side) free around it. Used to carry a signature between the
 * inline pad and the full-screen one. Port of src/components/common/signatureFit.ts.
 */
fun fitStrokes(strokes: List<List<SigPoint>>, width: Float, height: Float, margin: Float = 0.12f): List<List<SigPoint>> {
    val pts = strokes.flatten()
    if (pts.isEmpty() || width <= 0f || height <= 0f) return strokes
    val minX = pts.minOf { it.x }
    val maxX = pts.maxOf { it.x }
    val minY = pts.minOf { it.y }
    val maxY = pts.maxOf { it.y }
    val bw = max(maxX - minX, 1f)
    val bh = max(maxY - minY, 1f)
    val s = min(width * (1 - 2 * margin) / bw, height * (1 - 2 * margin) / bh)
    // centred on the middle of the signature's box (also right for a lone dot or a flat line)
    val ox = width / 2 - (minX + maxX) / 2 * s
    val oy = height / 2 - (minY + maxY) / 2 * s
    return strokes.map { g -> g.map { SigPoint(it.x * s + ox, it.y * s + oy) } }
}

/**
 * How much larger than the pad's pixels the exported PNG is drawn: enough that the signature is at least
 * [EXPORT_MIN_HEIGHT] px tall (sharp at ~48 pt in the PDF), at most 4x and [EXPORT_MAX_WIDTH] px wide.
 */
fun exportScale(boxW: Float, boxH: Float): Float {
    if (boxW <= 0f || boxH <= 0f) return 1f
    val want = max(1f, min(4f, EXPORT_MIN_HEIGHT / boxH))
    return max(1f, min(want, EXPORT_MAX_WIDTH / boxW))
}

private const val EXPORT_MIN_HEIGHT = 400f
private const val EXPORT_MAX_WIDTH = 2400f
