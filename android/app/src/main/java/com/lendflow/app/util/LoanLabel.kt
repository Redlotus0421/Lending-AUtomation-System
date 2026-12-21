package com.lendflow.app.util

import com.lendflow.app.data.intOrNull
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import kotlinx.serialization.json.JsonObject

// The name of a loan account everywhere in the app (same rule as src/lib/loanLabel.ts):
// "Regular Loan #2", "Cash Advance #1 (CA)". The number is the loan's place among the borrower's loans of
// the same type, given by the server when the loan is released (loans.type_seq); before release it has no number.

fun loanLabel(loanType: String?, seq: Int?): String {
    val n = if (seq != null && seq > 0) " #$seq" else ""
    return if (loanType == "cash_advance") "Cash Advance$n (CA)" else "Regular Loan$n"
}

/** The server's label when the row has one, else the same rule here. */
fun labelOf(row: JsonObject?): String {
    if (row == null) return ""
    return row.strOrNull("loan_label")?.ifBlank { null } ?: loanLabel(row.strOrNull("loan_type"), row.intOrNull("type_seq"))
}

/** "Regular Loan #2 · LN-2026-000024" */
fun labelWithNumber(row: JsonObject?): String =
    listOf(labelOf(row), row.str("loan_number")).filter { it.isNotBlank() }.joinToString(" · ")
