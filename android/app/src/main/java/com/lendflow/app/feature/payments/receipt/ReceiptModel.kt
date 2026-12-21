package com.lendflow.app.feature.payments.receipt

import com.lendflow.app.data.intOrNull
import com.lendflow.app.util.loanLabel
import com.lendflow.app.data.Row
import com.lendflow.app.data.has
import com.lendflow.app.data.num
import com.lendflow.app.data.numbers
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.fmtTime
import com.lendflow.app.util.peso
import java.io.ByteArrayOutputStream
import java.text.Normalizer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

// Port of src/features/payments/receipt/model.ts + the ESC/POS part of print.ts.
// Thermal receipt content, built from frozen receipt snapshots (payment_receipts.data,
// payment_collections.data, loan_release_receipts.data). Printing or reprinting only reads them:
// no payment or receipt is ever created here, and a reprint is the same receipt as the first print.
//
// Every receipt is a Slip: a title, the business, "Label: value" fields, sections of rows between
// dashed rules, and who received / released the money. The payment receipt follows the lender's
// reference layout: TRANSACTION SUMMARY, LOAN PAYMENT BREAKDOWN, the totals, then Received by.

data class ReceiptCompany(val name: String, val address: String?, val phone: String?, val tin: String?)
data class ReceiptAtm(val withdrawal: Double, val payment: Double, val cashReturned: Double)
/** One loan on a payment receipt: what was deducted for it and what is left on it. */
data class ReceiptLoan(val label: String, val loanNo: String, val amount: Double, val remaining: Double, val isVoid: Boolean)

data class ReceiptModel(
    val company: ReceiptCompany,
    val receiptNo: String,
    val paymentNo: String,
    /** payment date (YYYY-MM-DD) and the time it was recorded */
    val date: String,
    val time: String?,
    val borrower: String,
    val borrowerCode: String?,
    val method: String,
    val reference: String?,
    /** total paid on this receipt (reversed lines left out) */
    val amount: Double,
    val atm: ReceiptAtm?,
    /** the loans paid: one for a single payment, several for a collection */
    val loans: List<ReceiptLoan>,
    /** what is still owed on the loans of this receipt */
    val remaining: Double,
    val receivedBy: String?,
    val isVoid: Boolean,
    /** settled from the proceeds of a renewal loan: no cash changed hands */
    val renewal: Boolean = false,
)

private val METHOD = mapOf(
    "cash" to "Cash", "bank_transfer" to "Bank transfer", "e_wallet" to "E-wallet", "check" to "Check", "other" to "Other", "renewal" to "Renewal offset",
)

/** `a || b` of the web: blank strings count as missing. */
private fun Row?.text(key: String): String? = strOrNull(key)?.ifBlank { null }

private fun round2(v: Double) = (v * 100).roundToLong() / 100.0
private fun company(c: Row?) = ReceiptCompany(c.text("legal_name") ?: c.text("name") ?: "", c.text("address"), c.text("phone"), c.text("tin"))

/** "OR-2026-000009 to OR-2026-000010": the receipt numbers of the payments in one collection. */
fun receiptRange(numbers: List<String>): String {
    val list = numbers.filter { it.isNotBlank() }
    return if (list.size > 1) "${list.first()} to ${list.last()}" else list.firstOrNull() ?: ""
}

/** A single payment (payment_receipts.data). */
fun buildReceiptModel(d: Row, isVoid: Boolean = false): ReceiptModel {
    val amount = d.num("amount")
    val atmW = if (d.has("atm_withdrawal")) d.num("atm_withdrawal") else null
    val recordedAt = d.text("recorded_at") ?: d.text("issued_at")
    return ReceiptModel(
        company = company(d.obj("company")),
        receiptNo = d.str("receipt_number"),
        paymentNo = d.str("payment_number"),
        date = d.str("payment_date"),
        time = recordedAt?.let { fmtTime(it).ifBlank { null } },
        borrower = d.str("borrower_name"),
        borrowerCode = d.text("borrower_code"),
        method = METHOD[d.str("method")] ?: d.str("method"),
        reference = d.text("reference_no"),
        amount = amount,
        // cash returned is always withdrawal - payment, never typed in
        atm = atmW?.let { ReceiptAtm(it, amount, round2(it - amount)) },
        loans = listOf(ReceiptLoan(d.text("loan_label") ?: loanLabel(d.text("loan_type"), d.intOrNull("type_seq")), d.str("loan_number"), amount, d.num("remaining_balance"), isVoid)),
        remaining = d.num("remaining_balance"),
        receivedBy = d.text("collector_name") ?: d.text("recorded_by"),
        isVoid = isVoid,
        renewal = d.str("method") == "renewal",
    )
}

/**
 * Several loans collected together (payment_collections.data). `voided` lists payments reversed since:
 * their lines are marked and left out of the totals, so the receipt shows where the money stands now.
 */
fun buildCollectionReceiptModel(d: Row, voided: List<String> = emptyList()): ReceiptModel {
    val lines = d.objs("lines")
    val loans = lines.map { l ->
        ReceiptLoan(
            label = l.text("label") ?: loanLabel(l.text("loan_type"), l.intOrNull("type_seq")),
            loanNo = l.str("loan_number"),
            amount = l.num("amount"),
            remaining = l.num("remaining_balance"),
            isVoid = l.str("payment_id") in voided,
        )
    }
    val live = loans.filter { !it.isVoid }
    val total = round2(live.sumOf { it.amount })
    val atmW = if (d.has("atm_withdrawal")) d.num("atm_withdrawal") else null
    val recordedAt = d.text("recorded_at") ?: d.text("issued_at")
    return ReceiptModel(
        company = company(d.obj("company")),
        receiptNo = receiptRange(lines.map { it.str("receipt_number") }),
        paymentNo = "",
        date = d.str("payment_date"),
        time = recordedAt?.let { fmtTime(it).ifBlank { null } },
        borrower = d.str("borrower_name"),
        borrowerCode = d.text("borrower_code"),
        method = METHOD[d.str("method")] ?: d.str("method"),
        reference = d.text("reference_no"),
        amount = total,
        // what is handed back is always withdrawal - total deducted, never typed in
        atm = atmW?.let { ReceiptAtm(it, total, round2(it - total)) },
        loans = loans,
        remaining = round2(live.sumOf { it.remaining }),
        receivedBy = d.text("collector_name") ?: d.text("recorded_by"),
        isVoid = loans.isNotEmpty() && live.isEmpty(),
    )
}

// ---------------------------------------------------------------------------
// Slip: what is printed, for any kind of receipt
// ---------------------------------------------------------------------------
sealed interface SlipRow {
    /** label on the left, amount on the right */
    data class Pair(val label: String, val value: String, val bold: Boolean = false, val large: Boolean = false) : SlipRow
    /** a line of its own: a loan's name, its number */
    data class Text(val text: String, val bold: Boolean = false) : SlipRow
    data object Gap : SlipRow
}
data class SlipField(val label: String, val value: String)
/** a block between dashed rules; it may start with a heading */
data class SlipSection(val heading: String?, val rows: List<SlipRow>)
/** centered at the end: "Received by" and the name; `sign` leaves a line to sign on */
data class SlipSign(val label: String, val name: String, val sign: Boolean = false)

data class Slip(
    /** document number, for the print job title */
    val docNo: String,
    val title: String,
    val company: ReceiptCompany,
    val isVoid: Boolean,
    /** "Receipt No.: OR-..." lines under the header */
    val fields: List<SlipField>,
    val sections: List<SlipSection>,
    val signoff: List<SlipSign>,
)

/** "-₱400.00": an amount taken off (named so it is not confused with the collections minus inside buildList). */
private fun deducted(n: Double) = "-${peso(n)}"

/** The payment receipt, laid out as in the lender's reference. */
fun paymentSlip(m: ReceiptModel): Slip {
    val atm = m.atm
    val breakdown = buildList {
        m.loans.forEachIndexed { i, l ->
            if (i > 0) add(SlipRow.Gap)
            add(SlipRow.Text(l.label, bold = true))
            if (l.loanNo.isNotEmpty()) add(SlipRow.Text(l.loanNo))
            if (l.isVoid) add(SlipRow.Text("VOID - payment reversed"))
            else {
                add(SlipRow.Pair(if (m.renewal) "Amount Settled" else if (atm != null) "Payment Deducted" else "Amount Paid", peso(l.amount)))
                add(SlipRow.Pair("Outstanding Balance", peso(l.remaining)))
            }
        }
    }
    return Slip(
        docNo = m.receiptNo,
        title = if (m.renewal) "RENEWAL SETTLEMENT" else "PAYMENT RECEIPT",
        company = m.company,
        isVoid = m.isVoid,
        fields = buildList {
            add(SlipField("Receipt No.", m.receiptNo))
            add(SlipField("Date", "${fmtDate(m.date)}${m.time?.let { " $it" } ?: ""}"))
            add(SlipField("Borrower", m.borrower))
            m.borrowerCode?.let { add(SlipField("Borrower Code", it)) }
            add(SlipField("Method", m.method))
            m.reference?.let { add(SlipField("Reference", it)) }
        },
        sections = listOf(
            SlipSection("TRANSACTION SUMMARY", if (atm != null) listOf(
                SlipRow.Pair("ATM Withdrawal", peso(atm.withdrawal)),
                SlipRow.Pair("Loan Payment Deduction", deducted(atm.payment)),
                SlipRow.Pair("Cash Returned to Borrower", peso(atm.cashReturned), bold = true, large = true),
            ) else if (m.renewal) listOf(SlipRow.Pair("Settled by Renewal", peso(m.amount), bold = true, large = true), SlipRow.Text("No cash was received."))
            else listOf(SlipRow.Pair("Amount Paid", peso(m.amount), bold = true, large = true))),
            SlipSection("LOAN PAYMENT BREAKDOWN", breakdown),
            SlipSection(null, listOf(SlipRow.Pair("Total Loan Payment", peso(m.amount)), SlipRow.Pair("Total Outstanding Balance", peso(m.remaining)))),
        ),
        signoff = listOfNotNull(m.receivedBy?.let { SlipSign(if (m.renewal) "Recorded by" else "Received by", it) }),
    )
}

private val FREQUENCY = mapOf("daily" to "Daily", "weekly" to "Weekly", "semimonthly" to "Semi-monthly", "monthly" to "Monthly")
private val PERIOD = mapOf("daily" to "day", "weekly" to "week", "semimonthly" to "half-month", "monthly" to "month", "yearly" to "year")
private val RELEASE_TITLE = mapOf("renewal" to "LOAN RENEWAL RECEIPT", "cash_advance" to "CASH ADVANCE RECEIPT", "new" to "LOAN RELEASE RECEIPT")
private val RELEASE_TYPE = mapOf("renewal" to "Loan renewal", "cash_advance" to "Cash advance", "new" to "New loan")
private fun trimRate(v: Double): String = java.math.BigDecimal(v).setScale(4, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()
private fun ordinal(n: Int) = "$n" + when {
    n % 100 in 11..13 -> "th"
    n % 10 == 1 -> "st"
    n % 10 == 2 -> "nd"
    n % 10 == 3 -> "rd"
    else -> "th"
}

/**
 * The receipt for a released loan (loan_release_receipts.data): the loan amount, what was deducted
 * from it (fees, and for a renewal the previous loan's balance), the cash released, and the terms.
 */
fun releaseSlip(d: Row): Slip {
    val kind = d.str("transaction").takeIf { it in RELEASE_TITLE } ?: "new"
    val ca = d.str("loan_type") == "cash_advance"
    val fees = d.num("charges_deducted")
    val previous = d.objs("previous_loans").filter { it.num("amount") > 0 }
    val deduction = d.num("renewal_deduction")
    val count = d.num("installment_count").toInt()
    val each = d.num("installment_amount")
    val last = d.num("last_installment_amount")
    val payDays = d.numbers("pay_days").map { it.toInt() }
    val days = if (payDays.size == 2) " (${ordinal(payDays[0])} and ${ordinal(payDays[1])})" else ""
    val time = d.text("released_at")?.let { fmtTime(it).ifBlank { null } }?.let { " $it" } ?: ""
    val firstDue = d.text("first_due_date")
    val lastDue = d.text("last_due_date")

    val summary = buildList {
        add(SlipRow.Pair("Loan Amount", peso(d.num("principal"))))
        if (fees > 0) add(SlipRow.Pair("Fees Deducted", deducted(fees)))
        if (deduction > 0) add(SlipRow.Pair("Previous Loan Balance", deducted(deduction)))
        add(SlipRow.Pair("Cash Released to Borrower", peso(d.num("cash_released")), bold = true, large = true))
    }
    val terms = buildList {
        add(SlipRow.Text(d.text("loan_label") ?: loanLabel(d.text("loan_type"), d.intOrNull("type_seq")), bold = true))
        add(SlipRow.Text(d.str("loan_number")))
        if (ca) {
            add(SlipRow.Pair("Interest (${trimRate(d.num("interest_rate"))}%, one time)", peso(d.num("total_interest"))))
            add(SlipRow.Pair("Total Repayment", peso(d.num("total_repayment"))))
            if (firstDue != null) add(SlipRow.Pair("Collection Date", fmtDate(firstDue)))
        } else {
            val period = d.text("rate_period")
            add(SlipRow.Pair("Interest Rate", "${trimRate(d.num("interest_rate"))}% per ${PERIOD[period] ?: period ?: "month"}"))
            add(SlipRow.Pair("Total Interest", peso(d.num("total_interest"))))
            add(SlipRow.Pair("Total Repayment", peso(d.num("total_repayment"))))
            if (count > 0 && each > 0) add(SlipRow.Pair(if (count == 1) "Payment" else "$count Payments of", peso(each)))
            if (count > 1 && last > 0 && abs(last - each) > 0.004) add(SlipRow.Pair("Last Payment", peso(last)))
            val freq = d.text("repayment_frequency")
            if (count > 1 && freq != null) add(SlipRow.Pair("Frequency", "${FREQUENCY[freq] ?: freq}$days"))
            if (firstDue != null) add(SlipRow.Pair(if (count == 1) "Due Date" else "First Due Date", fmtDate(firstDue)))
            if (count > 1 && lastDue != null) add(SlipRow.Pair("Final Due Date", fmtDate(lastDue)))
        }
    }
    val sections = buildList {
        add(SlipSection("TRANSACTION SUMMARY", summary))
        if (previous.isNotEmpty()) add(SlipSection("PREVIOUS LOAN SETTLED", buildList {
            previous.forEachIndexed { i, p ->
                if (i > 0) add(SlipRow.Gap)
                val label = p.text("loan_label")
                if (label != null) { add(SlipRow.Text(label, bold = true)); add(SlipRow.Text(p.str("loan_number"))) }
                else add(SlipRow.Text(p.str("loan_number"), bold = true))
                add(SlipRow.Pair("Balance Settled", peso(p.num("amount"))))
                add(SlipRow.Pair("Outstanding Balance", peso(0.0)))
            }
        }))
        add(SlipSection("NEW LOAN DETAILS", terms))
    }
    return Slip(
        docNo = d.str("receipt_number"),
        title = RELEASE_TITLE.getValue(kind),
        company = company(d.obj("company")),
        isVoid = false,
        fields = buildList {
            add(SlipField("Receipt No.", d.str("receipt_number")))
            add(SlipField("Date", "${fmtDate(d.str("release_date"))}$time"))
            add(SlipField("Borrower", d.str("borrower_name")))
            d.text("borrower_code")?.let { add(SlipField("Borrower Code", it)) }
            add(SlipField("Type", RELEASE_TYPE.getValue(kind)))
            d.text("method")?.let { add(SlipField("Method", METHOD[it] ?: it)) }
            d.text("reference_no")?.let { add(SlipField("Reference", it)) }
        },
        sections = sections,
        signoff = listOfNotNull(d.text("released_by")?.let { SlipSign("Released by", it) }, SlipSign("Received by", d.str("borrower_name"), sign = true)),
    )
}

// ---------------------------------------------------------------------------
// Plain-text layout shared by the Bluetooth (ESC/POS) printout: 32 columns on 58mm, 48 on 80mm.
// ---------------------------------------------------------------------------
data class ReceiptLine(val text: String, val center: Boolean = false, val bold: Boolean = false, val big: Boolean = false)

fun columnsFor(paper: Int) = if (paper == 58) 32 else 48

private val COMBINING = Regex("[\\u0300-\\u036f]")
private val NON_ASCII = Regex("[^\\x20-\\x7E]")

/** ASCII only: thermal printers' default code page has no peso sign or curly punctuation. */
fun ascii(s: String): String {
    val t = s.replace(Regex("₱\\s?"), "P").replace(Regex("[–—]"), "-").replace(Regex("[“”]"), "\"").replace(Regex("[‘’]"), "'")
        .replace("…", "...").replace("ñ", "n").replace("Ñ", "N")
    return Normalizer.normalize(t, Normalizer.Form.NFD).replace(COMBINING, "").replace(NON_ASCII, "")
}

private fun wrap(s: String, width: Int): List<String> {
    val out = mutableListOf<String>()
    for (para in ascii(s).split('\n')) {
        var line = ""
        for (word in para.split(Regex("\\s+")).filter { it.isNotEmpty() }) {
            line = when {
                line.isEmpty() -> word
                line.length + 1 + word.length <= width -> "$line $word"
                else -> { out += line; word }
            }
            while (line.length > width) { out += line.substring(0, width); line = line.substring(width) }
        }
        out += line
    }
    return out
}

/** Label on the left, value on the right; wraps the label when both do not fit. */
fun lr(label: String, value: String, width: Int): List<String> {
    val l = ascii(label)
    val v = ascii(value)
    if (l.length + 1 + v.length <= width) return listOf(l + " ".repeat(width - l.length - v.length) + v)
    return wrap(l, width) + (" ".repeat(max(width - v.length, 0)) + v.takeLast(width))
}

/** "Label: value"; a long value continues on the next line, under where the value started. */
fun fieldLines(label: String, value: String, width: Int): List<String> {
    val head = "${ascii(label)}: "
    val room = width - head.length
    if (room < 8) return wrap("$head$value", width)
    return wrap(value, room).mapIndexed { i, p -> (if (i == 0) head else " ".repeat(head.length)) + p }
}

fun receiptLines(s: Slip, paper: Int): List<ReceiptLine> {
    val w = columnsFor(paper)
    val rule = "-".repeat(w)
    val out = mutableListOf<ReceiptLine>()
    fun center(t: String, bold: Boolean = false, big: Boolean = false) =
        wrap(t, if (big) w / 2 else w).forEach { out += ReceiptLine(it, center = true, bold = bold, big = big) }

    center(s.title, bold = true, big = true)
    if (s.company.name.isNotEmpty()) center(s.company.name)
    s.company.address?.let { center(it) }
    s.company.phone?.let { center(it) }
    s.company.tin?.let { center("TIN $it") }
    if (s.isVoid) center("*** VOID ***", bold = true, big = true)
    out += ReceiptLine(rule)
    for (f in s.fields) fieldLines(f.label, f.value, w).forEach { out += ReceiptLine(it) }
    for (sec in s.sections) {
        out += ReceiptLine(rule)
        sec.heading?.let { h -> wrap(h, w).forEach { out += ReceiptLine(it, bold = true) } }
        for (r in sec.rows) when (r) {
            is SlipRow.Gap -> out += ReceiptLine("")
            is SlipRow.Text -> wrap(r.text, w).forEach { out += ReceiptLine(it, bold = r.bold) }
            is SlipRow.Pair -> lr(r.label, r.value, w).forEach { out += ReceiptLine(it, bold = r.bold) }
        }
    }
    out += ReceiptLine(rule)
    s.signoff.forEachIndexed { i, g ->
        if (i > 0) out += ReceiptLine("")
        center(g.label, bold = true)
        if (g.sign) {
            out += ReceiptLine("")
            out += ReceiptLine("")
            center("_".repeat(min(w - 8, 28)))
        }
        if (g.name.isNotEmpty()) center(g.name)
    }
    return out
}

// ---------------------------------------------------------------------------
// ESC/POS bytes (escposBytes in print.ts)
// ---------------------------------------------------------------------------
private const val ESC = 0x1b
private const val GS = 0x1d

fun escposBytes(s: Slip, paper: Int): ByteArray {
    val out = ByteArrayOutputStream()
    fun cmd(vararg b: Int) = b.forEach { out.write(it) }
    cmd(ESC, 0x40) // initialise
    for (l in receiptLines(s, paper)) {
        cmd(ESC, 0x61, if (l.center) 1 else 0)
        cmd(ESC, 0x45, if (l.bold) 1 else 0)
        cmd(GS, 0x21, if (l.big) 0x11 else 0x00)
        out.write(ascii(l.text).toByteArray(Charsets.US_ASCII))
        out.write(0x0a)
    }
    cmd(ESC, 0x61, 0); cmd(GS, 0x21, 0); cmd(ESC, 0x45, 0)
    cmd(ESC, 0x64, 4) // feed 4 lines so the tear-off clears the text
    cmd(GS, 0x56, 0x42, 0x00) // partial cut (ignored by printers without a cutter)
    return out.toByteArray()
}
