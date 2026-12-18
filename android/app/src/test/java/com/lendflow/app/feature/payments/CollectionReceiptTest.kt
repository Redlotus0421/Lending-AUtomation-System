package com.lendflow.app.feature.payments

import com.lendflow.app.data.jsonOf
import com.lendflow.app.feature.payments.receipt.ReceiptAtm
import com.lendflow.app.feature.payments.receipt.buildCollectionReceiptModel
import com.lendflow.app.feature.payments.receipt.columnsFor
import com.lendflow.app.feature.payments.receipt.receiptLines
import com.lendflow.app.feature.payments.receipt.receiptRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Same expectations as src/features/payments/receipt/model.test.ts (collection receipts). */
class CollectionReceiptTest {
    // Mike has Loan 1, Loan 2 and a cash advance; 10,000 is withdrawn and 9,000 is deducted
    private fun line(id: String, n: Int, loan: String, type: String, label: String, amount: Int, left: Int) = jsonOf(
        "payment_id" to id, "payment_number" to "PAY-2026-0000$n", "receipt_number" to "OR-2026-0000$n", "loan_number" to loan,
        "loan_type" to type, "label" to label, "amount" to amount, "remaining_balance" to left,
    )
    private fun collection(atm: Int? = 10000) = jsonOf(
        "collection_id" to "c1", "payment_date" to "2026-12-18", "recorded_at" to "2026-12-18T07:05:00Z", "method" to "cash",
        "atm_withdrawal" to atm, "total_amount" to 9000,
        "lines" to listOf(
            line("p1", 21, "LN-2026-000007", "installment", "Loan 1", 2500, 7500),
            line("p2", 22, "LN-2026-000009", "installment", "Loan 2", 1500, 4500),
            line("p3", 23, "LN-2026-000011", "cash_advance", "Cash advance", 5000, 0),
        ),
        "borrower_name" to "Mike Santos", "borrower_code" to "BRW-000004", "collector_name" to "Maria Collector",
        "company" to jsonOf("name" to "Pautang ni Cris"),
    )

    @Test fun lists_every_loan_with_the_amount_deducted_and_the_amount_left() {
        val m = buildCollectionReceiptModel(collection())
        assertEquals("OR-2026-000021 to 000023", m.receiptNo)
        assertEquals("OR-1", receiptRange(listOf("OR-1")))
        assertEquals(listOf("Loan 1", "Loan 2", "Cash advance"), m.loans!!.map { it.label })
        assertEquals(9000.0, m.amount, 0.001)
        assertEquals(ReceiptAtm(10000.0, 9000.0, 1000.0), m.atm)
        assertFalse(m.isVoid)
        for (paper in listOf(58, 80)) {
            val lines = receiptLines(m, paper)
            val w = columnsFor(paper)
            lines.forEach { l ->
                assertTrue("too wide: ${l.text}", l.text.length <= if (l.big) w / 2 else w)
                assertTrue("not ASCII: ${l.text}", l.text.all { it.code in 0x20..0x7E })
            }
            val text = lines.joinToString("\n") { it.text }
            assertTrue(Regex("ATM Withdrawal\\s+P10,000\\.00").containsMatchIn(text))
            assertTrue(Regex("Loan 1\\s+P2,500\\.00").containsMatchIn(text))
            assertTrue(Regex("Loan 2\\s+P1,500\\.00").containsMatchIn(text))
            assertTrue(Regex("Cash advance\\s+P5,000\\.00").containsMatchIn(text))
            assertTrue(Regex(" Balance\\s+P7,500\\.00").containsMatchIn(text))
            assertTrue(text.contains(" Fully paid"))
            assertTrue(Regex("Total Deducted\\s+P9,000\\.00").containsMatchIn(text))
            assertTrue(Regex("Remaining Amount\\s+P1,000\\.00").containsMatchIn(text))
            assertFalse(text.contains("Payment No."))
            assertTrue(text.indexOf("ATM Withdrawal") < text.indexOf("Loan 1"))
            assertTrue(text.indexOf("Total Deducted") < text.indexOf("Remaining Amount"))
        }
    }

    @Test fun without_a_withdrawal_and_with_a_payment_reversed_later() {
        val cash = buildCollectionReceiptModel(collection(atm = null))
        assertNull(cash.atm)
        val text = receiptLines(cash, 58).joinToString("\n") { it.text }
        assertTrue(Regex("Total Paid\\s+P9,000\\.00").containsMatchIn(text))
        assertFalse(text.contains("Remaining Amount"))

        // Loan 2 was reversed afterwards: it is marked, and the totals no longer count it
        val m = buildCollectionReceiptModel(collection(), voided = listOf("p2"))
        assertEquals(7500.0, m.amount, 0.001)
        assertEquals(2500.0, m.atm!!.cashReturned, 0.001)
        assertFalse(m.isVoid)
        val t2 = receiptLines(m, 58).joinToString("\n") { it.text }
        assertTrue(Regex("Loan 2\\s+VOID").containsMatchIn(t2))
        assertTrue(t2.contains(" Payment reversed"))
        assertTrue(buildCollectionReceiptModel(collection(), voided = listOf("p1", "p2", "p3")).isVoid)
    }
}
