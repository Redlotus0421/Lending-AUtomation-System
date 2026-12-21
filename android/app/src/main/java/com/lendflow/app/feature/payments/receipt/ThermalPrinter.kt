package com.lendflow.app.feature.payments.receipt

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothSocket
import android.bluetooth.BluetoothStatusCodes
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import android.os.Build
import android.print.PrintAttributes
import android.print.PrintManager
import androidx.core.content.ContextCompat
import com.lendflow.app.util.PdfBytesPrintAdapter
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.UUID

// Native replacement for print.ts: receipts go to a thermal printer over Bluetooth Classic (SPP / RFCOMM,
// most cheap 58mm printers) or Bluetooth Low Energy (GATT, same service UUIDs as the web), or through
// Android's print framework as a PDF sized to the roll width.

class PrintError(message: String) : Exception(message)

enum class PrinterType { Classic, Ble }

data class SavedPrinter(val address: String, val type: PrinterType, val name: String)

/** Paper width and the last printer, kept on the device (localStorage on the web). */
object ReceiptPrefs {
    private const val FILE = "lendflow.receipt"
    private fun prefs(ctx: Context) = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun paper(ctx: Context): Int = if (prefs(ctx).getString("paper", "58") == "80") 80 else 58
    fun savePaper(ctx: Context, w: Int) = prefs(ctx).edit().putString("paper", w.toString()).apply()

    fun printer(ctx: Context): SavedPrinter? {
        val p = prefs(ctx)
        val address = p.getString("printer_address", null) ?: return null
        val type = if (p.getString("printer_type", "classic") == "ble") PrinterType.Ble else PrinterType.Classic
        return SavedPrinter(address, type, p.getString("printer_name", null) ?: "Bluetooth printer")
    }

    fun savePrinter(ctx: Context, s: SavedPrinter) = prefs(ctx).edit()
        .putString("printer_address", s.address)
        .putString("printer_type", if (s.type == PrinterType.Ble) "ble" else "classic")
        .putString("printer_name", s.name)
        .apply()

    fun forgetPrinter(ctx: Context) = prefs(ctx).edit().remove("printer_address").remove("printer_type").remove("printer_name").apply()
}

/** Service UUIDs used by common BLE thermal printers (generic 58/80mm, Goojprt, Xprinter, MTP, PT-210, etc.). */
val PRINTER_SERVICES: List<UUID> = listOf(
    "000018f0-0000-1000-8000-00805f9b34fb",
    "0000ff00-0000-1000-8000-00805f9b34fb",
    "0000ffe0-0000-1000-8000-00805f9b34fb",
    "0000fee7-0000-1000-8000-00805f9b34fb",
    "0000ae30-0000-1000-8000-00805f9b34fb",
    "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455",
).map(UUID::fromString)

/** Serial Port Profile — Bluetooth Classic printers. */
val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

private val PRINTER_NAME = Regex("print|pos|thermal|receipt|pt-?\\d|mtp|xp-|xprinter|gooj|rpp|mpt|zjiang|zj-|bluetooth printer|inner|peripage|phomemo|hprt|sunmi|bixolon|epson|star", RegexOption.IGNORE_CASE)

/** Looks like a receipt printer by its name or advertised services. */
fun looksLikePrinter(name: String?, services: List<UUID> = emptyList()): Boolean =
    services.any { it in PRINTER_SERVICES } || (name != null && PRINTER_NAME.containsMatchIn(name))

object Bt {
    fun adapter(ctx: Context): BluetoothAdapter? = ctx.getSystemService(BluetoothManager::class.java)?.adapter

    /** Runtime permissions needed to connect (and to scan for BLE printers when [scan]). */
    fun permissions(scan: Boolean): Array<String> = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
            if (scan) arrayOf(Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN) else arrayOf(Manifest.permission.BLUETOOTH_CONNECT)
        scan -> arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
        else -> emptyArray()
    }

    fun missing(ctx: Context, scan: Boolean): List<String> =
        permissions(scan).filter { ContextCompat.checkSelfPermission(ctx, it) != PackageManager.PERMISSION_GRANTED }

    @SuppressLint("MissingPermission")
    fun isEnabled(ctx: Context): Boolean = try { adapter(ctx)?.isEnabled == true } catch (_: SecurityException) { false }
}

/** Sends ESC/POS bytes to the registered Bluetooth printer through [PrinterHub], which keeps the connection. */
object ThermalPrinter {
    /** Prints [data] and returns the printer's name. */
    suspend fun print(ctx: Context, target: SavedPrinter, data: ByteArray): String = PrinterHub.print(ctx, target, data)

    /** Drops the connection (e.g. when switching printers); the hub connects to the registered printer again. */
    fun disconnect() = PrinterHub.printerChanged()
}

// ---------------------------------------------------------------------------
// System print: a PDF page exactly the roll width, through Android's print framework
// (any installed print service, a thermal-printer app such as RawBT, or Save as PDF).
// ---------------------------------------------------------------------------
private const val PT_PER_MM = 72f / 25.4f

/** One page as wide as the roll, as tall as the receipt, in a monospace face like the thermal printout. */
fun receiptPdfBytes(m: Slip, paper: Int): Pair<ByteArray, Float> {
    val lines = receiptLines(m, paper)
    val cols = columnsFor(paper)
    val pageW = paper * PT_PER_MM
    // printable width: ~48mm on 58mm rolls, ~72mm on 80mm rolls
    val bodyW = (if (paper == 58) 48f else 72f) * PT_PER_MM
    val left = (pageW - bodyW) / 2f
    val regular = Paint(Paint.ANTI_ALIAS_FLAG).apply { typeface = Typeface.MONOSPACE; color = Color.BLACK; textSize = 10f }
    val advance = regular.measureText("0") / 10f // width of one character per point of text size
    val size = bodyW / (cols * advance)
    regular.textSize = size
    val bold = Paint(regular).apply { typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD); isFakeBoldText = true }
    val lineH = size * 1.35f
    val top = 3f * PT_PER_MM
    val height = top * 2 + lines.sumOf { (if (it.big) lineH * 2 else lineH).toDouble() }.toFloat() + lineH * 2

    val doc = PdfDocument()
    val page = doc.startPage(PdfDocument.PageInfo.Builder(pageW.toInt().coerceAtLeast(1), height.toInt() + 1, 1).create())
    val canvas = page.canvas
    var y = top
    for (l in lines) {
        val h = if (l.big) lineH * 2 else lineH
        y += h
        val p = Paint(if (l.bold) bold else regular).apply { if (l.big) textSize = size * 2 }
        val w = p.measureText(l.text)
        val x = if (l.center) left + (bodyW - w) / 2f else left
        canvas.drawText(l.text, x, y - h * 0.25f, p)
    }
    doc.finishPage(page)
    val out = ByteArrayOutputStream()
    doc.writeTo(out)
    doc.close()
    return out.toByteArray() to height
}

/** Opens Android's print dialog with the receipt on a roll-sized page. */
fun printReceiptSystem(ctx: Context, m: Slip, paper: Int) {
    val (bytes, heightPt) = receiptPdfBytes(m, paper)
    val pm = ctx.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: throw PrintError("Printing is not available on this device.")
    val widthMils = (paper / 25.4 * 1000).toInt()
    val media = PrintAttributes.MediaSize("lendflow_roll_$paper", "$paper mm receipt roll", widthMils, (heightPt / 72f * 1000f).toInt().coerceAtLeast(widthMils))
    val attrs = PrintAttributes.Builder()
        .setMediaSize(media)
        .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
        .setColorMode(PrintAttributes.COLOR_MODE_MONOCHROME)
        .build()
    val name = "Receipt ${m.docNo}"
    pm.print(name, PdfBytesPrintAdapter(bytes, name), attrs)
}
