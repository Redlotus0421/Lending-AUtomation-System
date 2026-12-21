package com.lendflow.app.feature.loans.simplified

// Port of src/features/loans/simplified/CashAdvancePicker.tsx

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.People
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.data.BorrowersService
import com.lendflow.app.data.Row as DataRow
import com.lendflow.app.data.SimplifiedService
import com.lendflow.app.data.bool
import com.lendflow.app.data.obj
import com.lendflow.app.data.objs
import com.lendflow.app.data.readable
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import com.lendflow.app.ui.components.Avatar
import com.lendflow.app.ui.components.EmptyState
import com.lendflow.app.ui.components.ErrorState
import com.lendflow.app.ui.components.PageLoader
import com.lendflow.app.ui.components.SearchField
import com.lendflow.app.ui.components.rememberDebounced
import com.lendflow.app.ui.components.rememberLoad
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.initials
import com.lendflow.app.util.phMobile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private const val LIMIT = 50

/** Which kind of loan the cash advance is for this borrower ("new" | "additional") to null, or null to why they cannot take one. */
internal fun cashAdvanceFor(status: DataRow): Pair<String?, String?> {
    val b = status.obj("borrower")
    val name = b.str("full_name")
    val cap = status.obj("capacity")
    if (b.str("status") != "active") return null to "$name is not an active borrower."
    if (b.bool("suspended")) return null to "$name is suspended${b.strOrNull("suspension_reason")?.let { " ($it)" } ?: ""}. No cash advance can be given until the account is reactivated."
    if (cap != null && !cap.bool("can_add")) {
        return null to if (cap.bool("allow_multiple")) "$name already has ${cap.str("count")} open loans, the most your settings allow (${cap.str("max_active")}). One must be paid first."
        else "$name still has an open loan, and your settings allow one loan per borrower."
    }
    return (if (status.objs("open_loans").isEmpty()) "new" else "additional") to null
}

/**
 * "Who is taking a cash advance?" - the only question between the New loan popup and the cash advance form.
 * A borrower with open loans gets a separate loan (nothing is deducted); a borrower who cannot take
 * another one is told so here, before any form opens.
 */
@Composable
fun ColumnScope.CashAdvancePicker(onPick: (borrowerId: String, mode: String) -> Unit) {
    val scope = rememberCoroutineScope()
    var term by remember { mutableStateOf("") }
    val debounced = rememberDebounced(term, 250)
    val results = rememberLoad(debounced) { BorrowersService.search(debounced, LIMIT) }
    var last by remember { mutableStateOf<List<DataRow>?>(null) }
    results.data?.let { last = it }
    val list = results.data ?: last
    var checking by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<Pair<String, String>?>(null) } // borrower id to message

    fun choose(id: String) {
        if (checking != null) return
        checking = id
        problem = null
        scope.launch {
            try {
                val (mode, blocked) = cashAdvanceFor(SimplifiedService.borrowerStatus(id))
                if (mode != null) onPick(id, mode) else problem = id to (blocked ?: "")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                problem = id to e.readable()
            } finally {
                checking = null
            }
        }
    }

    // the keyboard stays closed until the search box is tapped, so the list is visible first
    SearchField(term, { term = it }, Modifier.fillMaxWidth(), placeholder = "Search name or mobile number")
    when {
        list == null && results.error != null -> ErrorState(results.error ?: "", results.reload)
        list == null -> PageLoader()
        list.isEmpty() -> EmptyState(
            "No borrower found",
            description = if (term.isBlank()) "Register a borrower first." else "Check the spelling, or register the person first.", icon = Icons.Default.People,
        )
        else -> {
            val shape = RoundedCornerShape(8.dp)
            Column(Modifier.fillMaxWidth().clip(shape).border(1.dp, LF.Border, shape)) {
                list.forEachIndexed { i, b ->
                    val id = b.str("id")
                    if (i > 0) HorizontalDivider(color = LF.Border)
                    Row(
                        Modifier.fillMaxWidth().background(Color.White).clickable(enabled = checking == null) { choose(id) }
                            .heightIn(min = 64.dp).padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Avatar(initials(b.str("full_name")), 40.dp, bg = LF.Slate100, fg = LF.Slate700)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text(b.str("full_name"), fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                phMobile(b.strOrNull("mobile_number")) + (b.strOrNull("employer_name")?.let { " · $it" } ?: ""),
                                fontSize = 13.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                            LoanCountPills(b)
                        }
                        if (checking == id) CircularProgressIndicator(Modifier.size(20.dp), color = LF.Blue, strokeWidth = 2.dp)
                        else Icon(Icons.AutoMirrored.Filled.ArrowForward, null, Modifier.size(20.dp), tint = LF.Blue)
                    }
                    problem?.takeIf { it.first == id }?.let {
                        Text(it.second, Modifier.fillMaxWidth().background(LF.Amber50).padding(horizontal = 12.dp, vertical = 10.dp), fontSize = 14.sp, color = Color(0xFF78350F))
                    }
                }
            }
            if (list.size >= LIMIT) Text("Showing the first $LIMIT. Type a name to find others.", fontSize = 12.sp, color = LF.MutedForeground)
        }
    }
}
