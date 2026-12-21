package com.lendflow.app.feature.loans.simplified

// Port of src/features/loans/simplified/SimplifiedLoanPage.tsx — Simplified Lending: New Loan /
// Reloan-Renew in a few guided steps. The business's lending mode (set by the platform administrator)
// decides that this page is used; staff never pick the mode. Every figure — rate, fees, outstanding
// balances, deductions — is computed by the database.

import com.lendflow.app.data.Supa
import com.lendflow.app.ui.components.shrinkPhoto
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.async
import com.lendflow.app.data.objs
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.material.icons.filled.RestartAlt
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalNewLoan
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.AgreementsService
import com.lendflow.app.data.BorrowersService
import com.lendflow.app.data.PickedFile
import com.lendflow.app.data.Row
import com.lendflow.app.data.SimplifiedService
import com.lendflow.app.data.LoansService
import com.lendflow.app.data.SIGNATURES_EXIST
import com.lendflow.app.data.intOrNull
import com.lendflow.app.data.num
import com.lendflow.app.data.readable
import com.lendflow.app.data.strings
import com.lendflow.app.ui.components.rememberRunner
import kotlinx.coroutines.CompletableDeferred
import java.util.UUID
import com.lendflow.app.data.bool
import com.lendflow.app.data.boolOrNull
import com.lendflow.app.data.int
import com.lendflow.app.data.jsonOf
import com.lendflow.app.data.numOrNull
import com.lendflow.app.data.numbers
import com.lendflow.app.data.obj
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.toJson
import com.lendflow.app.feature.loans.DEFAULT_PAY_DAYS
import com.lendflow.app.feature.loans.Drafts
import com.lendflow.app.feature.loans.RestoredBanner
import com.lendflow.app.feature.loans.ScrollToTopOnChange
import com.lendflow.app.feature.loans.WizardStepper
import com.lendflow.app.feature.loans.nextPayDates
import com.lendflow.app.feature.loans.numText
import com.lendflow.app.feature.loans.rememberDraftSaver
import com.lendflow.app.feature.loans.rememberPreview
import com.lendflow.app.feature.loans.validFirstDue
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.ErrorState
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.Pill
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.components.rememberDebounced
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Tone
import com.lendflow.app.util.normalizePhMobile
import com.lendflow.app.util.trimNumber
import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToLong

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
/** What staff see: Borrower → Loan details → Agreement & signature → Release. A stage may have two screens. */
internal data class Stage(val label: String, val keys: List<String>)

private val LAST_STAGES = listOf(Stage("Agreement & signature", listOf("agreement")), Stage("Release", listOf("release")))
internal val SIMPLIFIED_STAGES: Map<String, List<Stage>> = mapOf(
    "new" to listOf(Stage("Borrower", listOf("borrower")), Stage("Loan details", listOf("loan"))) + LAST_STAGES,
    "renewal" to listOf(Stage("Borrower", listOf("search", "balance")), Stage("Loan details", listOf("loan"))) + LAST_STAGES,
)

/** Cash advance card: the borrower was chosen in the popup, so the loan itself comes first. */
internal val CASH_ADVANCE_STAGES = listOf(Stage("Loan details", listOf("loan"))) + LAST_STAGES

// ---------------------------------------------------------------------------
// New borrower entries
// ---------------------------------------------------------------------------
internal data class BorrowerDraft(
    val first_name: String = "", val middle_name: String = "", val last_name: String = "", val address: String = "",
    val mobile: String = "", val employer: String = "", val id_type: String = "", val id_number: String = "",
    val co_name: String = "", val co_relationship: String = "", val co_mobile: String = "", val co_address: String = "",
    /** the lender's choice: this borrower has a co-maker (off by default) */
    val co_on: Boolean = false,
) {
    fun toJson(): JsonObject = jsonOf(
        "first_name" to first_name, "middle_name" to middle_name, "last_name" to last_name, "address" to address, "mobile" to mobile,
        "employer" to employer, "id_type" to id_type, "id_number" to id_number, "co_name" to co_name, "co_relationship" to co_relationship,
        "co_mobile" to co_mobile, "co_address" to co_address, "co_on" to co_on,
    )
    fun anyEntered(): Boolean = listOf(
        first_name, middle_name, last_name, address, mobile, employer, id_type, id_number, co_name, co_relationship, co_mobile, co_address,
    ).any { it.isNotBlank() }
    val fullName: String get() = listOf(first_name, middle_name, last_name).filter { it.isNotBlank() }.joinToString(" ")
    val hasCoMaker: Boolean get() = co_on && co_name.isNotBlank()

    companion object {
        fun from(j: JsonObject?): BorrowerDraft = if (j == null) BorrowerDraft() else BorrowerDraft(
            j.str("first_name"), j.str("middle_name"), j.str("last_name"), j.str("address"), j.str("mobile"), j.str("employer"),
            j.str("id_type"), j.str("id_number"), j.str("co_name"), j.str("co_relationship"), j.str("co_mobile"), j.str("co_address"),
            j.boolOrNull("co_on") ?: j.str("co_name").isNotBlank(), // drafts saved before the switch existed
        )
    }
}

private val PH_MOBILE = Regex("^\\+639\\d{9}$")

/**
 * Same rules and messages as the web borrowerSchema. [migrating]: an existing borrower taken from manual
 * records — only the name and mobile number are needed, the rest can be completed later.
 */
internal fun validateBorrower(v: BorrowerDraft, migrating: Boolean = false): Map<String, String> {
    val e = linkedMapOf<String, String>()
    if (v.first_name.trim().isEmpty()) e["first_name"] = "Enter the first name"
    if (v.last_name.trim().isEmpty()) e["last_name"] = "Enter the last name"
    if (!migrating && v.address.trim().length < 8) e["address"] = "Enter the complete address"
    if (!PH_MOBILE.matches(normalizePhMobile(v.mobile.trim()))) e["mobile"] = "Use a PH mobile number, e.g. 0917 123 4567"
    if (!migrating && v.employer.trim().length < 2) e["employer"] = "Enter the company or employer"
    val idNeeded = !migrating || v.id_type.isNotEmpty() || v.id_number.isNotBlank()
    if (idNeeded && v.id_type.isEmpty()) e["id_type"] = "Select the ID type"
    if (idNeeded && v.id_number.trim().length < 3) e["id_number"] = "Enter the ID number"
    // the co-maker is optional: checked only when the lender turned it on for this borrower
    if (v.co_on) {
        if (v.co_name.trim().length < 3) e["co_name"] = "Enter the co-maker's full name, or turn the co-maker off"
        if (!migrating && v.co_relationship.isEmpty()) e["co_relationship"] = "Select the relationship"
        if (!(migrating && v.co_mobile.isBlank()) && !PH_MOBILE.matches(normalizePhMobile(v.co_mobile.trim()))) e["co_mobile"] = "Enter the co-maker's PH mobile number"
    }
    return e
}

/** id / atm: the front (required); idBack / atmBack: the back (optional) */
internal data class BorrowerFiles(
    val photo: PickedFile? = null, val id: PickedFile? = null, val atm: PickedFile? = null,
    val idBack: PickedFile? = null, val atmBack: PickedFile? = null,
)

/** Loan statuses in which the wizard may still change the terms (a new agreement version is then signed). */
internal val EDITABLE_STATUSES = listOf("draft", "pending_review", "approved", "awaiting_borrower_signature", "awaiting_lender_signature")

/** Everything the page holds (the web keeps the same values in useState / react-hook-form). */
@Stable
internal class SimplifiedState(initial: JsonObject?, typeParam: String?, borrowerParam: String?, files: BorrowerFiles, defaultTerm: String, defaultRate: String, defaultFrequency: String) {
    // the Review step no longer exists: its figures are on the loan details
    var step by mutableStateOf(initial.strOrNull("step")?.let { if (it == "review") "loan" else it } ?: "type")
    var type by mutableStateOf(if (initial.strOrNull("step") != null && initial.strOrNull("step") != "type") initial.strOrNull("type") else typeParam)
    var borrower by mutableStateOf(BorrowerDraft.from(initial.obj("borrower")))
    var touched by mutableStateOf(setOf<String>())
    var submitted by mutableStateOf(false)
    var files by mutableStateOf(files)
    var fileErrors by mutableStateOf(mapOf<String, String>())
    var createdBorrowerId by mutableStateOf(initial.strOrNull("createdBorrowerId"))
    var uploadsDone by mutableStateOf(initial.bool("uploadsDone"))
    var borrowerId by mutableStateOf(initial.strOrNull("borrowerId") ?: borrowerParam)
    /** existing borrower: "renewal" (ticked loans only), "additional" (independent loan) or "new" (first loan) */
    var mode by mutableStateOf(initial.strOrNull("mode"))
    /** started from the Cash advance card (short steps, no loan type question) */
    var quickCa by mutableStateOf(initial.bool("quickCa"))
    var pick: String? = null
    var renewIds by mutableStateOf(initial.strings("renewIds"))
    /** "installment" or "cash_advance" (one payment on collectionDate) */
    var loanType by mutableStateOf(initial.strOrNull("loanType") ?: "installment")
    var collectionDate by mutableStateOf(initial.strOrNull("collectionDate"))
    /** existing borrower: make this loan with their co-maker on file */
    var includeCoMaker by mutableStateOf(initial.boolOrNull("includeCoMaker") ?: false) // always the lender's choice, so never assumed
    /** written on the agreement form; they are not loan terms, so changing them only remakes the agreement */
    var collateral by mutableStateOf(initial.strOrNull("collateral") ?: "")
    var loanPlace by mutableStateOf(initial.strOrNull("loanPlace") ?: "")
    /** the collateral and place the current agreement was made with (null = nothing typed yet) */
    var savedDetails by mutableStateOf(initial.strOrNull("savedDetails"))
    val details: Map<String, String> get() = mapOf("collateral" to collateral.trim(), "loan_place" to loanPlace.trim())
    val detailsKey: String get() = collateral.trim() + "\u0001" + loanPlace.trim()
    val detailsDirty: Boolean get() = detailsKey != (savedDetails ?: "\u0001")
    var principal by mutableStateOf(initial.strOrNull("principal") ?: "")
    var term by mutableStateOf(initial.strOrNull("term") ?: defaultTerm)
    var rate by mutableStateOf(initial.strOrNull("rate") ?: defaultRate)
    var frequency by mutableStateOf(initial.strOrNull("frequency") ?: defaultFrequency)
    var payDays by mutableStateOf(initial.numbers("payDays").map { it.toInt() }.takeIf { it.size == 2 } ?: DEFAULT_PAY_DAYS)
    var firstDue by mutableStateOf(initial.strOrNull("firstDue"))
    var created by mutableStateOf(initial.obj("created"))
    var agreementId by mutableStateOf(initial.strOrNull("agreementId"))
    /** one key per application: repeated taps and retries return the same loan */
    var requestKey by mutableStateOf(initial.strOrNull("requestKey") ?: UUID.randomUUID().toString())
    /** the loan inputs / borrower details last saved to the server (to detect edits made after going back) */
    var savedInput by mutableStateOf(initial.strOrNull("savedInput"))
    var savedBorrower by mutableStateOf(initial.strOrNull("savedBorrower"))
    var finished by mutableStateOf(false)
    var busy by mutableStateOf(false)
    /** what is being done while busy, shown on the button */
    var progress by mutableStateOf("")
    /** files already uploaded for this borrower: a retry sends only what is missing */
    val sent = java.util.concurrent.ConcurrentHashMap<String, PickedFile>()

    fun toJson(): JsonObject = jsonOf(
        "v" to 1, "step" to step, "type" to type, "borrower" to borrower.toJson(), "borrowerId" to borrowerId, "mode" to mode, "quickCa" to quickCa, "pick" to pick, "renewIds" to renewIds,
        "loanType" to loanType, "collectionDate" to collectionDate, "includeCoMaker" to includeCoMaker,
        "collateral" to collateral, "loanPlace" to loanPlace, "savedDetails" to savedDetails,
        "principal" to principal, "term" to term, "rate" to rate, "frequency" to frequency, "payDays" to payDays, "firstDue" to firstDue,
        "createdBorrowerId" to createdBorrowerId, "uploadsDone" to uploadsDone, "created" to created, "agreementId" to agreementId,
        "requestKey" to requestKey, "savedInput" to savedInput, "savedBorrower" to savedBorrower,
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
/**
 * [cashAdvance]: picked with the Cash advance card - "new" | "additional" = the kind of loan for that borrower.
 * [pick]: the number of that pick, so returning to the same page keeps what was typed and a new pick starts clean.
 */
fun SimplifiedLoanScreen(type: String?, borrowerId: String?, resume: String? = null, cashAdvance: String? = null, pick: String? = null) {
    val newLoan = LocalNewLoan.current
    val auth by AppState.state.collectAsState()
    val router = LocalRouter.current
    val ctx = LocalContext.current
    val settings = auth.settings
    val simplified = auth.setting("simplified")
    val interest = auth.setting("interest")
    val repayment = auth.setting("repayment")
    val draftKey = "simplified:${auth.access.strOrNull("user_id") ?: "anon"}"
    val defaultTerm = numText(simplified.numOrNull("default_term") ?: 6.0)
    val defaultRate = interest.numOrNull("default_rate")?.let { numText(it) } ?: ""
    val defaultFrequency = repayment.strOrNull("default_frequency") ?: "monthly"

    // Restore saved entries once. A "Reloan" link for a specific borrower starts fresh unless the
    // saved draft is for that same borrower; resuming a saved application replaces the local entries.
    val initial: JsonObject? = remember {
        val d = Drafts.load(ctx, draftKey)
        when {
            d == null || d.int("v") != 1 -> null
            resume != null && d.obj("created").strOrNull("id") != resume -> { Drafts.clear(ctx, draftKey); null }
            // a cash advance from the popup always starts clean (a saved application stays in Loan Applications)
            cashAdvance != null && type == "renewal" && d.strOrNull("pick") != pick -> { Drafts.clear(ctx, draftKey); null }
            borrowerId != null && d.strOrNull("borrowerId") != null && d.strOrNull("borrowerId") != borrowerId -> { Drafts.clear(ctx, draftKey); null }
            // Picked a transaction in the New loan popup: a draft of the other kind is discarded, unless
            // its loan was already created (that one must be finished first).
            type != null && d.strOrNull("type") != null && (d.strOrNull("type") != type || (d.bool("quickCa") && cashAdvance == null)) && d.obj("created") == null -> { Drafts.clear(ctx, draftKey); null }
            else -> d
        }
    }
    val s = remember {
        SimplifiedState(
            initial, type, borrowerId,
            files = if (initial != null) Drafts.getFiles<BorrowerFiles>(draftKey) ?: BorrowerFiles() else BorrowerFiles(),
            defaultTerm = defaultTerm, defaultRate = defaultRate, defaultFrequency = defaultFrequency,
        ).apply {
            this.pick = pick
            if (cashAdvance != null && created == null && initial.strOrNull("pick") != pick) {
                if (loanType != "cash_advance") {
                    loanType = "cash_advance"
                    rate = numText(simplified.numOrNull("cash_advance_rate") ?: 5.0)
                }
                if (collectionDate == null) collectionDate = isoPlusDays((simplified.intOrNull("cash_advance_default_days") ?: 15).toLong())
                if (type == "renewal" && borrowerId != null) {
                    quickCa = true
                    mode = if (cashAdvance == "additional") "additional" else "new"
                }
            } else if (type == "new" && cashAdvance == null && created == null && principal == "") {
                // New loan picked after "Register" in the cash advance popup: back to the usual loan type
                loanType = "installment"
                rate = defaultRate
                collectionDate = null
            }
        }
    }
    // only announce a restore when something was actually entered
    var restored by remember {
        mutableStateOf(
            initial != null && initial.strOrNull("step") != "type" && (
                initial.obj("created") != null || initial.strOrNull("borrowerId") != null || initial.str("principal") != "" ||
                    BorrowerDraft.from(initial.obj("borrower")).anyEntered()
                ),
        )
    }
    val top = remember { BringIntoViewRequester() }
    ScrollToTopOnChange(s.step, top)

    fun setFiles(f: BorrowerFiles) { s.files = f; Drafts.setFiles(draftKey, f) }

    fun go(step: String) { s.step = step }

    fun startType(t: String, replace: Boolean = false) {
        if (t == "new" && !(auth.can("borrowers.create") && auth.can("borrowers.view_sensitive"))) {
            Toasts.error("Registering a new borrower needs permission to create borrowers and handle identity documents.")
            if (replace) { s.type = null; s.step = "type" }
            return
        }
        s.type = t
        s.step = if (t == "new") "borrower" else if (s.borrowerId != null) "balance" else "search"
    }

    // Resume a saved application (Loan Applications → Continue, or the loan's agreement tab)
    var resuming by remember { mutableStateOf(resume != null && initial == null) }
    var resumeError by remember { mutableStateOf<String?>(null) }
    var resumeFix by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        if (resume != null && initial == null) {
            try {
                val d = SimplifiedService.draft(resume)
                s.type = "renewal"
                s.borrowerId = d.str("borrower_id")
                s.mode = d.str("transaction_type")
                s.renewIds = d.strings("renew_loan_ids")
                s.loanType = d.strOrNull("loan_type") ?: "installment"
                if (s.loanType == "cash_advance") s.collectionDate = d.strOrNull("first_due_date")
                s.includeCoMaker = d.boolOrNull("include_co_maker") ?: true
                s.collateral = d.strOrNull("collateral") ?: ""
                s.loanPlace = d.strOrNull("loan_place") ?: ""
                s.savedDetails = s.detailsKey
                s.principal = numText(d.num("principal"))
                s.term = (d.intOrNull("term_months") ?: d.int("term_count")).toString()
                s.rate = numText(d.num("interest_rate"))
                s.frequency = d.str("repayment_frequency")
                d.numbers("pay_days").map { it.toInt() }.takeIf { it.size == 2 }?.let { s.payDays = it }
                s.firstDue = d.strOrNull("first_due_date")
                s.created = d
                s.agreementId = d.strOrNull("agreement_id")
                resumeFix = true // record the saved inputs once they are rebuilt below
                s.step = if (s.agreementId != null) "agreement" else "loan"
                restored = true
            } catch (e: Exception) {
                resumeError = e.readable()
            } finally {
                resuming = false
            }
        } else {
            // entry point: resume a local draft, open a "Reloan" link on the balance step, or start the
            // transaction picked in the New loan popup
            val iStep = initial.strOrNull("step")
            val iType = initial.strOrNull("type")
            if (initial != null && iStep != null && iStep != "type" && iType != null) {
                s.type = iType
                s.step = if (iStep == "review") "loan" else iStep
            } else if (s.quickCa) {
                s.type = "renewal"
                s.step = "loan"
            } else if (borrowerId != null) {
                s.type = "renewal"
                s.step = "balance"
            } else if (type != null) {
                startType(type, true)
            }
        }
    }

    LaunchedEffect(settings) {
        if (settings != null) {
            if (s.term.isEmpty()) s.term = defaultTerm
            if (s.rate.isEmpty()) s.rate = defaultRate
        }
    }

    // autosave everything typed so far (cleared on sign-out)
    val saver = rememberDraftSaver(draftKey, enabled = true, value = s.toJson())
    saver.enabled = !s.finished && !resuming

    fun startOver() {
        Drafts.clear(ctx, draftKey)
        s.borrower = BorrowerDraft()
        s.touched = emptySet()
        s.submitted = false
        s.files = BorrowerFiles()
        s.fileErrors = emptyMap()
        s.createdBorrowerId = null
        s.uploadsDone = false
        s.sent.clear()
        s.borrowerId = null
        s.mode = null
        s.quickCa = false
        s.renewIds = emptyList()
        s.loanType = "installment"
        s.collectionDate = null
        s.includeCoMaker = false
        s.collateral = ""
        s.loanPlace = ""
        s.savedDetails = null
        s.principal = ""
        s.term = defaultTerm
        s.rate = defaultRate
        s.frequency = defaultFrequency
        s.payDays = DEFAULT_PAY_DAYS
        s.firstDue = null
        s.created = null
        s.agreementId = null
        s.requestKey = UUID.randomUUID().toString()
        s.savedInput = null
        s.savedBorrower = null
        restored = false
        s.type = null
        s.step = "type"
    }

    val curType = s.type
    val stages = if (s.quickCa && curType == "renewal") CASH_ADVANCE_STAGES else if (curType != null) SIMPLIFIED_STAGES.getValue(curType) else emptyList()
    val stageIndex = stages.indexOfFirst { s.step in it.keys }

    // the saved loan's live status decides whether earlier steps can still be changed
    val createdId = s.created.strOrNull("id")
    val loanQ = rememberLoad(createdId, enabled = createdId != null) { LoansService.get(createdId!!) }
    val loanStatus = loanQ.data.strOrNull("status") ?: s.created.strOrNull("status")
    val editable = createdId == null || (loanStatus != null && loanStatus in EDITABLE_STATUSES)
    val locked = createdId != null && !editable // fully signed / released: only the agreement and the release remain

    val statusId = s.borrowerId
    val status = rememberLoad(statusId, curType, enabled = curType == "renewal" && statusId != null) { SimplifiedService.borrowerStatus(statusId!!) }

    // nothing to choose for a borrower without open loans: straight to the loan details
    val st = status.data
    val skipBalance = st != null && createdId == null && st.obj("borrower").str("id") == statusId && st.obj("borrower").str("status") == "active" &&
        st.objs("open_loans").isEmpty() && st.objs("pipeline_loans").isEmpty() && (st.obj("capacity") == null || st.obj("capacity").bool("can_add"))
    LaunchedEffect(s.step, skipBalance) {
        if (s.step != "balance" || !skipBalance) return@LaunchedEffect
        s.mode = "new"
        s.renewIds = emptyList()
        go("loan")
    }

    val txn: String? = when (curType) { "new" -> "new"; "renewal" -> s.mode; else -> null }
    // Loan options that need the backend update (migration 024) are offered only when the server
    // reports them (its settings then include the cash advance keys); otherwise the app behaves as before.
    val loanOptions = simplified?.containsKey("cash_advance_enabled") == true
    // the owner always may change the rate of one loan; other roles need loans.override_rate
    val canChangeRate = if (loanOptions) auth.can("loans.override_rate") else simplified.bool("allow_rate_override")
    val withCoMaker = if (curType == "new") s.borrower.hasCoMaker else if (loanOptions) s.includeCoMaker else true
    val input: Map<String, Any?>? = run {
        val t = curType ?: return@run null
        val tx = txn ?: return@run null
        val p = s.principal.trim().toDoubleOrNull() ?: 0.0
        if (!(p > 0)) return@run null
        if (t == "renewal" && s.borrowerId == null) return@run null
        if (tx == "renewal" && s.renewIds.isEmpty()) return@run null
        val r = s.rate.trim().toDoubleOrNull()
        val m = linkedMapOf<String, Any?>("transaction_type" to tx)
        if (t == "renewal") m["borrower_id"] = s.borrowerId
        if (tx == "renewal") m["renew_loan_ids"] = s.renewIds.sorted()
        m["principal"] = (p * 100).roundToLong() / 100.0
        // the business default is prefilled; a different rate applies to this loan only
        m["interest_rate"] = if (canChangeRate && s.rate != "" && r != null && r.isFinite()) r else null
        if (loanOptions) m["include_co_maker"] = withCoMaker
        if (s.loanType == "cash_advance" && loanOptions) {
            val due = s.collectionDate ?: return@run null
            m["loan_type"] = "cash_advance"
            m["collection_date"] = due
            return@run m
        }
        val tm = s.term.trim().toDoubleOrNull()
        if (tm == null || tm % 1.0 != 0.0 || tm < 1 || tm > 360) return@run null
        val semi = s.frequency == "semimonthly"
        if (loanOptions) m["loan_type"] = "installment"
        m["term_months"] = tm.toInt()
        m["repayment_frequency"] = s.frequency
        if (semi) m["pay_days"] = s.payDays
        // a saved first payment date that is no longer offered (e.g. a draft resumed days later) falls back to the earliest
        val fd = s.firstDue
        m["first_due_date"] = if (semi) (if (fd != null && fd in nextPayDates(s.payDays)) fd else null) else validFirstDue(fd)
        m
    }
    val inputJson = input?.toJson()?.toString()
    // a resumed application: its rebuilt inputs are what the server already has
    LaunchedEffect(resumeFix, inputJson) {
        if (resumeFix && inputJson != null) { s.savedInput = inputJson; resumeFix = false }
    }
    val borrowerJson = s.borrower.toJson().toString()
    val dirty = createdId != null && (inputJson != s.savedInput || s.detailsDirty || (curType == "new" && s.savedBorrower != null && borrowerJson != s.savedBorrower))

    // Any step can be reached from a restored draft: send it to the nearest step whose data exists.
    LaunchedEffect(s.step, curType, s.created, s.borrowerId, s.mode, input != null, locked, resuming) {
        if (resuming) return@LaunchedEffect
        val step = s.step
        when {
            locked && step != "agreement" && step != "release" -> go("release")
            step == "type" -> Unit
            curType == null -> go("type")
            stages.none { step in it.keys } -> go(if (s.quickCa) "loan" else if (curType == "new") "borrower" else "search")
            step == "balance" && s.borrowerId == null -> go("search")
            step == "loan" && curType == "renewal" && s.borrowerId == null -> go("search")
            step == "loan" && curType == "renewal" && s.mode == null -> go("balance")
            (step == "agreement" || step == "release") && s.created == null -> go("loan")
            step == "release" && s.agreementId == null -> go("agreement")
        }
    }

    LaunchedEffect(s.step) { if (s.step == "loan") { Supa.wake("agreement-generate"); Supa.wake("agreement-sign") } }

    val debounced = rememberDebounced(inputJson, 400)
    val preview = rememberPreview(debounced, enabled = s.step == "loan") { SimplifiedService.preview(it) }
    val previewFresh = inputJson != null && debounced == inputJson && preview.freshFor(debounced)

    val borrowerName = if (curType == "renewal") status.data.obj("borrower").strOrNull("full_name") ?: loanQ.data.str("borrower_name") else s.borrower.fullName

    // The phone's back gesture moves to the previous step and never leaves the wizard by surprise;
    // while a save is running it is ignored (the request finishes and the entries are kept).
    BackHandler(enabled = s.busy) { Toasts.error("Please wait — saving the application…") }
    // the screen before this one (the choice of New loan / Reloan is made in the popup, not here)
    val prevStep: String? = when (s.step) {
        "balance" -> "search"
        "loan" -> if (s.quickCa) null else if (curType == "new") "borrower" else if (skipBalance) "search" else "balance"
        "agreement" -> if (editable) "loan" else null
        "release" -> "agreement"
        else -> null
    }
    BackHandler(enabled = !s.busy && prevStep != null) { prevStep?.let { go(it) } }
    /** out of the wizard, to the page it was opened from (what was typed is kept) */
    fun leave() { if (!router.back()) router.root("/loans") }

    // asked before changing terms that were already signed
    var voidAsk by remember { mutableStateOf<CompletableDeferred<Boolean>?>(null) }
    val discardRunner = rememberRunner()
    var discardOpen by remember { mutableStateOf(false) }

    if (settings == null) return PageLoader()
    if (resuming) return PageLoader("Opening the saved application…")
    resumeError?.let { return ErrorState(it, onRetry = { router.replace("/applications?tab=draft") }) }

    /** Save (or update) the draft loan and (re)generate the agreement preview. */
    suspend fun finalize(): Boolean {
        val t = curType ?: return false
        val inp = input ?: throw IllegalStateException("Enter the loan amount and a repayment period of 1 to 360 whole months")
        if (s.busy) return false
        s.busy = true
        try {
            val f = s.files
            if (t == "new" && (f.photo == null || f.id == null || f.atm == null) && !s.uploadsDone) {
                go("borrower")
                throw IllegalStateException("Re-attach the borrower photo, ID and ATM card before saving.")
            }
            // 1. register the borrower once (retries reuse the record), then the documents
            val bid: String?
            var borrowerChanged = false
            if (t == "new") {
                val r = saveBorrower(s)
                bid = r.first
                borrowerChanged = r.second
            } else bid = s.borrowerId
            // 2. save the loan as a draft (server computes everything; nothing is signed or settled yet)
            var loan: Row? = s.created
            var regenerate = false
            val json = inp.toJson().toString()
            s.progress = "Saving the loan…"
            if (loan == null) {
                loan = SimplifiedService.create(inp + ("borrower_id" to bid) + ("idempotency_key" to s.requestKey))
                s.created = loan
                s.savedInput = json
                regenerate = s.agreementId == null
            } else if (json != s.savedInput || borrowerChanged) {
                val body = inp + ("borrower_id" to bid)
                loan = try {
                    SimplifiedService.update(loan.str("id"), body)
                } catch (e: Exception) {
                    if (!e.readable().contains(SIGNATURES_EXIST)) throw e
                    val ask = CompletableDeferred<Boolean>()
                    voidAsk = ask
                    if (!ask.await()) return false
                    SimplifiedService.update(loan.str("id"), body + ("confirm_void_signatures" to true))
                }
                s.created = loan
                s.savedInput = json
                s.agreementId = null
                regenerate = true
            }
            // 3. generate the agreement preview from the existing template (the collateral and place are saved with it)
            if (regenerate || s.agreementId == null || s.detailsDirty) {
                val key = s.detailsKey
                s.progress = "Making the agreement…"
                // the collateral and place are sent only when they changed: they are already on the loan otherwise
                val a = AgreementsService.generate(loan!!.str("id"), if (s.detailsDirty) s.details else null)
                s.agreementId = a.str("id")
                s.savedDetails = key
            }
            loanQ.reload()
            go("agreement")
            return true
        } finally {
            s.busy = false
            s.progress = ""
        }
    }

    // "Proceed without co-maker" on the agreement step: the choice is changed first, then the loan is saved
    // and its agreement made again with the new terms. Put back if that is declined or fails.
    var dropCoMaker by remember { mutableStateOf(false) }
    val dropScope = rememberCoroutineScope()
    fun setCoMaker(on: Boolean) { if (curType == "new") s.borrower = s.borrower.copy(co_on = on) else s.includeCoMaker = on }
    LaunchedEffect(dropCoMaker, withCoMaker, input != null) {
        if (!dropCoMaker || withCoMaker || input == null) return@LaunchedEffect
        // its own scope: turning the flag off restarts this effect and would cancel the save
        dropScope.launch {
            try {
                if (finalize()) Toasts.success("Co-maker removed. The agreement now needs only the borrower and the lender.") else setCoMaker(true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                setCoMaker(true)
                Toasts.error(e.readable())
            }
        }
        dropCoMaker = false
    }

    val title = if (s.quickCa) "Cash advance" else when (curType) {
        "renewal" -> when (s.mode) { "additional" -> "Additional loan"; "new" -> "New loan"; else -> "Reloan / Renew" }
        "new" -> "New loan"
        else -> "Create a loan"
    }

    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.bringIntoViewRequester(top)) {
            SimplifiedHeader(
                title = title,
                rateText = if (s.quickCa) "${trimNumber(simplified.numOrNull("cash_advance_rate") ?: 5.0, 4)}% one-time interest" else "Rate ${trimNumber(interest.numOrNull("default_rate") ?: 0.0, 4)}% / ${interest.strOrNull("default_rate_period") ?: "monthly"}",
                // inside the wizard, Back is the previous step (never an unexpected jump to Home)
                backLabel = if (prevStep != null) "Previous step" else "Back",
                onBack = {
                    when {
                        s.busy -> Unit
                        prevStep != null -> go(prevStep)
                        else -> leave()
                    }
                },
                startOver = if (s.created == null && !s.busy && (stageIndex > 0 || s.step == "balance" || (s.step == "borrower" && s.borrower.anyEntered()))) ::startOver else null,
                discard = if (s.created != null && loanStatus == "draft" && !s.busy) ({ discardOpen = true }) else null,
            )
        }

        if (restored) {
            val created = s.created
            val f = s.files
            val text = (if (created != null) "Resumed ${if (loanStatus == "draft") "draft" else "loan"} ${created.str("loan_number")} where you left off." else "Your unsaved entries were restored.") +
                (if (created == null && curType == "new" && f.photo == null && f.id == null && f.atm == null && BorrowerDraft.from(initial.obj("borrower")).first_name != "")
                    " Attached files are not kept after the app is closed — check the photo, ID and ATM card." else "")
            RestoredBanner(text, if (created == null) ::startOver else null) { restored = false }
        }

        if (stageIndex >= 0) {
            // finished steps can be opened again; nothing while saving
            fun target(i: Int): String? = when {
                i < stageIndex -> if ("search" in stages[i].keys && s.created != null) "balance" else stages[i].keys.first()
                i > stageIndex && "agreement" in stages[i].keys && s.created != null && s.agreementId != null -> "agreement"
                else -> null
            }
            WizardStepper(
                stages.map { it.label }, stageIndex,
                enabled = { i -> target(i).let { t -> !s.busy && t != null && !(locked && t != "agreement") } },
                onClick = { i -> target(i)?.let { go(it) } },
                showLabels = true,
            )
        }

        if (s.created != null && editable && s.step != "agreement" && s.step != "release" && s.step != "type") {
            com.lendflow.app.ui.components.Notice(
                "Editing saved application ${s.created.str("loan_number")}. Changes are recalculated on the server and a new agreement version is generated" +
                    (if (loanStatus != null && loanStatus != "draft") "; any signature already collected must be given again." else "."),
                Tone.amber, Modifier.padding(bottom = 16.dp),
            )
        }

        when {
            s.step == "type" -> TransactionOptions(onPick = { startType(it) }, onCashAdvance = newLoan.openCashAdvance)

            s.step == "borrower" && curType == "new" -> NewBorrowerStep(
                s = s, setFiles = ::setFiles,
                onBack = ::leave,
                onRenewInstead = { id -> s.borrowerId = id; s.mode = null; s.renewIds = emptyList(); s.type = "renewal"; go("balance") },
                onNext = { go("loan") },
            )

            s.step == "search" && curType == "renewal" -> SearchStep(s.borrowerId, onBack = ::leave, locked = s.created != null) { b ->
                if (b.str("id") != s.borrowerId) { s.mode = null; s.renewIds = emptyList() }
                s.borrowerId = b.str("id")
                go("balance")
            }

            s.step == "balance" && curType == "renewal" -> {
                val d = status.data
                when {
                    skipBalance || (d == null && status.error == null) -> PageLoader("Checking outstanding balance…")
                    d == null -> ErrorState(status.error ?: "", status.reload)
                    else -> BalanceStep(
                        d, mode = s.mode, renewIds = s.renewIds, editingLoan = s.created,
                        onChange = { m, ids -> s.mode = m; s.renewIds = ids },
                        onBack = { go("search") }, onNext = { go("loan") },
                    )
                }
            }

            s.step == "loan" && txn != null -> LoanStep(
                type = txn, s = s, borrowerName = borrowerName,
                coMakerName = if (curType == "renewal" && loanOptions) status.data.obj("co_maker").strOrNull("full_name") else null,
                loanOptions = loanOptions, canChangeRate = canChangeRate,
                newBorrowerCoMaker = if (curType == "new") s.borrower.co_name.trim() else null,
                preview = preview.data, previewError = if (input != null) preview.error else null,
                fetching = preview.fetching, fresh = previewFresh, busy = s.busy, changed = dirty,
                onBack = {
                    when {
                        prevStep != null -> go(prevStep)
                        // back to "who is taking it?"; the borrower of a saved application can no longer change
                        s.created != null || newLoan.openCashAdvance == null -> router.root("/applications")
                        else -> newLoan.openCashAdvance.invoke()
                    }
                },
                onNext = {
                    when {
                        input == null -> Toasts.error(if (s.loanType == "cash_advance") "Enter the amount and choose the collection date" else "Enter the loan amount and a repayment period of 1 to 360 whole months")
                        preview.error != null -> Toasts.error(preview.error)
                        s.created != null && s.agreementId != null && !dirty -> go("agreement")
                        else -> dropScope.launch {
                            try { finalize() } catch (e: CancellationException) { throw e } catch (e: Exception) { Toasts.error(e.readable()) }
                        }
                    }
                },
            )

            s.step == "agreement" && s.created != null -> {
                val created = s.created!!
                val aid = s.agreementId
                if (aid != null) {
                    AgreementStep(
                        created, aid, borrowerName,
                        onPrevious = if (editable) ({ go("loan") }) else null,
                        busy = s.busy || dropCoMaker,
                        onWithoutCoMaker = if (editable && loanOptions && withCoMaker) ({ setCoMaker(false); dropCoMaker = true }) else null,
                        onConfirmed = { loanQ.reload() },
                        onRelease = { loanQ.reload(); go("release") },
                    ) { s.finished = true; saver.stop() }
                } else {
                    RetryAgreement(created, onPrevious = if (editable) ({ go("loan") }) else null) { id -> s.agreementId = id }
                }
            }

            s.step == "release" && s.created != null && s.agreementId != null -> ReleaseStep(s.created!!, borrowerName) { go("agreement") }
        }
    }

    voidAsk?.let { ask ->
        com.lendflow.app.ui.components.AppDialog(
            "Change terms that were already signed?", { ask.complete(false); voidAsk = null },
            description = "The current agreement already has signatures. Changing the loan terms voids it (it stays in the audit trail) and a new agreement version must be signed again by everyone.",
            footer = {
                Btn("Keep current terms", { ask.complete(false); voidAsk = null }, variant = BtnVariant.Outline)
                Btn("Void and create new version", { ask.complete(true); voidAsk = null }, variant = BtnVariant.Destructive)
            },
        ) {}
    }
    if (discardOpen) {
        val created = s.created
        com.lendflow.app.ui.components.AppDialog(
            "Discard draft ${created.str("loan_number")}?", { if (!discardRunner.busy) discardOpen = false },
            description = "The unfinished application is cancelled and kept for the audit trail. Nothing was signed or released.",
            footer = {
                Btn("Keep draft", { discardOpen = false }, variant = BtnVariant.Outline, enabled = !discardRunner.busy)
                Btn("Discard draft", {
                    discardRunner.run(success = "Draft ${created.str("loan_number")} discarded") {
                        SimplifiedService.discard(created.str("id"))
                        discardOpen = false
                        startOver()
                    }
                }, variant = BtnVariant.Destructive, loading = discardRunner.busy)
            },
        ) {}
    }
}

/**
 * Registers the borrower entered in the wizard once — retries reuse the record — and uploads the photo
 * and documents that were added. Shared by the new-loan wizard and the loan migration.
 * Returns the borrower id and whether an already saved record was changed.
 */
internal suspend fun saveBorrower(s: SimplifiedState): Pair<String, Boolean> {
    var bid = s.createdBorrowerId
    var changed = false
    val f = s.files
    val v = s.borrower
    val vJson = v.toJson().toString()
    val core = mapOf(
        "first_name" to v.first_name.trim(), "middle_name" to v.middle_name.trim().ifEmpty { null }, "last_name" to v.last_name.trim(),
        "mobile_number" to normalizePhMobile(v.mobile), "address_line" to v.address.trim().ifEmpty { null }, "employer_name" to v.employer.trim().ifEmpty { null },
    )
    val identity = if (v.id_type.isNotEmpty() && v.id_number.isNotBlank()) mapOf("id_type" to v.id_type, "id_number" to v.id_number.trim()) else null
    val coMaker = if (v.hasCoMaker) mapOf(
        "full_name" to v.co_name.trim(), "relationship" to v.co_relationship.ifEmpty { null },
        "mobile_number" to v.co_mobile.trim().ifEmpty { null }?.let { normalizePhMobile(it) }, "address" to v.co_address.trim().ifEmpty { null },
    ) else null
    var newOrg: String? = null
    if (bid == null) {
        s.progress = "Saving the borrower…"
        val b = BorrowersService.create(core, identity, coMaker)
        bid = b.str("id")
        newOrg = b.strOrNull("organization_id")
        s.createdBorrowerId = bid
        s.savedBorrower = vJson
    } else if (s.savedBorrower != null && vJson != s.savedBorrower) {
        // details corrected after going back: update the borrower record (no duplicate profile)
        BorrowersService.update(bid, core)
        if (identity != null) BorrowersService.saveIdentity(bid, identity)
        // a removed co-maker stays on the borrower record but is left out of this loan (include_co_maker = false)
        if (coMaker != null) {
            val g = BorrowersService.guarantors(bid).lastOrNull()
            BorrowersService.saveGuarantor(bid, (if (g != null) mapOf("id" to g.str("id")) else emptyMap()) + coMaker)
        }
        s.savedBorrower = vJson
        changed = true
    } else if (s.savedBorrower == null) {
        s.savedBorrower = vJson
    }
    if (!s.uploadsDone) {
        if (f.photo != null || f.id != null || f.atm != null || f.idBack != null || f.atmBack != null) {
            s.progress = "Uploading the photos…"
            val id: String = bid
            val org = newOrg ?: BorrowersService.get(id).str("organization_id")
            suspend fun send(k: String, file: PickedFile?, save: suspend (PickedFile) -> Unit) {
                if (file == null || s.sent[k] === file) return
                save(shrinkPhoto(file))
                s.sent[k] = file
            }
            // together, each one made small enough for mobile data; one failing does not stop the others
            supervisorScope {
                listOf(
                    async { send("photo", f.photo) { BorrowersService.update(id, mapOf("profile_photo_path" to BorrowersService.uploadBorrowerFile(org, id, "profile", it))) } },
                    async {
                        // front, then back: both are saved on the same identity record
                        send("id", f.id) {
                            if (identity != null) BorrowersService.saveIdentity(id, mapOf("id_front_path" to BorrowersService.uploadBorrowerFile(org, id, "identity", it)))
                            else BorrowersService.addDocument(org, id, it, "valid_id", "Valid ID", "identity")
                        }
                        send("id_back", f.idBack) {
                            if (identity != null) BorrowersService.saveIdentity(id, mapOf("id_back_path" to BorrowersService.uploadBorrowerFile(org, id, "identity", it)))
                            else BorrowersService.addDocument(org, id, it, "valid_id", "Valid ID (back)", "identity")
                        }
                    },
                    async { send("atm", f.atm) { BorrowersService.addDocument(org, id, it, "atm_card", "ATM card (front)", "identity") } },
                    async { send("atm_back", f.atmBack) { BorrowersService.addDocument(org, id, it, "atm_card_back", "ATM card (back)", "identity") } },
                ).also { it.joinAll() }.awaitAll()
            }
        }
        s.uploadsDone = true
    }
    return bid to changed
}

/** PageHeader with the rich description (rate pill) of the web page. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SimplifiedHeader(title: String, rateText: String, backLabel: String, onBack: () -> Unit, startOver: (() -> Unit)?, discard: (() -> Unit)?) {
    Column(Modifier.fillMaxWidth().padding(bottom = 16.dp)) {
        Row(
            Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onBack).padding(vertical = 4.dp, horizontal = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(16.dp), tint = LF.MutedForeground)
            Spacer(Modifier.width(4.dp))
            Text(backLabel, color = LF.MutedForeground, fontSize = 13.sp)
        }
        Spacer(Modifier.height(6.dp))
        val heading: @Composable () -> Unit = {
            Text(title, style = MaterialTheme.typography.headlineSmall, color = LF.Foreground)
            Spacer(Modifier.height(4.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Pill(rateText, Tone.teal, dot = false, modifier = Modifier.align(Alignment.CenterVertically))
                Text("Rates and fees come from your settings.", fontSize = 14.sp, color = LF.MutedForeground)
            }
        }
        val button: @Composable () -> Unit = {
            if (startOver != null) Btn("Start over", startOver, variant = BtnVariant.Ghost, icon = Icons.Default.RestartAlt, small = true)
            if (discard != null) Btn("Discard draft", discard, variant = BtnVariant.Ghost, icon = Icons.Default.RestartAlt, small = true)
        }
        if (com.lendflow.app.ui.components.isCompact()) {
            heading()
            if (startOver != null || discard != null) { Spacer(Modifier.height(8.dp)); button() }
        } else Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) { heading() }
            button()
        }
    }
}

@Suppress("unused") private fun keepBool(r: Row) = r.boolOrNull("x")
