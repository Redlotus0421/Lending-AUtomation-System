package com.lendflow.app.app

// In-app updates for the side-loaded APK (the app is not distributed through Google Play).
//
// * The web app publishes downloads/latest.json next to the APK (scripts/publish-android.mjs):
//   { versionCode, versionName, url, sha256, size, minVersionCode, notes, publishedAt }.
// * Every time the app is opened (cold start or back from the background, at most once a minute), and every
//   20 minutes while it stays open, it reads that file; a higher versionCode shows the update prompt.
// * "Update now" downloads the APK inside the app, checks its SHA-256, package name and version, and
//   hands it to the Android package installer. Android itself also refuses an update that is not
//   signed with the same release key, so a tampered file can never replace the app.
// * minVersionCode makes an update mandatory (no "Later") for versions that can no longer work.

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.lendflow.app.BuildConfig
import com.lendflow.app.data.Supa
import com.lendflow.app.data.int
import com.lendflow.app.data.intOrNull
import com.lendflow.app.data.long
import com.lendflow.app.data.parseJson
import com.lendflow.app.data.str
import com.lendflow.app.data.strOrNull
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.CacheControl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import java.io.File
import java.security.MessageDigest

data class AppRelease(
    val versionCode: Int,
    val versionName: String,
    val url: String,
    val sha256: String?,
    val size: Long,
    val minVersionCode: Int,
    val notes: String?,
    val publishedAt: String?,
) {
    /** This installed version is older than the minimum the business still supports. */
    val mandatory: Boolean get() = BuildConfig.VERSION_CODE < minVersionCode
}

object AppUpdate {
    sealed interface Phase {
        data object Idle : Phase
        data class Downloading(val progress: Float?) : Phase
        /** downloaded and verified; waiting for the installer (or the "install unknown apps" permission) */
        data class Ready(val file: File) : Phase
        data class Failed(val message: String) : Phase
    }

    private val _available = MutableStateFlow<AppRelease?>(null)
    val available: StateFlow<AppRelease?> = _available
    private val _phase = MutableStateFlow<Phase>(Phase.Idle)
    val phase: StateFlow<Phase> = _phase
    /** The prompt is hidden after "Later" until the app is opened again. */
    private val _dismissed = MutableStateFlow(false)
    val dismissed: StateFlow<Boolean> = _dismissed

    private var lastCheck = 0L
    val currentVersion: String get() = BuildConfig.VERSION_NAME

    /** set while the user is on the "Install unknown apps" screen, to continue when they return */
    @Volatile var awaitingPermission = false

    fun dismiss() { if (_available.value?.mandatory != true) _dismissed.value = true }
    fun reopen() { _dismissed.value = false }

    /** The app was opened: a new check (throttled) and the prompt shows again if an update exists. */
    suspend fun onAppOpened() {
        _dismissed.value = false
        check(force = false)
    }

    /** Reads latest.json. Returns the newer release, or null when this version is current. Never throws when [force] is false. */
    suspend fun check(force: Boolean): AppRelease? = withContext(Dispatchers.IO) {
        val now = System.currentTimeMillis()
        if (!force && now - lastCheck < 60_000L) return@withContext _available.value
        try {
            val base = BuildConfig.UPDATE_URL.toHttpUrl()
            val req = Request.Builder()
                .url(base.newBuilder().addQueryParameter("t", now.toString()).build())
                .cacheControl(CacheControl.FORCE_NETWORK)
                .header("Accept", "application/json")
                .build()
            val r = Supa.http.newCall(req).execute().use { res ->
                if (!res.isSuccessful) throw IllegalStateException("Update check failed (HTTP ${res.code})")
                parse(parseJson(res.body?.string().orEmpty()) as? JsonObject ?: throw IllegalStateException("Invalid update information"))
            }
            lastCheck = now
            val newer = r.takeIf { it.versionCode > BuildConfig.VERSION_CODE }
            _available.value = newer
            newer
        } catch (e: Exception) {
            if (force) throw e
            _available.value
        }
    }

    private fun parse(j: JsonObject): AppRelease {
        val base = BuildConfig.UPDATE_URL.toHttpUrl()
        val raw = j.str("url")
        // the APK must come from the same site that published latest.json
        val url = base.resolve(raw) ?: throw IllegalStateException("Invalid update link")
        if (url.host != base.host || (url.scheme != "https" && !BuildConfig.DEBUG)) throw IllegalStateException("Untrusted update link")
        return AppRelease(
            versionCode = j.int("versionCode"),
            versionName = j.str("versionName"),
            url = url.toString(),
            sha256 = j.strOrNull("sha256")?.lowercase(),
            size = j.long("size"),
            minVersionCode = j.intOrNull("minVersionCode") ?: 0,
            notes = j.strOrNull("notes"),
            publishedAt = j.strOrNull("publishedAt"),
        )
    }

    /** Downloads (once at a time), verifies and then opens the installer. */
    suspend fun downloadAndInstall(ctx: Context, release: AppRelease) {
        if (_phase.value is Phase.Downloading) return
        val ready = (_phase.value as? Phase.Ready)?.file
        if (ready != null && ready.exists() && ready.name == fileName(release)) { install(ctx, ready); return }
        _phase.value = Phase.Downloading(null)
        try {
            val file = withContext(Dispatchers.IO) { download(ctx, release) }
            _phase.value = Phase.Ready(file)
            install(ctx, file)
        } catch (e: Exception) {
            _phase.value = Phase.Failed(e.message ?: "The update could not be downloaded")
        }
    }

    private fun fileName(r: AppRelease) = "LendFlow-${r.versionCode}.apk"

    private fun download(ctx: Context, r: AppRelease): File {
        val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() } // older downloads
        val part = File(dir, fileName(r) + ".part")
        val req = Request.Builder().url(r.url).cacheControl(CacheControl.FORCE_NETWORK).build()
        val digest = MessageDigest.getInstance("SHA-256")
        Supa.http.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IllegalStateException("Download failed (HTTP ${res.code})")
            val body = res.body ?: throw IllegalStateException("Empty download")
            val total = body.contentLength().takeIf { it > 0 } ?: r.size.takeIf { it > 0 }
            var done = 0L
            var lastEmit = 0L
            body.byteStream().use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        done += n
                        if (total != null && done - lastEmit > 128 * 1024) {
                            lastEmit = done
                            _phase.value = Phase.Downloading((done.toFloat() / total).coerceIn(0f, 1f))
                        }
                    }
                }
            }
        }
        val hash = digest.digest().joinToString("") { "%02x".format(it) }
        if (r.sha256 != null && hash != r.sha256) { part.delete(); throw IllegalStateException("The downloaded file is damaged (checksum mismatch). Please try again.") }
        // it must be this app, at the advertised version
        val info = ctx.packageManager.getPackageArchiveInfo(part.path, 0)
        @Suppress("DEPRECATION")
        val code = info?.let { if (Build.VERSION.SDK_INT >= 28) it.longVersionCode.toInt() else it.versionCode } ?: -1
        if (info?.packageName != ctx.packageName || code != r.versionCode) {
            part.delete()
            throw IllegalStateException("The downloaded file is not LendFlow ${r.versionName}.")
        }
        val apk = File(dir, fileName(r))
        if (!part.renameTo(apk)) throw IllegalStateException("Could not save the update")
        return apk
    }

    /** Android 8+: the user allows LendFlow to install apps once ("Install unknown apps"). */
    fun canInstall(ctx: Context): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ctx.packageManager.canRequestPackageInstalls()

    fun openInstallPermission(ctx: Context) {
        val i = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(i)
    }

    /** Opens the system installer; if installing apps is not allowed yet, the prompt asks for it first. */
    fun install(ctx: Context, file: File) {
        if (!canInstall(ctx)) return // the prompt shows "Allow installing updates"
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", file)
        val i = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(i)
    }

    @Suppress("unused") private fun keep(pm: PackageManager) = pm
}
