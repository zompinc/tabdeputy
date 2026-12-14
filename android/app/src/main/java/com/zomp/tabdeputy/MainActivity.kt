package com.zomp.tabdeputy

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.PowerManager
import android.provider.Settings as AndroidSettings
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import java.io.File

/** Starts and stops tabdeputy, and shows the codes Firefox and agents need. */
class MainActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private val refresh = object : Runnable {
        override fun run() {
            show()
            handler.postDelayed(this, 2000)
        }
    }
    private lateinit var settings: Settings

    // Set while show() updates the switches, so their listeners ignore it.
    private var showing = false

    // What the update in progress is doing, or why it failed.
    @Volatile
    private var updateNote: String? = null

    @Volatile
    private var updating = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)
        text(R.id.version).text = Native.version()

        switch(R.id.run).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            if (on) {
                askForNotifications()
                TabdeputyService.start(this)
            } else {
                TabdeputyService.stop(this)
            }
            later()
        }
        switch(R.id.mcp).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            settings.mcp = on
            restartIfRunning()
        }
        findViewById<CheckBox>(R.id.plain_http).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            settings.plainHttp = on
            restartIfRunning()
        }
        findViewById<CheckBox>(R.id.any_network).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            settings.anyNetwork = on
            restartIfRunning()
        }
        button(R.id.copy_pairing_code).setOnClickListener { copy(read("pairing-code")) }
        button(R.id.copy_token).setOnClickListener { copy(read("mcp-token")) }
        button(R.id.copy_fingerprint).setOnClickListener { copy(read(FINGERPRINT)) }
        button(R.id.copy_command).setOnClickListener {
            val address = addresses().firstOrNull() ?: "<address>"
            copy(
                "claude mcp add tabdeputy-phone -e TABDEPUTY_TOKEN=${read("mcp-token")} -- " +
                    "tabdeputy remote $address:${TabdeputyService.MCP_PORT} --fingerprint ${read(FINGERPRINT)}",
            )
        }
        button(R.id.new_pairing_code).setOnClickListener { replace("pairing-code") }
        button(R.id.new_token).setOnClickListener { replace("mcp-token") }
        // Without its key, tabdeputy makes a new certificate (src/tls.rs).
        button(R.id.new_certificate).setOnClickListener { replace("mcp-key.der") }
        button(R.id.battery_settings).setOnClickListener {
            startActivity(Intent(AndroidSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
        button(R.id.update_button).setOnClickListener { update() }
        installStatus(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        installStatus(intent)
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresh)
        Updates.checkSoon { handler.post { show() } }
    }

    override fun onPause() {
        handler.removeCallbacks(refresh)
        super.onPause()
    }

    private fun show() {
        showing = true
        val running = TabdeputyService.running
        switch(R.id.run).isChecked = running
        switch(R.id.mcp).isChecked = settings.mcp
        findViewById<CheckBox>(R.id.plain_http).isChecked = settings.plainHttp
        findViewById<CheckBox>(R.id.any_network).isChecked = settings.anyNetwork
        val plain = if (settings.plainHttp) View.VISIBLE else View.GONE
        findViewById<View>(R.id.any_network).visibility = plain
        findViewById<View>(R.id.any_network_help).visibility = plain
        findViewById<View>(R.id.mcp_details).visibility = if (settings.mcp) View.VISIBLE else View.GONE
        showing = false

        val error = TabdeputyService.error
        text(R.id.status).text = when {
            running -> browsers()
            error != null -> getString(R.string.failed, error)
            else -> getString(R.string.stopped)
        }
        text(R.id.pairing_code).text = if (running) read("pairing-code") else getString(R.string.code_after_start)
        text(R.id.token).text = if (running) read("mcp-token") else getString(R.string.code_after_start)
        text(R.id.fingerprint).text = if (running) read(FINGERPRINT) else getString(R.string.code_after_start)
        val addresses = addresses()
        text(R.id.addresses).text = if (addresses.isEmpty()) {
            getString(R.string.no_address)
        } else {
            addresses.joinToString("\n") { "$it:${TabdeputyService.MCP_PORT}" }
        }
        val apk = Updates.available
        findViewById<View>(R.id.update).visibility = if (apk != null) View.VISIBLE else View.GONE
        if (apk != null) {
            text(R.id.update_text).text = updateNote ?: getString(R.string.update_available, apk.version)
            button(R.id.update_button).isEnabled = !updating
        }
        val power = getSystemService(PowerManager::class.java)
        findViewById<View>(R.id.battery).visibility =
            if (power.isIgnoringBatteryOptimizations(packageName)) View.GONE else View.VISIBLE
    }

    // Downloads the newer release's app and hands it to Android's installer.
    private fun update() {
        val apk = Updates.available ?: return
        // Android asks the user once to let this app install apps.
        if (!packageManager.canRequestPackageInstalls()) {
            updateNote = getString(R.string.update_allow)
            startActivity(
                Intent(AndroidSettings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")),
            )
            show()
            return
        }
        updating = true
        updateNote = getString(R.string.update_downloading, apk.version)
        show()
        Thread {
            updateNote = try {
                Updates.install(this, Updates.download(this, apk))
                getString(R.string.update_installing, apk.version)
            } catch (e: Exception) {
                getString(R.string.update_failed, e.message ?: e.toString())
            } finally {
                updating = false
            }
            handler.post { show() }
        }.start()
    }

    // What the installer says about an update: it may need the user to
    // confirm, or have failed. On success Android stops this process.
    private fun installStatus(intent: Intent?) {
        if (intent?.action != Updates.ACTION_INSTALL_STATUS) return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                confirm?.let { startActivity(it) }
            }
            PackageInstaller.STATUS_SUCCESS -> {}
            else -> {
                val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
                updateNote = getString(R.string.update_failed, message)
                show()
            }
        }
    }

    private fun browsers(): String {
        val records = runCatching { JSONArray(Native.browsers()) }.getOrDefault(JSONArray())
        if (records.length() == 0) return getString(R.string.running) + " " + getString(R.string.no_browser)
        val names = (0 until records.length()).joinToString(", ") {
            val record = records.getJSONObject(it)
            "${record.optString("browser")} ${record.optString("browserVersion")} as ${record.optString("handle")}"
        }
        return getString(R.string.running) + " " + getString(R.string.browsers, names)
    }

    // The addresses agents can use with tabdeputy remote: all of them, as the
    // connection is encrypted (src/mcp_http.rs).
    private fun addresses(): List<String> =
        Native.addresses(true).lines().filter { it.isNotEmpty() }

    private fun read(name: String): String = runCatching { File(filesDir, name).readText().trim() }.getOrDefault("")

    // A new code: delete the saved one and restart, which makes another.
    private fun replace(name: String) {
        File(filesDir, name).delete()
        restartIfRunning()
    }

    private fun restartIfRunning() {
        if (TabdeputyService.running) {
            TabdeputyService.start(this)
            later()
        }
        show()
    }

    // Shows the result of a start or stop once the service has had a moment.
    private fun later() {
        handler.postDelayed({ show() }, 700)
    }

    private fun copy(value: String) {
        if (value.isEmpty()) return
        val clip = ClipData.newPlainText("tabdeputy", value)
        // Keeps the code out of the clipboard preview on Android 13 and later.
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
        getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            Toast.makeText(this, R.string.copied, Toast.LENGTH_SHORT).show()
        }
    }

    private fun askForNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun text(id: Int) = findViewById<TextView>(id)

    private companion object {
        // Where tabdeputy serve writes its certificate's fingerprint (src/tls.rs).
        const val FINGERPRINT = "mcp-fingerprint"
    }
    private fun button(id: Int) = findViewById<Button>(id)
    private fun switch(id: Int) = findViewById<Switch>(id)
}
