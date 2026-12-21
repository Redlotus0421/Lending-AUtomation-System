package com.lendflow.app.feature.dashboard

import androidx.compose.foundation.border
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.PauseCircle
import com.lendflow.app.data.has
import com.lendflow.app.feature.payments.StatGrid
import com.lendflow.app.ui.components.GroupTitle
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.automirrored.filled.Assignment
import androidx.compose.material.icons.automirrored.filled.TrendingUp
import androidx.compose.material.icons.filled.AccountBalance
import androidx.compose.material.icons.filled.AccountBalanceWallet
import androidx.compose.material.icons.filled.Draw
import androidx.compose.material.icons.filled.Inventory
import androidx.compose.material.icons.filled.Money
import androidx.compose.material.icons.filled.Paid
import androidx.compose.material.icons.filled.Payments
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Savings
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedIconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.ReportsService
import com.lendflow.app.data.Row
import com.lendflow.app.data.int
import com.lendflow.app.data.jsonOf
import com.lendflow.app.data.num
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.ui.components.AutoSizeText
import com.lendflow.app.ui.components.DateRange
import com.lendflow.app.ui.components.DateRangeFilter
import com.lendflow.app.ui.components.EmptyState
import com.lendflow.app.ui.components.ErrorState
import com.lendflow.app.ui.components.ExportMenu
import com.lendflow.app.ui.components.LoanStatusBadge
import com.lendflow.app.ui.components.PageHeader
import com.lendflow.app.ui.components.Panel
import com.lendflow.app.ui.components.Spinner
import com.lendflow.app.ui.components.StatCard
import com.lendflow.app.ui.components.StatTone
import com.lendflow.app.ui.components.card
import com.lendflow.app.ui.components.makeRange
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.ExportCol
import com.lendflow.app.util.PdfSection
import com.lendflow.app.util.XlsxSheet
import com.lendflow.app.util.exportCsv
import com.lendflow.app.util.exportPdfReport
import com.lendflow.app.util.exportXlsxSheets
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.fmtDateTime
import com.lendflow.app.util.num
import com.lendflow.app.util.peso
import com.lendflow.app.util.titleCase

// Port of src/features/dashboard/DashboardPage.tsx

private val MONTH_COLUMNS = listOf(
    ExportCol("label", "Month"),
    ExportCol("loans_released", "Loans released", "number", true),
    ExportCol("released", "Principal released", "money", true),
    ExportCol("collected", "Total collected", "money", true),
    ExportCol("principal_collected", "Principal collected", "money", true),
    ExportCol("interest_collected", "Interest collected", "money", true),
    ExportCol("other_collected", "Charges & penalties collected", "money", true),
    ExportCol("scheduled_due", "Scheduled due", "money", true),
    ExportCol("paid_on_due", "Paid toward scheduled", "money", true),
)

private val SUMMARY_COLUMNS = listOf(ExportCol("group", "Group"), ExportCol("metric", "Metric"), ExportCol("value", "Value"), ExportCol("basis", "Basis"))

/** Income = interest + charges + penalties actually received (what the business earned, not the capital coming back). */
private fun incomeOf(col: Row?) = if (col.has("income")) col.num("income") else col.num("interest") + col.num("charges") + col.num("penalties")

private fun summaryRows(d: Row): List<Row> {
    val range = d.obj("range"); val fin = d.obj("financial"); val col = d.obj("collections"); val od = d.obj("overdue"); val op = d.obj("operational")
    val e = d.obj("expected"); val today = d.obj("collected_today"); val sus = d.obj("suspended")
    val p = "${fmtDate(range.str("from"))} – ${fmtDate(range.str("to"))}"
    fun r(group: String, metric: String, value: String, basis: String) = jsonOf("group" to group, "metric" to metric, "value" to value, "basis" to basis)
    return buildList {
        add(r("To collect", "Due today", peso(if (e != null) e.num("today") else op.num("due_today_amount")), "Today"))
        add(r("To collect", "Overdue", "${peso(od.num("amount"))} (${od.int("loans")} loans)", "As of today"))
        add(r("To collect", "Due in the next 7 days", peso(e.num("next_7_days")), "Next 7 days"))
        add(r("To collect", "Due for the rest of the month", peso(e.num("rest_of_month")), e?.strOrNull("month_end")?.let { "Until ${fmtDate(it)}" } ?: ""))
        add(r("To collect", "Collected today", "${peso(today.num("amount"))} (${today.int("count")} payments)", "Today"))
        add(r("Money in and out", "Collected", "${peso(col.num("total"))} (${col.int("count")} payments)", p))
        add(r("Money in and out", "Principal returned", peso(col.num("principal")), p))
        add(r("Money in and out", "Income received (interest, charges, penalties)", peso(incomeOf(col)), p))
        add(r("Money in and out", "Released to borrowers", peso(fin.num("capital_released")), p))
        add(r("Portfolio", "Still owed to you", peso(fin.num("remaining_receivables")), "As of today"))
        add(r("Portfolio", "Unpaid principal", peso(fin.num("outstanding_principal")), "As of today"))
        add(r("Portfolio", "Interest still to come", peso(fin.num("interest_expected_remaining")), "As of today"))
        add(r("Portfolio", "Active loans", num(op.num("active_loans")), "As of today"))
        if (sus.int("borrowers") > 0) add(r("Suspended borrowers (not in the figures above)", "${sus.int("borrowers")} borrowers, ${sus.int("loans")} loans", peso(sus.num("outstanding")), "As of today"))
    }
}

private fun plural(n: Int, word: String) = "$n $word${if (n == 1) "" else "s"}"

@Composable
fun DashboardScreen() {
    val auth by AppState.state.collectAsState()
    val router = LocalRouter.current
    val context = LocalContext.current
    var preset by rememberSaveable { mutableStateOf("this_month") }
    var from by rememberSaveable { mutableStateOf(makeRange("this_month").from) }
    var to by rememberSaveable { mutableStateOf(makeRange("this_month").to) }
    val range = DateRange(preset, from, to)
    val q = rememberLoad(range.from, range.to) { ReportsService.dashboard(range.from, range.to) }
    val d = q.data
    // the trend charts always cover the last 12 months, whatever period the cards show
    val trendRange = makeRange("last_12")
    val sameRange = trendRange.from == range.from && trendRange.to == range.to
    val trendQ = rememberLoad(trendRange.from, trendRange.to, enabled = !sameRange) { ReportsService.dashboard(trendRange.from, trendRange.to) }
    val trend = (if (sameRange) d else trendQ.data) ?: d
    val firstName = (auth.access.strOrNull("full_name") ?: "").split(' ').first()
    val periodLabel = "${fmtDate(range.from)} – ${fmtDate(range.to)}"
    val fileBase = "dashboard-${range.from}-to-${range.to}"
    val orgName = auth.organization.strOrNull("legal_name")?.ifBlank { null } ?: auth.organization.strOrNull("name")
    val canPayments = auth.can("payments.view")

    ResponsiveScreen {
        val bp = LocalBreaks.current
        PageHeader(
            title = if (firstName.isNotBlank()) "Good day, $firstName" else "Dashboard",
            description = "Collections and lending for ${auth.organization.strOrNull("name") ?: "your organization"} · amounts in PHP",
            actions = {
                OutlinedIconButton(onClick = { q.reload() }, enabled = !q.loading, modifier = Modifier.size(44.dp)) {
                    if (q.loading) Spinner() else Icon(Icons.Default.Refresh, "Refresh", Modifier.size(18.dp))
                }
                ExportMenu(
                    disabled = d == null,
                    onPdf = {
                        if (d != null) exportPdfReport(
                            context, fileBase, "Lending dashboard summary",
                            listOf(
                                PdfSection(SUMMARY_COLUMNS, summaryRows(d), title = "Key figures",
                                    note = "Suspended borrowers are left out of the collection and portfolio figures; what they owe is shown on its own line and is not written off."),
                                PdfSection(MONTH_COLUMNS, d.objs("monthly"), title = "Monthly series"),
                            ),
                            subtitle = periodLabel, organization = orgName, landscape = true,
                        )
                    },
                    onXlsx = {
                        if (d != null) exportXlsxSheets(context, fileBase, listOf(
                            XlsxSheet("Summary", SUMMARY_COLUMNS, summaryRows(d)),
                            XlsxSheet("Monthly", MONTH_COLUMNS, d.objs("monthly")),
                        ))
                    },
                    onCsv = { if (d != null) exportCsv(context, fileBase, MONTH_COLUMNS, d.objs("monthly")) },
                )
            },
        )
        Box(Modifier.widthIn(max = 420.dp).padding(bottom = 16.dp)) {
            DateRangeFilter(range, { r -> preset = r.preset; from = r.from; to = r.to }, presets = listOf("this_month", "last_3", "last_6", "last_12", "ytd", "custom"))
        }

        when {
            q.error != null && d == null -> ErrorState(q.error, q.reload)
            d == null -> DashboardSkeleton()
            else -> Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
                val fin = d.obj("financial"); val col = d.obj("collections"); val od = d.obj("overdue"); val op = d.obj("operational")
                val e = d.obj("expected"); val today = d.obj("collected_today"); val sus = d.obj("suspended")
                val monthly = (trend ?: d).objs("monthly")
                val aging = d.objs("portfolio_aging")
                val asOf = fmtDate(d.obj("range").strOrNull("today"))

                // what to collect, from today on
                Column {
                    GroupTitle("To collect", "as of $asOf")
                    val dueLoans = if (e != null) e.int("today_loans") else op.int("due_today")
                    val late = od.int("loans"); val lateBorrowers = od.int("borrowers")
                    StatGrid(if (bp.lg) 4 else 2, listOf(
                        1 to { m -> TaskCard("Due today", peso(if (e != null) e.num("today") else op.num("due_today_amount")), Icons.Default.Schedule, m, "amber", plural(dueLoans, "loan")) { router.go("/due") } },
                        1 to { m -> TaskCard("Overdue", peso(od.num("amount")), Icons.Default.Warning, m, "red", plural(late, "loan") + if (lateBorrowers > 0) " · ${plural(lateBorrowers, "borrower")}" else "") { router.go("/overdue") } },
                        1 to { m -> TaskCard("Next 7 days", peso(e.num("next_7_days")), Icons.Default.DateRange, m, "slate",
                            e?.strOrNull("month_end")?.let { "${peso(e.num("rest_of_month"), compact = e.num("rest_of_month") >= 1_000_000)} due by ${fmtDate(it)}" }) { router.go("/due") } },
                        1 to { m -> TaskCard("Collected today", peso(today.num("amount")), Icons.Default.AccountBalanceWallet, m, "green", plural(today.int("count"), "payment")) { router.go("/payments") } },
                    ))
                }
                Column {
                    GroupTitle("Money in and out", periodLabel)
                    StatGrid(if (bp.lg) 3 else 2, listOf(
                        1 to { m -> StatCard("Collected", peso(col.num("total")), m, icon = Icons.Default.AccountBalanceWallet, tone = StatTone.green,
                            hint = plural(col.int("count"), "payment") + " · ${peso(col.num("principal"), compact = true)} principal back" +
                                d.obj("renewals_settled").let { x -> if (x.int("count") > 0) " · plus ${peso(x.num("total"), compact = true)} settled by renewal" else "" },
                            onClick = if (canPayments) ({ router.go("/payments") }) else null) },
                        1 to { m -> StatCard("Income received", peso(incomeOf(col)), m, icon = Icons.AutoMirrored.Filled.TrendingUp, tone = StatTone.teal,
                            hint = "Interest ${peso(col.num("interest"), compact = true)} · charges & penalties ${peso(col.num("charges") + col.num("penalties"), compact = true)}") },
                        (if (bp.lg) 1 else 2) to { m -> StatCard("Released", peso(fin.num("capital_released")), m, icon = Icons.Default.Payments, tone = StatTone.blue,
                            hint = (if (fin.has("loans_released")) "${plural(fin.int("loans_released"), "loan")} · " else "") + "${peso(fin.num("capital_released_all_time"), compact = true)} all time") },
                    ))
                }
                Column {
                    GroupTitle("Portfolio", "as of $asOf" + if (sus.int("borrowers") > 0) " · suspended borrowers not included" else "")
                    StatGrid(if (bp.lg) 4 else 2, listOf(
                        1 to { m -> StatCard("Still owed to you", peso(fin.num("remaining_receivables")), m, icon = Icons.Default.Savings, tone = StatTone.navy, hint = "Principal, interest, charges, penalties") },
                        1 to { m -> StatCard("Unpaid principal", peso(fin.num("outstanding_principal")), m, icon = Icons.Default.AccountBalance, tone = StatTone.navy, hint = "Capital still out") },
                        1 to { m -> StatCard("Interest still to come", peso(fin.num("interest_expected_remaining")), m, icon = Icons.AutoMirrored.Filled.TrendingUp, tone = StatTone.teal, hint = "Not yet paid on running loans") },
                        1 to { m -> StatCard("Active loans", num(op.int("active_loans")), m, icon = Icons.Default.Money, tone = StatTone.blue,
                            hint = if (op.has("borrowers_with_loans")) "${plural(op.int("borrowers_with_loans"), "borrower")} paying" else null,
                            onClick = if (auth.can("loans.view")) ({ router.go("/loans") }) else null) },
                    ))
                }

                if (sus.int("borrowers") > 0) {
                    Row(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Amber50).border(1.dp, LF.Amber200, RoundedCornerShape(12.dp))
                            .clickable { router.go("/borrowers?status=suspended") }.padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Default.PauseCircle, null, Modifier.size(22.dp), tint = LF.Amber800)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text("Suspended borrowers: ${sus.int("borrowers")}", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = LF.Amber800)
                            Text("${plural(sus.int("loans"), "loan")} · not in the figures above · still owed in full", fontSize = 12.sp, color = LF.Amber800)
                        }
                        Column(horizontalAlignment = Alignment.End) {
                            Text(peso(sus.num("outstanding")), fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = LF.Amber800)
                            if (sus.num("overdue") > 0) Text("${peso(sus.num("overdue"))} overdue", fontSize = 12.sp, color = LF.Red700)
                        }
                    }
                }

                val inProgress = op.int("pending_applications") + op.int("awaiting_signature") + op.int("ready_for_release")
                if (inProgress > 0 && auth.can("loans.view")) {
                    Row(
                        Modifier.fillMaxWidth().card().clickable { router.go("/applications") }.padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.AutoMirrored.Filled.Assignment, null, Modifier.size(16.dp), tint = LF.Navy)
                        Text("Loans in progress: ${op.int("pending_applications")} to finish · ${op.int("awaiting_signature")} to sign · ${op.int("ready_for_release")} to release",
                            Modifier.weight(1f).padding(horizontal = 8.dp), fontSize = 13.sp, color = LF.Foreground)
                        Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(16.dp), tint = LF.Blue600)
                    }
                }

                // who to follow up, what is coming, what came in
                val lists: List<@Composable () -> Unit> = listOf(
                    {
                        Panel(title = "Overdue borrowers", description = "Largest overdue balances", contentPadding = 0.dp,
                            actions = if (canPayments) ({ ViewAll { router.go("/overdue") } }) else null) {
                            MiniList("No overdue accounts — great job!", d.objs("overdue_borrowers").map { r ->
                                val days = r.int("days_overdue")
                                MiniRow(r.str("loan_id"), "/loans/${r.str("loan_id")}", r.str("borrower_name"),
                                    "${r.strOrNull("loan_label") ?: r.str("loan_number")} · $days day${if (days == 1) "" else "s"} overdue", peso(r.num("overdue_amount")), LF.Red600)
                            }) { router.go(it) }
                        }
                    },
                    {
                        Panel(title = "Upcoming payments", description = "Next 7 days", contentPadding = 0.dp,
                            actions = if (canPayments) ({ ViewAll { router.go("/due") } }) else null) {
                            MiniList("Nothing due in the next 7 days.", d.objs("upcoming_payments").map { r ->
                                MiniRow(r.str("installment_id"), "/loans/${r.str("loan_id")}", r.str("borrower_name"),
                                    "${r.strOrNull("loan_label") ?: r.str("loan_number")} · #${r.int("installment_no")} · due ${fmtDate(r.strOrNull("due_date"))}", peso(r.num("amount")))
                            }) { router.go(it) }
                        }
                    },
                    {
                        Panel(title = "Recent collections", contentPadding = 0.dp,
                            actions = if (canPayments) ({ ViewAll { router.go("/payments") } }) else null) {
                            MiniList("No payments recorded yet.", d.objs("recent_collections").map { r ->
                                MiniRow(r.str("payment_id"), "/payments/${r.str("payment_id")}", r.str("borrower_name"),
                                    "${r.strOrNull("loan_label") ?: r.str("loan_number")} · ${titleCase(r.strOrNull("method"))} · ${fmtDate(r.strOrNull("payment_date"))}", peso(r.num("amount")), LF.Green700)
                            }) { router.go(it) }
                        }
                    },
                )
                GridRows(if (bp.xl) 3 else if (bp.lg) 2 else 1, lists.size, gap = 16.dp) { i, _ -> lists[i]() }

                // trends: the last 12 months
                val hasReleased = monthly.any { it.num("released") > 0 }
                val hasCollected = monthly.any { it.num("collected") > 0 }
                val hasScheduled = monthly.any { it.num("scheduled_due") > 0 }
                val charts: List<@Composable () -> Unit> = listOf(
                    { Panel(title = "Collections per month", description = "Principal returned and income received · last 12 months") {
                        if (hasCollected) ComponentsChart(monthly) else ChartEmpty("No payments were collected in the last 12 months.") } },
                    { Panel(title = "Loans released per month", description = "Principal released · last 12 months") {
                        if (hasReleased) ReleasesChart(monthly) else ChartEmpty("No loans were released in the last 12 months.") } },
                    { Panel(title = "Payment performance", description = performanceSummary(monthly)) {
                        if (hasScheduled) PerformanceChart(monthly) else ChartEmpty("No installments were scheduled in the last 12 months.") } },
                    {
                        Panel(title = "Unpaid principal by lateness", description = "Portfolio at risk (active borrowers)") {
                            if (aging.isNotEmpty()) {
                                AgingChart(aging)
                                PortfolioAtRisk(aging)
                            } else ChartEmpty("No open loans yet.")
                        }
                    },
                )
                GridRows(if (bp.lg) 2 else 1, charts.size, gap = 16.dp) { i, _ -> charts[i]() }

                Text(
                    "Money in and out covers $periodLabel; charts cover the last 12 months; balances and amounts to collect are as of ${fmtDate(d.obj("range").strOrNull("today"), "long")} (Asia/Manila).",
                    Modifier.fillMaxWidth(), fontSize = 11.sp, color = LF.MutedForeground, textAlign = TextAlign.Center,
                )
            }
        }
    }
}

@Composable
private fun TaskCard(label: String, value: String, icon: ImageVector, modifier: Modifier, tone: String = "slate", sub: String? = null, onClick: () -> Unit) {
    val (fg, bg) = when (tone) {
        "amber" -> Color(0xFFB45309) to LF.Amber50
        "red" -> LF.Red600 to LF.Red50
        "green" -> LF.Green700 to LF.Green50
        else -> LF.Navy to LF.Navy.copy(alpha = 0.08f)
    }
    Column(modifier.card().clickable(onClick = onClick).padding(12.dp)) {
        Box(Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(bg), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(16.dp), tint = fg)
        }
        AutoSizeText(value, Modifier.padding(top = 8.dp), maxSize = 20.sp, minSize = 13.sp, fontWeight = FontWeight.SemiBold, color = LF.Foreground)
        Text(label, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = LF.Foreground, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (sub != null) Text(sub, fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun ViewAll(onClick: () -> Unit) {
    Row(
        Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onClick).padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("View all", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = LF.Blue600)
        Spacer(Modifier.width(4.dp))
        Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(12.dp), tint = LF.Blue600)
    }
}

private class MiniRow(
    val key: String,
    val to: String,
    val title: String,
    val sub: String,
    val value: String,
    val valueColor: Color = LF.Foreground,
    val valueSmall: Boolean = false,
    val badge: (@Composable () -> Unit)? = null,
)

@Composable
private fun MiniList(empty: String, rows: List<MiniRow>, onOpen: (String) -> Unit) {
    if (rows.isEmpty()) { EmptyState(empty, Modifier.padding(vertical = 0.dp)); return }
    Column(Modifier.fillMaxWidth()) {
        rows.forEachIndexed { i, r ->
            Row(
                Modifier.fillMaxWidth().clickable { onOpen(r.to) }.padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(r.title, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = LF.Foreground, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(r.sub, fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Spacer(Modifier.width(12.dp))
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (r.valueSmall) Text(r.value, fontSize = 12.sp, color = LF.MutedForeground)
                    else Text(r.value, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = r.valueColor)
                    r.badge?.invoke()
                }
            }
            if (i < rows.size - 1) HorizontalDivider(color = LF.Border)
        }
    }
}

@Composable
private fun ChartEmpty(text: String) {
    Box(
        Modifier.fillMaxWidth().height(220.dp).drawBehind {
            drawRoundRect(LF.Border, cornerRadius = CornerRadius(8.dp.toPx()),
                style = Stroke(width = 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 6f))))
        },
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(16.dp)) {
            Icon(Icons.Default.Paid, null, Modifier.size(20.dp), tint = LF.MutedForeground.copy(alpha = 0.6f))
            Spacer(Modifier.height(8.dp))
            Text(text, fontSize = 14.sp, color = LF.MutedForeground, textAlign = TextAlign.Center)
        }
    }
}

private fun performanceSummary(data: List<Row>): String {
    val due = data.sumOf { it.num("scheduled_due") }
    val paid = data.sumOf { it.num("paid_on_due") }
    val base = "Scheduled installments vs amounts paid toward them"
    return if (due > 0) "$base · ${String.format(java.util.Locale.US, "%.1f", paid / due * 100)}% collection rate" else base
}

@Composable
private fun PortfolioAtRisk(data: List<Row>) {
    val total = data.sumOf { it.num("outstanding_principal") }
    val atRisk = data.filter { it.str("bucket") != "Current" }.sumOf { it.num("outstanding_principal") }
    val par30 = data.filter { it.str("bucket") !in listOf("Current", "1–30 days") }.sumOf { it.num("outstanding_principal") }
    fun pct(v: Double) = if (total > 0) "${String.format(java.util.Locale.US, "%.1f", v / total * 100)}%" else "0%"
    Row(Modifier.fillMaxWidth().padding(top = 12.dp).clip(RoundedCornerShape(8.dp)).background(LF.Slate50).padding(12.dp)) {
        listOf(Triple("Portfolio", peso(total, compact = true), LF.Foreground), Triple("PAR 1+", pct(atRisk), Color(0xFFB45309)), Triple("PAR 30+", pct(par30), LF.Red600))
            .forEach { (label, value, color) ->
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(label, fontSize = 11.sp, color = LF.MutedForeground)
                    Text(value, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = color)
                }
            }
    }
}

@Composable
private fun DashboardSkeleton() {
    val bp = LocalBreaks.current
    @Composable fun Sk(h: Int, m: Modifier) = Box(m.height(h.dp).clip(RoundedCornerShape(12.dp)).background(LF.Muted))
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        GridRows(if (bp.lg) 5 else 2, if (bp.lg) 5 else 4) { _, m -> Sk(112, m) }
        GridRows(if (bp.lg) 4 else 2, 8) { _, m -> Sk(104, m) }
        GridRows(if (bp.lg) 2 else 1, 4, gap = 16.dp) { _, m -> Sk(288, m) }
    }
}
