package com.lendflow.app.feature.payments

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Port of src/features/payments/shortfall.test.ts */
class ShortfallTest {
    private fun terms(type: String = "percent_monthly", rate: Double = 3.0, grace: Int = 3, enabled: Boolean = true) = PenaltyTerms(enabled, type, rate, grace)

    @Test fun `pays the oldest due date first and leaves the rest unpaid`() = assertEquals(
        mapOf("b" to 1500.0, "a" to 1500.0, "c" to 0.0),
        shareWithdrawal(3000.0, listOf(DueItem("a", 2000.0, "2026-12-15"), DueItem("b", 1500.0, "2026-11-30"), DueItem("c", 800.0, null))),
    )

    @Test fun `pays everything when there is enough, never more than what is due`() = assertEquals(
        mapOf("a" to 2000.1, "b" to 1500.2),
        shareWithdrawal(9000.0, listOf(DueItem("a", 2000.1, "2026-12-15"), DueItem("b", 1500.2, "2026-12-15"))),
    )

    @Test fun `keeps the given order for the same date and adds up to the centavo`() {
        val d = "2026-12-15"
        assertEquals(mapOf("a" to 33.37, "b" to 33.37, "c" to 33.36), shareWithdrawal(100.1, listOf(DueItem("a", 33.37, d), DueItem("b", 33.37, d), DueItem("c", 50.0, d))))
        assertEquals(mapOf("a" to 0.0), shareWithdrawal(0.0, listOf(DueItem("a", 10.0, null))))
    }

    @Test fun `what stays unpaid is the remainder of the cutoff, dated by its oldest unpaid part`() {
        val items = listOf(DueItem("1", 1000.0, "2026-11-30"), DueItem("2", 1000.0, "2026-12-15"))
        assertEquals(LeftUnpaid(800.0, "2026-12-15"), unpaidAfter(1200.0, items))
        assertEquals(LeftUnpaid(1000.0, "2026-11-30"), unpaidAfter(1000.0, items, "2"))
        assertEquals(LeftUnpaid(0.0, null), unpaidAfter(2000.0, items))
        assertEquals(LeftUnpaid(0.0, null), unpaidAfter(5000.0, items))
    }

    @Test fun `monthly penalty inside and after the grace days`() {
        assertEquals("If it is not paid by Dec 18, 2026, a late penalty of 3% per month (about ₱24.00 a month) is added until it is paid.", penaltyNote(800.0, "2026-12-15", terms(), "2026-12-15"))
        assertTrue(penaltyNote(800.0, "2026-12-15", terms(), "2026-12-18").startsWith("If it is not paid by Dec 18, 2026"))
        assertEquals("A late penalty of 3% per month (about ₱24.00 a month) is added to it until it is paid.", penaltyNote(800.0, "2026-12-15", terms(), "2026-12-19"))
    }

    @Test fun `daily, one-time and fixed penalties, and none`() {
        assertTrue("0.5% per day (about ₱5.00 a day)" in penaltyNote(1000.0, "2026-12-15", terms("percent_daily", 0.5, 0), "2026-12-15"))
        assertTrue("one-time late penalty of 3% (about ₱30.00)" in penaltyNote(1000.0, "2026-12-15", terms("percent_once"), "2026-12-15"))
        assertTrue("one-time late penalty of ₱100.00" in penaltyNote(1000.0, "2026-12-15", terms("fixed", 100.0), "2026-12-15"))
        assertTrue("already included" in penaltyNote(1000.0, "2026-12-15", terms("fixed"), "2027-01-05"))
        assertTrue("No late penalty is set" in penaltyNote(1000.0, "2026-12-15", terms(enabled = false), "2026-12-15"))
    }
}
