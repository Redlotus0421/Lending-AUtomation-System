package com.lendflow.app.feature.loans.migration

// Migrate an existing borrower / loan (src/features/loans/migration/MigrateLoanPage.tsx on the web):
// loans released before the business used LendFlow. Separate from the new-loan application: nothing is
// disbursed, approved or signed; the loan continues from the first unpaid installment. The balance, the
// allocation of past payments and the remaining schedule are computed by the database.

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.PersonSearch
import androidx.compose.material.icons.filled.PlaylistAddCheck
import androidx.compose.material.icons.filled.RestartAlt
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.BorrowersService
import com.lendflow.app.data.DataBus
import com.lendflow.app.data.MigrationService
import com.lendflow.app.data.Row
import com.lendflow.app.data.bool
import com.lendflow.app.data.boolOrNull
import com.lendflow.app.data.int
import com.lendflow.app.data.jsonOf
import com.lendflow.app.data.num
import com.lendflow.app.data.numOrNull
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.readable
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.strings
import com.lendflow.app.data.toJson
import com.lendflow.app.feature.loans.ActionBar
import com.lendflow.app.feature.loans.Drafts
import com.lendflow.app.feature.loans.ErrorBox
import com.lendflow.app.feature.loans.LnCell
import com.lendflow.app.feature.loans.LnCol
import com.lendflow.app.feature.loans.LnGrid
import com.lendflow.app.feature.loans.LnRow
import com.lendflow.app.feature.loans.MainAside
import com.lendflow.app.feature.loans.RestoredBanner
import com.lendflow.app.feature.loans.ScrollToTopOnChange
import com.lendflow.app.feature.loans.WizardStepper
import com.lendflow.app.feature.loans.numText
import com.lendflow.app.feature.loans.rememberDraftSaver
import com.lendflow.app.feature.loans.rememberPreview
import com.lendflow.app.feature.loans.simplified.BorrowerFiles
import com.lendflow.app.feature.loans.simplified.LoanTypeCards
import com.lendflow.app.feature.loans.simplified.NewBorrowerStep
import com.lendflow.app.feature.loans.simplified.SearchStep
import com.lendflow.app.feature.loans.simplified.SimplifiedState
import com.lendflow.app.feature.loans.simplified.saveBorrower
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.CheckboxRow
import com.lendflow.app.ui.components.DateField
import com.lendflow.app.ui.components.Field
import com.lendflow.app.ui.components.FormRow
import com.lendflow.app.ui.components.KV
import com.lendflow.app.ui.components.KeyValue
import com.lendflow.app.ui.components.MoneyInput
import com.lendflow.app.ui.components.Notice
import com.lendflow.app.ui.components.NumberInput
import com.lendflow.app.ui.components.PageHeader
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.Panel
import com.lendflow.app.ui.components.RadioOptions
import com.lendflow.app.ui.components.SelectField
import com.lendflow.app.ui.components.Spinner
import com.lendflow.app.ui.components.SummaryRow
import com.lendflow.app.ui.components.SwitchRow
import com.lendflow.app.ui.components.TextInput
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.components.isCompact
import com.lendflow.app.ui.components.rememberDebounced
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.components.rememberRunner
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.FREQUENCIES
import com.lendflow.app.util.INSTALLMENT_STATUS
import com.lendflow.app.util.METHOD_LABEL
import com.lendflow.app.util.Opt
import com.lendflow.app.util.PAYMENT_METHODS
import com.lendflow.app.util.RATE_PERIODS
import com.lendflow.app.util.Tone
import com.lendflow.app.util.addDays
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.peso
import com.lendflow.app.util.plainAmount
import com.lendflow.app.util.todayManila
import com.lendflow.app.util.trimNumber
import kotlinx.serialization.json.JsonObject
import java.util.UUID

private val STEPS = listOf("borrower" to "Borrower", "loan" to "Original loan", "payments" to "Payments & balance", "review" to "Review")

/** A payment made before LendFlow, as typed. */
internal data class PastPayment(val date: String = "", val amount: String = "", val method: String = "cash", val reference: String = "") {
    fun toJson() = jsonOf("date" to date, "amount" to amount, "method" to method, "reference" to reference)
}

/** A remaining installment typed by the lender. */
internal data class OpenInstallment(val due: String = "", val amount: String = "") {
    fun toJson() = jsonOf("due" to due, "amount" to amount)
}

/** Everything the screen holds. The borrower entries and the common loan fields reuse the new-loan state. */
@Stable
internal class MigrationState(initial: JsonObject?, borrowerParam: String?, files: BorrowerFiles, defaultRate: String, defaultFrequency: String, defaultMethod: String, defaultRatePeriod: String, defaultPenalty: Boolean) {
    val base = SimplifiedState(initial.obj("base"), null, borrowerParam, files, "", defaultRate, defaultFrequency)
    var step by mutableStateOf(initial.strOrNull("step") ?: if (borrowerParam != null) "loan" else "borrower")
    /** "existing" (already registered) or "new"; null = not chosen yet */
    var kind by mutableStateOf(initial.strOrNull("kind") ?: if (borrowerParam != null) "existing" else null)
    var reference by mutableStateOf(initial.str("reference"))
    var loanDate by mutableStateOf(initial.str("loanDate"))
    var method by mutableStateOf(initial.strOrNull("method") ?: defaultMethod)
    var ratePeriod by mutableStateOf(initial.strOrNull("ratePeriod") ?: defaultRatePeriod)
    var termUnit by mutableStateOf(initial.strOrNull("termUnit") ?: "months")
    var payDay1 by mutableStateOf(initial.strOrNull("payDay1") ?: "15")
    var payDay2 by mutableStateOf(initial.strOrNull("payDay2") ?: "30")
    /** "none", "total" (only the total is known) or "itemized" */
    var payMode by mutableStateOf(initial.strOrNull("payMode") ?: "none")
    var payments by mutableStateOf(initial.objs("payments").map { PastPayment(it.str("date"), it.str("amount"), it.strOrNull("method") ?: "cash", it.str("reference")) })
    var totalPaid by mutableStateOf(initial.str("totalPaid"))
    var lastPaid by mutableStateOf(initial.str("lastPaid"))
    var asOf by mutableStateOf(initial.strOrNull("asOf") ?: todayManila())
    /** blank = the computed balance */
    var balance by mutableStateOf(initial.str("balance"))
    var penalties by mutableStateOf(initial.str("penalties"))
    var penaltyEnabled by mutableStateOf(initial.boolOrNull("penaltyEnabled") ?: defaultPenalty)
    /** null = the computed remaining schedule */
    var schedule by mutableStateOf(if (initial?.containsKey("schedule") == true && initial["schedule"] !is kotlinx.serialization.json.JsonNull) initial.objs("schedule").map { OpenInstallment(it.str("due"), it.str("amount")) } else null)
    var notes by mutableStateOf(initial.str("notes"))
    var confirmDuplicate by mutableStateOf(false)
    var requestKey by mutableStateOf(initial.strOrNull("requestKey") ?: UUID.randomUUID().toString())
    var done by mutableStateOf<Row?>(null)

    fun toJson(): JsonObject = jsonOf(
        "v" to 1, "base" to base.toJson(), "step" to step, "kind" to kind, "reference" to reference, "loanDate" to loanDate, "method" to method,
        "ratePeriod" to ratePeriod, "termUnit" to termUnit, "payDay1" to payDay1, "payDay2" to payDay2, "payMode" to payMode,
        "payments" to payments.map { it.toJson() }, "totalPaid" to totalPaid, "lastPaid" to lastPaid, "asOf" to asOf, "balance" to balance,
        "penalties" to penalties, "penaltyEnabled" to penaltyEnabled, "schedule" to schedule?.map { it.toJson() }, "notes" to notes, "requestKey" to requestKey,
    )

    /** Another loan of the same borrower: keep the borrower, clear the loan. */
    fun nextLoan(borrowerId: String) {
        base.borrowerId = borrowerId; kind = "existing"; base.principal = ""; base.term = ""; base.firstDue = null; base.collectionDate = null
        reference = ""; loanDate = ""; payMode = "none"; payments = emptyList(); totalPaid = ""; lastPaid = ""; asOf = todayManila()
        balance = ""; penalties = ""; schedule = null; notes = ""; confirmDuplicate = false; requestKey = UUID.randomUUID().toString(); done = null
        step = "loan"
    }

    /** What is still missing before the server can compute the loan (shown when Continue is tapped). */
    fun missingLoan(): String? {
        val ca = base.loanType == "cash_advance"
        return when {
            (base.principal.toDoubleOrNull() ?: 0.0) <= 0 -> "Enter the original loan amount"
            loanDate.isBlank() -> "Enter the original loan date"
            ca && base.collectionDate.isNullOrBlank() -> "Enter the collection date"
            !ca && (base.term.toIntOrNull() ?: 0) <= 0 -> "Enter the loan term"
            base.rate.toDoubleOrNull() == null -> "Enter the interest rate"
            !ca && base.frequency == "semimonthly" && (payDay1.toIntOrNull() == null || payDay2.toIntOrNull() == null) -> "Enter the two pay days"
            else -> null
        }
    }

    fun missingPayments(): String? = when {
        payMode == "itemized" && payments.isEmpty() -> "Add the past payments, or choose another option"
        payMode == "itemized" && payments.any { it.date.isBlank() || (it.amount.toDoubleOrNull() ?: 0.0) <= 0 } -> "Enter the date and amount of every past payment"
        payMode == "total" && (totalPaid.toDoubleOrNull() ?: 0.0) <= 0 -> "Enter the total already paid"
        schedule?.isEmpty() == true -> "Add the remaining installments"
        schedule?.any { it.due.isBlank() || (it.amount.toDoubleOrNull() ?: 0.0) <= 0 } == true -> "Enter the due date and amount of every remaining installment"
        else -> null
    }

    /** Request for the server; [withPayments] = false on the loan step (terms only). */
    fun input(withPayments: Boolean): Map<String, Any?>? {
        if (missingLoan() != null || (withPayments && missingPayments() != null)) return null
        val ca = base.loanType == "cash_advance"
        val m = linkedMapOf<String, Any?>(
            "loan_type" to base.loanType, "principal" to base.principal.toDouble(), "interest_rate" to base.rate.toDouble(), "loan_date" to loanDate,
            "original_reference" to reference.trim().ifEmpty { null }, "penalty_enabled" to penaltyEnabled,
        )
        if (kind == "existing") m["borrower_id"] = base.borrowerId
        if (ca) m["collection_date"] = base.collectionDate
        else {
            m["interest_method"] = method
            m["rate_period"] = ratePeriod
            m["repayment_frequency"] = base.frequency
            m["first_due_date"] = base.firstDue
            m[if (termUnit == "months") "term_months" else "term_count"] = base.term.toInt()
            if (base.frequency == "semimonthly") m["pay_days"] = listOf(payDay1.toInt(), payDay2.toInt())
        }
        if (withPayments) {
            m["as_of"] = asOf
            m["notes"] = notes.trim().ifEmpty { null }
            when (payMode) {
                "itemized" -> m["payments"] = payments.map {
                    mapOf("payment_date" to it.date, "amount" to it.amount.toDouble(), "method" to it.method, "reference_no" to it.reference.trim().ifEmpty { null })
                }
                "total" -> { m["total_paid"] = totalPaid.toDouble(); m["last_payment_date"] = lastPaid.ifBlank { null } }
            }
            m["unpaid_penalties"] = penalties.toDoubleOrNull()
            val sch = schedule
            if (sch != null) m["remaining_schedule"] = sch.map { mapOf("due_date" to it.due, "amount" to it.amount.toDouble()) }
            else m["outstanding_balance"] = balance.toDoubleOrNull()
        }
        return m
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MigrateLoanScreen(borrowerId: String?) {
    val auth by AppState.state.collectAsState()
    val router = LocalRouter.current
    val ctx = LocalContext.current
    if (auth.settings == null) return PageLoader()
    val interest = auth.setting("interest")
    val draftKey = "migrate:${auth.access.strOrNull("user_id") ?: "anon"}"
    val initial = remember {
        val d = Drafts.load(ctx, draftKey)
        if (d == null || d.int("v") != 1) null
        // opened for a specific borrower: entries of someone else are not mixed in
        else if (borrowerId != null && d.obj("base").strOrNull("borrowerId") != borrowerId) { Drafts.clear(ctx, draftKey); null }
        else d
    }
    val defaultRate = interest.numOrNull("default_rate")?.let { numText(it) } ?: ""
    val defaultFrequency = auth.setting("repayment").strOrNull("default_frequency") ?: "monthly"
    val fresh = {
        MigrationState(null, null, BorrowerFiles(), defaultRate, defaultFrequency, interest.strOrNull("default_method") ?: "flat",
            interest.strOrNull("default_rate_period") ?: "monthly", auth.setting("penalty").bool("enabled"))
    }
    var m by remember {
        mutableStateOf(
            MigrationState(initial, borrowerId, if (initial != null) Drafts.getFiles<BorrowerFiles>(draftKey) ?: BorrowerFiles() else BorrowerFiles(), defaultRate, defaultFrequency,
                interest.strOrNull("default_method") ?: "flat", interest.strOrNull("default_rate_period") ?: "monthly", auth.setting("penalty").bool("enabled")),
        )
    }
    var restored by remember { mutableStateOf(initial != null && (m.kind != null || m.loanDate.isNotBlank())) }
    val s = m.base
    val top = remember { BringIntoViewRequester() }
    ScrollToTopOnChange("${m.step}${m.done != null}", top)
    val saver = rememberDraftSaver(draftKey, enabled = true, value = m.toJson())
    saver.enabled = m.done == null

    val existing = rememberLoad(s.borrowerId, enabled = m.kind == "existing" && s.borrowerId != null) { BorrowersService.get(s.borrowerId!!) }
    val borrowerName = if (m.kind == "existing") existing.data.str("full_name") else s.borrower.fullName

    val stepIndex = STEPS.indexOfFirst { it.first == m.step }.coerceAtLeast(0)
    val withPayments = m.step == "payments" || m.step == "review"
    val input = m.input(withPayments)
    val json = input?.toJson()?.toString()
    val debounced = rememberDebounced(json, 400)
    val preview = rememberPreview(debounced, enabled = m.step != "borrower" && m.done == null) { MigrationService.preview(it) }
    val isFresh = json != null && debounced == json && preview.freshFor(debounced)
    val runner = rememberRunner()

    fun startOver() { Drafts.clear(ctx, draftKey); m = fresh(); restored = false }
    BackHandler(enabled = runner.busy) { Toasts.error("Please wait — saving the loan…") }
    BackHandler(enabled = !runner.busy && m.done == null && (stepIndex > 0 || m.kind != null)) {
        if (stepIndex > 0) m.step = STEPS[stepIndex - 1].first else m.kind = null
    }

    fun save() = runner.run {
        val body = m.input(true) ?: throw IllegalStateException(m.missingLoan() ?: m.missingPayments() ?: "Complete the highlighted details")
        val bid = if (m.kind == "existing") s.borrowerId else saveBorrower(s).first
        val r = MigrationService.migrate(body + ("borrower_id" to bid) + ("idempotency_key" to m.requestKey) + ("confirm_duplicate" to m.confirmDuplicate))
        saver.stop()
        m.done = r
        Toasts.success("Loan ${r.str("loan_number")} migrated")
    }

    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.bringIntoViewRequester(top)) {
            PageHeader(
                "Migrate existing loan",
                "For loans released before you used LendFlow. The loan continues from its next unpaid installment — nothing is released again.",
                onBack = {
                    when {
                        runner.busy -> Unit
                        m.done == null && stepIndex > 0 -> m.step = STEPS[stepIndex - 1].first
                        !router.back() -> router.root("/loans")
                    }
                },
                actions = if (m.done == null && (m.kind != null || stepIndex > 0) && !runner.busy) ({ Btn("Start over", ::startOver, variant = BtnVariant.Ghost, icon = Icons.Default.RestartAlt, small = true) }) else null,
            )
        }
        val done = m.done
        if (done != null) {
            DoneStep(done, borrowerName, onView = { router.replace("/loans/${done.str("id")}") }, onAnother = { m.nextLoan(done.str("borrower_id")) }, onNext = { m = fresh() })
            return@Column
        }
        if (restored) RestoredBanner("Your unsaved entries were restored.", ::startOver) { restored = false }
        WizardStepper(STEPS.map { it.second }, stepIndex, enabled = { it < stepIndex && !runner.busy }, onClick = { m.step = STEPS[it].first })

        when (m.step) {
            "borrower" -> when (m.kind) {
                null -> KindStep { m.kind = it }
                "existing" -> SearchStep(s.borrowerId, onBack = { m.kind = null }, emptyHint = "Check the spelling, or go back and register the borrower.") { b -> s.borrowerId = b.str("id"); m.step = "loan" }
                else -> NewBorrowerStep(
                    s, setFiles = { s.files = it; Drafts.setFiles(draftKey, it) }, onBack = { m.kind = null }, onNext = { m.step = "loan" },
                    onRenewInstead = { id -> s.borrowerId = id; m.kind = "existing"; m.step = "loan" }, migrating = true,
                )
            }
            "loan" -> MainAside(
                main = {
                    OriginalLoanPanel(m, borrowerName)
                    ActionBar {
                        Btn("Back", { m.step = "borrower" }, Modifier.height(48.dp), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
                        Btn("Continue to payments", {
                            val miss = m.missingLoan()
                            when {
                                miss != null -> Toasts.error(miss)
                                preview.error != null -> Toasts.error(preview.error)
                                else -> m.step = "payments"
                            }
                        }, Modifier.weight(1f).height(48.dp), icon = Icons.AutoMirrored.Filled.ArrowForward)
                    }
                },
                aside = { SummaryPanel("Original loan", preview.data.takeIf { input != null }, if (input != null) preview.error else null, preview.fetching, isFresh, termsOnly = true) },
            )
            "payments" -> MainAside(
                main = {
                    PaymentsPanel(m, preview.data)
                    BalancePanel(m, preview.data)
                    RemainingPanel(m, preview.data)
                    ActionBar {
                        Btn("Back", { m.step = "loan" }, Modifier.height(48.dp), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
                        Btn("Review", {
                            val miss = m.missingPayments()
                            when {
                                miss != null -> Toasts.error(miss)
                                preview.error != null -> Toasts.error(preview.error)
                                else -> m.step = "review"
                            }
                        }, Modifier.weight(1f).height(48.dp), icon = Icons.AutoMirrored.Filled.ArrowForward)
                    }
                },
                aside = { SummaryPanel("Balance to bring forward", preview.data.takeIf { input != null }, if (input != null) preview.error else m.missingPayments(), preview.fetching, isFresh, termsOnly = false) },
            )
            else -> ReviewStep(m, borrowerName, preview.data, preview.error, preview.fetching, isFresh, runner.busy, onBack = { m.step = "payments" }, onSave = ::save)
        }
    }
    // a restored draft can point to a step whose data is gone
    LaunchedEffect(m.step, m.kind, s.borrowerId) {
        if (m.step != "borrower" && (m.kind == null || (m.kind == "existing" && s.borrowerId == null))) m.step = "borrower"
        else if (m.step == "review" && m.input(true) == null) m.step = if (m.missingLoan() != null) "loan" else "payments"
        else if (m.step == "payments" && m.missingLoan() != null) m.step = "loan"
    }
    if (existing.error != null && m.kind == "existing" && m.step != "borrower") LaunchedEffect(existing.error) { Toasts.error(existing.error ?: "") }
}

// ---------------------------------------------------------------------------
@Composable
private fun KindStep(onPick: (String) -> Unit) {
    FormRow(
        { KindCard(Icons.Default.PersonAdd, "Not registered yet", "Enter the borrower's details from your records, then the loan.") { onPick("new") } },
        { KindCard(Icons.Default.PersonSearch, "Already in LendFlow", "Find the borrower and add their existing loan.") { onPick("existing") } },
    )
}

@Composable
private fun KindCard(icon: ImageVector, title: String, text: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier.fillMaxWidth().clip(shape).background(Color.White).border(1.dp, LF.Border, shape).clickable(onClick = onClick).padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(28.dp), tint = LF.Blue)
        Column(Modifier.weight(1f).padding(horizontal = 14.dp)) {
            Text(title, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Text(text, fontSize = 13.sp, color = LF.MutedForeground)
        }
        Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(18.dp), tint = LF.MutedForeground)
    }
}

// ---------------------------------------------------------------------------
@Composable
private fun OriginalLoanPanel(m: MigrationState, borrowerName: String) {
    val s = m.base
    val ca = s.loanType == "cash_advance"
    val today = todayManila()
    Panel(title = "Original loan", description = if (borrowerName.isNotBlank()) "For $borrowerName — copy the terms from your records" else "Copy the terms from your records") {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            LoanTypeCards(s.loanType) { s.loanType = it }
            FormRow(
                { Field("Original loan amount (₱)", required = true) { MoneyInput(s.principal, { s.principal = it }, placeholder = "20,000.00") } },
                { Field("Old loan no. / reference", hint = "Optional — e.g. notebook page or contract number") { TextInput(m.reference, { m.reference = it }) } },
            )
            FormRow(
                { Field("Original loan date", required = true) { DateField(m.loanDate, { m.loanDate = it; m.schedule = null }, maxDate = today) } },
                {
                    if (ca) Field("Collection date", required = true) { DateField(s.collectionDate ?: "", { s.collectionDate = it.ifBlank { null }; m.schedule = null }, minDate = m.loanDate.ifBlank { null }?.let { addDays(it, 1) }) }
                    else Field("First due date", hint = "Leave blank for one period after the loan date") {
                        DateField(s.firstDue ?: "", { s.firstDue = it.ifBlank { null }; m.schedule = null }, clearable = true, minDate = m.loanDate.ifBlank { null }?.let { addDays(it, 1) })
                    }
                },
            )
            if (!ca) {
                FormRow(
                    { Field("Payment frequency") { SelectField(s.frequency, FREQUENCIES.map { Opt(it.value, it.label) }, { s.frequency = it; m.schedule = null }) } },
                    {
                        Field("Loan term", required = true) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                NumberInput(s.term, { s.term = it.take(4); m.schedule = null }, Modifier.weight(1f), decimal = false, placeholder = "6")
                                SelectField(m.termUnit, listOf(Opt("months", "months"), Opt("installments", "payments")), { m.termUnit = it; m.schedule = null }, Modifier.weight(1.2f))
                            }
                        }
                    },
                )
                if (s.frequency == "semimonthly") FormRow(
                    { Field("First pay day of the month") { NumberInput(m.payDay1, { m.payDay1 = it.take(2) }, decimal = false) } },
                    { Field("Second pay day of the month") { NumberInput(m.payDay2, { m.payDay2 = it.take(2) }, decimal = false) } },
                )
            }
            FormRow(
                {
                    Field(if (ca) "Interest (%) — one-time" else "Interest rate (%)", required = true) {
                        if (ca) NumberInput(s.rate, { s.rate = it }, suffix = "whole period")
                        else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            NumberInput(s.rate, { s.rate = it }, Modifier.weight(1f))
                            SelectField(m.ratePeriod, RATE_PERIODS, { m.ratePeriod = it }, Modifier.weight(1.2f))
                        }
                    }
                },
                { if (!ca) Field("Interest method") { SelectField(m.method, METHOD_LABEL.map { Opt(it.key, it.value) }, { m.method = it }) } },
            )
        }
    }
}

// ---------------------------------------------------------------------------
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PaymentsPanel(m: MigrationState, preview: Row?) {
    Panel(title = "Payments already made", description = "Recorded as history. They are not counted as collections in your reports.") {
        RadioOptions(
            m.payMode, listOf(Opt("none", "None yet"), Opt("total", "I only know the total"), Opt("itemized", "List each payment")),
            { m.payMode = it; m.schedule = null },
        )
        when (m.payMode) {
            "total" -> Column(Modifier.padding(top = 12.dp)) {
                FormRow(
                    { Field("Total already paid (₱)", required = true) { MoneyInput(m.totalPaid, { m.totalPaid = it }) } },
                    { Field("Date of the last payment", hint = "Optional") { DateField(m.lastPaid, { m.lastPaid = it }, clearable = true, minDate = m.loanDate.ifBlank { null }, maxDate = m.asOf) } },
                )
            }
            "itemized" -> Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                m.payments.forEachIndexed { i, p ->
                    fun upd(n: PastPayment) { m.payments = m.payments.toMutableList().also { it[i] = n } }
                    val shape = RoundedCornerShape(10.dp)
                    Column(Modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape).background(LF.Slate50).padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("Payment ${i + 1}", Modifier.weight(1f), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = LF.Slate700)
                            IconButton({ m.payments = m.payments.filterIndexed { x, _ -> x != i } }, Modifier.size(40.dp)) { Icon(Icons.Default.Delete, "Remove payment ${i + 1}", Modifier.size(18.dp), tint = LF.Red600) }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            DateField(p.date, { upd(p.copy(date = it)) }, Modifier.weight(1f), placeholder = "Date", minDate = m.loanDate.ifBlank { null }, maxDate = m.asOf)
                            MoneyInput(p.amount, { upd(p.copy(amount = it)) }, Modifier.weight(1f))
                        }
                        FormRow(
                            { SelectField(p.method, PAYMENT_METHODS, { upd(p.copy(method = it)) }) },
                            { TextInput(p.reference, { upd(p.copy(reference = it)) }, placeholder = "Old receipt / reference no. (optional)") },
                        )
                    }
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Btn("Add payment", { m.payments = m.payments + PastPayment() }, variant = BtnVariant.Outline, icon = Icons.Default.Add)
                    // installments that were due up to the balance date, paid on time and in full: adjust or remove the exceptions
                    val paid = preview.objs("schedule").filter { it.str("due_date") <= m.asOf }
                    if (m.payments.isEmpty() && paid.isNotEmpty()) {
                        Btn("Fill from schedule (${paid.size})", { m.payments = paid.map { PastPayment(it.str("due_date"), plainAmount(it.num("total")).replace(",", "")) } }, variant = BtnVariant.Outline, icon = Icons.Default.PlaylistAddCheck)
                    }
                }
                if (m.payments.isNotEmpty()) SummaryRow("${m.payments.size} payment${if (m.payments.size == 1) "" else "s"}", peso(m.payments.sumOf { it.amount.toDoubleOrNull() ?: 0.0 }), bold = true)
            }
        }
    }
}

@Composable
private fun BalancePanel(m: MigrationState, preview: Row?) {
    val computed = preview.obj("computed")
    Panel(title = "Outstanding balance") {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            FormRow(
                { Field("Balance as of", required = true, hint = "Later payments are recorded normally in LendFlow") { DateField(m.asOf, { if (it.isNotBlank()) m.asOf = it }, minDate = m.loanDate.ifBlank { null }, maxDate = todayManila()) } },
                {
                    Field(
                        "Balance in your records (₱)",
                        hint = if (m.schedule != null) "Follows the remaining schedule you entered below"
                        else if (computed != null) "Leave blank to use the computed ${peso(computed.num("balance"))}" else "Leave blank to use the computed balance",
                    ) { MoneyInput(if (m.schedule != null) "" else m.balance, { m.balance = it }, enabled = m.schedule == null, placeholder = if (computed != null) plainAmount(computed.num("balance")) else "0.00") }
                },
            )
            FormRow(
                { Field("Unpaid penalties (₱)", hint = "On top of the balance, if any") { MoneyInput(m.penalties, { m.penalties = it }) } },
                { SwitchRow(m.penaltyEnabled, { m.penaltyEnabled = it }, "Charge late-payment penalties from now on", description = "Uses your business's penalty rule. Nothing is charged for days before the balance date.") },
            )
        }
    }
}

@Composable
private fun RemainingPanel(m: MigrationState, preview: Row?) {
    val open = preview.objs("schedule").filter { it.num("remaining") > 0 }
    val edit = m.schedule
    Panel(
        title = "Remaining payment schedule",
        description = if (edit == null) "Computed from the loan terms. Edit it if the borrower follows different dates or amounts." else "The amounts are what the borrower still has to pay on each date.",
        actions = {
            if (edit == null) Btn("Edit", { m.schedule = open.map { OpenInstallment(it.str("due_date"), plainAmount(it.num("remaining")).replace(",", "")) } }, variant = BtnVariant.Outline, small = true, icon = Icons.Default.Edit, enabled = open.isNotEmpty())
            else Btn("Use computed", { m.schedule = null }, variant = BtnVariant.Outline, small = true, icon = Icons.Default.RestartAlt)
        },
    ) {
        if (edit == null) {
            if (open.isEmpty()) Text("Complete the payments above to see the remaining installments.", fontSize = 14.sp, color = LF.MutedForeground)
            else MigratedScheduleTable(open)
        } else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            edit.forEachIndexed { i, r ->
                fun upd(n: OpenInstallment) { m.schedule = edit.toMutableList().also { it[i] = n } }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    DateField(r.due, { upd(r.copy(due = it)) }, Modifier.weight(1f), placeholder = "Due date", minDate = m.loanDate.ifBlank { null }?.let { addDays(it, 1) })
                    MoneyInput(r.amount, { upd(r.copy(amount = it)) }, Modifier.weight(1f))
                    IconButton({ m.schedule = edit.filterIndexed { x, _ -> x != i } }, Modifier.size(40.dp)) { Icon(Icons.Default.Delete, "Remove installment ${i + 1}", Modifier.size(18.dp), tint = LF.Red600) }
                }
            }
            Btn("Add installment", { m.schedule = edit + OpenInstallment() }, variant = BtnVariant.Outline, icon = Icons.Default.Add)
            SummaryRow("${edit.size} installment${if (edit.size == 1) "" else "s"} left", peso(edit.sumOf { it.amount.toDoubleOrNull() ?: 0.0 }), bold = true)
        }
    }
}

/** Installments with what was paid before LendFlow and what remains. */
@Composable
internal fun MigratedScheduleTable(rows: List<Row>) {
    val compact = isCompact()
    LnGrid(
        // phones: what is still to be collected fits without scrolling sideways
        if (compact) listOf(LnCol("#", 34.dp), LnCol("Due date", 98.dp), LnCol("Remaining", 92.dp, end = true), LnCol("Status", 84.dp))
        else listOf(LnCol("#", 44.dp), LnCol("Due date", 104.dp), LnCol("Amount", 96.dp, end = true), LnCol("Paid", 96.dp, end = true), LnCol("Remaining", 100.dp, end = true), LnCol("Status", 110.dp)),
        maxHeight = 420.dp,
    ) {
        rows.forEach { r ->
            val st = if (r.bool("overdue")) "overdue" else r.str("status")
            val status = LnCell(INSTALLMENT_STATUS[st]?.label ?: st, color = if (st == "overdue") LF.Red600 else LF.MutedForeground, size = if (compact) 12.sp else 14.sp)
            LnRow(
                if (compact) listOf(
                    LnCell(r.str("installment_no"), color = LF.MutedForeground), LnCell(fmtDate(r.strOrNull("due_date"))),
                    LnCell(plainAmount(r.num("remaining")), bold = true, small = if (r.num("amount_paid") > 0) "paid ${plainAmount(r.num("amount_paid"))}" else null), status,
                ) else listOf(
                    LnCell(r.str("installment_no"), color = LF.MutedForeground), LnCell(fmtDate(r.strOrNull("due_date"))), LnCell(plainAmount(r.num("total"))),
                    LnCell(plainAmount(r.num("amount_paid")), color = LF.MutedForeground), LnCell(plainAmount(r.num("remaining")), bold = true), status,
                ),
                vPad = 7.dp,
            )
        }
    }
}

// ---------------------------------------------------------------------------
@Composable
private fun SummaryPanel(title: String, data: Row?, error: String?, fetching: Boolean, fresh: Boolean, termsOnly: Boolean) {
    Panel(title = title, actions = when { fetching -> ({ Spinner() }); fresh -> ({ Text("Up to date", fontSize = 12.sp, color = LF.Green600) }); else -> null }) {
        when {
            error != null -> ErrorBox(error)
            data == null -> Text("Enter the loan details to see the computation.", Modifier.fillMaxWidth().padding(vertical = 20.dp), fontSize = 14.sp, color = LF.MutedForeground, textAlign = TextAlign.Center)
            else -> Column(Modifier.alpha(if (fresh) 1f else 0.6f)) { Figures(data, termsOnly) }
        }
    }
}

@Composable
private fun Figures(data: Row, termsOnly: Boolean) {
    val t = data.obj("totals")
    val sm = data.obj("summary")
    val n = sm.int("installment_count")
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Navy).padding(16.dp)) {
            Text(if (termsOnly) "TOTAL TO REPAY" else "OUTSTANDING BALANCE", fontSize = 12.sp, color = Color.White.copy(alpha = 0.6f), letterSpacing = 0.5.sp)
            Text(peso(if (termsOnly) t.num("total_repayment") else t.num("total_outstanding")), fontSize = 28.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
            val next = t.obj("next_due")
            if (!termsOnly && next != null) Text("Next: ${peso(next.num("amount"))} due ${fmtDate(next.strOrNull("due_date"))}", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
        }
        Column {
            SummaryRow("Original loan amount", peso(t.num("principal")))
            SummaryRow("Total interest", peso(t.num("total_interest")))
            if (termsOnly) {
                SummaryRow("Installments", "$n × ${peso(sm.num("installment_amount"))}")
                SummaryRow("First – last due", "${fmtDate(sm.strOrNull("first_due_date"))} – ${fmtDate(sm.strOrNull("last_due_date"))}")
            } else {
                SummaryRow("Total repayment", peso(t.num("total_repayment")))
                SummaryRow("Paid before LendFlow", "− ${peso(t.num("paid"))}", valueColor = LF.Green600)
                if (t.num("unpaid_penalties") > 0) SummaryRow("Unpaid penalties", peso(t.num("unpaid_penalties")))
                HorizontalDivider(Modifier.padding(vertical = 6.dp), color = LF.Border)
                SummaryRow("Principal still owed", peso(t.num("outstanding_principal")))
                SummaryRow("Interest still owed", peso(t.num("outstanding_interest")))
                SummaryRow("Installments", "${t.int("installments_paid")} settled · ${t.int("installments_remaining")} left")
                if (t.num("overdue_amount") > 0) SummaryRow("Already overdue", peso(t.num("overdue_amount")), valueColor = LF.Red600)
            }
        }
        if (!termsOnly) data.strings("warnings").forEach { Notice(it, Tone.amber) }
    }
}

// ---------------------------------------------------------------------------
@Composable
private fun ReviewStep(m: MigrationState, borrowerName: String, data: Row?, error: String?, fetching: Boolean, fresh: Boolean, busy: Boolean, onBack: () -> Unit, onSave: () -> Unit) {
    val s = m.base
    val dups = data.strings("possible_duplicates")
    MainAside(
        main = {
            Panel(title = "Check before saving") {
                val t = data.obj("totals")
                val sm = data.obj("summary")
                val v = s.borrower
                KeyValue(
                    listOf(
                        KV("Borrower", borrowerName + if (m.kind == "new") " (new record)" else ""),
                        KV("Co-maker", if (v.hasCoMaker) v.co_name else "None", hidden = m.kind != "new"),
                        KV("Old reference", m.reference, hidden = m.reference.isBlank()),
                        KV("Original loan date", fmtDate(m.loanDate)),
                        KV("Loan", "${peso(t.num("principal"))}${if (s.loanType == "cash_advance") " · Cash advance" else ""}"),
                        KV("Interest", if (s.loanType == "cash_advance") "${trimNumber(sm.num("interest_rate"))}% one-time" else "${trimNumber(sm.num("interest_rate"))}% ${RATE_PERIODS.firstOrNull { it.value == sm.str("rate_period") }?.label ?: ""} · ${METHOD_LABEL[sm.str("interest_method")] ?: ""}"),
                        KV("Balance as of", fmtDate(m.asOf)),
                        KV("Past payments", when (data.str("payment_detail")) { "itemized" -> "${data.objs("payments").size} listed · ${peso(t.num("paid"))}"; "total" -> "Total only · ${peso(t.num("paid"))}"; else -> "None" }),
                    ),
                    columns = 2,
                )
                Field("Notes", Modifier.padding(top = 16.dp)) { TextInput(m.notes, { m.notes = it }, singleLine = false, minLines = 2, placeholder = "Anything staff should know about this loan") }
            }
            Panel(title = "Payment schedule", description = "Paid installments stay as history; collection continues with the next one.") {
                if (data == null) Spinner() else MigratedScheduleTable(data.objs("schedule"))
            }
            if (dups.isNotEmpty()) Panel(title = "Possible duplicate") {
                Notice("$borrowerName already has ${dups.joinToString(", ")} with the same amount and loan date.", Tone.amber)
                CheckboxRow(m.confirmDuplicate, { m.confirmDuplicate = it }, "This is a different loan")
            }
            ActionBar {
                Btn("Back", onBack, Modifier.height(48.dp), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack, enabled = !busy)
                Btn("Migrate loan", onSave, Modifier.weight(1f).height(48.dp), loading = busy, enabled = fresh && error == null && (dups.isEmpty() || m.confirmDuplicate), icon = Icons.Default.CheckCircle)
            }
        },
        aside = {
            SummaryPanel("Balance to bring forward", data, error, fetching, fresh, termsOnly = false)
            Text("The loan is saved as active with this balance. No money is released, and no receipts are issued for past payments.", fontSize = 12.sp, color = LF.MutedForeground)
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DoneStep(r: Row, borrowerName: String, onView: () -> Unit, onAnother: () -> Unit, onNext: () -> Unit) {
    Panel {
        Column(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Default.CheckCircle, null, Modifier.size(44.dp), tint = LF.Green600)
            Text("${r.str("loan_number")} is ready for collection", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            Text("$borrowerName · balance ${peso(r.num("total_outstanding"))}", fontSize = 14.sp, color = LF.MutedForeground, textAlign = TextAlign.Center)
            FlowRow(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn("Migrate next borrower", onNext, icon = Icons.Default.PersonAdd)
                Btn("Another loan of this borrower", onAnother, variant = BtnVariant.Outline, icon = Icons.Default.Add)
                Btn("View loan", onView, variant = BtnVariant.Outline)
            }
        }
    }
}

@Suppress("unused") private fun keep(e: Exception) = e.readable() to DataBus.version
