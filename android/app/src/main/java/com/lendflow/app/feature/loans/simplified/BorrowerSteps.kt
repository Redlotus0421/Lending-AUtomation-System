package com.lendflow.app.feature.loans.simplified

// Borrower steps of SimplifiedLoanPage.tsx: register a new borrower (with photo, ID, ATM card and
// co-maker), search an existing borrower, and the balance check of a renewal.

import com.lendflow.app.ui.components.PhotoSlot
import com.lendflow.app.util.labelWithNumber
import com.lendflow.app.util.labelOf
import android.graphics.BitmapFactory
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
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.AddCircle
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.app.AppState
import com.lendflow.app.app.LocalRouter
import com.lendflow.app.data.BorrowersService
import com.lendflow.app.data.PickedFile
import com.lendflow.app.data.Row
import com.lendflow.app.data.num
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.readable
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.data.bool
import com.lendflow.app.feature.borrowers.BorrowerAvatar
import com.lendflow.app.feature.loans.ActionBar
import com.lendflow.app.feature.loans.MainAside
import com.lendflow.app.ui.components.AppDialog
import com.lendflow.app.ui.components.Avatar
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.CheckboxRow
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.EmptyState
import com.lendflow.app.ui.components.Field
import com.lendflow.app.ui.components.KV
import com.lendflow.app.ui.components.KeyValue
import com.lendflow.app.ui.components.LinkText
import com.lendflow.app.ui.components.LoanStatusBadge
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.Panel
import com.lendflow.app.ui.components.Pill
import com.lendflow.app.ui.components.SearchField
import com.lendflow.app.ui.components.SelectText
import com.lendflow.app.ui.components.SwitchRow
import com.lendflow.app.ui.components.TextInput
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.components.isCompact
import com.lendflow.app.ui.components.rememberCameraCapture
import com.lendflow.app.ui.components.rememberDebounced
import com.lendflow.app.ui.components.rememberFilePicker
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.PH_ID_TYPES
import com.lendflow.app.util.RELATIONSHIPS
import com.lendflow.app.util.Tone
import com.lendflow.app.util.fmtDate
import com.lendflow.app.util.initials
import com.lendflow.app.util.normalizePhMobile
import com.lendflow.app.util.peso
import com.lendflow.app.util.phMobile
import kotlinx.coroutines.launch

internal fun PickedFile.isImage(): Boolean =
    mime?.startsWith("image") == true || name.substringAfterLast('.', "").lowercase() in listOf("jpg", "jpeg", "png", "webp", "heic", "gif")

/** Downscaled preview of a picked image (URL.createObjectURL on the web). */
@Composable
internal fun rememberThumb(file: PickedFile?, maxPx: Int = 900): ImageBitmap? = remember(file) {
    if (file == null || !file.isImage()) null else try {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(file.bytes, 0, file.size, o)
        var sample = 1
        while (o.outWidth / sample > maxPx || o.outHeight / sample > maxPx) sample *= 2
        BitmapFactory.decodeByteArray(file.bytes, 0, file.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
    } catch (_: Throwable) {
        null
    }
}

private fun Modifier.dashedBorder(color: Color, radius: Dp = 12.dp): Modifier = drawBehind {
    drawRoundRect(
        color = color, cornerRadius = CornerRadius(radius.toPx()),
        style = Stroke(width = 2.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(10f, 8f), 0f)),
    )
}

/** Text input that reports when it loses focus (react-hook-form mode "onTouched"). */
@Composable
private fun TouchedInput(
    value: String,
    onValueChange: (String) -> Unit,
    onBlur: () -> Unit,
    placeholder: String? = null,
    keyboardType: KeyboardType = KeyboardType.Text,
    singleLine: Boolean = true,
    isError: Boolean = false,
) {
    var focused by remember { mutableStateOf(false) }
    TextInput(
        value, onValueChange,
        Modifier.onFocusChanged { st -> if (focused && !st.isFocused) onBlur(); focused = st.isFocused },
        placeholder = placeholder, keyboardType = keyboardType, singleLine = singleLine, minLines = if (singleLine) 1 else 2, isError = isError,
    )
}

// ---------------------------------------------------------------------------
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NewBorrowerStep(
    s: SimplifiedState,
    setFiles: (BorrowerFiles) -> Unit,
    onBack: () -> Unit,
    onNext: () -> Unit,
    onRenewInstead: (String) -> Unit,
    /** an existing borrower taken from manual records: only the name and mobile number are required */
    migrating: Boolean = false,
) {
    val scope = rememberCoroutineScope()
    val v = s.borrower
    val errors = validateBorrower(v, migrating)
    fun err(k: String) = if (s.submitted || k in s.touched) errors[k] else null
    fun touch(k: String) { s.touched = s.touched + k }
    @Suppress("UNUSED_PARAMETER") fun upd(k: String, f: (BorrowerDraft) -> BorrowerDraft) { s.borrower = f(s.borrower) }

    var dups by remember { mutableStateOf<List<Row>?>(null) }
    var checking by remember { mutableStateOf(false) }
    var target by remember { mutableStateOf("photo") }

    fun pick(k: String, f: PickedFile) {
        if (f.size > 10 * 1024 * 1024) { Toasts.error("Files must be 10 MB or smaller"); return }
        if (k == "photo" && !f.isImage()) { Toasts.error("The borrower photo must be an image"); return }
        com.lendflow.app.ui.components.PhotoShrinker.prepare(f) // ready by the time it is uploaded
        val cur = s.files
        setFiles(when (k) { "photo" -> cur.copy(photo = f); "id" -> cur.copy(id = f); "id_back" -> cur.copy(idBack = f); "atm_back" -> cur.copy(atmBack = f); else -> cur.copy(atm = f) })
        s.fileErrors = s.fileErrors - k
    }
    val picker = rememberFilePicker(maxBytes = 60 * 1024 * 1024) { pick(target, it) }
    val camera = rememberCameraCapture { pick(target, it) }
    fun choose(k: String) { target = k; picker.launch(if (k == "photo") arrayOf("image/*") else arrayOf("image/*", "application/pdf")) }
    fun shoot(k: String) { target = k; camera.launch() }

    fun next() {
        s.submitted = true
        val fe = linkedMapOf<String, String>()
        if (!s.uploadsDone && !migrating) {
            if (s.files.photo == null) fe["photo"] = "Add the borrower's photo"
            if (s.files.id == null) fe["id"] = "Add the front of the ID"
            if (s.files.atm == null) fe["atm"] = "Add the front of the ATM card"
        }
        s.fileErrors = fe
        if (errors.isNotEmpty() || fe.isNotEmpty()) { Toasts.error("Please complete the highlighted fields"); return }
        checking = true
        scope.launch {
            try {
                val found = BorrowersService.checkDuplicates(
                    firstName = v.first_name, lastName = v.last_name, dateOfBirth = null, mobile = normalizePhMobile(v.mobile),
                    idType = v.id_type, idNumber = v.id_number, exclude = s.createdBorrowerId,
                )
                if (found.isNotEmpty()) dups = found else onNext()
            } catch (e: Exception) {
                Toasts.error(e.readable())
            } finally {
                checking = false
            }
        }
    }

    val compact = isCompact()
    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        Panel(title = "Borrower information", description = if (migrating) "Only the name and contact number are required; the rest can be completed later in the borrower's profile." else "Registered once and reused for every future renewal.") {
            val photo: @Composable () -> Unit = {
                Column(Modifier.widthIn(max = 180.dp)) {
                    Row {
                        Text("Borrower's photo", fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        if (!migrating) Text(" *", fontSize = 14.sp, color = LF.Red500)
                    }
                    var menu by remember { mutableStateOf(false) }
                    val thumb = rememberThumb(s.files.photo)
                    Box(Modifier.padding(top = 6.dp)) {
                        Box(
                            Modifier.width(180.dp).aspectRatio(1f).clip(RoundedCornerShape(12.dp)).background(LF.Slate50)
                                .dashedBorder(if (s.fileErrors["photo"] != null) LF.Red200 else LF.Slate200)
                                .clickable { menu = true },
                            contentAlignment = Alignment.Center,
                        ) {
                            if (thumb != null) Image(thumb, "Borrower", Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                            else Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Icon(Icons.Default.Smartphone, null, Modifier.size(24.dp), tint = LF.Slate400)
                                Text("Take or upload photo", fontSize = 12.sp, color = LF.Slate400)
                            }
                        }
                        DropdownMenu(menu, { menu = false }, Modifier.background(Color.White)) {
                            DropdownMenuItem({ Text("Take photo") }, { menu = false; shoot("photo") }, leadingIcon = { Icon(Icons.Default.CameraAlt, null) })
                            DropdownMenuItem({ Text("Choose from gallery") }, { menu = false; choose("photo") }, leadingIcon = { Icon(Icons.Default.PhotoLibrary, null) })
                        }
                    }
                    s.fileErrors["photo"]?.let { Text(it, Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.Red600) }
                }
            }
            val fields: @Composable () -> Unit = {
                Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    val name: List<@Composable () -> Unit> = listOf(
                        { Field("First name", required = true, error = err("first_name")) { TouchedInput(v.first_name, { x -> upd("first_name") { it.copy(first_name = x) } }, { touch("first_name") }, isError = err("first_name") != null) } },
                        { Field("Middle name") { TouchedInput(v.middle_name, { x -> upd("middle_name") { it.copy(middle_name = x) } }, { touch("middle_name") }) } },
                        { Field("Last name", required = true, error = err("last_name")) { TouchedInput(v.last_name, { x -> upd("last_name") { it.copy(last_name = x) } }, { touch("last_name") }, isError = err("last_name") != null) } },
                    )
                    Cols(name)
                    Field("Complete address", required = !migrating, error = err("address")) {
                        TouchedInput(v.address, { x -> upd("address") { it.copy(address = x) } }, { touch("address") }, placeholder = "House no., street, barangay, city / municipality, province", singleLine = false, isError = err("address") != null)
                    }
                    Cols(
                        listOf(
                            { Field("Contact number", required = true, error = err("mobile")) { TouchedInput(v.mobile, { x -> upd("mobile") { it.copy(mobile = x) } }, { touch("mobile") }, placeholder = "0917 123 4567", keyboardType = KeyboardType.Phone, isError = err("mobile") != null) } },
                            { Field("Company / employer", required = !migrating, error = err("employer")) { TouchedInput(v.employer, { x -> upd("employer") { it.copy(employer = x) } }, { touch("employer") }, isError = err("employer") != null) } },
                        ),
                        weights = listOf(1f, 2f),
                    )
                }
            }
            if (compact) {
                Column(verticalArrangement = Arrangement.spacedBy(20.dp)) { photo(); fields() }
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                    Box(Modifier.width(180.dp)) { photo() }
                    Box(Modifier.weight(1f)) { fields() }
                }
            }
        }

        Panel(title = "Identification & ATM card", description = "Stored privately; only staff allowed to view identity documents can open them.") {
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Cols(
                    listOf(
                        {
                            Field("ID type", required = !migrating, error = err("id_type")) {
                                SelectText(v.id_type.ifEmpty { null }, PH_ID_TYPES, { x -> touch("id_type"); upd("id_type") { it.copy(id_type = x) } }, placeholder = "Select ID…")
                            }
                        },
                        { Field("ID number", required = !migrating, error = err("id_number")) { TouchedInput(v.id_number, { x -> upd("id_number") { it.copy(id_number = x) } }, { touch("id_number") }, isError = err("id_number") != null) } },
                    ),
                )
                Cols(
                    listOf(
                        { PhotoSlot("ID — front", s.files.id, { shoot("id") }, { choose("id") }, required = true, error = s.fileErrors["id"], hint = "All text readable · photo or PDF · max 10 MB") },
                        { PhotoSlot("ID — back", s.files.idBack, { shoot("id_back") }, { choose("id_back") }, optional = true, hint = "Leave empty for a one-sided ID",
                            onRemove = { setFiles(s.files.copy(idBack = null)) }) },
                    ),
                )
                Cols(
                    listOf(
                        { PhotoSlot("ATM card — front", s.files.atm, { shoot("atm") }, { choose("atm") }, required = true, error = s.fileErrors["atm"], hint = "Card name and number visible") },
                        { PhotoSlot("ATM card — back", s.files.atmBack, { shoot("atm_back") }, { choose("atm_back") }, optional = true,
                            onRemove = { setFiles(s.files.copy(atmBack = null)) }) },
                    ),
                )
            }
        }

        Panel(title = "Co-maker (optional)") {
            SwitchRow(
                v.co_on, { on -> upd("co_on") { it.copy(co_on = on) } }, "This borrower has a co-maker",
                description = when {
                    migrating -> "You decide. Leave off when the existing loan has no co-maker."
                    v.co_on -> "The co-maker is added to the agreement and signs it."
                    else -> "You decide. Leave off to make the loan without a co-maker: the agreement then has no co-maker section or signature."
                },
            )
            if (v.co_on) Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Cols(
                    listOf(
                        { Field("Co-maker full name", required = true, error = err("co_name")) { TouchedInput(v.co_name, { x -> upd("co_name") { it.copy(co_name = x) } }, { touch("co_name") }, isError = err("co_name") != null) } },
                        {
                            Field("Relationship to borrower", required = !migrating, error = err("co_relationship")) {
                                SelectText(v.co_relationship.ifEmpty { null }, RELATIONSHIPS, { x -> touch("co_relationship"); upd("co_relationship") { it.copy(co_relationship = x) } })
                            }
                        },
                    ),
                )
                Cols(
                    listOf(
                        { Field("Co-maker contact number", required = !migrating, error = err("co_mobile")) { TouchedInput(v.co_mobile, { x -> upd("co_mobile") { it.copy(co_mobile = x) } }, { touch("co_mobile") }, placeholder = "0918 765 4321", keyboardType = KeyboardType.Phone, isError = err("co_mobile") != null) } },
                        { Field("Co-maker address") { TouchedInput(v.co_address, { x -> upd("co_address") { it.copy(co_address = x) } }, { touch("co_address") }) } },
                    ),
                )
            }
        }

        ActionBar {
            Btn("Back", onBack, Modifier.height(48.dp), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
            Btn("Continue to loan details", ::next, Modifier.weight(1f).height(48.dp), loading = checking, icon = Icons.AutoMirrored.Filled.ArrowForward)
        }
    }

    val found = dups
    if (found != null) {
        AppDialog(
            "Possible existing borrower", { dups = null },
            description = "Borrower records must not be duplicated. If this person is already registered, " + (if (migrating) "use the existing record." else "use Reloan / Renew instead."),
            footer = {
                Btn("Edit details", { dups = null }, variant = BtnVariant.Outline)
                if (found.none { Regex("id", RegexOption.IGNORE_CASE).containsMatchIn(it.str("match_reason")) }) {
                    Btn("It's a different person — continue", { dups = null; onNext() }, variant = BtnVariant.Ghost)
                }
            },
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Warning, null, Modifier.size(20.dp), tint = LF.Warning)
                Text("Check the matches below", Modifier.padding(start = 8.dp), fontSize = 13.sp, color = LF.MutedForeground)
            }
            val shape = RoundedCornerShape(8.dp)
            Column(Modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape)) {
                found.forEachIndexed { i, d ->
                    if (i > 0) HorizontalDivider(color = LF.Border)
                    Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).padding(end = 8.dp)) {
                            Text(d.str("full_name"), fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "${d.str("borrower_code")} · ${phMobile(d.strOrNull("mobile_number"))} · matched on ${d.str("match_reason").replace("_", " ")}",
                                fontSize = 12.sp, color = LF.MutedForeground,
                            )
                        }
                        Btn(if (migrating) "Use this" else "Reloan", { dups = null; onRenewInstead(d.str("borrower_id")) }, small = true, icon = Icons.Default.Refresh)
                    }
                }
            }
        }
    }
}

/** Equal (or weighted) columns on tablets, stacked on phones (`sm:grid-cols-n`). */
@Composable
internal fun Cols(cells: List<@Composable () -> Unit>, weights: List<Float>? = null) {
    if (isCompact()) {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) { cells.forEach { it() } }
    } else {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            cells.forEachIndexed { i, c -> Box(Modifier.weight(weights?.getOrNull(i) ?: 1f)) { c() } }
        }
    }
}

/** Upload box (FileDrop on the web): preview / file name, and camera or file buttons. */
@Composable
private fun FileDrop(file: PickedFile?, label: String, hint: String, error: String?, onCamera: () -> Unit, onFile: () -> Unit) {
    val thumb = rememberThumb(file)
    Column {
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Slate50)
                .dashedBorder(if (error != null) LF.Red200 else LF.Slate200).clickable(onClick = onFile).padding(14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (thumb != null) {
                Image(thumb, label, Modifier.fillMaxWidth().height(120.dp).clip(RoundedCornerShape(8.dp)), contentScale = ContentScale.Fit)
            } else {
                Icon(if (file != null) Icons.Default.Description else Icons.Default.UploadFile, null, Modifier.size(28.dp), tint = LF.Slate400)
            }
            Text(label, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(hint, fontSize = 12.sp, color = LF.MutedForeground)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn("Take photo", onCamera, variant = BtnVariant.Outline, small = true, icon = Icons.Default.CameraAlt)
                Btn("Choose file", onFile, variant = BtnVariant.Outline, small = true, icon = Icons.Default.UploadFile)
            }
        }
        if (error != null) Text(error, Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.Red600)
    }
}

// ---------------------------------------------------------------------------
@Composable
internal fun SearchStep(selected: String?, onBack: () -> Unit, locked: Boolean = false, emptyHint: String = "Check the spelling, or go back and choose New loan for a first-time borrower.", onSelect: (Row) -> Unit) {
    var term by remember { mutableStateOf("") }
    val debounced = rememberDebounced(term, 250)
    val results = rememberLoad(debounced) { BorrowersService.search(debounced, 12) }
    var last by remember { mutableStateOf<List<Row>?>(null) }
    results.data?.let { last = it }
    val list = results.data ?: last

    Panel(title = "Search existing borrower", description = "Search by name (or borrower code / mobile number). The borrower is not registered again.") {
        SearchField(term, { term = it }, Modifier.padding(bottom = 12.dp), placeholder = "e.g. Dela Cruz")
        when {
            list == null -> PageLoader()
            list.isEmpty() -> EmptyState("No matching borrowers", description = emptyHint, icon = Icons.Default.People)
            else -> {
                val shape = RoundedCornerShape(8.dp)
                Column(Modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape)) {
                    list.forEachIndexed { i, b ->
                        if (i > 0) HorizontalDivider(color = LF.Border)
                        Row(
                            Modifier.fillMaxWidth().background(if (selected == b.str("id")) LF.Blue50 else Color.White).clickable {
                                if (locked && b.str("id") != selected) Toasts.error("The borrower of a saved application cannot be changed. Discard the draft to start one for another borrower.")
                                else onSelect(b)
                            }
                                .padding(horizontal = 12.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Avatar(initials(b.str("full_name")), 40.dp, bg = LF.Slate100, fg = LF.Slate700)
                            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                                Text(b.str("full_name"), fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(
                                    "${b.str("borrower_code")} · ${phMobile(b.strOrNull("mobile_number"))}${b.strOrNull("employer_name")?.let { " · $it" } ?: ""}",
                                    fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                )
                                LoanCountPills(b)
                            }
                            Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(16.dp), tint = LF.MutedForeground)
                        }
                    }
                }
            }
        }
        Btn("Back", onBack, Modifier.padding(top = 16.dp), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
    }
}

// ---------------------------------------------------------------------------
/**
 * Loan accounts of an existing borrower: renew the ticked loan(s) only, or open an additional,
 * independent loan (when the business allows several active loans per borrower).
 * mode: "renewal" | "additional" | "new" (a first loan for a borrower with no open loan).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun BalanceStep(
    data: Row,
    mode: String?,
    renewIds: List<String>,
    editingLoan: Row?,
    onChange: (String?, List<String>) -> Unit,
    onBack: () -> Unit,
    onNext: () -> Unit,
) {
    val router = LocalRouter.current
    val b = data.obj("borrower")
    val openLoans = data.objs("open_loans")
    val coMaker = data.obj("co_maker")
    val cap = data.obj("capacity")
    val editingNumber = editingLoan?.strOrNull("loan_number")
    fun busyElsewhere(l: Row) = l.strOrNull("pending_renewal_loan").let { !it.isNullOrBlank() && it != editingNumber }
    val selectable = openLoans.filter { !busyElsewhere(it) }
    val editingType = editingLoan?.strOrNull("transaction_type")
    val canAdd = cap == null || cap.bool("can_add") || editingType == "additional" || (editingType == "new" && openLoans.isEmpty())
    val addReason = when {
        cap == null || canAdd -> null
        !cap.bool("allow_multiple") -> "Your business settings allow one loan per borrower. Renew the existing loan, or turn on multiple active loans in Settings → Simplified lending."
        else -> "This borrower already has ${cap.str("count")} active or pending loan(s); your settings allow at most ${cap.str("max_active")}."
    }
    // sensible defaults: one open loan → renew it; no open loans → a new loan for this borrower
    LaunchedEffect(Unit) {
        if (mode == null) {
            if (openLoans.isEmpty()) onChange("new", emptyList())
            else if (selectable.size == 1) onChange("renewal", listOf(selectable[0].str("loan_id")))
        }
    }
    val selected = openLoans.filter { it.str("loan_id") in renewIds }
    val selectedPayoff = selected.sumOf { it.num("payoff") }
    val active = b.str("status") == "active"
    val suspended = b.bool("suspended")
    val ready = active && !suspended && when (mode) {
        "renewal" -> selected.isNotEmpty() && selected.none { busyElsewhere(it) }
        "additional" -> canAdd
        "new" -> openLoans.isEmpty() && canAdd
        else -> false
    }
    fun toggle(id: String, on: Boolean) = onChange("renewal", if (on) (renewIds + id).distinct() else renewIds - id)

    MainAside(
        asideWidth = 360.dp,
        main = {
            Panel(title = "Borrower") {
                Row(verticalAlignment = Alignment.Top) {
                    BorrowerAvatar(b.str("full_name"), b.strOrNull("profile_photo_path"), 56.dp)
                    Column(Modifier.weight(1f).padding(horizontal = 16.dp)) {
                        Text(b.str("full_name"), fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        Text("${b.str("borrower_code")} · ${phMobile(b.strOrNull("mobile_number"))}${b.strOrNull("email")?.let { " · $it" } ?: ""}", fontSize = 14.sp, color = LF.MutedForeground)
                        Text((b.strOrNull("address")?.ifBlank { null } ?: "No address on file") + (b.strOrNull("employer_name")?.let { " · $it" } ?: ""), fontSize = 14.sp, color = LF.MutedForeground)
                        if (coMaker != null) {
                            Text(
                                "Co-maker: ${coMaker.str("full_name")}${coMaker.strOrNull("relationship")?.let { " ($it)" } ?: ""}",
                                Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.MutedForeground,
                            )
                        }
                    }
                    Btn("Profile", { router.go("/borrowers/${b.str("id")}") }, variant = BtnVariant.Ghost, small = true)
                }
            }

            Panel(
                title = if (openLoans.size > 1) "Active loan accounts (${openLoans.size})" else "Current active loan",
                description = "Balances read from the ledger as of ${fmtDate(data.strOrNull("as_of"))}." + if (openLoans.isNotEmpty()) " Tick the loan(s) to renew; the others are not affected." else "",
            ) {
                if (openLoans.isEmpty()) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Green50).padding(16.dp)) {
                        Icon(Icons.Default.CheckCircle, null, Modifier.padding(top = 2.dp).size(20.dp), tint = Color(0xFF14532D))
                        Column(Modifier.padding(start = 12.dp)) {
                            Text("No outstanding balance", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF14532D))
                            Text("This borrower has no active loan. Continue with a new loan — nothing will be deducted.", fontSize = 14.sp, color = Color(0xFF14532D))
                        }
                    }
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        openLoans.forEach { l ->
                            val id = l.str("loan_id")
                            val on = mode == "renewal" && id in renewIds
                            val disabled = busyElsewhere(l)
                            val shape = RoundedCornerShape(12.dp)
                            Column(Modifier.fillMaxWidth().clip(shape).border(if (on) 2.dp else 1.dp, if (on) LF.Blue else LF.Border, shape).padding(16.dp)) {
                                CheckboxRow(on, { if (!disabled) toggle(id, it) }, "Renew ${labelOf(l)}", enabled = !disabled)
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    LinkText(labelWithNumber(l), { router.go("/loans/$id") }, fontSize = 14.sp)
                                    LoanStatusBadge(l.str("status"), Modifier.align(Alignment.CenterVertically))
                                    l.strOrNull("pending_renewal_loan")?.takeIf { it.isNotBlank() }?.let {
                                        Pill(if (disabled) "Already being renewed by $it" else "Renewed by this application", Tone.amber, modifier = Modifier.align(Alignment.CenterVertically))
                                    }
                                }
                                KeyValue(
                                    listOf(
                                        KV("Original loan amount", peso(l.num("principal"))),
                                        KV("Released", fmtDate(l.strOrNull("release_date"))),
                                        KV("Maturity", fmtDate(l.strOrNull("maturity_date"))),
                                        KV("Installment", peso(l.num("installment_amount"))),
                                        KV("Already paid", peso(l.num("total_paid"))),
                                        KV("Remaining on contract", peso(l.num("contract_balance"))),
                                        KV("Future interest not charged", peso(l.num("interest_rebate")), hidden = l.num("interest_rebate") <= 0),
                                    ),
                                    columns = 3, modifier = Modifier.padding(top = 12.dp),
                                )
                                Column(
                                    Modifier.padding(top = 12.dp).fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Amber50).padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    val dark = Color(0xFF451A03)
                                    @Composable fun Line(label: String, key: String, bold: Boolean = false) = Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                        val w = if (bold) FontWeight.SemiBold else FontWeight.Normal
                                        Text(label, Modifier.weight(1f), fontSize = 14.sp, fontWeight = w, color = dark)
                                        Text(peso(l.num(key)), fontSize = if (bold) 18.sp else 14.sp, fontWeight = w, color = dark)
                                    }
                                    Line("Remaining principal", "payoff_principal")
                                    Line("Outstanding interest", "payoff_interest")
                                    if (l.num("payoff_charges") > 0) Line("Unpaid charges", "payoff_charges")
                                    if (l.num("payoff_penalties") > 0) Line("Late penalties", "payoff_penalties")
                                    HorizontalDivider(color = LF.Amber200)
                                    Line("Settlement balance if renewed today", "payoff", bold = true)
                                }
                                Text(interestNote(l.strOrNull("interest_basis")), Modifier.padding(top = 6.dp), fontSize = 11.sp, color = LF.MutedForeground)
                            }
                        }
                    }
                }
                val pipeline = data.objs("pipeline_loans").filter { it.str("id") != editingLoan?.strOrNull("id") }
                if (pipeline.isNotEmpty()) {
                    Row(Modifier.padding(top = 12.dp).fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Blue50).padding(12.dp)) {
                        Icon(Icons.Default.Info, null, Modifier.padding(top = 2.dp).size(16.dp), tint = Color(0xFF1E3A8A))
                        Text(
                            "Not yet released: ${pipeline.joinToString(", ") { "${labelWithNumber(it)} (${it.str("status").replace("_", " ")})" }}. Make sure you are not creating a duplicate loan.",
                            Modifier.padding(start = 8.dp), fontSize = 12.sp, color = Color(0xFF1E3A8A),
                        )
                    }
                }
            }

            Panel(title = "Previous loan details", actions = { Icon(Icons.Default.History, null, Modifier.size(16.dp), tint = LF.MutedForeground) }) {
                val history = data.objs("history")
                if (history.isEmpty()) {
                    Text("No previous loans.", fontSize = 14.sp, color = LF.MutedForeground)
                } else {
                    Column {
                        history.forEachIndexed { i, l ->
                            if (i > 0) HorizontalDivider(color = LF.Border)
                            Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f).padding(end = 12.dp)) {
                                    Text(
                                        labelOf(l), Modifier.clickable { router.go("/loans/${l.str("id")}") },
                                        fontSize = 14.sp, fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        "${l.str("loan_number")} · ${peso(l.num("principal"), 0)} · released ${fmtDate(l.strOrNull("release_date"))} · paid ${peso(l.num("total_paid"), 0)}" +
                                            (if (l.num("renewal_deduction") > 0) " · offset ${peso(l.num("renewal_deduction"), 0)}" else ""),
                                        fontSize = 12.sp, color = LF.MutedForeground,
                                    )
                                }
                                LoanStatusBadge(l.str("status"))
                            }
                        }
                    }
                }
            }
        },
        aside = {
            Panel(title = if (openLoans.isNotEmpty()) "What would you like to do?" else "New loan") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (openLoans.isNotEmpty()) {
                        ChoiceCard(
                            "Renew existing loan", "Only the ticked loan(s) are settled from the new loan's proceeds when it is released.",
                            Icons.Default.Refresh, selected = mode == "renewal", enabled = true, note = null,
                        ) { onChange("renewal", renewIds.ifEmpty { if (selectable.size == 1) listOf(selectable[0].str("loan_id")) else emptyList() }) }
                        ChoiceCard(
                            "Create additional loan", "A separate loan account with its own number, schedule, agreement and balance. Existing loans are not touched.",
                            Icons.Default.AddCircle, selected = mode == "additional", enabled = canAdd, note = addReason,
                        ) { onChange("additional", emptyList()) }
                    } else if (addReason != null) {
                        RedNote(addReason)
                    }
                    if (mode == "renewal") {
                        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if (selected.isNotEmpty()) Color(0xFFF59E0B) else LF.Slate400).padding(16.dp)) {
                            Text("BALANCE TO DEDUCT (${selected.size} LOAN${if (selected.size == 1) "" else "S"})", fontSize = 12.sp, color = Color.White.copy(alpha = 0.8f), letterSpacing = 0.5.sp)
                            Text(peso(selectedPayoff), fontSize = 24.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
                            Text(
                                if (selected.isNotEmpty()) "Settles ${selected.joinToString(", ") { labelOf(it) }}" else "Tick at least one loan to renew",
                                fontSize = 12.sp, color = Color.White.copy(alpha = 0.8f),
                            )
                        }
                        if (selected.isNotEmpty()) {
                            Text(
                                "The new loan must be at least this amount. The balance is computed again on the release date, when the renewed loan is settled in full.",
                                fontSize = 12.sp, color = LF.MutedForeground,
                            )
                        }
                    } else {
                        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(LF.Green600).padding(16.dp)) {
                            Text("DEDUCTED FROM THE NEW LOAN", fontSize = 12.sp, color = Color.White.copy(alpha = 0.8f), letterSpacing = 0.5.sp)
                            Text(peso(0.0), fontSize = 24.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
                            Text(
                                if (openLoans.isNotEmpty()) "${openLoans.size} existing loan${if (openLoans.size == 1) " stays" else "s stay"} as they are" else "Nothing to deduct",
                                fontSize = 12.sp, color = Color.White.copy(alpha = 0.8f),
                            )
                        }
                    }
                    if (!active) RedNote("This borrower is ${b.str("status")}; loans can only be created for active borrowers.")
                    if (suspended) RedNote("This borrower is suspended${b.strOrNull("suspension_reason")?.let { ": $it" } ?: ""}. New loans, renewals and cash advances are not allowed until the owner reactivates the borrower. Payments can still be recorded.")
                    Btn(
                        when (mode) { "renewal" -> "Continue with renewal"; "additional" -> "Continue with additional loan"; else -> "Continue" },
                        onNext, Modifier.fillMaxWidth().height(48.dp), enabled = ready, icon = Icons.AutoMirrored.Filled.ArrowForward,
                    )
                    Btn("Choose another borrower", onBack, Modifier.fillMaxWidth(), variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.ArrowBack)
                }
            }
        },
    )
}

@Composable
private fun ChoiceCard(title: String, desc: String, icon: androidx.compose.ui.graphics.vector.ImageVector, selected: Boolean, enabled: Boolean, note: String?, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier.fillMaxWidth().clip(shape).background(if (selected) LF.Blue50 else Color.White)
            .border(2.dp, if (selected) LF.Blue else LF.Slate200, shape)
            .clickable(enabled = enabled, onClick = onClick).padding(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(icon, null, Modifier.size(18.dp), tint = if (enabled) LF.Navy else LF.Slate400)
            Text(title, Modifier.padding(start = 8.dp), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = if (enabled) LF.Foreground else LF.MutedForeground)
        }
        Text(desc, Modifier.padding(top = 2.dp), fontSize = 12.sp, color = LF.MutedForeground)
        if (note != null) Text(note, Modifier.padding(top = 6.dp), fontSize = 12.sp, color = LF.Amber800)
    }
}

@Composable
internal fun RedNote(text: String) {
    Text(text, Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(LF.Red50).padding(12.dp), fontSize = 12.sp, color = LF.Red700)
}
