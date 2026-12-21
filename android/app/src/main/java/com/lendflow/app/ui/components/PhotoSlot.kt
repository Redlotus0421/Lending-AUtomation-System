package com.lendflow.app.ui.components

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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.Icon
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
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lendflow.app.data.PickedFile
import com.lendflow.app.ui.theme.LF

// Port of src/components/common/PhotoSlot.tsx: one side of a card (ID or ATM, front or back) with a large
// preview, Take photo / Choose file, Retake / Replace, and a full-size view.

private fun PickedFile.isPicture() = (mime ?: "").startsWith("image/")

/** A small bitmap of a picked photo for the preview (null for a PDF or an unreadable file). */
@Composable
fun rememberPickedThumb(file: PickedFile?, maxPx: Int = 1200): ImageBitmap? = remember(file) {
    if (file == null || !file.isPicture()) null else try {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(file.bytes, 0, file.size, o)
        var sample = 1
        while (o.outWidth / sample > maxPx || o.outHeight / sample > maxPx) sample *= 2
        BitmapFactory.decodeByteArray(file.bytes, 0, file.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
    } catch (_: Throwable) {
        null
    }
}

/**
 * @param file picked here, not saved yet
 * @param savedPath already saved on the borrower record (borrower-files bucket)
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PhotoSlot(
    label: String,
    file: PickedFile?,
    onCamera: () -> Unit,
    onChoose: () -> Unit,
    modifier: Modifier = Modifier,
    savedPath: String? = null,
    onRemove: (() -> Unit)? = null,
    required: Boolean = false,
    optional: Boolean = false,
    error: String? = null,
    hint: String? = null,
) {
    var viewing by remember { mutableStateOf(false) }
    val thumb = rememberPickedThumb(file)
    val savedIsPdf = savedPath?.lowercase()?.endsWith(".pdf") == true
    val has = file != null || savedPath != null
    val shape = RoundedCornerShape(12.dp)
    Column(modifier) {
        Row(Modifier.fillMaxWidth().padding(bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label + if (required) " *" else "", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.Medium)
            if (optional) Text("Optional", fontSize = 12.sp, color = LF.MutedForeground)
        }
        Box(
            Modifier.fillMaxWidth().aspectRatio(1.6f).clip(shape).background(LF.Slate50)
                .border(if (has) 1.dp else 2.dp, if (error != null) LF.Red200 else LF.Slate200, shape)
                .then(if (has) Modifier.clickable { viewing = true } else Modifier),
            contentAlignment = Alignment.Center,
        ) {
            when {
                thumb != null -> Image(thumb, label, Modifier.fillMaxWidth().aspectRatio(1.6f), contentScale = ContentScale.Crop)
                file != null || savedIsPdf -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(Icons.Default.Description, null, Modifier.size(28.dp), tint = LF.Slate400)
                    Text(file?.name ?: "PDF", fontSize = 12.sp, color = LF.MutedForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                savedPath != null -> StorageImage("borrower-files", savedPath, Modifier.fillMaxWidth().aspectRatio(1.6f), contentDescription = label)
                else -> FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Btn("Take photo", onCamera, variant = BtnVariant.Outline, icon = Icons.Default.CameraAlt)
                    Btn("Choose file", onChoose, variant = BtnVariant.Ghost, icon = Icons.Default.PhotoLibrary)
                }
            }
            if (file != null) {
                Text("New · not saved yet", Modifier.align(Alignment.TopStart).padding(8.dp).clip(RoundedCornerShape(4.dp)).background(LF.Blue600)
                    .padding(horizontal = 6.dp, vertical = 2.dp), fontSize = 11.sp, color = Color.White)
            }
            if (has) {
                Row(Modifier.align(Alignment.BottomEnd).padding(8.dp).clip(RoundedCornerShape(4.dp)).background(Color.Black.copy(alpha = 0.6f))
                    .padding(horizontal = 6.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Visibility, null, Modifier.size(12.dp), tint = Color.White)
                    Text(" View", fontSize = 11.sp, color = Color.White)
                }
            }
        }
        if (has) {
            FlowRow(Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Btn("Retake", onCamera, variant = BtnVariant.Outline, small = true, icon = Icons.Default.Refresh)
                Btn("Replace", onChoose, variant = BtnVariant.Outline, small = true, icon = Icons.Default.PhotoLibrary)
                if (file != null && onRemove != null) Btn("Remove", onRemove, variant = BtnVariant.Ghost, small = true, icon = Icons.Default.Delete)
            }
        }
        if (error != null) Text(error, Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.Red600)
        else if (hint != null) Text(hint, Modifier.padding(top = 4.dp), fontSize = 12.sp, color = LF.MutedForeground)
    }

    if (viewing) {
        AppDialog(label, { viewing = false }, maxWidth = 900.dp, footer = {
            Btn("Retake", { viewing = false; onCamera() }, variant = BtnVariant.Outline, icon = Icons.Default.Refresh)
            Btn("Replace", { viewing = false; onChoose() }, variant = BtnVariant.Outline, icon = Icons.Default.PhotoLibrary)
            Btn("Close", { viewing = false })
        }) {
            val big = rememberPickedThumb(file, 2400)
            when {
                big != null -> Image(big, label, Modifier.fillMaxWidth().aspectRatio(big.width.toFloat() / big.height.coerceAtLeast(1)).heightIn(max = 620.dp), contentScale = ContentScale.Fit)
                savedPath != null && !savedIsPdf && file == null ->
                    StorageImage("borrower-files", savedPath, Modifier.fillMaxWidth().heightIn(min = 200.dp, max = 620.dp), contentScale = ContentScale.Fit, contentDescription = label)
                else -> Text("This is a PDF. It can be opened from the borrower's documents once saved.", fontSize = 14.sp, color = LF.MutedForeground)
            }
        }
    }
}
