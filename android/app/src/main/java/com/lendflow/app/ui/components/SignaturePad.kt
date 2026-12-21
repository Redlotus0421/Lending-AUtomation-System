package com.lendflow.app.ui.components

import androidx.compose.ui.layout.positionOnScreen
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas as ACanvas
import android.graphics.Paint
import android.graphics.Path as APath
import android.util.Base64
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.OpenInFull
import androidx.compose.material.icons.filled.ScreenRotation
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lendflow.app.ui.theme.LF
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min

private val INK = Color(0xFF0B1F44)

/** Strokes drawn on a [SignaturePad]; exports a trimmed transparent PNG data URL like the web pad. */
@Stable
class SignatureState {
    internal val strokes = mutableStateListOf<List<Offset>>()
    internal val current = mutableStateListOf<Offset>()
    internal var size: IntSize = IntSize.Zero
    var onChange: ((Boolean) -> Unit)? = null

    /** Full-screen pad: refit the signature to every new size (rotation) instead of only shrinking it. */
    internal var refitOnResize = false
    /** Strokes waiting for the pad's first size so they can be fitted to it. */
    internal var pending: List<List<SigPoint>>? = null

    val isEmpty: Boolean get() = strokes.isEmpty() && current.isEmpty()

    internal fun points(): List<List<SigPoint>> = strokes.map { pts -> pts.map { SigPoint(it.x, it.y) } }

    internal fun setPoints(pts: List<List<SigPoint>>) {
        current.clear()
        strokes.clear()
        strokes.addAll(pts.filter { it.isNotEmpty() }.map { s -> s.map { Offset(it.x, it.y) } })
    }

    /** The pad got another size (the tablet was turned): a signature that no longer fits is scaled down, never cut off. */
    internal fun resize(to: IntSize) {
        val from = size
        size = to
        if (to.width <= 0 || to.height <= 0) return
        if (refitOnResize) {
            val start = pending
            pending = null
            val pts = start ?: if (strokes.isNotEmpty() && from != to) points() else return
            setPoints(fitStrokes(pts, to.width.toFloat(), to.height.toFloat(), EXPANDED_MARGIN))
            return
        }
        if (strokes.isEmpty() || from.width <= 0 || from.height <= 0) return
        val k = min(1f, min(to.width.toFloat() / from.width, to.height.toFloat() / from.height))
        if (k < 1f) strokes.replaceAll { pts -> pts.map { Offset(it.x * k, it.y * k) } }
    }

    /** The full-screen pad was saved: its signature replaces this one, scaled to fit this pad. */
    internal fun takeFrom(pts: List<List<SigPoint>>) {
        val fitted = if (size.width > 0 && size.height > 0) fitStrokes(pts, size.width.toFloat(), size.height.toFloat(), INLINE_MARGIN) else pts
        setPoints(fitted)
        onChange?.invoke(isEmpty)
    }

    fun clear() { strokes.clear(); current.clear(); onChange?.invoke(true) }
    fun undo() { if (strokes.isNotEmpty()) strokes.removeAt(strokes.lastIndex); onChange?.invoke(isEmpty) }

    /**
     * "data:image/png;base64,…" with transparent borders trimmed (12px padding), ink #0b1f44.
     * Drawn from the vector strokes at [exportScale] so it stays sharp when the PDF prints it large.
     */
    fun toDataUrl(): String? {
        if (strokes.isEmpty()) return null
        val all = strokes.flatten()
        val pad = 12f
        val stroke = 5f
        val sized = size.width > 0 && size.height > 0
        val minX = max(0f, all.minOf { it.x } - pad - stroke)
        val minY = max(0f, all.minOf { it.y } - pad - stroke)
        val maxX = all.maxOf { it.x } + pad + stroke
        val maxY = all.maxOf { it.y } + pad + stroke
        val boxW = (if (sized) min(size.width.toFloat(), maxX) else maxX) - minX
        val boxH = (if (sized) min(size.height.toFloat(), maxY) else maxY) - minY
        val k = exportScale(boxW, boxH)
        val w = (boxW * k).toInt().coerceAtLeast(2)
        val h = (boxH * k).toInt().coerceAtLeast(2)
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val c = ACanvas(bmp)
        c.scale(k, k)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = android.graphics.Color.parseColor("#0b1f44")
            style = Paint.Style.STROKE
            strokeWidth = stroke
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        strokes.forEach { pts ->
            val p = APath()
            pts.forEachIndexed { i, o -> if (i == 0) p.moveTo(o.x - minX, o.y - minY) else p.lineTo(o.x - minX, o.y - minY) }
            if (pts.size == 1) p.lineTo(pts[0].x - minX + 0.5f, pts[0].y - minY + 0.5f)
            c.drawPath(p, paint)
        }
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        bmp.recycle()
        return "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    internal companion object {
        const val INLINE_MARGIN = 0.08f
        const val EXPANDED_MARGIN = 0.12f
    }
}

@Composable
fun rememberSignatureState() = remember { SignatureState() }

/** Large touch-friendly signature area with Undo / Clear and an Expand button that opens a full-screen signing area. */
@Composable
fun SignaturePad(state: SignatureState, modifier: Modifier = Modifier, height: Dp = 220.dp, title: String = "Signature") {
    var expanded by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(
            Modifier.fillMaxWidth().height(height).clip(RoundedCornerShape(12.dp)).background(Color.White)
                .border(2.dp, LF.Slate200, RoundedCornerShape(12.dp)),
        ) {
            if (state.isEmpty) {
                Text("Draw your signature here", Modifier.align(Alignment.Center), color = LF.Slate400, fontSize = 14.sp)
            }
            // signature line
            Box(Modifier.fillMaxWidth().padding(horizontal = 24.dp).align(Alignment.BottomCenter).padding(bottom = 48.dp).height(1.dp).background(LF.Slate200))
            Text("✕ Sign above the line", Modifier.align(Alignment.BottomStart).padding(start = 24.dp, bottom = 24.dp), color = LF.Slate400, fontSize = 12.sp)
            SignatureCanvas(state, Modifier.fillMaxSize(), inkWidth = 3.2.dp)
            // drawn last so it sits above the canvas and gets the touch
            Btn("Expand", { expanded = true }, Modifier.align(Alignment.TopEnd).padding(6.dp).heightIn(min = 48.dp),
                variant = BtnVariant.Outline, icon = Icons.Default.OpenInFull, small = true)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Btn("Undo", { state.undo() }, variant = BtnVariant.Outline, icon = Icons.AutoMirrored.Filled.Undo, small = true, enabled = !state.isEmpty)
            Btn("Clear", { state.clear() }, variant = BtnVariant.Outline, icon = Icons.Default.Delete, small = true, enabled = !state.isEmpty)
        }
    }
    if (expanded) {
        // a snapshot of the inline strokes, shown in the large area to continue or redo
        val initial = remember { state.points() }
        ExpandedSignature(
            title = title,
            initial = initial,
            onBack = { expanded = false },
            onSave = { pts -> state.takeFrom(pts); expanded = false },
        )
    }
}

/** The drawing surface shared by the inline pad and the full-screen one. */
@Composable
private fun SignatureCanvas(state: SignatureState, modifier: Modifier, inkWidth: Dp) {
    Canvas(
        modifier
            .onSizeChanged { state.resize(it) }
            .pointerInput(state) {
                detectTapGestures { o -> state.strokes.add(listOf(o)); state.onChange?.invoke(false) }
            }
            .pointerInput(state) {
                detectDragGestures(
                    onDragStart = { o -> state.current.clear(); state.current.add(o) },
                    onDrag = { change, _ -> change.consume(); state.current.add(change.position) },
                    onDragEnd = {
                        if (state.current.isNotEmpty()) state.strokes.add(state.current.toList())
                        state.current.clear()
                        state.onChange?.invoke(false)
                    },
                    onDragCancel = { state.current.clear() },
                )
            },
    ) {
        val style = Stroke(width = inkWidth.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
        (state.strokes + listOf(state.current.toList())).forEach { pts ->
            if (pts.isEmpty()) return@forEach
            if (pts.size == 1) {
                drawCircle(INK, inkWidth.toPx() * 0.56f, pts[0])
            } else {
                val p = Path()
                pts.forEachIndexed { i, o -> if (i == 0) p.moveTo(o.x, o.y) else p.lineTo(o.x, o.y) }
                drawPath(p, INK, style = style)
            }
        }
    }
}

/**
 * Full-screen signing area. Save and Back (or the system back) both put this signature in the inline pad; Back with
 * nothing drawn leaves the inline signature as it was, Save with nothing drawn clears it. The signature already drawn is shown here, scaled to fit, to continue or redo. Turning the device
 * refits the strokes to the new size.
 */
@Composable
private fun ExpandedSignature(
    title: String,
    initial: List<List<SigPoint>>,
    onBack: () -> Unit,
    onSave: (List<List<SigPoint>>) -> Unit,
) {
    val big = remember { SignatureState().apply { refitOnResize = true; pending = initial.takeIf { it.isNotEmpty() } } }
    val conf = LocalConfiguration.current
    val phonePortrait = conf.orientation == Configuration.ORIENTATION_PORTRAIT && conf.smallestScreenWidthDp < 600
    // the system bars are read from the activity: a dialog window is not told about them reliably
    val bars = rememberSystemBarPadding()
    // Back (and the system back) also keeps what was drawn here; with nothing drawn, the inline signature stays
    val back = {
        val pts = big.points()
        if (pts.isNotEmpty()) onSave(pts) else onBack()
    }
    Dialog(
        onDismissRequest = back,
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false, dismissOnBackPress = true, decorFitsSystemWindows = false),
    ) {
        // Android places a full-screen dialog window differently per version (behind the system bars, or below
        // the status bar with its end cut off), so the free area is measured: where the dialog really is on the
        // screen against the part of the screen that is visible between the system bars.
        val view = androidx.compose.ui.platform.LocalView.current
        val d = LocalDensity.current
        var cut by remember { mutableStateOf<Pair<Int, Int>?>(null) } // px hidden at the top and at the bottom
        Surface(Modifier.fillMaxSize().onGloballyPositioned { c ->
            val r = android.graphics.Rect()
            view.getWindowVisibleDisplayFrame(r)
            if (r.bottom <= 0) return@onGloballyPositioned
            val y = c.positionOnScreen().y.toInt()
            val next = Pair(maxOf(0, r.top - y), maxOf(0, y + c.size.height - r.bottom))
            if (next != cut) cut = next
        }, color = Color.White) {
            // until measured, the activity's system bars
            val top = cut?.let { with(d) { it.first.toDp() } } ?: bars.top
            val bottom = cut?.let { with(d) { it.second.toDp() } } ?: bars.bottom
            val start = bars.start
            val end = bars.end
            Column(Modifier.fillMaxSize().padding(top = top, bottom = bottom, start = start, end = end)) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Btn("Back", back, Modifier.heightIn(min = 48.dp).widthIn(min = 96.dp), variant = BtnVariant.Ghost, icon = Icons.AutoMirrored.Filled.ArrowBack)
                    Column(Modifier.weight(1f).padding(horizontal = 4.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(title, color = LF.Foreground, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("Sign in the large area. Save or Back both keep the signature.", color = LF.Slate400, fontSize = 12.sp,
                            textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(96.dp))
                }
                HorizontalDivider(color = LF.Slate200)
                if (phonePortrait) {
                    Row(
                        Modifier.fillMaxWidth().background(Color(0xFFEFF6FF)).padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Default.ScreenRotation, null, Modifier.size(14.dp), tint = Color(0xFF1E3A8A))
                        Spacer(Modifier.width(6.dp))
                        Text("Turn the phone sideways for more room", color = Color(0xFF1E3A8A), fontSize = 12.sp)
                    }
                }
                Box(Modifier.weight(1f).fillMaxWidth().padding(12.dp)) {
                    Box(
                        Modifier.fillMaxSize().clip(RoundedCornerShape(12.dp)).background(Color.White)
                            .border(2.dp, LF.Slate200, RoundedCornerShape(12.dp)),
                    ) {
                        if (big.isEmpty) {
                            Text("Draw the signature here", Modifier.align(Alignment.Center), color = LF.Slate400, fontSize = 16.sp)
                        }
                        // baseline guide at 22% from the bottom, like the web's full-screen pad
                        Column(Modifier.fillMaxSize()) {
                            Spacer(Modifier.weight(0.78f))
                            Box(Modifier.fillMaxWidth().padding(horizontal = 32.dp).height(2.dp).background(LF.Slate200))
                            Text("✕ Sign above the line", Modifier.padding(start = 32.dp, top = 6.dp), color = LF.Slate400, fontSize = 14.sp)
                            Spacer(Modifier.weight(0.22f))
                        }
                        SignatureCanvas(big, Modifier.fillMaxSize(), inkWidth = 4.2.dp)
                    }
                }
                HorizontalDivider(color = LF.Slate200)
                Row(Modifier.fillMaxWidth().padding(12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Btn("Undo", { big.undo() }, Modifier.weight(1f).heightIn(min = 48.dp), variant = BtnVariant.Outline,
                        icon = Icons.AutoMirrored.Filled.Undo, enabled = !big.isEmpty)
                    Btn("Clear", { big.clear() }, Modifier.weight(1f).heightIn(min = 48.dp), variant = BtnVariant.Outline,
                        icon = Icons.Default.Delete, enabled = !big.isEmpty)
                    Btn("Save", { onSave(big.points()) }, Modifier.weight(1.4f).heightIn(min = 48.dp), icon = Icons.Default.Check)
                }
            }
        }
    }
}

