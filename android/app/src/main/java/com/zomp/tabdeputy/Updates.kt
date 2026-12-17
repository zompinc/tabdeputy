package com.zomp.tabdeputy

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.DigestInputStream
import java.security.MessageDigest

/**
 * Updates the app from tabdeputy's GitHub releases, as `tabdeputy update` does on
 * a computer: the release's SHA256SUMS says whether there is a newer app and
 * what its hash must be. Only the APK from a release does this (the github
 * flavor); Play updates the app it installed, and doesn't allow apps to
 * install code themselves.
 */
object Updates {
    private val RELEASES = BuildConfig.RELEASES

    /** Checks again after this long. */
    private const val MAX_AGE_MS = 6 * 60 * 60 * 1000L

    /** The action of the intent the installer sends back to [MainActivity]. */
    const val ACTION_INSTALL_STATUS = "com.zomp.tabdeputy.INSTALL_STATUS"

    /** Whether this build updates itself. */
    val enabled = BuildConfig.SELF_UPDATE

    /** An app in the latest release, as SHA256SUMS lists it. */
    data class Apk(val name: String, val version: String, val sha256: String) {
        val url get() = "$RELEASES/download/v$version/$name"
    }

    /** The newer app the last check found, if any. */
    @Volatile
    var available: Apk? = null
        private set

    @Volatile
    private var checkedAt = 0L

    @Volatile
    private var checking = false

    /**
     * Checks the latest release in the background and then calls [done] on
     * that thread with what it found. After a check within the last few hours
     * it calls [done] at once with what that one found, so the service still
     * says there is an update when the app checked just before.
     */
    fun checkSoon(done: (Apk?) -> Unit = {}) {
        if (!enabled || checking) return
        if (System.currentTimeMillis() - checkedAt < MAX_AGE_MS) {
            done(available)
            return
        }
        checking = true
        Thread {
            try {
                available = newer()
                checkedAt = System.currentTimeMillis()
                done(available)
            } catch (_: Exception) {
                // Offline, or GitHub is unreachable: try again next time.
            } finally {
                checking = false
            }
        }.start()
    }

    private fun newer(): Apk? {
        val sums = open("$RELEASES/latest/download/SHA256SUMS").use { String(it.readBytes()) }
        val json = Native.newerApk(sums)
        if (json.isEmpty()) return null
        val apk = JSONObject(json)
        return Apk(apk.getString("name"), apk.getString("version"), apk.getString("sha256"))
    }

    /**
     * Downloads [apk] into the cache and checks its hash. Blocks: call it off
     * the main thread.
     */
    fun download(context: Context, apk: Apk): File {
        val dir = File(context.cacheDir, "updates").apply {
            deleteRecursively()
            mkdirs()
        }
        // A fixed name: nothing from the release ends up in a path.
        val file = File(dir, "update.apk")
        val digest = MessageDigest.getInstance("SHA-256")
        DigestInputStream(open(apk.url), digest).use { input ->
            file.outputStream().use { input.copyTo(it) }
        }
        val hash = digest.digest().joinToString("") { "%02x".format(it) }
        if (hash != apk.sha256) {
            file.delete()
            throw IOException("${apk.name} doesn't match the release's SHA256SUMS")
        }
        return file
    }

    /**
     * Hands [file] to Android's package installer, which checks that the
     * same key signed it. The installer reports back to [MainActivity] with
     * [ACTION_INSTALL_STATUS], and asks the user to confirm unless this app
     * installed the current version itself.
     */
    fun install(context: Context, file: File) {
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
            session.openWrite("tabdeputy.apk", 0, file.length()).use { out ->
                file.inputStream().use { it.copyTo(out) }
                session.fsync(out)
            }
            val status = PendingIntent.getActivity(
                context,
                id,
                Intent(context, MainActivity::class.java).setAction(ACTION_INSTALL_STATUS),
                // Mutable: the installer adds the status to it.
                PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            session.commit(status.intentSender)
        }
    }

    private fun open(url: String) =
        (URL(url).openConnection() as HttpURLConnection).run {
            connectTimeout = 15_000
            readTimeout = 30_000
            if (responseCode != HttpURLConnection.HTTP_OK) {
                disconnect()
                throw IOException("$url: HTTP $responseCode")
            }
            inputStream
        }
}
