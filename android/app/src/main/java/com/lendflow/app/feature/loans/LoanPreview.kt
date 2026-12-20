package com.lendflow.app.feature.loans

import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.data.Row
import com.lendflow.app.data.has
import com.lendflow.app.data.int
import com.lendflow.app.data.num
import com.lendflow.app.data.numOrNull
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.strings
import com.lendflow.app.ui.components.WidthClass
import com.lendflow.app.ui.components.widthClass
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.FREQUENCY_LABEL
import com.lendflow.app.util.METHOD_LABEL
import com.lendflow.app.util.PERIOD_LABEL
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.num
import com.lendflow.app.util.pct
import com.lendflow.app.util.peso
import com.lendflow.app.util.trimNumber
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

/** JSON primitives → their text, so the number formatters accept values read straight from a row. */
private fun plain(v: Any?): Any? = when (v) {
    is JsonNull -> null
    is JsonPrimitive -> v.content
    else -> v
}

fun rateLabel(rate: Any?, period: String): String = "${trimNumber(plain(rate), 4)}% per ${PERIOD_LABEL[period] ?: period}"

/** A cash advance charges its interest once for the whole period, whatever the number of days. */
fun oneTimeRate(rate: Any?): String = "${trimNumber(plain(rate), 4)}% one-time interest"

private data class SummaryItem(val label: String, val value: String, val hint: String? = null)

/** calc = preview_loan / LoanCalculation result (summary, schedule, disclosures, warnings) */
@Composable
fun SummaryGrid(calc: Row, compact: Boolean = false) {
    val s = calc.obj("summary")
    val freq = s.str("repayment_frequency")
    val ca = s.str("loan_type") == "cash_advance"
    val items = listOfNotNull(
        SummaryItem("Principal", peso(s.num("principal"))),
        SummaryItem("Interest method", METHOD_LABEL[s.str("interest_method")] ?: s.str("interest_method")),
        if (ca) SummaryItem("Interest rate", oneTimeRate(s.num("interest_rate")), "for the whole period, not monthly")
        else SummaryItem("Interest rate", rateLabel(s.num("interest_rate"), s.str("rate_period")), "${trimNumber(s.num("annual_nominal_rate"), 2)}% p.a. nominal"),
        SummaryItem("Duration", s.str("duration_label"), if (ca) null else "${FREQUENCY_LABEL[freq] ?: freq} payments"),
        SummaryItem("Installments", num(s.num("installment_count"))),
        SummaryItem(
            "Installment amount", peso(s.num("installment_amount")),
            if (s.num("last_installment_amount") != s.num("installment_amount")) "Final: ${peso(s.num("last_installment_amount"))}" else null,
        ),
        SummaryItem("Total interest", peso(s.num("total_interest"))),
        SummaryItem("Total charges", peso(s.num("total_charges")), if (s.str("charges_treatment") == "added") "Added to installments" else "Deducted from proceeds"),
        SummaryItem("Total repayment", peso(s.num("total_repayment"))),
        SummaryItem("Net proceeds", peso(s.num("net_proceeds"))),
        SummaryItem("First due date", fmtDate(s.strOrNull("first_due_date"))),
        SummaryItem("Last due date", fmtDate(s.strOrNull("last_due_date"))),
        SummaryItem(
            "Effective rate (EIR)",
            if (s.has("eir_monthly_pct")) "${pct(s.numOrNull("eir_monthly_pct"))} / month" else "—",
            if (s.has("effective_annual_rate_pct")) "${pct(s.numOrNull("effective_annual_rate_pct"))} effective p.a." else null,
        ),
        if (ca) null else SummaryItem("Rate per period", "${trimNumber(s.num("periodic_rate_pct"), 6)}%", "per ${PERIOD_LABEL[freq]} (nominal)"),
    )
    val cols = if (compact) 2 else when (widthClass()) {
        WidthClass.Compact -> 2
        WidthClass.Medium -> 3
        WidthClass.Expanded -> 4
    }
    LnEqualGrid(items.size, cols, hGap = 16.dp, vGap = 12.dp) { i ->
        val it = items[i]
        Column {
            Text(it.label, fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(it.value, Modifier.padding(top = 2.dp), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = LF.Foreground, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (it.hint != null) Text(it.hint, fontSize = 11.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
fun HeadlineFigures(calc: Row) {
    val s = calc.obj("summary")
    val freq = s.str("repayment_frequency")
    val faint = Color.White.copy(alpha = 0.6f)
    class Figure(val label: String, val value: String, val note: String, val color: Color = Color.White)
    val figures = listOf(
        Figure("INSTALLMENT", peso(s.num("installment_amount")), "× ${s.int("installment_count")} ${FREQUENCY_LABEL[freq] ?: freq}"),
        Figure("TOTAL INTEREST", peso(s.num("total_interest")), METHOD_LABEL[s.str("interest_method")] ?: s.str("interest_method")),
        Figure("TOTAL REPAYMENT", peso(s.num("total_repayment")), "Net proceeds ${peso(s.num("net_proceeds"), compact = true)}", LF.Teal),
    )
    // three columns where the amounts fit, one line each in a narrow panel
    BoxWithConstraints(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Navy).padding(16.dp)) {
        if (maxWidth >= 440.dp) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            figures.forEach { f ->
                Column(Modifier.weight(1f)) {
                    Text(f.label, fontSize = 11.sp, color = faint, letterSpacing = 0.4.sp)
                    Text(f.value, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = f.color, maxLines = 1)
                    Text(f.note, fontSize = 11.sp, color = faint)
                }
            }
        } else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            figures.forEach { f ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(f.label, fontSize = 11.sp, color = faint, letterSpacing = 0.4.sp)
                        Text(f.note, fontSize = 11.sp, color = faint)
                    }
                    Text(f.value, fontSize = 19.sp, fontWeight = FontWeight.SemiBold, color = f.color, maxLines = 1)
                }
            }
        }
    }
}

/** rows = calc.schedule */
@Composable
fun ScheduleTable(rows: List<Row>, maxHeight: Dp? = null) {
    val showCharges = rows.sumOf { it.num("charges") } > 0
    class Part(val header: String, val width: Dp, val total: String?, val bold: Boolean = false, val end: Boolean = true, val color: Color = LF.Foreground, val cell: (Row) -> String)
    fun sum(key: String) = num(rows.sumOf { it.num(key) }, 2)
    val no = Part("#", 44.dp, null, end = false, color = LF.MutedForeground) { it.str("installment_no") }
    val due = Part("Due date", 110.dp, "Total", end = false) { fmtDate(it.strOrNull("due_date")) }
    val opening = Part("Opening balance", 130.dp, null) { num(it.num("opening_balance"), 2) }
    val principal = Part("Principal", 100.dp, sum("principal")) { num(it.num("principal"), 2) }
    val interest = Part("Interest", 90.dp, sum("interest")) { num(it.num("interest"), 2) }
    val charges = if (showCharges) Part("Charges", 90.dp, sum("charges")) { num(it.num("charges"), 2) } else null
    val total = Part("Payment", 110.dp, sum("total"), bold = true) { num(it.num("total"), 2) }
    val closing = Part("Balance", 110.dp, null) { num(it.num("closing_balance"), 2) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val parts = when {
            // what to pay and when comes first: the rest is reached by scrolling sideways
            maxWidth < 480.dp -> listOfNotNull(no, due, total, closing, principal, interest, charges)
            // the opening balance only repeats the closing balance of the row above
            maxWidth < 700.dp -> listOfNotNull(no, due, principal, interest, charges, total, closing)
            else -> listOfNotNull(no, due, opening, principal, interest, charges, total, closing)
        }
        LnGrid(
            parts.map { LnCol(it.header, it.width, end = it.end) }, maxHeight = maxHeight,
            footer = { LnRow(parts.map { LnCell(it.total ?: "", bold = true) }, bg = LF.Slate50) },
        ) {
            rows.forEach { r -> LnRow(parts.map { LnCell(it.cell(r), color = it.color, bold = it.bold) }, vPad = 6.dp) }
        }
    }
}

@Composable
fun Disclosures(calc: Row) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        calc.strings("warnings").forEach { w ->
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Amber50).padding(12.dp)) {
                Icon(Icons.Default.Warning, null, Modifier.padding(top = 1.dp).size(14.dp), tint = LF.Amber800)
                Spacer(Modifier.width(8.dp))
                Text(w, fontSize = 12.sp, color = LF.Amber800)
            }
        }
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Slate50).padding(12.dp)) {
            Row(Modifier.padding(bottom = 4.dp)) {
                Icon(Icons.Default.Info, null, Modifier.padding(top = 1.dp).size(14.dp), tint = LF.Slate700)
                Spacer(Modifier.width(6.dp))
                Text("Rate disclosure", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = LF.Foreground)
            }
            calc.strings("disclosures").forEach { d ->
                Row(Modifier.padding(start = 8.dp, top = 2.dp)) {
                    Text("•", fontSize = 12.sp, color = LF.Slate700)
                    Spacer(Modifier.width(8.dp))
                    Text(d, fontSize = 12.sp, color = LF.Slate700)
                }
            }
        }
    }
}
