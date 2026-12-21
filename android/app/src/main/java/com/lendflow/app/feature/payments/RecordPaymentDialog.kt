package com.lendflow.app.feature.payments

import com.lendflow.app.util.labelOf
import android.graphics.BitmapFactory
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Payments
import androidx.compose.material.icons.filled.Receipt
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.DataBus
import com.lendflow.app.data.EmptyRow
import com.lendflow.app.data.LoansService
import com.lendflow.app.data.PaymentsService
import com.lendflow.app.data.PickedFile
import com.lendflow.app.data.Row
import com.lendflow.app.data.UsersService
import com.lendflow.app.data.bool
import com.lendflow.app.data.has
import com.lendflow.app.data.int
import com.lendflow.app.data.newIdempotencyKey
import com.lendflow.app.data.num
import com.lendflow.app.data.objs
import com.lendflow.app.data.readable
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.feature.payments.receipt.ReceiptCard
import com.lendflow.app.feature.payments.receipt.receiptRange
import com.lendflow.app.ui.components.AppDialog
import com.lendflow.app.ui.components.Avatar
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.CheckboxRow
import com.lendflow.app.ui.components.DateField
import com.lendflow.app.ui.components.Field
import com.lendflow.app.ui.components.LinkText
import com.lendflow.app.ui.components.LoanStatusBadge
import com.lendflow.app.ui.components.MoneyInput
import com.lendflow.app.ui.components.SelectField
import com.lendflow.app.ui.components.Spinner
import com.lendflow.app.ui.components.TextInput
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.components.isCompact
import com.lendflow.app.ui.components.rememberFilePicker
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Opt
import com.lendflow.app.util.PAYMENT_METHODS
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.initials
import com.lendflow.app.util.peso
import com.lendflow.app.util.todayManila
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToLong

// Port of src/features/payments/RecordPaymentDialog.tsx

/**
 * Record payment flow (RecordPaymentDialog.tsx). Shown while composed; one idempotency key per opening.
 * loanId = the loan it was opened from (null = ask who is paying), installmentId = allocate first, defaultType = regular | settlement.
 * A borrower with several loans pays them together: every active loan and cash advance is ticked to start with.
 * onRecorded receives the record_payment result (the first payment of a collection).
 */
@Composable
fun RecordPaymentDialog(onDismiss: () -> Unit, loanId: String? = null, installmentId: String? = null, defaultType: String = "regular", onRecorded: ((Row) -> Unit)? = null) {
    // The body is (re)created each time this dialog is composed, so each opening gets ONE fresh idempotency key.
    AppDialog(title = "Record payment", onDismiss = onDismiss, description = if (loanId != null) "Enter the amount received." else "Choose the person, then enter what was collected.", maxWidth = 672.dp) {
        PaymentFlow(loanId, installmentId, defaultType, onRecorded, onDismiss)
    }
}

/** What was just posted: one payment (record_payment result) or several loans collected together (record_collection result). */
private class Posted(val collection: Boolean, val result: Row) {
    val first: Row get() = if (collection) result.objs("payments").firstOrNull() ?: EmptyRow else result
}

@Composable
private fun PaymentFlow(initialLoan: String?, installmentId: String?, defaultType: String, onRecorded: ((Row) -> Unit)?, onClose: () -> Unit) {
    var person by remember { mutableStateOf<Pair<String, String>?>(null) } // borrower id to name
    var posted by remember { mutableStateOf<Posted?>(null) }
    // after a payment on one of several loans, "another" stays with the same person
    var stay by remember { mutableStateOf(false) }
    var round by remember { mutableIntStateOf(0) }
    // opened for an early settlement: that is always one loan
    val direct = initialLoan != null && defaultType == "settlement"
    // opened from a loan: the person is the loan's borrower, and their other loans are collected with it
    val fromLoan = initialLoan != null && !direct
    val loanQ = rememberLoad(initialLoan, fromLoan, live = false, enabled = fromLoan) { if (fromLoan) LoansService.get(initialLoan!!) else null }
    val who = person ?: loanQ.data?.let { it.str("borrower_id") to it.str("borrower_name") }

    fun done(p: Posted, keepPerson: Boolean) {
        posted = p
        stay = keepPerson
        onRecorded?.invoke(p.first)
    }

    val res = posted
    if (res != null) {
        SuccessView(res, anotherLabel = if (initialLoan == null && who != null && stay) "Another payment from ${who.second}" else "Record another", onClose = onClose, onAnother = {
            posted = null
            round++
            if (initialLoan == null && !stay) person = null
        })
        return
    }
    if (direct) {
        key(initialLoan, round) {
            PaymentForm(initialLoan!!, "", if (round == 0) installmentId else null, defaultType, canChangeLoan = false, onChangeLoan = {},
                onDone = { r -> done(Posted(false, r), false) })
        }
        return
    }
    if (who == null) {
        if (initialLoan == null) PersonPicker { person = it.borrowerId to it.name }
        else if (loanQ.error != null) ErrorBox(loanQ.error ?: "Loan not found")
        else LoadingRow("Loading loan…")
        return
    }
    // the phone's back gesture returns to the people instead of closing the dialog
    BackHandler(enabled = initialLoan == null) { person = null }
    key(who.first, round) {
        BorrowerPayment(who.first, who.second, preferLoanId = initialLoan, installmentId = if (round == 0) installmentId else null,
            canChangePerson = initialLoan == null, onBack = { person = null }, onDone = ::done)
    }
}

@Composable
private fun LoadingRow(text: String) = Row(Modifier.fillMaxWidth().padding(vertical = 56.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
    Spinner(); Spacer(Modifier.width(8.dp)); Text(text, fontSize = 14.sp, color = LF.MutedForeground)
}

// ---------------------------------------------------------------------------
// Step 2: what is this person paying?
// One loan: its payment form. Several: all of them are collected together, and any can be unticked.
// ---------------------------------------------------------------------------
@Composable
private fun BorrowerPayment(
    borrowerId: String,
    name: String,
    /** the loan the dialog was opened from, if any */
    preferLoanId: String?,
    installmentId: String?,
    canChangePerson: Boolean,
    onBack: () -> Unit,
    onDone: (Posted, Boolean) -> Unit,
) {
    val q = rememberLoad(borrowerId, live = false) { PaymentsService.collectionQuote(borrowerId) }
    // paying one loan only, with every option of the single-loan form (early settlement, a chosen installment, proof)
    var single by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }

    val quote = q.data
    if (quote == null) {
        if (q.error != null) ErrorBox(q.error ?: "Loans could not be loaded") else LoadingRow("Loading loans…")
        return
    }
    val loans = quote.objs("loans")
    if (loans.isEmpty()) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("$name has no more loans to pay.", Modifier.fillMaxWidth().padding(vertical = 32.dp), fontSize = 14.sp, color = LF.MutedForeground, textAlign = TextAlign.Center)
            if (canChangePerson) Btn("Choose another person", onBack, variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
        }
        return
    }
    val several = loans.size > 1
    val one = single
    if (!several || one != null) {
        val l = loans.firstOrNull { it.str("loan_id") == one } ?: loans.first()
        val id = l.str("loan_id")
        BackHandler(enabled = several) { single = null }
        key(id) {
            PaymentForm(
                loanId = id,
                loanName = l.str("label"),
                installmentId = if (id == preferLoanId) installmentId else null,
                defaultType = "regular",
                canChangeLoan = several || canChangePerson,
                onChangeLoan = { if (several) single = null else onBack() },
                onDone = { r -> onDone(Posted(false, r), several) },
            )
        }
        return
    }
    if (picking) {
        BackHandler { picking = false }
        LoanCards(name, loans, onPick = { single = it; picking = false }, onBack = { picking = false })
        return
    }
    CollectionForm(quote, canChangePerson, onBack, onPayOne = { picking = true }, onDone = { r -> onDone(Posted(true, r), false) })
}

// ---------------------------------------------------------------------------
// Several loans collected at the same time. Every active loan and cash advance is ticked to start with;
// the total of the ticked ones is deducted from the ATM withdrawal and the rest goes back to the borrower.
// ---------------------------------------------------------------------------
private data class CollectRow(val on: Boolean = true, val amount: String = "", val typed: Boolean = false)

@Composable
private fun CollectionForm(quote: Row, canChangePerson: Boolean, onBack: () -> Unit, onPayOne: () -> Unit, onDone: (Row) -> Unit) {
    val auth by AppState.state.collectAsState()
    val scope = rememberCoroutineScope()
    // ONE idempotency key for this form instance — reused on every retry/double-tap.
    val idemKey = remember { newIdempotencyKey() }
    val today = todayManila()
    val borrowerId = quote.str("borrower_id")
    val canAssign = auth.can("collections.assign")
    val myId = auth.access.strOrNull("user_id") ?: auth.userId

    var paymentDate by remember { mutableStateOf(today) }
    var method by remember { mutableStateOf("cash") }
    var reference by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    var receivedBy by remember { mutableStateOf(myId ?: "") }
    var fromAtm by remember { mutableStateOf(false) }
    var atm by remember { mutableStateOf("") }
    var submitted by remember { mutableStateOf(false) }
    var posting by remember { mutableStateOf(false) }
    val staffQ = rememberLoad(canAssign, enabled = canAssign) { if (canAssign) UsersService.list() else emptyList() }

    // what is due depends on the payment date (late penalties grow with it): quote again when it changes
    val requote = paymentDate.isNotBlank() && paymentDate <= today && paymentDate != quote.str("as_of")
    val dateQ = rememberLoad(borrowerId, paymentDate, requote, live = false, enabled = requote) {
        if (requote) PaymentsService.collectionQuote(borrowerId, paymentDate) else null
    }
    var shown by remember { mutableStateOf(quote) }
    LaunchedEffect(requote, dateQ.data) { if (!requote) shown = quote else dateQ.data?.let { shown = it } }
    val loans = shown.objs("loans")

    var rows by remember { mutableStateOf(quote.objs("loans").associate { it.str("loan_id") to CollectRow(amount = fixed2(it.num("due_amount"))) }) }
    // amounts that were not typed follow the amount due on the chosen date
    LaunchedEffect(shown) {
        rows = loans.associate { l ->
            val id = l.str("loan_id")
            val r = rows[id] ?: CollectRow()
            id to if (r.typed) r else r.copy(amount = fixed2(l.num("due_amount")))
        }
    }
    fun setRow(id: String, change: (CollectRow) -> CollectRow) { rows = rows + (id to change(rows[id] ?: CollectRow())) }

    val chosen = loans.filter { rows[it.str("loan_id")]?.on == true }
    fun amountOf(l: Row) = rows[l.str("loan_id")]?.amount?.toDoubleOrNull() ?: 0.0
    val total = round2(chosen.sumOf { amountOf(it) })
    val withdrawn = atm.toDoubleOrNull() ?: 0.0
    // the ATM did not give enough: all of it is deducted, the oldest due loan first, and the rest stays unpaid
    val notEnough = fromAtm && withdrawn > 0 && withdrawn < total
    val shares = if (notEnough) shareWithdrawal(withdrawn, chosen.map { DueItem(it.str("loan_id"), amountOf(it), it.strOrNull("due_date")) }) else null
    fun payOf(l: Row) = if (shares != null) shares[l.str("loan_id")] ?: 0.0 else amountOf(l)
    val paying = chosen.filter { payOf(it) > 0 }
    val paid = round2(paying.sumOf { payOf(it) })
    val change = round2(withdrawn - paid)
    // loans that keep an unpaid balance on this cutoff
    val asOf = if (paymentDate.isNotBlank() && paymentDate <= today) paymentDate else today
    fun shortOf(l: Row) = round2(l.num("due_amount") - payOf(l))
    val shortLoans = if (paid > 0) chosen.filter { it.strOrNull("due_date") != null && shortOf(it) > 0 } else emptyList()
    val shortIds = shortLoans.map { it.str("loan_id") }
    val termsQ = rememberLoad(shortIds.joinToString(","), live = false, enabled = shortIds.isNotEmpty()) {
        coroutineScope { shortIds.map { id -> async { id to (penaltyTermsOf(LoansService.get(id)) to PaymentsService.openInstallments(id)) } }.awaitAll().toMap() }
    }
    val unpaid = shortLoans.mapNotNull { l ->
        val (terms, open) = termsQ.data?.get(l.str("loan_id")) ?: return@mapNotNull null
        val due = open.filter { it.str("due_date") <= asOf }.mapIndexed { n, i ->
            DueItem(i.str("id"), i.num("amount_remaining") + if (n == 0) l.num("projected_penalty") else 0.0, i.str("due_date"))
        }
        Unpaid(l.str("label"), shortOf(l), unpaidAfter(payOf(l), due).date ?: l.str("due_date"), terms)
    }

    fun rowError(l: Row): String? {
        val r = rows[l.str("loan_id")] ?: return null
        if (!r.on) return null
        val a = r.amount.trim()
        return when {
            a.isEmpty() -> "Enter the amount"
            (a.toDoubleOrNull() ?: 0.0) <= 0 -> "Must be more than zero"
            !DECIMAL_2.matches(a) -> "Use at most 2 decimal places"
            a.toDouble() > l.num("balance") + 0.004 -> "More than the balance of ${peso(l.num("balance"))}"
            else -> null
        }
    }
    val errors = buildMap {
        if (chosen.isEmpty()) put("items", "Tick at least one loan to collect")
        when {
            paymentDate.isBlank() -> put("payment_date", "Select the payment date")
            paymentDate > today -> put("payment_date", "Payment date cannot be in the future")
        }
        if (reference.length > 80) put("reference_no", "At most 80 characters")
        else if (method != "cash" && reference.isBlank()) put("reference_no", "A transaction reference is required for non-cash payments")
        if (notes.length > 500) put("notes", "At most 500 characters")
        if (fromAtm) {
            val w = atm.trim()
            when {
                w.isEmpty() -> put("atm_withdrawal", "Enter the amount withdrawn from the ATM")
                !DECIMAL_2.matches(w) -> put("atm_withdrawal", "Use at most 2 decimal places")
                withdrawn <= 0 -> put("atm_withdrawal", "Must be more than zero")
            }
        }
    }
    val invalid = errors.isNotEmpty() || chosen.any { rowError(it) != null }
    fun err(k: String) = if (submitted) errors[k] else null
    val quoting = requote && dateQ.loading

    fun submit() {
        if (posting || quoting) return
        submitted = true
        if (invalid) return
        posting = true
        scope.launch {
            try {
                val r = PaymentsService.recordCollection(mapOf(
                    "items" to paying.map { mapOf("loan_id" to it.str("loan_id"), "amount" to round2(payOf(it))) },
                    "payment_date" to paymentDate,
                    "method" to method,
                    "reference_no" to reference.trim().ifBlank { null },
                    "notes" to notes.trim().ifBlank { null },
                    "received_by" to receivedBy.ifBlank { null },
                    "atm_withdrawal" to if (fromAtm && atm.isNotBlank()) round2(atm.toDouble()) else null,
                    "idempotency_key" to idemKey,
                ))
                DataBus.bump(0)
                if (r.bool("duplicate")) Toasts.info("This collection was already recorded — showing the original receipt.")
                else Toasts.success("${peso(r.num("total_amount"))} collected · ${r.objs("payments").size} loans")
                onDone(r)
            } catch (e: Exception) {
                Toasts.error(e.readable())
            } finally {
                posting = false
            }
        }
    }

    val collectors = staffQ.data.orEmpty().filter { it.bool("is_active", true) }
    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        val outer = RoundedCornerShape(16.dp)
        Column(Modifier.fillMaxWidth().clip(outer).background(LF.Slate50).border(1.dp, LF.Border, outer).padding(12.dp)) {
            Row(Modifier.padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Avatar(initials(quote.str("borrower_name")), 44.dp)
                Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                    Text(quote.str("borrower_name"), fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("${loans.size} active accounts, collected together. Untick any that is not being paid.", fontSize = 13.sp, color = LF.MutedForeground)
                }
                if (canChangePerson) Btn("Change", onBack, variant = BtnVariant.Ghost, icon = Icons.AutoMirrored.Filled.ArrowBack, small = true)
            }
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                loans.forEach { l ->
                    val id = l.str("loan_id")
                    val r = rows[id] ?: CollectRow()
                    val due = quotedDue(l)
                    val problem = if (submitted || r.typed) rowError(l) else null
                    val shape = RoundedCornerShape(12.dp)
                    Column(
                        Modifier.fillMaxWidth().clip(shape).background(Color.White)
                            .border(2.dp, if (!r.on) LF.Slate200 else if (due.late) LF.Red200 else LF.Blue200, shape).padding(start = 2.dp, end = 10.dp, top = 6.dp, bottom = 8.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(r.on, { on -> setRow(id) { it.copy(on = on) } }, colors = CheckboxDefaults.colors(checkedColor = LF.Blue600))
                            Column(Modifier.weight(1f).padding(end = 8.dp).clickable { setRow(id) { it.copy(on = !it.on) } }) {
                                val dim = if (r.on) 1f else 0.5f
                                Text(l.str("label"), fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = LF.Foreground.copy(alpha = dim))
                                Text(due.label, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = due.color.copy(alpha = dim))
                            }
                            MoneyInput(r.amount, { v -> setRow(id) { it.copy(amount = v, typed = true) } }, Modifier.width(132.dp), enabled = r.on, isError = problem != null)
                        }
                        // on its own line, so the loan number and balance are never cut short on a phone
                        Text("${l.str("loan_number")} · balance ${peso(l.num("balance"))}", Modifier.padding(start = 12.dp, top = 2.dp), fontSize = 12.sp,
                            color = LF.MutedForeground.copy(alpha = if (r.on) 1f else 0.5f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (problem != null) Text(problem, Modifier.fillMaxWidth().padding(top = 4.dp), fontSize = 12.sp, color = LF.Red600, textAlign = TextAlign.End)
                        if (r.on && l.num("projected_penalty") > 0) {
                            Text("Includes ${peso(l.num("projected_penalty"))} of late penalties up to the payment date.", Modifier.padding(start = 12.dp, top = 4.dp), fontSize = 11.sp, color = LF.Amber800)
                        }
                    }
                }
            }
            err("items")?.let { Text(it, Modifier.padding(top = 8.dp), fontSize = 14.sp, color = LF.Red600) }
            Row(Modifier.padding(top = 12.dp).fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Navy).padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(if (chosen.size == loans.size) "Total of all ${loans.size}" else "Total of ${chosen.size} of ${loans.size}", Modifier.weight(1f), fontSize = 14.sp, color = Color.White)
                Text(peso(total), fontSize = 18.sp, fontWeight = FontWeight.Bold, color = Color.White)
            }
        }

        // ATM collection: one withdrawal pays every ticked loan; the rest goes back to the borrower
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if (fromAtm) LF.Blue50.copy(alpha = 0.5f) else Color.White)
                .border(1.dp, if (fromAtm) LF.Blue200 else LF.Border, RoundedCornerShape(12.dp)).padding(horizontal = 8.dp, vertical = 4.dp),
        ) {
            CheckboxRow(fromAtm, { fromAtm = it }, "Collected from the borrower's ATM",
                description = ATM_HELP)
            if (fromAtm) {
                Column(Modifier.padding(start = 4.dp, end = 4.dp, bottom = 8.dp, top = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field("ATM withdrawal (₱)", required = true, error = err("atm_withdrawal")) {
                        MoneyInput(atm, { atm = it }, isError = err("atm_withdrawal") != null)
                    }
                    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Slate200, RoundedCornerShape(8.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        AtmLine("ATM withdrawal", peso(withdrawn))
                        chosen.forEach { AtmLine(it.str("label") + if (notEnough) " (${peso(amountOf(it))} due)" else "", "− ${peso(if (withdrawn > 0) payOf(it) else amountOf(it))}") }
                        Box(Modifier.fillMaxWidth().height(1.dp).background(LF.Border))
                        AtmLine("Total deducted", peso(if (withdrawn > 0) paid else total), bold = true)
                        if (notEnough) AtmLine("Not enough by", peso(total - withdrawn), bold = true, color = LF.Red600)
                        else AtmLine("Returned to borrower", peso(if (withdrawn > 0) change else 0.0), bold = true)
                    }
                }
            }
        }

        UnpaidNote(unpaid, asOf)

        val dateField: @Composable () -> Unit = {
            Field("Payment date", required = true, error = err("payment_date")) { DateField(paymentDate, { paymentDate = it }, maxDate = today) }
        }
        val methodField: @Composable () -> Unit = {
            Field("Payment method", required = true) { SelectField(method, PAYMENT_METHODS, { method = it }) }
        }
        val wide = !isCompact()
        if (wide) {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Box(Modifier.weight(1f)) { dateField() }
                Box(Modifier.weight(1f)) { methodField() }
            }
        } else { dateField(); methodField() }
        Field("Transaction reference", required = method != "cash", error = err("reference_no")) {
            TextInput(reference, { reference = it }, placeholder = REF_PLACEHOLDER[method] ?: "Reference no.", isError = err("reference_no") != null)
        }
        if (canAssign && collectors.isNotEmpty()) {
            Field("Received by") {
                SelectField(receivedBy, collectors.map { s -> Opt(s.str("id"), s.str("full_name") + if (s.str("id") == myId) " (me)" else "") }, { receivedBy = it })
            }
        }
        Field("Notes", error = err("notes")) {
            TextInput(notes, { notes = it }, placeholder = "Optional remarks (e.g. paid at branch, promise for balance)", singleLine = false, minLines = 2)
        }
        LinkText("Early settlement, a chosen installment or proof of payment? Pay one loan only", onPayOne, color = LF.Blue)

        Box(Modifier.fillMaxWidth().height(1.dp).background(LF.Border))
        val summary: @Composable () -> Unit = {
            Text(
                if (paid > 0) buildAnnotatedString {
                    append("Recording ")
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = LF.Foreground)) { append(peso(paid)) }
                    append(" on ${paying.size} ${if (paying.size == 1) "loan" else "loans"} · ${fmtDate(paymentDate)}")
                    if (fromAtm && withdrawn > paid) {
                        append(" · return ")
                        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = LF.Foreground)) { append(peso(change)) }
                    }
                } else buildAnnotatedString { append("Duplicate submissions are blocked automatically.") },
                fontSize = 12.sp, color = LF.MutedForeground,
            )
        }
        val button: @Composable (Modifier) -> Unit = { m ->
            Btn(if (posting) "Posting…" else "Post payment", { submit() }, m.heightIn(min = 48.dp), icon = Icons.Default.Payments, loading = posting, enabled = !posting && !quoting)
        }
        if (wide) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f).padding(end = 12.dp)) { summary() }
                button(Modifier.width(220.dp))
            }
        } else {
            summary()
            button(Modifier.fillMaxWidth())
        }
    }
}

// ---------------------------------------------------------------------------
// Step 3: payment form (steps 1 and 2 are in PayableLoans.kt)
// ---------------------------------------------------------------------------
private val REF_PLACEHOLDER = mapOf(
    "bank_transfer" to "Bank reference / transaction no.",
    "e_wallet" to "GCash / Maya reference no.",
    "check" to "Check number and bank",
    "other" to "Reference no.",
    "cash" to "Optional (e.g. collector slip no.)",
)

private const val ATM_HELP = "Enter the amount withdrawn. The payment is deducted and the rest is returned. If it is not enough, all of it is deducted."

private class Unpaid(val label: String?, val short: Double, val date: String, val terms: PenaltyTerms)

/** The payment does not cover the cutoff: what stays unpaid, and the penalty that follows. */
@Composable
private fun UnpaidNote(items: List<Unpaid>, asOf: String) {
    if (items.isEmpty()) return
    val shape = RoundedCornerShape(12.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(LF.Amber50).border(1.dp, LF.Amber200, shape).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Warning, null, Modifier.size(16.dp), tint = LF.Amber800)
            Text("${peso(items.sumOf { it.short })} will stay unpaid", Modifier.padding(start = 8.dp), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = LF.Amber800)
        }
        items.forEach { x ->
            Text(
                (if (x.label != null) "${x.label}: " else "") + (if (items.size > 1) "${peso(x.short)} of" else "From") +
                    " the payment due ${fmtDate(x.date)}. ${penaltyNote(x.short, x.date, x.terms, asOf)}",
                fontSize = 13.sp, color = LF.Amber800,
            )
        }
    }
}

private val DECIMAL_2 = Regex("^\\d+(\\.\\d{1,2})?$")

private fun fixed2(v: Double) = String.format(java.util.Locale.US, "%.2f", v)
private fun round2(v: Double) = (v * 100).roundToLong() / 100.0

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PaymentForm(
    loanId: String,
    /** the name on the card that was tapped ("Regular Loan #1", "Cash Advance #1 (CA)") */
    loanName: String,
    installmentId: String?,
    defaultType: String,
    canChangeLoan: Boolean,
    onChangeLoan: () -> Unit,
    onDone: (Row) -> Unit,
) {
    val auth by AppState.state.collectAsState()
    val scope = rememberCoroutineScope()
    // ONE idempotency key for this form instance — reused on every retry/double-tap.
    val idemKey = remember { newIdempotencyKey() }
    var proofPath by remember { mutableStateOf<String?>(null) }
    var proof by remember { mutableStateOf<PickedFile?>(null) }
    var proofPreview by remember { mutableStateOf<ImageBitmap?>(null) }
    val today = todayManila()
    val canAssign = auth.can("collections.assign")
    val myId = auth.access.strOrNull("user_id") ?: auth.userId

    var type by remember { mutableStateOf(if (defaultType == "settlement") "settlement" else "regular") }
    var targetId by remember { mutableStateOf(installmentId ?: "") }
    var amount by remember { mutableStateOf("") }
    var paymentDate by remember { mutableStateOf(today) }
    var method by remember { mutableStateOf("cash") }
    var reference by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    var receivedBy by remember { mutableStateOf(myId ?: "") }
    var fromAtm by remember { mutableStateOf(false) }
    var atmWithdrawal by remember { mutableStateOf("") }
    var submitted by remember { mutableStateOf(false) }
    var posting by remember { mutableStateOf(false) }

    val loanQ = rememberLoad(loanId) { LoansService.get(loanId) }
    val instQ = rememberLoad(loanId) { PaymentsService.openInstallments(loanId) }
    val staffQ = rememberLoad(canAssign, enabled = canAssign) { if (canAssign) UsersService.list() else emptyList() }
    val loan = loanQ.data
    val installments = instQ.data.orEmpty()

    // projected (not yet posted) penalties as of the payment date — the server posts them before allocating
    val asOf = paymentDate.ifBlank { today }
    val overdueIds = installments.filter { it.str("due_date") < asOf }.map { it.str("id") }.take(24)
    val penEnabled = loan.bool("penalty_enabled") && overdueIds.isNotEmpty() && paymentDate.isNotBlank()
    val penQ = rememberLoad(loanId, paymentDate, overdueIds.joinToString(","), penEnabled, enabled = penEnabled) {
        if (!penEnabled) emptyMap() else coroutineScope {
            overdueIds.map { id -> async { id to PaymentsService.projectedPenalty(id, paymentDate) } }.awaitAll().toMap()
        }
    }
    val projected: Map<String, Double> = if (penEnabled) penQ.data.orEmpty() else emptyMap()
    val projectedTotal = projected.values.sum()

    val settleEnabled = type == "settlement" && paymentDate.isNotBlank() && paymentDate <= today
    val settleQ = rememberLoad(loanId, paymentDate, settleEnabled, enabled = settleEnabled) {
        if (settleEnabled) LoansService.settlementQuote(loanId, paymentDate) else null
    }
    val quote = if (settleEnabled) settleQ.data else null

    // lock the amount to the payoff quote in settlement mode
    LaunchedEffect(type, quote) {
        if (type == "settlement" && quote != null) {
            amount = fixed2(quote.num("total"))
            targetId = ""
        }
    }
    // default target: the requested installment, otherwise the oldest open one
    LaunchedEffect(installments, type) {
        if (installmentId == null && installments.isNotEmpty() && targetId.isBlank() && type == "regular") targetId = installments.first().str("id")
    }

    fun remainingOf(i: Row) = i.num("amount_remaining") + (projected[i.str("id")] ?: 0.0)
    val target = installments.firstOrNull { it.str("id") == targetId }
    val overdueTotal = installments.filter { it.str("due_date") < asOf }.sumOf { remainingOf(it) }
    val fullBalance = loan.num("total_outstanding") + projectedTotal
    val amt = amount.toDoubleOrNull() ?: 0.0
    // a withdrawal smaller than the amount due is deducted whole; an early settlement cannot be paid in part
    val withdrawn = atmWithdrawal.toDoubleOrNull() ?: 0.0
    val pay = if (type == "regular" && fromAtm && withdrawn > 0) minOf(amt, withdrawn) else amt
    val notEnough = pay < amt
    // what is due on the payment date (or the chosen installment) is filled in until another amount is typed
    var typed by remember { mutableStateOf(false) }
    var picked by remember { mutableStateOf(installmentId != null) }
    val dueNow = installments.filter { it.str("due_date") <= asOf }
    val suggested = if (target != null && (picked || dueNow.isEmpty())) remainingOf(target) else dueNow.sumOf { remainingOf(it) }
    LaunchedEffect(type, typed, suggested) { if (type == "regular" && !typed && suggested > 0) amount = fixed2(suggested) }
    val cutoff = if (target != null && target !in dueNow && (picked || dueNow.isEmpty())) dueNow + target else dueNow
    val left = unpaidAfter(pay, cutoff.map { DueItem(it.str("id"), remainingOf(it), it.str("due_date")) }, targetId.ifBlank { null })
    val exceeds = type == "regular" && amt > fullBalance + 0.004

    val chips = buildList {
        if (target != null) add("Installment #${target.str("installment_no")}" to remainingOf(target))
        if (overdueTotal > 0 && (target == null || abs(overdueTotal - remainingOf(target)) > 0.004)) add("All overdue" to overdueTotal)
        if (fullBalance > 0) add("Full contract balance" to fullBalance)
    }

    // validation (zod schema of the web form)
    val errors = buildMap {
        val a = amount.trim()
        when {
            a.isEmpty() -> put("amount", "Enter the amount received")
            (a.toDoubleOrNull() ?: 0.0) <= 0 -> put("amount", "Amount must be greater than zero")
            !DECIMAL_2.matches(a) -> put("amount", "Use at most 2 decimal places")
        }
        when {
            paymentDate.isBlank() -> put("payment_date", "Select the payment date")
            paymentDate > today -> put("payment_date", "Payment date cannot be in the future")
        }
        if (reference.length > 80) put("reference_no", "At most 80 characters")
        else if (method != "cash" && reference.isBlank()) put("reference_no", "A transaction reference is required for non-cash payments")
        if (notes.length > 500) put("notes", "At most 500 characters")
        if (fromAtm) {
            val w = atmWithdrawal.trim()
            when {
                w.isEmpty() -> put("atm_withdrawal", "Enter the amount withdrawn from the ATM")
                !DECIMAL_2.matches(w) -> put("atm_withdrawal", "Use at most 2 decimal places")
                withdrawn <= 0 -> put("atm_withdrawal", "Must be more than zero")
                type == "settlement" && withdrawn < amt -> put("atm_withdrawal", "Not enough to pay off the loan. Choose Regular payment to record what was withdrawn.")
            }
        }
    }
    fun err(k: String) = if (submitted) errors[k] else null

    val picker = rememberFilePicker(maxBytes = Int.MAX_VALUE) { f ->
        if (f.size > 10 * 1024 * 1024) { Toasts.error("File is larger than 10 MB"); return@rememberFilePicker }
        proof = f
        proofPath = null
        proofPreview = if (f.mime?.startsWith("image/") == true) try { BitmapFactory.decodeByteArray(f.bytes, 0, f.bytes.size)?.asImageBitmap() } catch (_: Exception) { null } else null
    }

    fun submit() {
        if (posting) return
        submitted = true
        if (errors.isNotEmpty()) return
        if (type == "settlement" && quote == null) { Toasts.error("The settlement quote is still loading"); return }
        posting = true
        scope.launch {
            try {
                val orgId = auth.organization.strOrNull("id") ?: auth.organizationId
                val file = proof
                if (file != null && proofPath == null && orgId != null) proofPath = PaymentsService.uploadProof(orgId, loanId, file)
                val r = PaymentsService.record(mapOf(
                    "loan_id" to loanId,
                    "amount" to round2(pay),
                    "payment_date" to paymentDate,
                    "method" to method,
                    "reference_no" to reference.trim().ifBlank { null },
                    "notes" to notes.trim().ifBlank { null },
                    "proof_path" to proofPath,
                    "payment_type" to type,
                    "installment_id" to if (type == "regular") targetId.ifBlank { null } else null,
                    "received_by" to receivedBy.ifBlank { null },
                    "atm_withdrawal" to if (fromAtm && atmWithdrawal.isNotBlank()) round2(atmWithdrawal.toDouble()) else null,
                    "idempotency_key" to idemKey,
                ))
                DataBus.bump(0)
                if (r.bool("duplicate")) Toasts.info("This payment was already recorded — showing the original receipt.")
                else Toasts.success("Payment ${r.str("payment_number")} recorded · Receipt ${r.str("receipt_number")}")
                onDone(r)
            } catch (e: Exception) {
                Toasts.error(e.readable())
            } finally {
                posting = false
            }
        }
    }

    if (loanQ.initialLoading) {
        Row(Modifier.fillMaxWidth().padding(vertical = 56.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
            Spinner(); Spacer(Modifier.width(8.dp)); Text("Loading loan…", fontSize = 14.sp, color = LF.MutedForeground)
        }
        return
    }
    if (loanQ.error != null || loan == null) { ErrorBox(loanQ.error ?: "Loan not found"); return }

    val payable = loan.str("status") == "active" || loan.str("status") == "defaulted"
    val collectors = staffQ.data.orEmpty().filter { it.bool("is_active", true) }

    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        LoanHeader(loan, loanName.ifEmpty { labelOf(loan) }, projectedTotal, canChangeLoan, onChangeLoan)

        if (!payable) {
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Amber50).border(1.dp, LF.Amber200, RoundedCornerShape(8.dp)).padding(12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Warning, null, Modifier.size(16.dp), tint = LF.Amber800)
                Spacer(Modifier.width(8.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Payments can only be recorded on active loans. This loan is", fontSize = 14.sp, color = LF.Amber800)
                    LoanStatusBadge(loan.str("status"))
                }
            }
            return@Column
        }

        // payment type
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("regular", "settlement").forEach { t ->
                val sel = type == t
                Column(
                    Modifier.weight(1f).clip(RoundedCornerShape(12.dp)).background(if (sel) LF.Blue50 else Color.White)
                        .border(2.dp, if (sel) LF.Blue600 else LF.Slate200, RoundedCornerShape(12.dp))
                        .clickable {
                            type = t
                            if (t == "regular") { amount = ""; typed = false }
                        }.padding(12.dp),
                ) {
                    Text(if (t == "regular") "Regular payment" else "Early settlement", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    Text(if (t == "regular") "Installments, partial or advance payment" else "Pay off the loan today — no unearned interest",
                        Modifier.padding(top = 2.dp), fontSize = 12.sp, color = LF.MutedForeground)
                }
            }
        }

        if (type == "settlement") {
            SettlementQuoteBox(settleQ.loading && quote == null, settleQ.error, quote, paymentDate)
        } else {
            Field("Apply first to installment", hint = "Any excess continues to the next installments (advance payment).") {
                if (instQ.initialLoading) {
                    Box(Modifier.fillMaxWidth().height(52.dp).clip(RoundedCornerShape(8.dp)).background(LF.Muted))
                } else {
                    val opts = listOf(Opt("", "Oldest unpaid installment first")) + installments.map { i ->
                        val overdue = i.str("due_date") < asOf
                        val pen = projected[i.str("id")] ?: 0.0
                        Opt(i.str("id"), buildString {
                            append("#${i.str("installment_no")} · due ${fmtDate(i.str("due_date"))} · ${peso(remainingOf(i))}")
                            if (overdue) append(" · OVERDUE")
                            if (pen > 0) append(" (incl. ${peso(pen)} penalty)")
                            if (i.str("status") == "partially_paid") append(" · partial")
                        })
                    }
                    SelectField(targetId, opts, { targetId = it; picked = true; typed = false })
                }
            }
        }

        // amount
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(if (fromAtm) "Amount to deduct (₱)" else "Amount received (₱)", required = true, error = err("amount")) {
                MoneyInput(amount, { amount = it; typed = true }, enabled = type != "settlement", isError = err("amount") != null)
            }
            if (type == "regular" && chips.isNotEmpty()) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    chips.forEach { (label, value) ->
                        Text(
                            buildAnnotatedString { append("$label · "); withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(peso(value)) } },
                            Modifier.clip(RoundedCornerShape(50)).background(Color.White).border(1.dp, LF.Border, RoundedCornerShape(50))
                                .clickable { amount = fixed2(value); typed = true }.padding(horizontal = 12.dp, vertical = 8.dp),
                            fontSize = 12.sp, fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
            if (exceeds) InlineNote(Icons.Default.Warning, "The amount exceeds the total balance of ${peso(fullBalance)}.", LF.Red50, LF.Red700)
            if (type == "regular" && amt > 0 && !exceeds && abs(amt - fullBalance) < 0.005) {
                InlineNote(Icons.Default.Info,
                    "This pays every remaining installment including future interest. If the borrower is paying off early, use Early settlement instead so unearned interest is not charged.",
                    LF.Blue50, LF.Blue700)
            }
        }

        // ATM collection: the collector withdraws from the borrower's ATM, keeps the payment, returns the rest
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if (fromAtm) LF.Blue50.copy(alpha = 0.5f) else Color.White)
                .border(1.dp, if (fromAtm) LF.Blue200 else LF.Border, RoundedCornerShape(12.dp)).padding(horizontal = 8.dp, vertical = 4.dp),
        ) {
            CheckboxRow(fromAtm, { fromAtm = it }, "Collected from the borrower's ATM",
                description = ATM_HELP)
            if (fromAtm) {
                Column(Modifier.padding(start = 4.dp, end = 4.dp, bottom = 8.dp, top = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field("ATM withdrawal (₱)", required = true, error = err("atm_withdrawal")) {
                        MoneyInput(atmWithdrawal, { atmWithdrawal = it }, isError = err("atm_withdrawal") != null)
                    }
                    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Slate200, RoundedCornerShape(8.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        AtmLine("ATM withdrawal", peso(withdrawn))
                        AtmLine("Loan payment" + if (notEnough) " (${peso(amt)} due)" else "", "− ${peso(pay)}")
                        Box(Modifier.fillMaxWidth().height(1.dp).background(LF.Border))
                        if (notEnough) AtmLine("Not enough by", peso(amt - pay), bold = true, color = LF.Red600)
                        else AtmLine("Returned to borrower", peso((withdrawn - pay).coerceAtLeast(0.0)), bold = true)
                    }
                }
            }
        }

        val leftDate = left.date
        if (type == "regular" && pay > 0 && !exceeds && left.short > 0 && leftDate != null) UnpaidNote(listOf(Unpaid(null, left.short, leftDate, penaltyTermsOf(loan))), asOf)

        val dateField: @Composable () -> Unit = {
            Field("Payment date", required = true, error = err("payment_date")) { DateField(paymentDate, { paymentDate = it }, maxDate = today) }
        }
        val methodField: @Composable () -> Unit = {
            Field("Payment method", required = true) { SelectField(method, PAYMENT_METHODS, { method = it }) }
        }
        val wide = !isCompact()
        if (wide) {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Box(Modifier.weight(1f)) { dateField() }
                Box(Modifier.weight(1f)) { methodField() }
            }
        } else { dateField(); methodField() }
        Field("Transaction reference", required = method != "cash", error = err("reference_no")) {
            TextInput(reference, { reference = it }, placeholder = REF_PLACEHOLDER[method] ?: "Reference no.", isError = err("reference_no") != null)
        }
        if (canAssign && collectors.isNotEmpty()) {
            Field("Received by") {
                SelectField(receivedBy, collectors.map { s -> Opt(s.str("id"), s.str("full_name") + if (s.str("id") == myId) " (me)" else "") }, { receivedBy = it })
            }
        }

        Field("Proof of payment", hint = "Photo of the deposit slip, e-wallet screenshot or signed collection slip (optional)") {
            val f = proof
            if (f != null) {
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Slate50).border(1.dp, LF.Border, RoundedCornerShape(8.dp)).padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    val pv = proofPreview
                    if (pv != null) Image(pv, null, Modifier.size(56.dp).clip(RoundedCornerShape(4.dp)), contentScale = ContentScale.Crop)
                    else Icon(Icons.Default.Description, null, Modifier.size(32.dp), tint = LF.Slate400)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(f.name, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${f.size / 1024} KB", fontSize = 12.sp, color = LF.MutedForeground)
                    }
                    IconButton(onClick = { proof = null; proofPreview = null; proofPath = null }) { Icon(Icons.Default.Close, "Remove file", tint = LF.MutedForeground) }
                }
            } else {
                Column(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Input, RoundedCornerShape(8.dp))
                        .clickable { picker.launch(arrayOf("image/*", "application/pdf")) }.padding(vertical = 18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Default.AttachFile, null, Modifier.size(14.dp), tint = LF.Foreground)
                        Spacer(Modifier.width(6.dp))
                        Text("Attach photo or PDF", fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    }
                    Text("Max 10 MB", fontSize = 12.sp, color = LF.MutedForeground)
                }
            }
        }

        Field("Notes", error = err("notes")) {
            TextInput(notes, { notes = it }, placeholder = "Optional remarks (e.g. paid at branch, promise for balance)", singleLine = false, minLines = 2)
        }

        Box(Modifier.fillMaxWidth().height(1.dp).background(LF.Border))
        val summary: @Composable () -> Unit = {
            Text(
                if (pay > 0) buildAnnotatedString {
                    append("Recording ")
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = LF.Foreground)) { append(peso(pay)) }
                    append(" · ${fmtDate(paymentDate)}")
                    if (fromAtm && withdrawn > pay) {
                        append(" · return ")
                        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = LF.Foreground)) { append(peso(withdrawn - pay)) }
                    }
                } else buildAnnotatedString { append("Duplicate submissions are blocked automatically.") },
                fontSize = 12.sp, color = LF.MutedForeground,
            )
        }
        val button: @Composable (Modifier) -> Unit = { m ->
            Btn(
                if (posting) "Posting…" else if (type == "settlement") "Post settlement" else "Post payment",
                { submit() }, m.heightIn(min = 48.dp), icon = Icons.Default.Payments, loading = posting,
                enabled = !posting && !exceeds && !(type == "settlement" && quote == null),
            )
        }
        if (wide) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f).padding(end = 12.dp)) { summary() }
                button(Modifier.width(220.dp))
            }
        } else {
            summary()
            button(Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun AtmLine(label: String, value: String, bold: Boolean = false, color: Color = LF.Foreground) {
    Row(Modifier.fillMaxWidth()) {
        Text(label, Modifier.weight(1f), fontSize = 14.sp, color = if (bold) color else LF.MutedForeground, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal)
        Text(value, fontSize = 14.sp, color = color, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal)
    }
}

@Composable
private fun InlineNote(icon: androidx.compose.ui.graphics.vector.ImageVector, text: String, bg: Color, fg: Color) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(6.dp)).background(bg).padding(horizontal = 12.dp, vertical = 8.dp)) {
        Icon(icon, null, Modifier.size(14.dp).padding(top = 1.dp), tint = fg)
        Spacer(Modifier.width(6.dp))
        Text(text, fontSize = 12.sp, color = fg)
    }
}

@Composable
internal fun ErrorBox(text: String) {
    Text(text, Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Red50).padding(12.dp), fontSize = 14.sp, color = LF.Red700)
}

@Composable
private fun LoanHeader(loan: Row, name: String, projectedPenalty: Double, canChange: Boolean, onChange: () -> Unit) {
    val items = listOf(
        "Principal" to loan.num("outstanding_principal"),
        "Interest" to loan.num("outstanding_interest"),
        "Charges" to loan.num("outstanding_charges"),
        "Penalties" to loan.num("outstanding_penalties") + projectedPenalty,
    )
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Slate50).border(1.dp, LF.Border, RoundedCornerShape(12.dp)).padding(12.dp)) {
        Row(verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f)) {
                Text(loan.str("borrower_name"), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (name.isNotEmpty()) Text(name, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = LF.Blue)
                Text("${loan.str("loan_number")} · ${loan.str("borrower_code")} · ${loan.str("borrower_mobile")}", fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (loan.bool("borrower_suspended")) Text("Suspended borrower — repayments are still recorded.", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = LF.Amber800)
            }
            Spacer(Modifier.width(8.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                LoanStatusBadge(loan.str("status"))
                if (canChange) Btn("Change", onChange, variant = BtnVariant.Ghost, icon = Icons.AutoMirrored.Filled.ArrowBack, small = true)
            }
        }
        val total = loan.num("total_outstanding") + projectedPenalty
        val tile: @Composable (Modifier, String, Double) -> Unit = { m, label, v ->
            Column(m.clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Slate200, RoundedCornerShape(8.dp)).padding(horizontal = 10.dp, vertical = 8.dp)) {
                Text(label, fontSize = 11.sp, color = LF.MutedForeground)
                Text(peso(v), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        }
        val totalTile: @Composable (Modifier) -> Unit = { m ->
            Column(m.clip(RoundedCornerShape(8.dp)).background(LF.Navy).padding(horizontal = 10.dp, vertical = 8.dp)) {
                Text("Total balance", fontSize = 11.sp, color = Color.White.copy(alpha = 0.7f))
                Text(peso(total), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Color.White, maxLines = 1)
            }
        }
        Spacer(Modifier.height(12.dp))
        if (isCompact()) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items.chunked(2).forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { row.forEach { (l, v) -> tile(Modifier.weight(1f), l, v) } }
                }
                totalTile(Modifier.fillMaxWidth())
            }
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items.forEach { (l, v) -> tile(Modifier.weight(1f), l, v) }
                totalTile(Modifier.weight(1f))
            }
        }
        if (projectedPenalty > 0) {
            Text("Includes ${peso(projectedPenalty)} of late penalties accrued up to the payment date (posted automatically when the payment is saved).",
                Modifier.padding(top = 8.dp), fontSize = 11.sp, color = LF.Amber800)
        }
        if (loan.num("overdue_amount") > 0) {
            Text("${loan.int("overdue_count")} installment(s) overdue · ${peso(loan.num("overdue_amount"))} · ${loan.int("days_overdue")} days",
                Modifier.padding(top = 4.dp), fontSize = 11.sp, fontWeight = FontWeight.Medium, color = LF.Red600)
        }
    }
}

@Composable
private fun SettlementQuoteBox(loading: Boolean, error: String?, quote: Row?, paymentDate: String) {
    if (loading) {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).border(1.dp, LF.Border, RoundedCornerShape(12.dp)).padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Spinner(); Spacer(Modifier.width(8.dp)); Text("Computing the payoff amount…", fontSize = 14.sp, color = LF.MutedForeground)
        }
        return
    }
    if (error != null) { ErrorBox(error); return }
    if (quote == null) return
    val rows = listOf(
        "Outstanding principal" to quote.num("principal"),
        "Interest earned to date" to quote.num("interest"),
        "Unpaid charges" to quote.num("charges"),
        "Penalties" to quote.num("penalties"),
    )
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Teal50.copy(alpha = 0.5f)).border(1.dp, LF.Teal200, RoundedCornerShape(12.dp)).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Payoff as of ${fmtDate(paymentDate)}", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            val rule = when (quote.str("rule")) { "prorated" -> "Interest prorated to date"; "full_period" -> "Current period interest"; else -> "Due interest only" }
            Text(rule, Modifier.clip(RoundedCornerShape(50)).background(Color.White).border(1.dp, LF.Teal200, RoundedCornerShape(50)).padding(horizontal = 8.dp, vertical = 2.dp),
                fontSize = 11.sp, fontWeight = FontWeight.Medium, color = LF.Teal700)
        }
        Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            rows.forEach { (l, v) ->
                Row { Text(l, Modifier.weight(1f), fontSize = 14.sp, color = LF.MutedForeground); Text(peso(v), fontSize = 14.sp, fontWeight = FontWeight.Medium) }
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(LF.Border))
            Row { Text("Settlement amount", Modifier.weight(1f), fontSize = 16.sp, fontWeight = FontWeight.SemiBold); Text(peso(quote.num("total")), fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
        }
        Row(Modifier.padding(top = 12.dp).fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Color.White).border(1.dp, LF.Teal50, RoundedCornerShape(8.dp)).padding(10.dp)) {
            Icon(Icons.Default.CheckCircle, null, Modifier.size(14.dp).padding(top = 1.dp), tint = LF.Teal600)
            Spacer(Modifier.width(8.dp))
            Text(
                buildAnnotatedString {
                    append("Unearned future interest of ")
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(peso(quote.num("interest_rebate"))) }
                    append(" is rebated. Remaining contract balance was ${peso(quote.num("contract_remaining"))}.")
                },
                fontSize = 12.sp, color = LF.Teal700,
            )
        }
    }
}

// ---------------------------------------------------------------------------
// Step 4: success
// ---------------------------------------------------------------------------
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SuccessView(posted: Posted, anotherLabel: String, onClose: () -> Unit, onAnother: () -> Unit) {
    val router = LocalRouter.current
    val result = posted.result
    val first = posted.first
    val dup = result.bool("duplicate")
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Green50).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(40.dp).clip(CircleShape).background(LF.Green200.copy(alpha = 0.6f)), contentAlignment = Alignment.Center) {
                Icon(Icons.Default.CheckCircle, null, Modifier.size(24.dp), tint = LF.Green600)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text("${if (dup) "Payment already recorded" else "Payment posted"} · ${peso(if (posted.collection) result.num("total_amount") else result.num("amount"))}", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                val detail = if (posted.collection) {
                    val pays = result.objs("payments")
                    "${pays.size} loans · Receipt ${receiptRange(pays.map { it.str("receipt_number") })}" + if (result.has("cash_returned")) " · Returned ${peso(result.num("cash_returned"))}" else ""
                } else "${result.str("payment_number")} · Receipt ${result.str("receipt_number")} · Balance ${peso(result.num("total_outstanding"))}"
                Text(detail, fontSize = 12.sp, color = LF.MutedForeground, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (dup) {
            Text("A payment with this submission ID already exists — no duplicate was created.",
                Modifier.fillMaxWidth().clip(RoundedCornerShape(6.dp)).background(LF.Blue50).padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 12.sp, color = LF.Blue700)
        }
        ReceiptCard(first.str("payment_id"), onClose = onClose)
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Add, null, Modifier.size(16.dp), tint = LF.Blue)
                LinkText(anotherLabel, onAnother, color = LF.Blue)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Receipt, null, Modifier.size(16.dp), tint = LF.Blue)
                LinkText("Payment details", { onClose(); router.go("/payments/${first.str("payment_id")}") }, color = LF.Blue)
            }
        }
    }
}
