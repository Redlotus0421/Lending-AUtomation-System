package com.lendflow.app.feature.payments

import com.lendflow.app.util.labelWithNumber
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.filled.Print
import androidx.compose.material.icons.filled.Undo
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.PaymentsService
import com.lendflow.app.data.Row
import com.lendflow.app.data.bool
import com.lendflow.app.data.has
import com.lendflow.app.data.int
import com.lendflow.app.data.num
import com.lendflow.app.data.obj
import com.lendflow.app.data.objOrFirst
import com.lendflow.app.data.objs
import com.lendflow.app.data.readable
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.feature.payments.receipt.ReceiptCard
import com.lendflow.app.feature.payments.receipt.ReceiptDialog
import com.lendflow.app.feature.payments.receipt.ReceiptPrefs
import com.lendflow.app.feature.payments.receipt.receiptPdfBytes
import com.lendflow.app.feature.payments.receipt.rememberPaymentSlip
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.ConfirmDialog
import com.lendflow.app.ui.components.ErrorState
import com.lendflow.app.ui.components.LinkText
import com.lendflow.app.ui.components.LoanStatusBadge
import com.lendflow.app.ui.components.Notice
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.Panel
import com.lendflow.app.ui.components.Pill
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.components.WidthClass
import com.lendflow.app.ui.components.card
import com.lendflow.app.ui.components.isCompact
import com.lendflow.app.ui.components.rememberDownloader
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.components.saveToDownloads
import com.lendflow.app.ui.components.widthClass
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Tone
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.fmtDateTime
import com.lendflow.app.util.peso
import com.lendflow.app.util.titleCase
import kotlinx.coroutines.launch

// Port of src/features/payments/PaymentDetailPage.tsx

@Composable
fun PaymentDetailScreen(id: String) {
    val q = rememberLoad(id) { PaymentsService.get(id) }
    val p = q.data
    when {
        q.initialLoading -> PageLoader()
        q.error != null || p == null -> ErrorState(q.error ?: "Payment not found", onRetry = q.reload)
        else -> PaymentDetail(p)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PaymentDetail(p: Row) {
    val router = LocalRouter.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val auth by AppState.state.collectAsState()
    val download = rememberDownloader()
    var reverseOpen by remember { mutableStateOf(false) }
    var thermalOpen by remember { mutableStateOf(false) }

    val id = p.str("id")
    val receipt = p.receiptOf()
    val allocations = p.objs("payment_allocations").sortedWith(
        compareBy<Row> { if (it.bool("is_reversal")) 1 else 0 }.thenBy { it.objOrFirst("loan_installments")?.int("installment_no") ?: 0 },
    )
    val reversed = p.str("status") == "reversed"
    val r = receipt?.obj("data") ?: com.lendflow.app.data.EmptyRow
    val loanNo = labelWithNumber(p.obj("loans"))
    val pn = p.str("payment_number")

    // the same receipt as on Record payment and in Records, for printing and for the PDF
    val slip = rememberPaymentSlip(id)
    fun savePdf() {
        val m = slip ?: return
        try {
            saveToDownloads(ctx, "Receipt ${m.docNo.ifBlank { pn }}.pdf", receiptPdfBytes(m, ReceiptPrefs.paper(ctx)).first, "application/pdf")
        } catch (e: Exception) {
            Toasts.error(e.readable())
        }
    }
    fun openProof() {
        val path = p.str("proof_path")
        scope.launch {
            try {
                val url = PaymentsService.proofUrl(path)
                val ext = path.substringAfterLast('.', "").lowercase()
                val mime = when (ext) { "pdf" -> "application/pdf"; "png" -> "image/png"; "webp" -> "image/webp"; "heic" -> "image/heic"; else -> "image/jpeg" }
                download(url, path.substringAfterLast('/'), mime, false)
            } catch (e: Exception) {
                Toasts.error(e.readable())
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        // header
        Column(Modifier.fillMaxWidth()) {
            Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable { router.back() }.padding(vertical = 4.dp, horizontal = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(14.dp), tint = LF.MutedForeground)
                Spacer(Modifier.width(4.dp))
                Text("Back", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = LF.MutedForeground)
            }
            Spacer(Modifier.height(6.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(pn, style = MaterialTheme.typography.headlineSmall, color = LF.Foreground)
                PostedPill(p.str("status"))
            }
            Spacer(Modifier.height(4.dp))
            FlowRow {
                Text("${if (p.bool("is_migrated")) "Paid before LendFlow" else "Receipt ${receipt?.strOrNull("receipt_number") ?: "—"}"} · ${p.obj("borrowers").str("full_name")} · ", fontSize = 14.sp, color = LF.MutedForeground)
                LinkText(loanNo, { router.go("/loans/${p.str("loan_id")}") })
            }
            Spacer(Modifier.height(12.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn("Print receipt", { thermalOpen = true }, variant = BtnVariant.Outline, icon = Icons.Default.Print, enabled = receipt != null)
                Btn("Download PDF", { savePdf() }, variant = BtnVariant.Outline, icon = Icons.Default.Download, enabled = slip != null)
                if (auth.can("payments.reverse") && !reversed && !p.bool("is_migrated")) {
                    Btn("Reverse", { reverseOpen = true }, variant = BtnVariant.Outline, icon = Icons.Default.Undo)
                }
            }
        }

        if (reversed) {
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Red50).border(1.dp, LF.Red200, RoundedCornerShape(12.dp)).padding(16.dp)) {
                Icon(Icons.Default.GppMaybe, null, Modifier.size(20.dp), tint = LF.Red800)
                Spacer(Modifier.width(12.dp))
                Column {
                    Text("This payment was reversed on ${fmtDateTime(p.strOrNull("reversed_at"))}.", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = LF.Red800)
                    Text("Reason: ${p.str("reversal_reason")}", fontSize = 14.sp, color = LF.Red800, modifier = Modifier.padding(top = 2.dp))
                    Text("The original entries are preserved; offsetting reversal entries restored the installment and loan balances. The receipt is void.",
                        fontSize = 12.sp, color = LF.Red800.copy(alpha = 0.8f), modifier = Modifier.padding(top = 4.dp))
                }
            }
        }

        val details: @Composable () -> Unit = {
            Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
                Panel(title = "Payment details") {
                    val items = listOf<Pair<String, @Composable () -> Unit>>(
                        "Amount" to { Text(peso(p.num("amount")), fontSize = 16.sp, fontWeight = FontWeight.Medium) },
                        "Payment date" to { V(fmtDate(p.str("payment_date"), "long")) },
                        "Type" to { V(if (p.str("method") == "renewal") "Renewal settlement" else if (p.str("payment_type") == "settlement") "Early settlement" else "Regular") },
                        "Method" to { V(titleCase(p.str("method"))) },
                        "Reference" to { V(p.strOrNull("reference_no")?.ifBlank { null } ?: "—") },
                        "Loan" to {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                LinkText(loanNo, { router.go("/loans/${p.str("loan_id")}") })
                                p.obj("loans").strOrNull("status")?.let { LoanStatusBadge(it) }
                            }
                        },
                        "Borrower" to { LinkText(p.obj("borrowers").str("full_name"), { router.go("/borrowers/${p.str("borrower_id")}") }) },
                        "Received by" to { V(r.strOrNull("collector_name") ?: "—") },
                        "Recorded" to { V("${fmtDateTime(p.strOrNull("created_at"))}${r.strOrNull("recorded_by")?.let { " by $it" } ?: ""}") },
                        "Balance after payment" to { V(if (p.has("balance_after")) peso(p.num("balance_after")) else "—") },
                    ) + (if (!p.strOrNull("notes").isNullOrBlank()) listOf<Pair<String, @Composable () -> Unit>>("Notes" to { V(p.str("notes")) }) else emptyList())
                    val cols = if (isCompact()) 2 else 3
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        items.chunked(cols).forEach { row ->
                            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                                row.forEach { (label, value) ->
                                    Column(Modifier.weight(1f)) {
                                        Text(label, fontSize = 12.sp, color = LF.MutedForeground)
                                        Box(Modifier.padding(top = 2.dp)) { value() }
                                    }
                                }
                                repeat(cols - row.size) { Spacer(Modifier.weight(1f)) }
                            }
                        }
                    }
                    if (!p.strOrNull("proof_path").isNullOrBlank()) {
                        Spacer(Modifier.height(16.dp))
                        Btn("View proof of payment", { openProof() }, variant = BtnVariant.Outline, icon = Icons.Default.AttachFile, small = true)
                    }
                }

                Panel(title = "Allocation by installment", description = "How the payment was applied, following the loan's allocation order", contentPadding = 0.dp) {
                    AllocationTable(p, allocations)
                }
            }
        }
        val receiptBox: @Composable () -> Unit = {
            if (receipt != null) {
                // the receipt as it was issued: the same one as on Record payment and in Records
                Column(Modifier.fillMaxWidth().card().padding(16.dp)) { ReceiptCard(id, onClose = null) }
            } else {
                Panel(title = "Receipt") { Text("No receipt was issued for this payment.", fontSize = 14.sp, color = LF.MutedForeground) }
            }
        }

        if (widthClass() == WidthClass.Expanded) {
            Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                Box(Modifier.weight(1f)) { details() }
                Box(Modifier.width(420.dp)) { receiptBox() }
            }
        } else {
            details()
            receiptBox()
        }
    }

    if (reverseOpen) {
        ConfirmDialog(
            title = "Reverse $pn?",
            onDismiss = { reverseOpen = false },
            onConfirm = { reason -> PaymentsService.reverse(id, reason) },
            message = "This posts offsetting entries for ${peso(p.num("amount"))}, restores the installment and loan balances, and voids receipt ${receipt?.strOrNull("receipt_number") ?: ""}. Nothing is deleted.",
            confirmText = "Reverse payment",
            destructive = true,
            reasonLabel = "Reason for reversal",
            successMessage = "$pn reversed",
            extra = {
                Notice("Only the most recent payment on a loan can be reversed (last in, first out). To correct an older payment, reverse the later payments first, then re-record them.", Tone.amber)
            },
        )
    }
    if (thermalOpen) ReceiptDialog(id, reprint = true, onClose = { thermalOpen = false })
}

@Composable
private fun V(text: String) = Text(text, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = LF.Foreground)

@Composable
private fun AllocationTable(p: Row, allocations: List<Row>) {
    val widths = listOf(200.dp, 90.dp, 90.dp, 90.dp, 100.dp, 90.dp, 100.dp)
    Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
        Column(Modifier.widthIn(min = 620.dp)) {
            @Composable
            fun cells(values: List<@Composable () -> Unit>, bg: Color = Color.Transparent) {
                Row(Modifier.fillMaxWidth().background(bg).padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    values.forEachIndexed { i, v ->
                        Box(Modifier.width(widths[i]).padding(horizontal = if (i == 0 || i == values.lastIndex) 16.dp else 12.dp),
                            contentAlignment = if (i == 0) Alignment.CenterStart else Alignment.CenterEnd) { v() }
                    }
                }
            }
            val head = listOf("Installment", "Penalty", "Charges", "Interest", "Principal", "Rebate", "Total")
            cells(head.map { h -> { Text(h.uppercase(), fontSize = 11.sp, fontWeight = FontWeight.Medium, color = LF.MutedForeground, letterSpacing = 0.4.sp) } })
            HorizontalDivider(color = LF.Border)
            allocations.forEach { a ->
                val rev = a.bool("is_reversal")
                val fg = if (rev) LF.Red800 else LF.Foreground
                val inst = a.objOrFirst("loan_installments")
                val nums = listOf("penalty_amount", "charges_amount", "interest_amount", "principal_amount", "interest_rebate").map { a.num(it) }
                cells(
                    listOf<@Composable () -> Unit>({
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("#${inst.str("installment_no")}", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = fg)
                            Text("  due ${fmtDate(inst.strOrNull("due_date"))}", fontSize = 12.sp, color = LF.MutedForeground)
                            if (rev) { Spacer(Modifier.width(6.dp)); Pill("Reversal", Tone.red) }
                        }
                    }) + nums.map { v -> { Text(peso(v), fontSize = 14.sp, color = if (v == 0.0) LF.MutedForeground else fg) } } +
                        listOf<@Composable () -> Unit>({ Text(peso(a.num("total_amount")), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = fg) }),
                    if (rev) LF.Red50.copy(alpha = 0.5f) else Color.Transparent,
                )
                HorizontalDivider(color = LF.Border)
            }
            val totals = listOf("penalty_applied", "charges_applied", "interest_applied", "principal_applied", "interest_rebated", "amount")
            cells(
                listOf<@Composable () -> Unit>({ Text("Applied (original)", fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }) +
                    totals.map { k -> { Text(peso(p.num(k)), fontSize = 14.sp, fontWeight = FontWeight.SemiBold) } },
                LF.Slate50,
            )
        }
    }
}

@Suppress("unused") private fun ColumnScope.keep() = Unit
