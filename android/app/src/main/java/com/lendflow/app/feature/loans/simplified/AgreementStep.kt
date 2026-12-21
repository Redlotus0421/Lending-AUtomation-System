package com.lendflow.app.feature.loans.simplified

// Agreement & in-person signature step of SimplifiedLoanPage.tsx: the generated PDF, the borrower and
// co-maker sign on this device, then the lender. Then the last step: the release and its receipt.

import com.lendflow.app.data.has
import com.lendflow.app.data.obj
import com.lendflow.app.data.bool
import com.lendflow.app.ui.components.twoPanes
import com.lendflow.app.util.fmtDate
import com.lendflow.app.data.int
import androidx.compose.material3.HorizontalDivider
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Badge
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CreditCard
import androidx.compose.material.icons.filled.Draw
import androidx.compose.material.icons.filled.Fullscreen
import androidx.compose.material.icons.filled.Payments
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.AgreementsService
import com.lendflow.app.data.BorrowersService
import com.lendflow.app.data.DataBus
import com.lendflow.app.data.LoansService
import com.lendflow.app.data.Row
import com.lendflow.app.data.SimplifiedService
import com.lendflow.app.data.Supa
import com.lendflow.app.data.num
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.strings
import com.lendflow.app.feature.agreements.SigningLinkDialog
import com.lendflow.app.feature.loans.ApproveDialog
import com.lendflow.app.feature.loans.ReleaseForm
import com.lendflow.app.feature.payments.receipt.ReleaseReceiptCard
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.CheckboxRow
import com.lendflow.app.ui.components.EmptyState
import com.lendflow.app.ui.components.ErrorState
import com.lendflow.app.ui.components.LoanStatusBadge
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.Panel
import com.lendflow.app.ui.components.PdfPages
import com.lendflow.app.ui.components.Pill
import com.lendflow.app.ui.components.SignaturePad
import com.lendflow.app.ui.components.WidthClass
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.components.rememberPdfViewer
import com.lendflow.app.ui.components.rememberRunner
import com.lendflow.app.ui.components.rememberMovableColumn
import com.lendflow.app.ui.components.rememberSignatureState
import com.lendflow.app.ui.components.widthClass
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Tone
import com.lendflow.app.util.peso

@Composable
internal fun RetryAgreement(loan: Row, onPrevious: (() -> Unit)? = null, onDone: (String) -> Unit) {
    val runner = rememberRunner()
    EmptyState(
        "Loan ${loan.str("loan_number")} saved as a draft",
        description = "The agreement has not been generated yet.",
        icon = Icons.Default.Draw,
        action = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (onPrevious != null) Btn("Previous", onPrevious, variant = BtnVariant.Outline, enabled = !runner.busy, icon = Icons.AutoMirrored.Filled.ArrowBack)
                Btn("Generate agreement", { runner.run { val a = AgreementsService.generate(loan.str("id")); onDone(a.str("id")) } }, loading = runner.busy, icon = Icons.Default.Draw)
            }
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AgreementStep(
    loan: Row,
    agreementId: String,
    borrowerName: String,
    /** go back to the loan details — only while the terms can still change */
    onPrevious: (() -> Unit)? = null,
    busy: Boolean = false,
    /** leave the co-maker out of this loan — only while the terms can still change */
    onWithoutCoMaker: (() -> Unit)? = null,
    onConfirmed: () -> Unit = {},
    /** everyone signed: on to the release */
    onRelease: () -> Unit,
    onFinished: () -> Unit,
) {
    val auth by AppState.state.collectAsState()
    val loanId = loan.str("id")
    val agreement = rememberLoad(agreementId) { AgreementsService.get(agreementId) }
    val signatures = rememberLoad(agreementId, "signatures") { AgreementsService.signatures(agreementId) }
    val a = agreement.data
    val pdfPath = a?.let { it.strOrNull("signed_pdf_path") ?: it.strOrNull("current_pdf_path") ?: it.strOrNull("unsigned_pdf_path") }
    // every version of the PDF has its own path (it contains the file's hash), so it is downloaded once
    val pdf = rememberLoad(pdfPath, live = false, enabled = pdfPath != null) { Supa.download(AgreementsService.pdfUrl(pdfPath!!)) }
    // the document on screen stays while the signed one is fetched
    var shownPdf by remember(agreementId) { mutableStateOf<ByteArray?>(null) }
    LaunchedEffect(pdf.data) { pdf.data?.let { shownPdf = it } }
    LaunchedEffect(Unit) { Supa.wake("agreement-sign") }
    // signatures saved from this screen: the next signer is shown without waiting for the list to reload
    var justSigned by remember(agreementId) { mutableStateOf(setOf<String>()) }
    val viewer = rememberPdfViewer()
    val loanView = rememberLoad(loanId) { LoansService.get(loanId) }
    val borrowerId = loanView.data.strOrNull("borrower_id")
    val guarantors = rememberLoad(borrowerId, enabled = borrowerId != null) { BorrowersService.guarantors(borrowerId!!) }
    val coMakerName = guarantors.data?.lastOrNull().str("full_name")
    var linkFor by remember { mutableStateOf<String?>(null) }
    val confirmRunner = rememberRunner()
    /**
     * A draft cannot be signed yet. Signing (or sending the link) is what confirms the loan, so nobody has to
     * confirm it separately first; repeating it after a failed signature is harmless.
     */
    suspend fun confirmLoan() {
        if ((loanView.data?.str("status") ?: loan.str("status")) != "draft") return
        SimplifiedService.confirm(loanId, agreementId)
        loanView.reload()
        onConfirmed()
    }
    suspend fun signAs(role: String, png: String) {
        confirmLoan()
        val result = AgreementsService.signInApp(agreementId, role, png, inPerson = role != "lender").obj("result")
        justSigned = justSigned + role
        // the final PDF is sealed: on to the release
        if (result.bool("finalized")) { onFinished(); onRelease() }
    }
    fun openLink(role: String) = confirmRunner.run { confirmLoan(); linkFor = role }
    val fullySigned = a.str("status") == "fully_signed"
    // the last signature opens the release; coming back to read the signed agreement does not
    var before by rememberSaveable(agreementId) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(fullySigned, a != null) {
        if (a == null) return@LaunchedEffect
        if (fullySigned) onFinished()
        if (fullySigned && before == false) onRelease()
        before = fullySigned
    }

    if ((a == null && agreement.error == null) || (signatures.data == null && signatures.error == null)) return PageLoader("Preparing the agreement…")
    if (agreement.error != null || a == null) return ErrorState(agreement.error ?: "Agreement not found", agreement.reload)

    val signed = signatures.data.orEmpty().map { it.str("signer_role") }.toSet() + justSigned
    val required = a.strings("required_signers")
    // the co-maker signs right after the borrower, while the device is still with them
    val order = if (a.str("signing_order") == "lender_first") listOf("lender", "borrower", "co_maker") else listOf("borrower", "co_maker", "lender")
    val pending = order.filter { it in required && it !in signed }
    val next = pending.firstOrNull()
    val othersPending = required.filter { it !in signed && it !in order }
    val lv = loanView.data
    val done = a.str("status") == "fully_signed"
    val isDraft = (lv?.str("status") ?: loan.str("status")) == "draft"
    val number = a.str("agreement_number")
    val renewalDeduction = loan.num("renewal_deduction")

    // on a phone held sideways the pages fit the screen, so the rest can still be scrolled
    val pdfHeight = (LocalConfiguration.current.screenHeightDp - 130).coerceIn(250, 620).dp
    val document: @Composable ColumnScope.() -> Unit = {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(number, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.align(Alignment.CenterVertically))
            Pill(
                when { done -> "Fully signed"; isDraft -> "Read it, then sign"; else -> "Awaiting signatures" },
                when { done -> Tone.green; isDraft -> Tone.slate; else -> Tone.amber }, modifier = Modifier.align(Alignment.CenterVertically),
            )
            Text("Loan ${loan.str("loan_number")} · ${a.strOrNull("page_count") ?: "—"} pages", fontSize = 12.sp, color = LF.MutedForeground, modifier = Modifier.align(Alignment.CenterVertically))
            if (pdfPath != null) {
                Btn("Full screen", { viewer.openUrl(number, "$number.pdf") { AgreementsService.pdfUrl(pdfPath) } }, variant = BtnVariant.Ghost, small = true, icon = Icons.Default.Fullscreen)
            }
        }
        val shape = RoundedCornerShape(12.dp)
        Box(Modifier.fillMaxWidth().height(pdfHeight).clip(shape).background(LF.Slate100).border(1.dp, LF.Border, shape).padding(8.dp)) {
            val bytes = pdf.data ?: shownPdf
            when {
                pdfPath == null -> Text("The PDF is not available yet.", Modifier.align(Alignment.Center), fontSize = 14.sp, color = LF.MutedForeground)
                pdf.error != null -> ErrorState(pdf.error, pdf.reload)
                bytes == null -> PageLoader("Loading document…")
                else -> PdfPages(bytes)
            }
        }
    }

    val side: @Composable ColumnScope.() -> Unit = {
        LoanSummary(lv, borrowerName, loan.num("net_release"), renewalDeduction, loan.obj("settlement"))

        if (onWithoutCoMaker != null && !done && "co_maker" in required && "co_maker" !in signed && isDraft) {
            Panel(title = "Co-maker (optional)", description = "${coMakerName.ifBlank { "The co-maker" }} is asked to sign this agreement. You can leave the co-maker out.") {
                Btn("Proceed without co-maker", onWithoutCoMaker, Modifier.fillMaxWidth().height(48.dp), variant = BtnVariant.Outline, loading = busy, enabled = !confirmRunner.busy)
            }
        }

        if (!done && next == "borrower") {
            if (auth.can("agreements.generate")) key("borrower") {
                SignBox(
                    title = "Borrower signature", signerName = borrowerName, agreementNumber = number,
                    consent = "I, $borrowerName, have reviewed loan agreement $number, including the loan amount, interest, total repayment" +
                        (if (renewalDeduction > 0) ", the deduction of my previous loan balance" else "") +
                        " and the payment schedule, and I sign it electronically. My electronic signature has the same legal effect as a handwritten signature (R.A. 8792).",
                    hint = "Sign in person: hand the device to the borrower to review the agreement and sign with a finger or stylus.",
                    onLink = { openLink("borrower") },
                ) { png -> signAs("borrower", png) }
            } else NoteSign("Borrower signature", "Your role cannot collect signatures.")
        }

        if (!done && next == "co_maker") {
            if (auth.can("agreements.generate")) key("co_maker") {
                SignBox(
                    title = "Co-maker signature", signerName = coMakerName, agreementNumber = number,
                    consent = "I, ${coMakerName.ifBlank { "the co-maker" }}, have reviewed loan agreement $number of $borrowerName, including the loan amount, interest, total repayment and the payment schedule, and I sign it electronically as co-maker. My electronic signature has the same legal effect as a handwritten signature (R.A. 8792).",
                    hint = "Sign in person: hand the device to the co-maker to review the agreement and sign with a finger or stylus.",
                    onLink = { openLink("co_maker") }, onSkip = onWithoutCoMaker, skipping = busy,
                ) { png -> signAs("co_maker", png) }
            } else NoteSign("Co-maker signature", "Your role cannot collect signatures.")
        }

        if (!done && next == "lender") {
            if (auth.can("agreements.sign_lender")) key("lender") {
                SignBox(
                    title = "Lender signature", signerName = auth.access.strOrNull("full_name") ?: "", agreementNumber = number,
                    consent = "I have reviewed agreement $number and agree to sign it electronically on behalf of the lender (R.A. 8792).",
                    hint = null,
                ) { png -> signAs("lender", png) }
            } else {
                NoteSign("Lender signature", "A user with lender-signing rights signs the agreement from the loan page.")
                if (isDraft) Btn("Send for the lender's signature", { confirmRunner.run { confirmLoan() } }, Modifier.fillMaxWidth().height(48.dp), loading = confirmRunner.busy, enabled = !busy, icon = Icons.Default.Draw)
            }
        }

        if (!done && next == null && othersPending.isNotEmpty()) {
            NoteSign("Witness signatures", "Witness signatures are collected from the loan's Agreement tab.")
        }

        if (done) {
            Panel(title = "Agreement signed") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Default.CheckCircle, null, Modifier.size(20.dp), tint = LF.Green700)
                        Text("Everyone has signed. It is saved to the borrower's loan record.", Modifier.padding(start = 8.dp), fontSize = 14.sp, color = LF.Green700)
                    }
                    Btn("Continue to release", onRelease, Modifier.fillMaxWidth().height(48.dp), icon = Icons.AutoMirrored.Filled.ArrowForward)
                }
            }
        }

        if (onPrevious != null) Btn("Change the loan details", onPrevious, Modifier.fillMaxWidth(), variant = BtnVariant.Outline, enabled = !busy && !confirmRunner.busy, icon = Icons.AutoMirrored.Filled.ArrowBack)
    }

    // a signature drawn so far stays when the tablet is turned for the next signer
    val documentPart = rememberMovableColumn(document)
    val sidePart = rememberMovableColumn(side)
    if (twoPanes()) {
        val expanded = widthClass() == WidthClass.Expanded
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(if (expanded) 20.dp else 12.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) { documentPart() }
            Column(if (expanded) Modifier.width(400.dp) else Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(16.dp)) { sidePart() }
        }
    } else {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) { documentPart() }
            sidePart()
        }
    }

    val role = linkFor
    if (role != null && lv != null) {
        SigningLinkDialog(a, lv, role, guarantors.data?.lastOrNull()) { linkFor = null; signatures.reload(); agreement.reload() }
    }
}

/** The figures to read out to the borrower before signing. */
@Composable
private fun LoanSummary(loan: Row?, borrowerName: String, netRelease: Double, deducted: Double, settlement: Row? = null) {
    // what the deducted balance is made of (renewals)
    val parts = settlement?.takeIf { it.has("principal") && kotlin.math.abs(it.num("total") - deducted) < 0.005 }
    val ca = loan.str("loan_type") == "cash_advance"
    val rows = if (loan == null) emptyList() else buildList {
        add("Loan amount" to peso(loan.num("principal")))
        if (deducted > 0 && parts != null) {
            add("Previous loan: remaining principal" to peso(parts.num("principal")))
            add("Previous loan: outstanding interest" to peso(parts.num("interest")))
            if (parts.num("charges") > 0) add("Previous loan: charges & penalties" to peso(parts.num("charges")))
        }
        if (deducted > 0) add("Settlement balance deducted" to "− ${peso(deducted)}")
        add(if (ca) "One payment" to peso(loan.num("total_repayment")) else paymentLabel(loan.str("repayment_frequency")) to "${peso(loan.num("installment_amount"))} × ${loan.int("installment_count")}")
        add((if (ca) "Collection date" else "First payment") to fmtDate(loan.strOrNull("first_due_date")))
        if (!ca) add("Total to pay back" to peso(loan.num("total_repayment")))
    }
    val shape = RoundedCornerShape(12.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(Color.White).border(1.dp, LF.Border, shape)) {
        Column(Modifier.fillMaxWidth().background(LF.Navy).padding(horizontal = 16.dp, vertical = 12.dp)) {
            Text("${borrowerName.ifBlank { loan.str("borrower_name") }} receives", fontSize = 14.sp, color = Color.White.copy(alpha = 0.8f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(peso(netRelease), fontSize = 28.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
        }
        rows.forEachIndexed { i, (k, v) ->
            if (i > 0) HorizontalDivider(color = LF.Border)
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                Text(k, Modifier.weight(1f).padding(end = 8.dp), fontSize = 14.sp, color = LF.MutedForeground)
                Text(v, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

/** Last step: hand over the money, then print the receipt. [quote]: the saved application (what is deducted is written on the loan only at the release). */
@Composable
internal fun ReleaseStep(quote: Row, borrowerName: String, onAgreement: () -> Unit) {
    val auth by AppState.state.collectAsState()
    val router = LocalRouter.current
    val loanId = quote.str("id")
    val q = rememberLoad(loanId) { LoansService.get(loanId) }
    var released by rememberSaveable(loanId) { mutableStateOf(false) }
    var approveOpen by remember { mutableStateOf(false) }
    val loan = q.data
    if (loan == null) { if (q.error != null) ErrorState(q.error, q.reload) else PageLoader(); return }
    val status = loan.str("status")
    val isReleased = released || status in listOf("active", "defaulted", "completed")
    val openLoan = { router.root("/loans/$loanId") }

    @Composable fun Waiting(title: String, text: String, action: @Composable () -> Unit = {}) = Panel(title = title) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(text, fontSize = 14.sp, color = LF.MutedForeground)
            action()
            Btn("Open loan ${loan.str("loan_number")}", openLoan, Modifier.fillMaxWidth(), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowForward)
        }
    }

    val summary = rememberMovableColumn {
        LoanSummary(
            loan, borrowerName, if (isReleased) loan.num("net_proceeds") - loan.num("renewal_deduction") else quote.num("net_release"),
            if (isReleased) loan.num("renewal_deduction") else quote.num("renewal_deduction"), quote.obj("settlement"),
        )
        Btn("View the signed agreement", onAgreement, Modifier.fillMaxWidth(), variant = BtnVariant.Outline, icon = Icons.Default.Draw)
    }
    val action = rememberMovableColumn {
        when {
            isReleased -> Panel(title = "Loan released", description = "Print the receipt for the borrower. It can be printed again later from the loan's page.") {
                ReleaseReceiptCard(loanId, onClose = openLoan)
            }
            status == "ready_for_release" ->
                if (auth.can("loans.release")) Panel(title = "Release the loan", description = "Hand the money to the borrower, then tap Release. The payment schedule starts.") {
                    ReleaseForm(loan, hideAmount = true) { released = true; DataBus.bump(0) }
                } else Waiting("Ready for release", "The loan is approved and signed. A user with release rights gives the money to the borrower.")
            status == "fully_signed" -> {
                val can = auth.can("loans.approve")
                Waiting("Waiting for approval", if (can) "Everyone has signed. Approve the loan to release it." else "Everyone has signed. A user with approval rights approves the loan, then it can be released.") {
                    if (can) Btn("Approve the loan", { approveOpen = true }, Modifier.fillMaxWidth().height(48.dp), icon = Icons.Default.CheckCircle)
                }
            }
            else -> Waiting("Not signed yet", "The agreement must be signed by everyone before the money is released.") {
                Btn("Go to the signatures", onAgreement, Modifier.fillMaxWidth().height(48.dp), icon = Icons.Default.Draw)
            }
        }
    }
    if (twoPanes()) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) { summary() }
            Column(Modifier.weight(1f)) { action() }
        }
    } else {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            // after the release the receipt comes first on a phone
            if (isReleased) { action(); summary() } else { summary(); action() }
        }
    }
    if (approveOpen) ApproveDialog(loan, { approveOpen = false }) { q.reload(); DataBus.bump(0) }
}

@Composable
private fun NoteSign(title: String, text: String) {
    Panel(title = title) { Text(text, fontSize = 14.sp, color = LF.MutedForeground) }
}

/** Signature pad, consent and Sign button for one signer (signs in person on this device). */
@Composable
private fun SignBox(title: String, signerName: String, agreementNumber: String, consent: String, hint: String?, onLink: (() -> Unit)? = null, /** co-maker only: leave the co-maker out of this loan */ onSkip: (() -> Unit)? = null, skipping: Boolean = false, sign: suspend (String) -> Unit) {
    val sig = rememberSignatureState()
    var ok by remember { mutableStateOf(false) }
    val runner = rememberRunner()
    Panel(title = title, description = hint) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(signerName, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            SignaturePad(sig, title = "$title — $signerName")
            CheckboxRow(ok, { ok = it }, consent)
            Btn(
                if (runner.busy) "Saving the signature…" else "Sign agreement",
                {
                    runner.run(success = "$title saved on $agreementNumber") {
                        val png = sig.toDataUrl() ?: throw IllegalStateException("Draw the signature first")
                        sign(png)
                    }
                },
                Modifier.fillMaxWidth().height(48.dp),
                enabled = !sig.isEmpty && ok && signerName.isNotBlank(), loading = runner.busy, icon = Icons.Default.Badge,
            )
            if (onSkip != null) Btn("Proceed without co-maker", onSkip, Modifier.fillMaxWidth().height(48.dp), variant = BtnVariant.Outline, loading = skipping, enabled = !runner.busy)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.CreditCard, null, Modifier.size(12.dp), tint = LF.MutedForeground)
                Text("The signature, time and witnessing staff member are recorded in the audit trail.", Modifier.padding(start = 4.dp), fontSize = 11.sp, color = LF.MutedForeground)
            }
            if (onLink != null) {
                Btn("Send signing link instead", onLink, Modifier.fillMaxWidth(), variant = BtnVariant.Outline, enabled = !runner.busy, icon = Icons.Default.Smartphone)
            }
        }
    }
}

@Suppress("unused") private val keepColor = Color.Unspecified
