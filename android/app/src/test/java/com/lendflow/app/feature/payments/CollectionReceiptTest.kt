package com.lendflow.app.feature.payments

import com.lendflow.app.data.with
import com.lendflow.app.data.jsonOf
import com.lendflow.app.feature.payments.receipt.ReceiptAtm
import com.lendflow.app.feature.payments.receipt.Slip
import com.lendflow.app.feature.payments.receipt.buildCollectionReceiptModel
import com.lendflow.app.feature.payments.receipt.buildReceiptModel
import com.lendflow.app.feature.payments.receipt.columnsFor
import com.lendflow.app.feature.payments.receipt.fieldLines
import com.lendflow.app.feature.payments.receipt.paymentSlip
import com.lendflow.app.feature.payments.receipt.receiptLines
import com.lendflow.app.feature.payments.receipt.receiptRange
import com.lendflow.app.feature.payments.receipt.releaseSlip
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Same expectations as src/features/payments/receipt/model.test.ts. */
class CollectionReceiptTest {
    private fun line(id: String, n: String, loan: String, label: String, amount: Double, left: Double) = jsonOf(
        "payment_id" to id, "payment_number" to "PAY-2026-0000$n", "receipt_number" to "OR-2026-0000$n", "loan_number" to loan,
        "loan_type" to "installment", "label" to label, "amount" to amount, "remaining_balance" to left,
    )
    // the lender's reference receipt: 8,000 withdrawn, two loans paid, 4,520.67 deducted
    private fun reference(atm: Int? = 8000) = jsonOf(
        "collection_id" to "c1", "payment_date" to "2026-12-18", "recorded_at" to "2026-12-18T12:24:00Z", "method" to "cash",
        "atm_withdrawal" to atm, "total_amount" to 4520.67,
        "lines" to listOf(
            line("p1", "09", "LN-2026-000001", "Loan 1", 4004.0, 88000.0),
            line("p2", "10", "LN-2026-000011", "Loan 2", 516.67, 5166.66),
        ),
        "borrower_name" to "Almojid Asa Sucatan", "borrower_code" to "BRW-000001", "collector_name" to "Crisanto nang Tondo",
        "company" to jsonOf("name" to "Crisanto nang Tondo", "phone" to "+639305992419"),
        "footer_note" to "This is a system-generated acknowledgement receipt.",
    )
    private fun text(s: Slip, paper: Int) = receiptLines(s, paper).joinToString("\n") { it.text }
    private fun row(l: String, v: String) = l + " ".repeat(48 - l.length - v.length) + v
    private fun fits(s: Slip) {
        for (paper in listOf(58, 80)) {
            val w = columnsFor(paper)
            receiptLines(s, paper).forEach { l ->
                assertTrue("too wide: ${l.text}", l.text.length <= if (l.big) w / 2 else w)
                assertTrue("not ASCII: ${l.text}", l.text.all { it.code in 0x20..0x7E })
            }
        }
    }

    @Test fun prints_the_payment_receipt_exactly_as_the_reference() {
        val m = buildCollectionReceiptModel(reference())
        assertEquals("OR-2026-000009 to OR-2026-000010", m.receiptNo)
        assertEquals("OR-1", receiptRange(listOf("OR-1")))
        assertEquals(4520.67, m.amount, 0.001)
        assertEquals(ReceiptAtm(8000.0, 4520.67, 3479.33), m.atm)
        assertEquals(93166.66, m.remaining, 0.001)
        val rule = "-".repeat(48)
        val lines = receiptLines(paymentSlip(m), 80)
        assertEquals(listOf(
            "PAYMENT RECEIPT",
            "Crisanto nang Tondo",
            "+639305992419",
            rule,
            "Receipt No.: OR-2026-000009 to OR-2026-000010",
            "Date: Dec 18, 2026 8:24 PM",
            "Borrower: Almojid Asa Sucatan",
            "Borrower Code: BRW-000001",
            "Method: Cash",
            rule,
            "TRANSACTION SUMMARY",
            row("ATM Withdrawal", "P8,000.00"),
            row("Loan Payment Deduction", "-P4,520.67"),
            row("Cash Returned to Borrower", "P3,479.33"),
            rule,
            "LOAN PAYMENT BREAKDOWN",
            "Loan 1",
            "LN-2026-000001",
            row("Payment Deducted", "P4,004.00"),
            row("Outstanding Balance", "P88,000.00"),
            "",
            "Loan 2",
            "LN-2026-000011",
            row("Payment Deducted", "P516.67"),
            row("Outstanding Balance", "P5,166.66"),
            rule,
            row("Total Loan Payment", "P4,520.67"),
            row("Total Outstanding Balance", "P93,166.66"),
            rule,
            "Received by",
            "Crisanto nang Tondo",
        ), lines.map { it.text })
        assertEquals(listOf("PAYMENT RECEIPT", "TRANSACTION SUMMARY", "Cash Returned to Borrower", "LOAN PAYMENT BREAKDOWN", "Loan 1", "Loan 2", "Received by"),
            lines.filter { it.bold }.map { it.text.trim().replace(Regex("\\s{2,}.*"), "") })
        assertTrue(lines.first().center && lines.first().big)
        val all = text(paymentSlip(m), 80)
        listOf("Thank you", "Payment No.", "Status", "system-generated", "Due date", "REPRINT").forEach { assertFalse(it, all.contains(it)) }
        assertEquals(listOf("Receipt No.: OR-2026-000009 to", "             OR-2026-000010"), fieldLines("Receipt No.", m.receiptNo, 32))
        fits(paymentSlip(m))
    }

    @Test fun one_loan_without_a_withdrawal_and_reversed_payments() {
        val single = jsonOf(
            "receipt_number" to "OR-2026-000010", "payment_number" to "PAY-2026-000010", "payment_date" to "2026-11-25", "recorded_at" to "2026-11-25T05:30:00Z",
            "amount" to 2500, "method" to "e_wallet", "reference_no" to "GC-777", "remaining_balance" to 7500, "loan_number" to "LN-2026-000002",
            "loan_type" to "cash_advance", "borrower_name" to "Juan Dela Cruz Ñoño", "collector_name" to "Maria Collector", "company" to jsonOf("name" to "Pautang ni Cris"),
        )
        val m1 = buildReceiptModel(single)
        assertNull(m1.atm)
        assertEquals("Cash Advance (CA)", m1.loans.single().label)
        // receipts issued now carry the loan's account name
        assertEquals("Cash Advance #2 (CA)", buildReceiptModel(single.with("type_seq", 2)).loans.single().label)
        assertEquals("Regular Loan #3", buildReceiptModel(single.with("loan_label", "Regular Loan #3")).loans.single().label)
        val cash = text(paymentSlip(m1), 80)
        assertFalse(cash.contains("ATM Withdrawal"))
        assertTrue(Regex("Amount Paid\\s+P2,500\\.00").containsMatchIn(cash))
        assertTrue(cash.contains("Method: E-wallet"))
        assertTrue(cash.contains("Reference: GC-777"))
        assertTrue(cash.contains("Borrower: Juan Dela Cruz Nono"))
        assertTrue(Regex("Total Outstanding Balance\\s+P7,500\\.00").containsMatchIn(cash))
        val void = text(paymentSlip(buildReceiptModel(single, isVoid = true)), 58)
        assertTrue(void.contains("*** VOID ***"))
        assertTrue(void.contains("VOID - payment reversed"))

        // Loan 2 was reversed afterwards: it is marked, and the totals no longer count it
        val m = buildCollectionReceiptModel(reference(), voided = listOf("p2"))
        assertEquals(4004.0, m.amount, 0.001)
        assertEquals(3996.0, m.atm!!.cashReturned, 0.001)
        assertEquals(88000.0, m.remaining, 0.001)
        assertFalse(m.isVoid)
        assertTrue(text(paymentSlip(m), 80).contains("Loan 2\nLN-2026-000011\nVOID - payment reversed"))
        assertTrue(buildCollectionReceiptModel(reference(), voided = listOf("p1", "p2")).isVoid)
    }

    @Test fun release_receipt_for_a_renewal_and_a_cash_advance() {
        val d = jsonOf(
            "receipt_number" to "RL-2026-000003", "transaction" to "renewal", "loan_type" to "installment", "loan_number" to "LN-2026-000012",
            "release_date" to "2026-12-18", "released_at" to "2026-12-18T12:40:00Z", "method" to "cash",
            "principal" to 20000, "charges_deducted" to 400, "net_proceeds" to 19600, "renewal_deduction" to 5166.66, "cash_released" to 14433.34,
            "previous_loans" to listOf(jsonOf("loan_number" to "LN-2026-000011", "amount" to 5166.66)),
            "interest_rate" to 3, "rate_period" to "monthly", "total_interest" to 3600, "total_repayment" to 23600,
            "repayment_frequency" to "semimonthly", "pay_days" to listOf(5, 20), "installment_count" to 12, "installment_amount" to 1966.67,
            "last_installment_amount" to 1966.63, "first_due_date" to "2027-01-05", "last_due_date" to "2027-06-20",
            "borrower_name" to "Almojid Asa Sucatan", "borrower_code" to "BRW-000001", "released_by" to "Crisanto nang Tondo",
            "company" to jsonOf("name" to "Crisanto nang Tondo", "phone" to "+639305992419"),
        )
        val rule = "-".repeat(48)
        assertEquals(listOf(
            "LOAN RENEWAL RECEIPT",
            "Crisanto nang Tondo",
            "+639305992419",
            rule,
            "Receipt No.: RL-2026-000003",
            "Date: Dec 18, 2026 8:40 PM",
            "Borrower: Almojid Asa Sucatan",
            "Borrower Code: BRW-000001",
            "Type: Loan renewal",
            "Method: Cash",
            rule,
            "TRANSACTION SUMMARY",
            row("Loan Amount", "P20,000.00"),
            row("Fees Deducted", "-P400.00"),
            row("Previous Loan Balance", "-P5,166.66"),
            row("Cash Released to Borrower", "P14,433.34"),
            rule,
            "PREVIOUS LOAN SETTLED",
            "LN-2026-000011",
            row("Balance Settled", "P5,166.66"),
            row("Outstanding Balance", "P0.00"),
            rule,
            "NEW LOAN DETAILS",
            "Regular Loan",
            "LN-2026-000012",
            row("Interest Rate", "3% per month"),
            row("Total Interest", "P3,600.00"),
            row("Total Repayment", "P23,600.00"),
            row("12 Payments of", "P1,966.67"),
            row("Last Payment", "P1,966.63"),
            row("Frequency", "Semi-monthly (5th and 20th)"),
            row("First Due Date", "Jan 5, 2027"),
            row("Final Due Date", "Jun 20, 2027"),
            rule,
            "Released by",
            "Crisanto nang Tondo",
            "",
            "Received by",
            "",
            "",
            "_".repeat(28),
            "Almojid Asa Sucatan",
        ), receiptLines(releaseSlip(d), 80).map { it.text })
        fits(releaseSlip(d))

        val ca = jsonOf(
            "receipt_number" to "RL-2026-000004", "transaction" to "cash_advance", "loan_type" to "cash_advance", "loan_number" to "LN-2026-000013",
            "release_date" to "2026-12-18", "principal" to 5000, "charges_deducted" to 0, "renewal_deduction" to 0, "cash_released" to 5000,
            "interest_rate" to 5, "total_interest" to 250, "total_repayment" to 5250, "installment_count" to 1, "installment_amount" to 5250,
            "first_due_date" to "2027-01-02", "last_due_date" to "2027-01-02", "borrower_name" to "Mike Santos",
            "company" to jsonOf("name" to "Crisanto nang Tondo"),
        )
        val c = text(releaseSlip(ca), 80)
        assertTrue(c.contains("CASH ADVANCE RECEIPT"))
        assertTrue(c.contains("Type: Cash advance"))
        assertTrue(Regex("Interest \\(5%, one time\\)\\s+P250\\.00").containsMatchIn(c))
        assertTrue(Regex("Collection Date\\s+Jan 2, 2027").containsMatchIn(c))
        assertFalse(c.contains("Frequency"))
        assertFalse(c.contains("Method:"))
        assertFalse(c.contains("Released by"))
        assertFalse(c.contains("REPRINT"))
        fits(releaseSlip(ca))
    }
}
