package com.lendflow.app.feature.loans.simplified

// Port of src/features/loans/simplified/shared.tsx

import com.lendflow.app.data.has
import com.lendflow.app.util.Tone
import com.lendflow.app.ui.components.Pill
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Arrangement
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.str
import com.lendflow.app.data.objs
import com.lendflow.app.data.obj
import com.lendflow.app.data.num
import com.lendflow.app.data.Row
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallReceived
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.peso

/** "Monthly payment", "Weekly payment", … */
fun paymentLabel(freq: String?): String = when (freq) {
    "semimonthly" -> "Semi-monthly payment"
    "weekly" -> "Weekly payment"
    "daily" -> "Daily payment"
    else -> "Monthly payment"
}

fun termUnit(freq: String?, n: Int = 2): String {
    val one = when (freq) { "semimonthly" -> "payment"; "weekly" -> "week"; "daily" -> "day"; else -> "month" }
    return if (n == 1) one else "${one}s"
}

/** Line-by-line computation of the amount actually handed to the borrower. */
@Composable
fun NetReleaseTable(
    principal: Double,
    deductedCharges: Double,
    previousBalance: Double,
    netRelease: Double,
    modifier: Modifier = Modifier,
    previousLabel: String? = null,
    footnote: String? = null,
) {
    val rows = mutableListOf(Triple("New loan principal", principal, false))
    if (deductedCharges > 0) rows += Triple("Less: fees & charges deducted", deductedCharges, true)
    if (previousBalance > 0) rows += Triple(previousLabel ?: "Less: renewed loan balance", previousBalance, true)
    val shape = RoundedCornerShape(12.dp)
    Column(modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape).background(Color.White)) {
        rows.forEach { (label, amount, minus) ->
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f).padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    // ArrowDownRight
                    if (minus) Icon(Icons.AutoMirrored.Filled.CallReceived, null, Modifier.size(14.dp).rotate(-90f), tint = LF.Red500)
                    Text(label, Modifier.padding(start = if (minus) 6.dp else 0.dp), fontSize = 14.sp, color = LF.MutedForeground)
                }
                Text((if (minus) "− " else "") + peso(amount), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = if (minus) LF.Red600 else LF.Foreground, textAlign = TextAlign.End)
            }
            HorizontalDivider(color = LF.Border)
        }
        Row(Modifier.fillMaxWidth().background(LF.Navy).padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Net amount released", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
            Text(peso(netRelease), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
        }
        if (footnote != null) {
            HorizontalDivider(color = LF.Border)
            Text(footnote, Modifier.fillMaxWidth().background(LF.Slate50).padding(horizontal = 16.dp, vertical = 8.dp), fontSize = 12.sp, color = LF.MutedForeground)
        }
    }
}

/** Why this much interest: flat interest is settled in full, diminishing only as far as it is due or earned. */
fun interestNote(basis: String?): String =
    if (basis == "contract") "Flat: the interest is fixed for the whole loan, so all that is unpaid is included."
    else "Diminishing: only interest due or earned up to today. Future interest is not charged."

/** What is missing to settle the previous loan(s); zero when the renewal covers them. */
fun renewalShortfall(preview: Row?): Double = if (preview?.obj("renewal") == null) 0.0 else (-preview.num("net_release")).coerceAtLeast(0.0)

/** What a renewal deducts for the previous loan(s), and what is left for the borrower, or missing. */
@Composable
fun RenewalBreakdown(quote: Row, principal: Double, fees: Double, netRelease: Double) {
    val loans = quote.objs("loans")
    val bases = loans.map { it.strOrNull("interest_basis") }.distinct()
    val total = quote.num("total")
    val short = (-netRelease).coerceAtLeast(0.0)
    val shape = RoundedCornerShape(12.dp)
    @Composable fun Line(label: String, value: String, note: String? = null, bold: Boolean = false, minus: Boolean = false) {
        Row(Modifier.fillMaxWidth().background(if (bold) LF.Slate50 else Color.White).padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f).padding(end = 12.dp)) {
                Text(label, fontSize = 14.sp, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal, color = if (bold) LF.Foreground else LF.MutedForeground)
                if (note != null) Text(note, fontSize = 12.sp, color = LF.MutedForeground)
            }
            Text(value, fontSize = 14.sp, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Medium, color = if (minus) LF.Red600 else LF.Foreground, textAlign = TextAlign.End)
        }
        HorizontalDivider(color = LF.Border)
    }
    Column(Modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape).background(Color.White)) {
        Line("Remaining principal", peso(loans.sumOf { it.num("payoff_principal") }))
        Line("Outstanding interest", peso(loans.sumOf { it.num("payoff_interest") }), note = if (bases.size == 1) interestNote(bases[0]) else null)
        loans.sumOf { it.num("payoff_charges") }.let { if (it > 0) Line("Unpaid charges", peso(it)) }
        loans.sumOf { it.num("payoff_penalties") }.let { if (it > 0) Line("Late penalties", peso(it)) }
        Line("Total settlement balance" + if (loans.isNotEmpty()) " (${loans.joinToString(", ") { it.strOrNull("loan_label") ?: it.str("loan_number") }})" else "", peso(total), bold = true)
        Line("New loan amount", peso(principal))
        if (fees > 0) Line("Less: fees & charges deducted", "− ${peso(fees)}", minus = true)
        Line("Less: settlement balance", "− ${peso(total)}", minus = true)
        Row(Modifier.fillMaxWidth().background(if (short > 0) LF.Red600 else LF.Navy).padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(if (short > 0) "Shortfall" else "Net amount released", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
            Text(peso(if (short > 0) short else netRelease), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
        }
        Text(
            when {
                short > 0 -> "The new loan does not cover the previous balance. ${if (fees > 0) "Increase the loan amount" else "Enter at least ${peso(principal + short)}"}, or record a payment on the previous loan first."
                netRelease == 0.0 -> "The new loan covers the previous balance exactly. No cash is released."
                else -> "The previous loan is settled in full when this loan is released."
            },
            Modifier.fillMaxWidth().background(if (short > 0) LF.Red50 else LF.Slate50).padding(horizontal = 16.dp, vertical = 8.dp),
            fontSize = 12.sp, color = if (short > 0) LF.Red700 else LF.MutedForeground,
        )
    }
}

/** "2 Regular Loans" / "1 CA": what a borrower in a list already has running. Nothing when they have none. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LoanCountPills(borrower: Row) {
    val loans = borrower.objs("loans")
    val ca = loans.count { it.str("loan_type") == "cash_advance" }
    val regular = loans.size - ca
    val suspended = borrower.has("suspended_at")
    if (loans.isEmpty() && !suspended) return
    FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (suspended) Pill("Suspended — no new loans", Tone.red, dot = false)
        if (regular > 0) Pill("$regular Regular Loan${if (regular == 1) "" else "s"}", Tone.blue, dot = false)
        if (ca > 0) Pill("$ca CA", Tone.amber, dot = false)
    }
}
