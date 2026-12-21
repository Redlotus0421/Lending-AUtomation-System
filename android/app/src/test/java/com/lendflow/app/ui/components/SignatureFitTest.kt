package com.lendflow.app.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Mirrors src/components/common/signatureFit.ts: carrying a signature between the inline and full-screen pads. */
class SignatureFitTest {
    private val eps = 0.01f

    private fun bounds(strokes: List<List<SigPoint>>): FloatArray {
        val p = strokes.flatten()
        return floatArrayOf(p.minOf { it.x }, p.minOf { it.y }, p.maxOf { it.x }, p.maxOf { it.y })
    }

    // a small signature in the top-left corner of a 300 x 120 pad: 100 wide, 40 tall
    private val small = listOf(
        listOf(SigPoint(10f, 20f), SigPoint(60f, 60f), SigPoint(110f, 20f)),
        listOf(SigPoint(30f, 40f), SigPoint(90f, 40f)),
    )

    @Test fun `small to large is scaled up, centred and keeps its shape`() {
        val out = fitStrokes(small, 1000f, 600f, 0.12f)
        val (x0, y0, x1, y1) = bounds(out).toList()
        // width limits: 1000 * 0.76 / 100 = 7.6x  (height would allow 600 * 0.76 / 40 = 11.4x)
        assertEquals(760f, x1 - x0, eps)
        assertEquals(304f, y1 - y0, eps)
        assertEquals(500f, (x0 + x1) / 2, eps)
        assertEquals(300f, (y0 + y1) / 2, eps)
        assertEquals(120f, x0, eps) // exactly the 12% margin on the limiting side
        // shape kept: every point maps by the same scale and offset
        val s = (x1 - x0) / 100f
        small.flatten().zip(out.flatten()).forEach { (a, b) ->
            assertEquals(x0 + (a.x - 10f) * s, b.x, eps)
            assertEquals(y0 + (a.y - 20f) * s, b.y, eps)
        }
        // same strokes, same point counts, same order
        assertEquals(small.map { it.size }, out.map { it.size })
    }

    @Test fun `large to small puts every point inside the pad with the margin`() {
        val large = listOf(
            listOf(SigPoint(80f, 300f), SigPoint(900f, 120f), SigPoint(1500f, 520f)),
            listOf(SigPoint(400f, 260f), SigPoint(1200f, 260f)),
        )
        val w = 340f
        val h = 220f
        val out = fitStrokes(large, w, h, 0.08f)
        out.flatten().forEach {
            assertTrue("x ${it.x}", it.x >= w * 0.08f - eps && it.x <= w * 0.92f + eps)
            assertTrue("y ${it.y}", it.y >= h * 0.08f - eps && it.y <= h * 0.92f + eps)
        }
        val (x0, y0, x1, y1) = bounds(out).toList()
        // aspect ratio of the original box (1420 x 400) is kept
        assertEquals(1420f / 400f, (x1 - x0) / (y1 - y0), 0.001f)
        assertEquals(w / 2, (x0 + x1) / 2, eps)
        assertEquals(h / 2, (y0 + y1) / 2, eps)
    }

    @Test fun `round trip inline to full screen and back lands in the same place`() {
        val big = fitStrokes(small, 1800f, 900f, 0.12f)
        val back = fitStrokes(big, 300f, 120f, 0.12f)
        val direct = bounds(fitStrokes(small, 300f, 120f, 0.12f))
        bounds(back).forEachIndexed { i, v -> assertEquals(direct[i], v, eps) }
    }

    @Test fun `empty input or an unsized pad is returned unchanged`() {
        val empty = emptyList<List<SigPoint>>()
        assertSame(empty, fitStrokes(empty, 800f, 400f))
        val noPoints = listOf(emptyList<SigPoint>())
        assertSame(noPoints, fitStrokes(noPoints, 800f, 400f))
        assertSame(small, fitStrokes(small, 0f, 400f))
        assertSame(small, fitStrokes(small, 800f, -1f))
    }

    @Test fun `a lone dot is centred, not thrown to a corner`() {
        val out = fitStrokes(listOf(listOf(SigPoint(5f, 5f))), 400f, 200f)
        assertEquals(SigPoint(200f, 100f), out.single().single())
    }

    @Test fun `export scale makes small signatures sharp and never shrinks or explodes`() {
        assertEquals(4f, exportScale(300f, 60f), eps) // 400 / 60 = 6.7, capped at 4
        assertEquals(2f, exportScale(600f, 200f), eps) // reaches 400 px tall
        assertEquals(1f, exportScale(900f, 500f), eps) // already tall enough
        assertEquals(2400f / 1200f, exportScale(1200f, 100f), eps) // width cap 2400 px
        assertEquals(1f, exportScale(3000f, 100f), eps) // never below 1x
        assertEquals(1f, exportScale(0f, 0f), eps)
    }
}
