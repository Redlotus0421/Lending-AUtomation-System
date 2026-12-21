package com.lendflow.app.util

import com.lendflow.app.data.jsonOf
import com.lendflow.app.data.str
import com.lendflow.app.feature.payments.nameLoans
import org.junit.Assert.assertEquals
import org.junit.Test

class LoanLabelTest {
    @Test fun names_regular_loans_and_cash_advances_by_account_number() {
        assertEquals("Regular Loan #2", loanLabel("installment", 2))
        assertEquals("Cash Advance #1 (CA)", loanLabel("cash_advance", 1))
        assertEquals("Regular Loan", loanLabel(null, null))
        assertEquals("Cash Advance (CA)", loanLabel("cash_advance", null))
        assertEquals("Regular Loan #7", labelOf(jsonOf("loan_label" to "Regular Loan #7", "loan_type" to "installment", "type_seq" to 1)))
        assertEquals("Regular Loan #1 · LN-2026-000001", labelWithNumber(jsonOf("loan_type" to "installment", "type_seq" to 1, "loan_number" to "LN-2026-000001")))
    }

    @Test fun lists_regular_loans_first_then_cash_advances() {
        val names = nameLoans(listOf(
            jsonOf("id" to "ca", "loan_type" to "cash_advance", "type_seq" to 1, "created_at" to "2026-02-01", "loan_number" to "LN-3"),
            jsonOf("id" to "second", "loan_type" to "installment", "type_seq" to 2, "created_at" to "2026-03-01", "loan_number" to "LN-2"),
            jsonOf("id" to "first", "loan_type" to "installment", "type_seq" to 1, "created_at" to "2026-01-01", "loan_number" to "LN-1"),
        ))
        assertEquals(listOf("first" to "Regular Loan #1", "second" to "Regular Loan #2", "ca" to "Cash Advance #1 (CA)"), names.map { it.first.str("id") to it.second })
    }
}
