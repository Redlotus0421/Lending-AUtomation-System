package com.lendflow.app.feature.payments.receipt

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bluetooth
import androidx.compose.material.icons.filled.PictureAsPdf
import androidx.compose.material.icons.filled.Print
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.ui.components.AppDialog
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.Spinner
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.printPdf
import kotlinx.coroutines.launch

/** Something to print: a thermal receipt, or a full document as a PDF (agreement, payment record, report). */
sealed class PrintJob(val title: String) {
    class Receipt(title: String, val slip: Slip) : PrintJob(title)
    class Pdf(title: String, val load: suspend () -> ByteArray) : PrintJob(title)
}

/** Opens the print popup from anywhere: Printing.open(PrintJob…). It is shown by [PrintHost]. */
object Printing {
    var job by mutableStateOf<PrintJob?>(null)
        private set
    fun open(j: PrintJob) { job = j }
    fun close() { job = null }
    /** paper width, shared by the popup and the receipt previews */
    var paper by mutableIntStateOf(0)
}

/** Placed once at the root of the app. */
@Composable
fun PrintHost() {
    val j = Printing.job ?: return
    PrintDialog(j) { Printing.close() }
}

/**
 * The print popup: the registered Bluetooth printer and whether it is connected, the paper width, and the two ways
 * to print — over Bluetooth, or as a PDF through Android's print dialog (any print service, or Save as PDF).
 */
@Composable
fun PrintDialog(job: PrintJob, onDismiss: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val gate = rememberBluetoothGate()
    val status by PrinterHub.status.collectAsState()
    var saved by remember { mutableStateOf(ReceiptPrefs.printer(ctx)) }
    if (Printing.paper == 0) Printing.paper = ReceiptPrefs.paper(ctx)
    val paper = Printing.paper
    var busy by remember { mutableStateOf<String?>(null) }
    var pickerOpen by remember { mutableStateOf(false) }
    val hasBt = remember { Bt.adapter(ctx) != null }

    // check the printer again whenever the popup opens (it may have been turned on since)
    LaunchedEffect(Unit) { PrinterHub.init(ctx); PrinterHub.onForeground() }
    LaunchedEffect(status) { saved = ReceiptPrefs.printer(ctx) }

    fun bluetooth(target: SavedPrinter) {
        busy = "bt"
        scope.launch {
            try {
                val bytes = when (job) {
                    is PrintJob.Receipt -> escposBytes(job.slip, paper)
                    is PrintJob.Pdf -> pdfEscPos(ctx, job.load(), paper)
                }
                val name = ThermalPrinter.print(ctx, target, bytes)
                Toasts.success("Sent to $name")
                onDismiss()
            } catch (e: Exception) {
                Toasts.error(e.message?.ifBlank { null } ?: "It could not be printed")
            } finally {
                busy = null
            }
        }
    }
    fun testPrint() {
        gate.ensure(scan = false) {
            val s = ReceiptPrefs.printer(ctx) ?: run { pickerOpen = true; return@ensure }
            busy = "test"
            scope.launch {
                try {
                    val when_ = java.text.SimpleDateFormat("MMM d, yyyy h:mm a", java.util.Locale.US).format(java.util.Date())
                    val text = "\u001b@\u001ba\u0001\u001bE\u0001LendFlow test print\n\u001bE\u0000${s.name}\n$when_\n$paper mm paper\n\n\n\n"
                    val name = ThermalPrinter.print(ctx, s, text.toByteArray(Charsets.US_ASCII) + byteArrayOf(0x1d, 0x56, 0x42, 0x00))
                    Toasts.success("Test sent to $name")
                } catch (e: Exception) {
                    Toasts.error(e.message?.ifBlank { null } ?: "The test could not be printed")
                } finally { busy = null }
            }
        }
    }
    fun printBluetooth() {
        gate.ensure(scan = false) {
            PrinterHub.nudge()
            val s = ReceiptPrefs.printer(ctx)
            if (s == null) pickerOpen = true else bluetooth(s)
        }
    }
    fun printPdfWay() {
        when (job) {
            is PrintJob.Receipt -> {
                try { printReceiptSystem(ctx, job.slip, paper); onDismiss() }
                catch (e: Exception) { Toasts.error(e.message ?: "The print dialog could not be opened") }
            }
            is PrintJob.Pdf -> {
                busy = "pdf"
                scope.launch {
                    try { printPdf(ctx, job.title, job.load()); onDismiss() }
                    catch (e: Exception) { Toasts.error(e.message ?: "The print dialog could not be opened") }
                    finally { busy = null }
                }
            }
        }
    }

    AppDialog(
        title = "Print",
        onDismiss = { if (busy == null) onDismiss() },
        description = job.title,
        maxWidth = 460.dp,
        footer = { Btn("Cancel", { if (busy == null) onDismiss() }, variant = BtnVariant.Outline) },
    ) {
        if (hasBt) {
            PrinterStatusCard(status, saved, onChoose = { gate.ensure(scan = false) { pickerOpen = true } }, onFix = { gate.ensure(scan = false) { PrinterHub.nudge() } })
            if (saved != null) {
                Btn(if (busy == "test") "Printing test…" else "Test print", { testPrint() }, Modifier.fillMaxWidth(), variant = BtnVariant.Ghost,
                    icon = Icons.Default.Print, small = true, loading = busy == "test", enabled = busy == null)
            }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Paper width", Modifier.weight(1f), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = LF.MutedForeground)
            Row(Modifier.clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Border, RoundedCornerShape(8.dp)).padding(2.dp)) {
                listOf(58, 80).forEach { w ->
                    val sel = paper == w
                    Box(
                        Modifier.clip(RoundedCornerShape(6.dp)).background(if (sel) LF.Navy else Color.Transparent)
                            .clickable { Printing.paper = w; ReceiptPrefs.savePaper(ctx, w) }.heightIn(min = 40.dp).padding(horizontal = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) { Text("$w mm", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = if (sel) Color.White else LF.Slate600) }
                }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (hasBt) {
                Btn(
                    if (busy == "bt") "Printing…" else "Print via Bluetooth", { printBluetooth() }, Modifier.fillMaxWidth().height(52.dp),
                    icon = Icons.Default.Bluetooth, loading = busy == "bt", enabled = busy == null,
                )
            }
            Btn(
                "Print / Save as PDF", { printPdfWay() }, Modifier.fillMaxWidth().height(52.dp),
                variant = if (hasBt) BtnVariant.Outline else BtnVariant.Primary, icon = Icons.Default.PictureAsPdf,
                loading = busy == "pdf", enabled = busy == null,
            )
        }
        if (job is PrintJob.Pdf && hasBt) {
            Text("On a receipt printer the pages are shrunk to the roll width. For a full-size page, use Print / Save as PDF.",
                fontSize = 12.sp, color = LF.MutedForeground)
        }
    }

    if (pickerOpen) {
        PrinterPickerDialog(
            gate = gate,
            current = saved,
            onDismiss = { pickerOpen = false },
            onPick = { p ->
                pickerOpen = false
                ReceiptPrefs.savePrinter(ctx, p)
                saved = p
                PrinterHub.printerChanged()
            },
        )
    }
}

@Composable
private fun PrinterStatusCard(status: PrinterStatus, saved: SavedPrinter?, onChoose: () -> Unit, onFix: () -> Unit) {
    val (dot, line) = when (status) {
        is PrinterStatus.Connected -> LF.Green600 to "Connected — ready to print"
        is PrinterStatus.Connecting -> LF.Amber600 to "Connecting…"
        is PrinterStatus.Offline -> LF.Slate400 to "Not found. Turn the printer on — it connects by itself."
        PrinterStatus.BluetoothOff -> LF.Slate400 to "Bluetooth is off on this device."
        PrinterStatus.NeedsPermission -> LF.Amber600 to "LendFlow needs permission to use Bluetooth."
        PrinterStatus.NoBluetooth -> LF.Slate400 to "This device has no Bluetooth."
        PrinterStatus.None -> LF.Slate400 to "No printer chosen yet."
    }
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Slate50).border(1.dp, LF.Border, RoundedCornerShape(12.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Default.Print, null, Modifier.size(22.dp), tint = LF.Navy)
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(saved?.name ?: "Bluetooth printer", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (status is PrinterStatus.Connecting) Spinner(10.dp) else Box(Modifier.size(8.dp).clip(CircleShape).background(dot))
                Spacer(Modifier.width(6.dp))
                Text(line, fontSize = 12.sp, color = LF.MutedForeground)
            }
        }
        Spacer(Modifier.width(8.dp))
        when (status) {
            PrinterStatus.BluetoothOff -> Btn("Turn on", onFix, variant = BtnVariant.Outline, small = true)
            PrinterStatus.NeedsPermission -> Btn("Allow", onFix, variant = BtnVariant.Outline, small = true)
            PrinterStatus.NoBluetooth -> {}
            else -> Btn(if (saved == null) "Choose" else "Change", onChoose, variant = BtnVariant.Outline, small = true)
        }
    }
}
