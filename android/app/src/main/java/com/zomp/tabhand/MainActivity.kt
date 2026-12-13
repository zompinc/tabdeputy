package com.zomp.tabhand

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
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
import java.net.Inet4Address
import java.net.NetworkInterface

/** Starts and stops tabhand, and shows the codes Firefox and agents need. */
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)
        text(R.id.version).text = Native.version()

        switch(R.id.run).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            if (on) {
                askForNotifications()
                TabhandService.start(this)
            } else {
                TabhandService.stop(this)
            }
            later()
        }
        switch(R.id.mcp).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            settings.mcp = on
            restartIfRunning()
        }
        findViewById<CheckBox>(R.id.any_network).setOnCheckedChangeListener { _, on ->
            if (showing) return@setOnCheckedChangeListener
            settings.anyNetwork = on
            restartIfRunning()
        }
        button(R.id.copy_pairing_code).setOnClickListener { copy(read("pairing-code")) }
        button(R.id.copy_token).setOnClickListener { copy(read("mcp-token")) }
        button(R.id.copy_command).setOnClickListener {
            val address = addresses().firstOrNull() ?: "<address>"
            copy(
                "claude mcp add --transport http tabhand http://$address:${TabhandService.MCP_PORT}/mcp " +
                    "--header \"Authorization: Bearer ${read("mcp-token")}\"",
            )
        }
        button(R.id.new_pairing_code).setOnClickListener { replace("pairing-code") }
        button(R.id.new_token).setOnClickListener { replace("mcp-token") }
        button(R.id.battery_settings).setOnClickListener {
            startActivity(Intent(AndroidSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresh)
    }

    override fun onPause() {
        handler.removeCallbacks(refresh)
        super.onPause()
    }

    private fun show() {
        showing = true
        val running = TabhandService.running
        switch(R.id.run).isChecked = running
        switch(R.id.mcp).isChecked = settings.mcp
        findViewById<CheckBox>(R.id.any_network).isChecked = settings.anyNetwork
        findViewById<View>(R.id.mcp_details).visibility = if (settings.mcp) View.VISIBLE else View.GONE
        showing = false

        val error = TabhandService.error
        text(R.id.status).text = when {
            running -> browsers()
            error != null -> getString(R.string.failed, error)
            else -> getString(R.string.stopped)
        }
        text(R.id.pairing_code).text = if (running) read("pairing-code") else getString(R.string.code_after_start)
        text(R.id.token).text = if (running) read("mcp-token") else getString(R.string.code_after_start)
        val addresses = addresses()
        text(R.id.addresses).text = if (addresses.isEmpty()) {
            getString(R.string.no_tailscale)
        } else {
            addresses.joinToString("\n") { "http://$it:${TabhandService.MCP_PORT}/mcp" }
        }
        val power = getSystemService(PowerManager::class.java)
        findViewById<View>(R.id.battery).visibility =
            if (power.isIgnoringBatteryOptimizations(packageName)) View.GONE else View.VISIBLE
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

    // The addresses agents can use: Tailscale's (100.64.0.0/10), or with any
    // network allowed, every outside one. IPv4 only, as tabhand listens on
    // IPv6 only for loopback.
    private fun addresses(): List<String> =
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp }
            .flatMap { it.inetAddresses.toList() }
            .filterIsInstance<Inet4Address>()
            .filter { !it.isLoopbackAddress && !it.isLinkLocalAddress }
            .filter { settings.anyNetwork || tailscale(it) }
            .map { it.hostAddress.orEmpty() }

    private fun tailscale(address: Inet4Address): Boolean {
        val b = address.address
        return b[0].toInt() == 100 && (b[1].toInt() and 0xC0) == 64
    }

    private fun read(name: String): String = runCatching { File(filesDir, name).readText().trim() }.getOrDefault("")

    // A new code: delete the saved one and restart, which makes another.
    private fun replace(name: String) {
        File(filesDir, name).delete()
        restartIfRunning()
    }

    private fun restartIfRunning() {
        if (TabhandService.running) {
            TabhandService.start(this)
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
        val clip = ClipData.newPlainText("tabhand", value)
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
    private fun button(id: Int) = findViewById<Button>(id)
    private fun switch(id: Int) = findViewById<Switch>(id)
}
