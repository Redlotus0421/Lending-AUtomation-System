package com.lendflow.app.app

import kotlinx.coroutines.delay
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.InstallMobile
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.lendflow.app.ui.components.AppDialog
import com.lendflow.app.ui.components.Btn
import com.lendflow.app.ui.components.BtnVariant
import com.lendflow.app.ui.components.Notice
import com.lendflow.app.ui.components.Toasts
import com.lendflow.app.ui.theme.LF
import com.lendflow.app.util.Tone
import kotlinx.coroutines.launch

/**
 * Checks for a newer LendFlow version whenever the app is opened and offers to download and install
 * it without leaving the app. Shown above every screen, including sign-in.
 */
@Composable
fun UpdatePrompt() {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val release by AppUpdate.available.collectAsState()
    val phase by AppUpdate.phase.collectAsState()
    val dismissed by AppUpdate.dismissed.collectAsState()
    // re-evaluated on resume: the user may have just allowed "Install unknown apps"
    var resumes by remember { mutableIntStateOf(0) }

    DisposableEffect(lifecycle) {
        val obs = LifecycleEventObserver { _, e ->
            when (e) {
                Lifecycle.Event.ON_START -> scope.launch { AppUpdate.onAppOpened() }
                Lifecycle.Event.ON_RESUME -> {
                    resumes++
                    // back from the permission screen with permission granted: continue straight to the installer
                    val p = AppUpdate.phase.value
                    if (p is AppUpdate.Phase.Ready && AppUpdate.awaitingPermission && AppUpdate.canInstall(ctx)) {
                        AppUpdate.awaitingPermission = false
                        AppUpdate.install(ctx, p.file)
                    }
                }
                else -> Unit
            }
        }
        lifecycle.addObserver(obs)
        onDispose { lifecycle.removeObserver(obs) }
    }

    // an app left open all day still hears about a new version
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                delay(20 * 60_000L)
                AppUpdate.check(force = false)
            }
        }
    }

    val r = release ?: return
    if (dismissed && !r.mandatory) return
    @Suppress("UNUSED_EXPRESSION") resumes // read so the permission state below refreshes on resume
    val canInstall = AppUpdate.canInstall(ctx)
    val downloading = phase as? AppUpdate.Phase.Downloading

    AppDialog(
        title = if (r.mandatory) "Update required" else "Update available",
        onDismiss = { if (downloading == null) AppUpdate.dismiss() },
        description = "LendFlow ${r.versionName} is ready. You have version ${AppUpdate.currentVersion}." +
            if (r.mandatory) " This version is no longer supported; please update to continue." else "",
        dismissible = !r.mandatory && downloading == null,
        maxWidth = 480.dp,
        footer = {
            if (!r.mandatory && downloading == null) Btn("Later", { AppUpdate.dismiss() }, variant = BtnVariant.Outline)
            when (val p = phase) {
                is AppUpdate.Phase.Downloading -> Btn("Downloading…", {}, loading = true)
                is AppUpdate.Phase.Ready ->
                    if (canInstall) Btn("Install update", { AppUpdate.install(ctx, p.file) }, icon = Icons.Default.InstallMobile)
                    else Btn("Allow installing updates", { AppUpdate.awaitingPermission = true; AppUpdate.openInstallPermission(ctx) }, icon = Icons.Default.Settings)
                is AppUpdate.Phase.Failed -> Btn("Try again", { scope.launch { AppUpdate.downloadAndInstall(ctx, r) } }, icon = Icons.Default.Refresh)
                AppUpdate.Phase.Idle -> Btn("Update now", { scope.launch { AppUpdate.downloadAndInstall(ctx, r) } }, icon = Icons.Default.Download)
            }
        },
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            r.notes?.takeIf { it.isNotBlank() }?.let { notes ->
                Text("What's new", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text(notes, fontSize = 13.sp, color = LF.MutedForeground, lineHeight = 19.sp)
            }
            if (r.size > 0) Text("Download size: ${"%.1f".format(r.size / 1_048_576.0)} MB", fontSize = 12.sp, color = LF.MutedForeground)
            when (val p = phase) {
                is AppUpdate.Phase.Downloading -> {
                    if (p.progress != null) LinearProgressIndicator(progress = { p.progress }, modifier = Modifier.fillMaxWidth().height(6.dp), color = LF.Blue)
                    else LinearProgressIndicator(modifier = Modifier.fillMaxWidth().height(6.dp), color = LF.Blue)
                    Text(if (p.progress != null) "Downloading… ${(p.progress * 100).toInt()}%" else "Downloading…", fontSize = 12.sp, color = LF.MutedForeground)
                }
                is AppUpdate.Phase.Ready -> Notice(
                    if (canInstall) "Downloaded and verified. Tap Install update, then Update on the Android screen. Your sign-in and data are kept."
                    else "Downloaded and verified. Android asks you once to allow LendFlow to install updates: turn on \"Allow from this source\", then come back.",
                    Tone.blue,
                )
                is AppUpdate.Phase.Failed -> Notice(p.message, Tone.red)
                AppUpdate.Phase.Idle -> Text("The update downloads inside the app and installs over this version — your sign-in and data are kept.", fontSize = 12.sp, color = LF.MutedForeground)
            }
        }
    }
}

/** Menu action: check now and report when the app is already current. */
suspend fun checkForUpdatesNow() {
    try {
        val r = AppUpdate.check(force = true)
        if (r == null) Toasts.success("You have the latest version (${AppUpdate.currentVersion}).")
        else AppUpdate.reopen()
    } catch (e: Exception) {
        Toasts.error("Could not check for updates: ${e.message ?: "no connection"}")
    }
}
