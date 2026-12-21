package com.lendflow.app.feature.payments.receipt

import android.content.Context
import android.graphics.Bitmap
import com.lendflow.app.ui.components.renderPdf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

// Full documents (agreements, payment records, reports) on a Bluetooth thermal printer: each PDF page is drawn,
// cropped to its content, fitted to the roll width and sent as an ESC/POS raster image (GS v 0).
// The same rule as src/features/printing/raster.ts on the web.

/** Printable dots across the roll at 203 dpi: 384 on 58 mm paper, 576 on 80 mm paper. */
fun rollDots(paper: Int): Int = if (paper == 80) 576 else 384

/**
 * ESC/POS bytes for one grey image ([gray] 0 = black … 255 = white, row by row, [width] x [height]), already as wide
 * as the roll. Floyd–Steinberg dithering keeps photos and signatures recognisable; text stays crisp. Sent in bands
 * of at most 128 rows, which every printer's buffer can take.
 */
fun escposRaster(gray: IntArray, width: Int, height: Int): ByteArray {
    require(gray.size == width * height)
    val bytesPerRow = (width + 7) / 8
    val err = FloatArray(width * height) { gray[it].toFloat() }
    val bits = ByteArray(bytesPerRow * height)
    for (y in 0 until height) {
        for (x in 0 until width) {
            val i = y * width + x
            val old = err[i]
            val black = old < 128f
            if (black) bits[y * bytesPerRow + x / 8] = (bits[y * bytesPerRow + x / 8].toInt() or (0x80 ushr (x % 8))).toByte()
            val e = old - if (black) 0f else 255f
            if (x + 1 < width) err[i + 1] += e * 7 / 16
            if (y + 1 < height) {
                if (x > 0) err[i + width - 1] += e * 3 / 16
                err[i + width] += e * 5 / 16
                if (x + 1 < width) err[i + width + 1] += e * 1 / 16
            }
        }
    }
    val out = ByteArrayOutputStream()
    var y = 0
    while (y < height) {
        val rows = minOf(128, height - y)
        out.write(byteArrayOf(0x1d, 0x76, 0x30, 0x00, (bytesPerRow and 0xff).toByte(), (bytesPerRow shr 8).toByte(), (rows and 0xff).toByte(), (rows shr 8).toByte()))
        out.write(bits, y * bytesPerRow, rows * bytesPerRow)
        y += rows
    }
    return out.toByteArray()
}

/** The box of non-white pixels (left, top, right, bottom), with a small margin; the whole image when it is blank. */
fun contentBounds(gray: IntArray, width: Int, height: Int, threshold: Int = 235, margin: Int = 6): IntArray {
    var l = width; var t = height; var r = -1; var b = -1
    for (y in 0 until height) for (x in 0 until width) {
        if (gray[y * width + x] < threshold) {
            if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y
        }
    }
    if (r < 0) return intArrayOf(0, 0, width, height)
    return intArrayOf(maxOf(0, l - margin), maxOf(0, t - margin), minOf(width, r + 1 + margin), minOf(height, b + 1 + margin))
}

private fun Bitmap.toGray(): IntArray {
    val px = IntArray(width * height)
    getPixels(px, 0, width, 0, 0, width, height)
    return IntArray(px.size) { i ->
        val c = px[i]
        val a = (c ushr 24) and 0xff
        val r = (c shr 16) and 0xff; val g = (c shr 8) and 0xff; val bl = c and 0xff
        val lum = (r * 299 + g * 587 + bl * 114) / 1000
        // transparent counts as white paper
        (lum * a + 255 * (255 - a)) / 255
    }
}

/** ESC/POS bytes that print every page of a PDF on the roll, one after the other, then feed and cut. */
suspend fun pdfEscPos(ctx: Context, pdf: ByteArray, paper: Int): ByteArray = withContext(Dispatchers.Default) {
    val dots = rollDots(paper)
    // drawn at about 2.5x the roll width, so cropping the margins still leaves enough detail
    val pages = renderPdf(ctx, pdf, maxWidthPx = dots * 5 / 2)
    val out = ByteArrayOutputStream()
    out.write(byteArrayOf(0x1b, 0x40)) // initialise
    out.write(byteArrayOf(0x1b, 0x61, 0x00))
    pages.forEachIndexed { n, page ->
        val g = page.toGray()
        val (l, t, r, b) = contentBounds(g, page.width, page.height).let { listOf(it[0], it[1], it[2], it[3]) }
        val cropped = Bitmap.createBitmap(page, l, t, (r - l).coerceAtLeast(1), (b - t).coerceAtLeast(1))
        val h = (cropped.height.toLong() * dots / cropped.width).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(cropped, dots, h, true)
        out.write(escposRaster(scaled.toGray(), dots, h))
        if (n < pages.lastIndex) out.write(byteArrayOf(0x1b, 0x64, 0x03)) // a little paper between pages
        if (scaled != cropped) scaled.recycle()
        if (cropped != page) cropped.recycle()
        page.recycle()
    }
    out.write(byteArrayOf(0x1b, 0x64, 0x04)) // feed so the tear-off clears the image
    out.write(byteArrayOf(0x1d, 0x56, 0x42, 0x00)) // partial cut (ignored by printers without a cutter)
    out.toByteArray()
}
