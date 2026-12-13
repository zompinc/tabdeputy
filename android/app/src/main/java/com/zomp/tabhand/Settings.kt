package com.zomp.tabhand

import android.content.Context

/** The user's choices, kept between runs. */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    /** Serve MCP over HTTP, so agents on other devices can connect. */
    var mcp: Boolean
        get() = prefs.getBoolean("mcp", true)
        set(value) = prefs.edit().putBoolean("mcp", value).apply()

    /** Accept MCP connections on any network, not only Tailscale. */
    var anyNetwork: Boolean
        get() = prefs.getBoolean("anyNetwork", false)
        set(value) = prefs.edit().putBoolean("anyNetwork", value).apply()
}
