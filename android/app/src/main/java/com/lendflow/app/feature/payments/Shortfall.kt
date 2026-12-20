package com.lendflow.app.feature.payments

import com.lendflow.app.data.Row
import com.lendflow.app.data.bool
import com.lendflow.app.data.int
import com.lendflow.app.data.num
import com.lendflow.app.data.strOrNull
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.peso
import com.lendflow.app.util.trimNumber
import java.time.LocalDate
import kotlin.math.roundToLong

// Port of src/features/payments/shortfall.ts: the money withdrawn from the borrower's ATM is not enough for
// the payment that is due. The server computes the real penalty (lf_penalty_increment); this only explains
// it before the payment is posted.

data class PenaltyTerms(val enabled: Boolean, val type: String?, val rate: Double, val graceDays: Int)

fun penaltyTermsOf(loan: Row?) = PenaltyTerms(loan.bool("penalty_enabled"), loan.strOrNull("penalty_type"), loan.num("penalty_rate"), loan.int("penalty_grace_days"))

/** One amount due: an installment, or what is due on one loan. */
data class DueItem(val id: String, val due: Double, val date: String?)

data class LeftUnpaid(val short: Double, val date: String?)

private fun cents(v: Double): Long = (v * 100).roundToLong()

/**
 * Shares one withdrawal between what is due on each item, the oldest due date first (in the given order
 * when the dates are equal). Nothing gets more than its due; with enough money everything is paid in full.
 */
fun shareWithdrawal(withdrawn: Double, items: List<DueItem>): Map<String, Double> {
    var left = cents(withdrawn).coerceAtLeast(0)
    return items.sortedBy { it.date ?: "9999" }.associate { x -> // sortedBy is stable
        val take = minOf(left, cents(x.due).coerceAtLeast(0))
        left -= take
        x.id to take / 100.0
    }
}

/** What stays unpaid after paying [amount] on these installments: the total, and the oldest date it belongs to. */
fun unpaidAfter(amount: Double, items: List<DueItem>, firstId: String? = null): LeftUnpaid {
    // the engine pays the chosen installment first, then the oldest
    val order = items.sortedWith(compareBy({ it.id != firstId }, { it.date ?: "9999" }))
    var left = cents(amount)
    var short = 0L
    var date: String? = null
    for (x in order) {
        val take = minOf(left, cents(x.due))
        left -= take
        val rest = cents(x.due) - take
        if (rest > 0) {
            short += rest
            val d = x.date
            val known = date
            if (d != null && (known == null || d < known)) date = d
        }
    }
    return LeftUnpaid(short / 100.0, date)
}

/** Plain-language rule for the part left unpaid on the payment due on [due], as of the payment date. */
fun penaltyNote(short: Double, due: String, terms: PenaltyTerms, asOf: String): String {
    if (!terms.enabled || terms.type == null || terms.rate <= 0) return "No late penalty is set for this loan, so nothing is added to it."
    val lastFreeDay = LocalDate.parse(due).plusDays(terms.graceDays.toLong()).toString()
    val late = asOf > lastFreeDay
    val pct = "${trimNumber(terms.rate, 4)}%"
    val share = peso(short * terms.rate / 100)
    if (terms.type == "fixed" || terms.type == "percent_once") {
        if (late) return "The one-time late penalty is already included."
        val what = if (terms.type == "fixed") peso(terms.rate) else "$pct (about $share)"
        return "If it is not paid by ${fmtDate(lastFreeDay)}, a one-time late penalty of $what is added."
    }
    val per = if (terms.type == "percent_daily") "day" else "month"
    val what = "$pct per $per (about $share a $per)"
    return if (late) "A late penalty of $what is added to it until it is paid."
    else "If it is not paid by ${fmtDate(lastFreeDay)}, a late penalty of $what is added until it is paid."
}
