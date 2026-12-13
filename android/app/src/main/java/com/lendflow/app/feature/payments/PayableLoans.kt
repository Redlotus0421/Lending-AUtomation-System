package com.lendflow.app.feature.payments

// Steps 1 and 2 of "Record payment": who is paying, then which of their loans.
// Port of src/features/payments/payable.ts and the PersonPicker / LoanCards of RecordPaymentDialog.tsx

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.data.LoansService
import com.lendflow.app.data.int
import com.lendflow.app.data.num
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.ui.components.Avatar
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.Pill
import com.lendflow.app.ui.components.SearchField
import com.lendflow.app.ui.components.Spinner
import com.lendflow.app.ui.components.rememberDebounced
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Tone
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.initials
import com.lendflow.app.util.peso
import com.lendflow.app.util.todayManila
import com.lendflow.app.data.Row as DataRow

/** kind: "overdue" | "today" | "upcoming" | "none" */
internal class Due(val kind: String, val date: String?, val amount: Double) {
    val late get() = kind == "overdue"
    val label: String get() = when (kind) {
        "overdue" -> "Overdue since ${fmtDate(date)}"
        "today" -> "Due today, ${fmtDate(date)}"
        "upcoming" -> "Upcoming ${fmtDate(date)}"
        else -> "No date"
    }
    val color: Color get() = when (kind) { "overdue" -> LF.Red600; "today" -> LF.Amber800; else -> LF.Slate600 }
}

/**
 * The payment to collect next. For a late loan next_due_date is the next *future* date while
 * next_due_amount still belongs to the oldest unpaid installment, so late loans show what is overdue.
 */
internal fun dueOf(l: DataRow, today: String): Due {
    val late = l.strOrNull("oldest_overdue_date")
    if (l.int("overdue_count") > 0 && late != null) return Due("overdue", late, l.num("overdue_amount"))
    val next = l.strOrNull("next_due_date") ?: return Due("none", null, l.num("total_outstanding"))
    return Due(if (next == today) "today" else "upcoming", next, l.num("next_due_amount"))
}

private fun urgency(l: DataRow) = l.strOrNull("oldest_overdue_date") ?: l.strOrNull("next_due_date") ?: "9999"

internal class Payer(val borrowerId: String, val name: String, val loans: List<DataRow>) {
    val mostUrgent: DataRow = loans.minBy { urgency(it) }
}

/** One entry per borrower, the most urgent first. */
internal fun groupPayers(rows: List<DataRow>): List<Payer> = rows.groupBy { it.str("borrower_id") }
    .map { (id, loans) -> Payer(id, loans[0].str("borrower_name"), loans) }
    .sortedWith(compareBy({ urgency(it.mostUrgent) }, { it.name }))

/**
 * "Loan 1", "Loan 2", "Cash advance": numbered by the order the loans were made, not by due date, so a
 * loan keeps its name from one collection to the next.
 */
internal fun nameLoans(loans: List<DataRow>): List<Pair<DataRow, String>> {
    val ordered = loans.sortedWith(compareBy({ it.str("created_at") }, { it.str("loan_number") }))
    fun part(list: List<DataRow>, name: String) = list.mapIndexed { i, l -> l to if (list.size > 1) "$name ${i + 1}" else name }
    val (ca, other) = ordered.partition { it.str("loan_type") == "cash_advance" }
    return part(other, "Loan") + part(ca, "Cash advance")
}

private const val PEOPLE_LIMIT = 500
private val PAYABLE = listOf("active", "defaulted")

@Composable
private fun Loading(text: String) = Row(Modifier.fillMaxWidth().padding(vertical = 40.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
    Spinner(); Spacer(Modifier.width(8.dp)); Text(text, fontSize = 14.sp, color = LF.MutedForeground)
}

@Composable
private fun Nothing(text: String) =
    Text(text, Modifier.fillMaxWidth().padding(vertical = 32.dp), fontSize = 14.sp, color = LF.MutedForeground, textAlign = TextAlign.Center)

/** Step 1: who is paying? The keyboard stays closed until the search box is tapped, so the list is visible first. */
@Composable
internal fun PersonPicker(onPick: (Payer) -> Unit) {
    var search by remember { mutableStateOf("") }
    val term = rememberDebounced(search, 250)
    val q = rememberLoad(term) { LoansService.list(statuses = PAYABLE, search = term, pageSize = PEOPLE_LIMIT, order = "next_due") }
    var last by remember { mutableStateOf<List<DataRow>?>(null) }
    q.data?.let { last = it.rows }
    val rows = q.data?.rows ?: last
    val people = remember(rows) { groupPayers(rows.orEmpty()) }
    val today = todayManila()
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Who is paying?", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        SearchField(search, { search = it }, Modifier.fillMaxWidth(), placeholder = "Search name or loan number")
        when {
            q.error != null -> ErrorBox(q.error)
            rows == null -> Loading("Searching…")
            people.isEmpty() -> Nothing("No one with an active loan" + (if (term.isNotBlank()) " matches “$term”" else "") + ".")
            else -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                people.forEach { p ->
                    val due = dueOf(p.mostUrgent, today)
                    val shape = RoundedCornerShape(12.dp)
                    Row(
                        Modifier.fillMaxWidth().clip(shape).background(Color.White).border(1.dp, LF.Border, shape).clickable { onPick(p) }.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Avatar(initials(p.name), 40.dp, bg = LF.Slate100, fg = LF.Slate700)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text(p.name, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text("${due.label} · ${peso(due.amount)}", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = due.color)
                        }
                        if (p.loans.size > 1) { Pill("${p.loans.size} loans", Tone.blue, dot = false); Spacer(Modifier.width(8.dp)) }
                        Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(20.dp), tint = LF.Blue)
                    }
                }
            }
        }
        if ((q.data?.count ?: 0) > PEOPLE_LIMIT) Text("Not everyone is shown. Type a name to find others.", fontSize = 12.sp, color = LF.MutedForeground)
    }
}

/** Step 2: which of their loans? onPick(loan id, its name, true when it is the person's only loan). */
@Composable
internal fun LoanCards(borrowerId: String, name: String, onPick: (String, String, Boolean) -> Unit, onBack: () -> Unit) {
    val q = rememberLoad(borrowerId, live = false) { LoansService.list(statuses = PAYABLE, borrowerId = borrowerId, pageSize = 100).rows }
    val loans = remember(q.data) { nameLoans(q.data.orEmpty()) }
    val today = todayManila()
    // nothing to choose: go straight to the payment
    val only = loans.singleOrNull()
    LaunchedEffect(only) { if (only != null) onPick(only.first.str("id"), only.second, true) }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        val outer = RoundedCornerShape(16.dp)
        Column(Modifier.fillMaxWidth().clip(outer).background(LF.Slate50).border(1.dp, LF.Border, outer).padding(12.dp)) {
            Row(Modifier.padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Avatar(initials(name), 44.dp)
                Column(Modifier.weight(1f).padding(start = 12.dp)) {
                    Text(name, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(if (loans.size > 1) "${loans.size} active loans. Tap the one being paid." else "Tap the loan being paid.", fontSize = 14.sp, color = LF.MutedForeground)
                }
            }
            when {
                q.error != null && q.data == null -> ErrorBox(q.error ?: "")
                q.data == null || only != null -> Loading("Loading loans…")
                loans.isEmpty() -> Nothing("$name has no more loans to pay.")
                else -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    loans.forEach { (l, label) ->
                        val due = dueOf(l, today)
                        val shape = RoundedCornerShape(12.dp)
                        Row(
                            Modifier.fillMaxWidth().clip(shape).background(Color.White).border(2.dp, if (due.late) LF.Red200 else LF.Slate200, shape)
                                .clickable { onPick(l.str("id"), label, false) }.padding(14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(label, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                                Text(due.label, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = due.color)
                                Text("${l.str("loan_number")} · balance ${peso(l.num("total_outstanding"))}", Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.MutedForeground)
                            }
                            Text(peso(due.amount), Modifier.padding(horizontal = 8.dp), fontSize = 18.sp, fontWeight = FontWeight.Bold, color = if (due.late) LF.Red600 else LF.Navy, maxLines = 1)
                            Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(20.dp), tint = LF.Blue)
                        }
                    }
                }
            }
        }
        Btn("Choose another person", onBack, variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
    }
}
