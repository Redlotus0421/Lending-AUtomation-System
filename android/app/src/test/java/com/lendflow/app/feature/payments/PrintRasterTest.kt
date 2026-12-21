package com.lendflow.app.feature.payments

import com.lendflow.app.feature.payments.receipt.contentBounds
import com.lendflow.app.feature.payments.receipt.escposRaster
import com.lendflow.app.feature.payments.receipt.rollDots
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class PrintRasterTest {
    @Test fun roll_widths_in_dots() {
        assertEquals(384, rollDots(58))
        assertEquals(576, rollDots(80))
    }

    @Test fun black_and_white_pixels_become_raster_bits_with_a_gs_v_0_header() {
        // 16 x 2: first row black on the left half, second row all white
        val w = 16; val h = 2
        val gray = IntArray(w * h) { i -> if (i < 8) 0 else 255 }
        val out = escposRaster(gray, w, h)
        assertArrayEquals(byteArrayOf(0x1d, 0x76, 0x30, 0x00, 2, 0, 2, 0), out.copyOfRange(0, 8))
        assertArrayEquals(byteArrayOf(0xff.toByte(), 0x00, 0x00, 0x00), out.copyOfRange(8, 12))
    }

    @Test fun tall_images_are_sent_in_bands_of_128_rows() {
        val w = 8; val h = 300
        val out = escposRaster(IntArray(w * h) { 255 }, w, h)
        // 3 bands (128 + 128 + 44 rows), each an 8-byte header plus one byte per row
        assertEquals(3 * 8 + 300, out.size)
        assertEquals(44, out[8 + 128 + 8 + 128 + 6].toInt())
    }

    @Test fun mid_grey_is_dithered_to_about_half_the_dots() {
        val w = 64; val h = 64
        val out = escposRaster(IntArray(w * h) { 128 }, w, h)
        val black = out.drop(8).sumOf { Integer.bitCount(it.toInt() and 0xff) }
        assertEquals(w * h / 2.0, black.toDouble(), w * h * 0.08)
    }

    @Test fun content_bounds_crop_the_white_margins() {
        val w = 100; val h = 50
        val gray = IntArray(w * h) { 255 }
        for (y in 10..20) for (x in 30..60) gray[y * w + x] = 0
        assertArrayEquals(intArrayOf(24, 4, 67, 27), contentBounds(gray, w, h))
        assertArrayEquals(intArrayOf(0, 0, w, h), contentBounds(IntArray(w * h) { 255 }, w, h))
    }
}
