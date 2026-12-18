package com.lendflow.app.ui.components

import androidx.compose.foundation.layout.BoxWithConstraints
import kotlinx.coroutines.delay
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.LaunchedEffect
import kotlin.math.roundToInt
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.layout.positionOnScreen
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.runtime.SideEffect
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.ime
import android.os.Build
import android.view.WindowManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedIconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lendflow.app.ui.theme.LF
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Modal dialog (shadcn Dialog): title, description, scrollable body and a footer of actions.
 * Full width on phones, max [maxWidth] on tablets.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AppDialog(
    title: String,
    onDismiss: () -> Unit,
    description: String? = null,
    maxWidth: Dp = 560.dp,
    dismissible: Boolean = true,
    footer: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val bars = rememberSystemBarPadding()
    val screen = LocalView.current.rootView // the activity's window
    // followed while the dialog is open: right after the device is turned the window still has its old size
    var screenTop by remember { mutableIntStateOf(IntArray(2).also { screen.getLocationOnScreen(it) }[1]) }
    var screenHeight by remember { mutableIntStateOf(screen.height) }
    Dialog(
        onDismissRequest = { if (dismissible) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = dismissible, dismissOnBackPress = dismissible, decorFitsSystemWindows = false),
    ) {
        // Android 11+ reports the keyboard to the dialog by itself. Older versions do it only for a window
        // that asks to be resized: without this the fields and buttons stayed hidden behind the keyboard.
        val view = LocalView.current
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) SideEffect {
            @Suppress("DEPRECATION")
            (view.parent as? DialogWindowProvider)?.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        // Where Android puts a dialog window differs per version (behind the system bars, or below the status
        // bar with its end cut off), and neither the system bars nor changes of the keyboard's height are
        // reported to it reliably. So the free area is worked out from the dialog's real position on the
        // screen and the part of the screen Android reports as visible: below the status bar, above the
        // navigation bar or the open keyboard.
        val density = LocalDensity.current
        val keyboard = WindowInsets.ime.getBottom(density)
        var visibleEnd by remember { mutableIntStateOf(Int.MAX_VALUE) }
        LaunchedEffect(view) {
            val r = android.graphics.Rect()
            while (true) {
                view.getWindowVisibleDisplayFrame(r)
                if (r.bottom > 0) visibleEnd = r.bottom
                screenTop = IntArray(2).also { screen.getLocationOnScreen(it) }[1]
                screenHeight = screen.height
                delay(100)
            }
        }
        var place by remember { mutableStateOf(IntOffset.Zero) } // x = top of the content on the screen, y = its height
        val topPad: Dp
        val bottomPad: Dp
        with(density) {
            topPad = (screenTop + bars.top.roundToPx() - place.x).coerceAtLeast(0).toDp()
            val free = minOf(screenTop + screenHeight - bars.bottom.roundToPx(), visibleEnd)
            bottomPad = (if (place.y > 0) place.x + place.y - free else bars.bottom.roundToPx()).coerceAtLeast(0).toDp()
        }
        // little height left (landscape phone with the keyboard open): the field being typed in comes first,
        // the title and buttons return when the keyboard closes
        val tight = keyboard > 0 && LocalConfiguration.current.screenHeightDp < SHORT_SCREEN_DP
        Box(
            Modifier.fillMaxSize().onGloballyPositioned { c ->
                val at = c.positionOnScreen()
                if (at.isSpecified) IntOffset(at.y.roundToInt(), c.size.height).let { if (it != place) place = it }
            }.padding(start = bars.start, end = bars.end, top = topPad, bottom = bottomPad).padding(if (tight) 4.dp else 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                Modifier.widthIn(max = maxWidth).fillMaxWidth().heightIn(max = 900.dp)
                    .clip(RoundedCornerShape(14.dp)).background(Color.White),
            ) {
                if (!tight) Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 14.dp), verticalAlignment = Alignment.Top) {
                    Column(Modifier.weight(1f).padding(top = 6.dp)) {
                        Text(title, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = LF.Foreground)
                        if (description != null) Text(description, fontSize = 13.sp, color = LF.MutedForeground, modifier = Modifier.padding(top = 4.dp))
                    }
                    if (dismissible) IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, "Close", tint = LF.MutedForeground) }
                }
                Column(
                    Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                    content = content,
                )
                if (footer != null && !tight) {
                    HorizontalDivider(color = LF.Border)
                    FlowRow(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) { Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { footer() } }
                }
            }
        }
    }
}

/**
 * Confirmation with an optional required reason (reject, cancel, reverse, void…). [onConfirm]
 * receives the reason; the dialog stays open and shows a spinner while it runs and closes on success.
 */
@Composable
fun ConfirmDialog(
    title: String,
    onDismiss: () -> Unit,
    onConfirm: suspend (reason: String) -> Unit,
    message: String? = null,
    confirmText: String = "Confirm",
    destructive: Boolean = false,
    reasonLabel: String? = null,
    reasonRequired: Boolean = true,
    reasonPlaceholder: String? = null,
    successMessage: String? = null,
    extra: (@Composable ColumnScope.() -> Unit)? = null,
) {
    var reason by remember { mutableStateOf("") }
    val runner = rememberRunner()
    val blocked = reasonLabel != null && reasonRequired && reason.isBlank()
    AppDialog(
        title = title,
        onDismiss = { if (!runner.busy) onDismiss() },
        description = message,
        maxWidth = 480.dp,
        footer = {
            Btn("Cancel", { onDismiss() }, variant = BtnVariant.Outline, enabled = !runner.busy)
            Btn(confirmText, {
                runner.run(success = successMessage) {
                    onConfirm(reason.trim())
                    onDismiss()
                }
            }, variant = if (destructive) BtnVariant.Destructive else BtnVariant.Primary, loading = runner.busy, enabled = !blocked)
        },
    ) {
        extra?.invoke(this)
        if (reasonLabel != null) {
            Field(reasonLabel, required = reasonRequired) {
                TextInput(reason, { reason = it }, singleLine = false, minLines = 3, placeholder = reasonPlaceholder)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Responsive data table: a table on tablets, cards on phones (DataTable on the web)
// ---------------------------------------------------------------------------
enum class CellRole { Title, Subtitle, Value, Meta, Hidden }
enum class Align { Start, End, Center }

class Col<T>(
    val header: String,
    val weight: Float = 1f,
    val align: Align = Align.Start,
    /** where the value goes on the phone card */
    val mobile: CellRole = CellRole.Meta,
    /** minimum width of the column in the table */
    val minWidth: Dp = 90.dp,
    val cell: @Composable (T) -> Unit,
)

/** Plain text cell helper. */
@Composable
fun CellText(text: String?, bold: Boolean = false, muted: Boolean = false, align: TextAlign = TextAlign.Start, maxLines: Int = 2) {
    Text(
        text?.ifBlank { null } ?: "—", fontSize = 14.sp, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal,
        color = if (muted) LF.MutedForeground else LF.Foreground, textAlign = align, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
fun <T> DataTable(
    columns: List<Col<T>>,
    rows: List<T>?,
    modifier: Modifier = Modifier,
    onRowClick: ((T) -> Unit)? = null,
    loading: Boolean = false,
    empty: (@Composable () -> Unit)? = null,
    footer: (@Composable () -> Unit)? = null,
    forceCards: Boolean = false,
) {
    if (loading && rows == null) { SkeletonRows(); return }
    if (rows.isNullOrEmpty()) { if (empty != null) empty() else EmptyState("Nothing here yet"); return }
    val totalMin = max(columns.sumOf { it.minWidth.value.toDouble() }.toFloat(), 600f).dp
    @Composable
    fun cards(perRow: Int, m: Modifier) {
        val title = columns.firstOrNull { it.mobile == CellRole.Title }
        val subtitle = columns.firstOrNull { it.mobile == CellRole.Subtitle }
        val value = columns.firstOrNull { it.mobile == CellRole.Value }
        val metas = columns.filter { it.mobile == CellRole.Meta }
        Column(m, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            rows.chunked(perRow).forEach { chunk ->
                if (perRow == 1) MobileRowCard(chunk[0], title, subtitle, value, metas, onRowClick)
                else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    chunk.forEach { r -> Box(Modifier.weight(1f)) { MobileRowCard(r, title, subtitle, value, metas, onRowClick) } }
                    repeat(perRow - chunk.size) { Spacer(Modifier.weight(1f)) }
                }
            }
            footer?.invoke()
        }
    }
    if (forceCards || widthClass() == WidthClass.Compact) cards(1, modifier)
    else BoxWithConstraints(modifier.fillMaxWidth()) {
        val available = maxWidth
        // small tablets: rather than hiding columns behind a sideways scroll, use the phone's cards
        if (totalMin > available * 1.2f && columns.any { it.mobile == CellRole.Title }) return@BoxWithConstraints cards(if (available >= 520.dp) 2 else 1, Modifier)
        val scroll = rememberScrollState()
        // The table needs a definite width: inside a horizontal scroller the space is unlimited, weighted
        // columns then measure to nothing and the whole list looked empty on tablets.
        run {
            Column(Modifier.horizontalScroll(scroll).width(maxOf(available, totalMin))) {
                Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    columns.forEach { c ->
                        Text(c.header.uppercase(), Modifier.weight(c.weight).widthIn(min = c.minWidth).padding(horizontal = 10.dp),
                            fontSize = 11.sp, fontWeight = FontWeight.Medium, color = LF.MutedForeground, letterSpacing = 0.4.sp,
                            textAlign = c.align.textAlign(), maxLines = 1)
                    }
                }
                HorizontalDivider(color = LF.Border)
                rows.forEachIndexed { i, r ->
                    Row(
                        Modifier.fillMaxWidth().then(if (onRowClick != null) Modifier.clickable { onRowClick(r) } else Modifier).padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        columns.forEach { c ->
                            Box(Modifier.weight(c.weight).widthIn(min = c.minWidth).padding(horizontal = 10.dp), contentAlignment = c.align.boxAlign()) { c.cell(r) }
                        }
                    }
                    if (i < rows.size - 1) HorizontalDivider(color = LF.Border)
                }
                footer?.invoke()
            }
        }
    }
}

@Composable
private fun <T> MobileRowCard(r: T, title: Col<T>?, subtitle: Col<T>?, value: Col<T>?, metas: List<Col<T>>, onRowClick: ((T) -> Unit)?) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Color.White)
            .border(1.dp, LF.Border, RoundedCornerShape(10.dp))
            .then(if (onRowClick != null) Modifier.clickable { onRowClick(r) } else Modifier)
            .padding(12.dp),
    ) {
        Row(verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f)) {
                title?.let { Box { it.cell(r) } }
                subtitle?.let { Box(Modifier.padding(top = 2.dp)) { androidx.compose.material3.ProvideTextStyle(androidx.compose.ui.text.TextStyle(fontSize = 12.sp, color = LF.MutedForeground)) { it.cell(r) } } }
            }
            if (value != null) { Spacer(Modifier.width(10.dp)); Box(contentAlignment = Alignment.TopEnd) { value.cell(r) } }
        }
        if (metas.isNotEmpty()) {
            @OptIn(ExperimentalLayoutApi::class)
            FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                metas.forEach { m -> Box { androidx.compose.material3.ProvideTextStyle(androidx.compose.ui.text.TextStyle(fontSize = 12.sp, color = LF.MutedForeground)) { m.cell(r) } } }
            }
        }
    }
}

private fun Align.textAlign() = when (this) { Align.Start -> TextAlign.Start; Align.End -> TextAlign.End; Align.Center -> TextAlign.Center }
private fun Align.boxAlign() = when (this) { Align.Start -> Alignment.CenterStart; Align.End -> Alignment.CenterEnd; Align.Center -> Alignment.Center }

/** "1–25 of 120  < Page 1 / 5 >" */
@Composable
fun Pagination(page: Int, pageSize: Int, count: Int, onPage: (Int) -> Unit, modifier: Modifier = Modifier) {
    val pages = max(1, ceil(count / pageSize.toDouble()).toInt())
    if (count <= pageSize) {
        if (count > 0) Text("$count record${if (count == 1) "" else "s"}", modifier.padding(top = 12.dp, start = 4.dp), fontSize = 12.sp, color = LF.MutedForeground)
        return
    }
    Row(modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("${page * pageSize + 1}–${min(count, (page + 1) * pageSize)} of $count", Modifier.weight(1f), fontSize = 12.sp, color = LF.MutedForeground)
        OutlinedIconButton(onClick = { onPage(page - 1) }, enabled = page > 0, modifier = Modifier.size(34.dp)) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Previous page")
        }
        Text("Page ${page + 1} / $pages", Modifier.padding(horizontal = 8.dp), fontSize = 12.sp, color = LF.MutedForeground)
        OutlinedIconButton(onClick = { onPage(page + 1) }, enabled = page + 1 < pages, modifier = Modifier.size(34.dp)) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "Next page")
        }
    }
}

@Suppress("unused") private val keepH = Modifier.height(0.dp)


/** Status / navigation bar sizes of the activity window (for edge-to-edge dialog windows). */
class BarPadding(val top: Dp, val bottom: Dp, val start: Dp, val end: Dp)

@Composable
fun rememberSystemBarPadding(): BarPadding {
    val d = androidx.compose.ui.platform.LocalDensity.current
    val top = with(d) { WindowInsets.statusBars.getTop(d).toDp() }
    val bottom = with(d) { WindowInsets.navigationBars.getBottom(d).toDp() }
    // camera cutout and the side navigation bar of a phone held sideways
    val sides = WindowInsets.safeDrawing
    val dir = androidx.compose.ui.platform.LocalLayoutDirection.current
    return BarPadding(top, bottom, with(d) { sides.getLeft(d, dir).toDp() }, with(d) { sides.getRight(d, dir).toDp() })
}
