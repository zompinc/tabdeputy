package com.zomp.tabdeputy

import android.content.Context

/** The user's choices, kept between runs. */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    /** The user wants tabdeputy running: start it again after an update. */
    var run: Boolean
        get() = prefs.getBoolean("run", false)
        set(value) = prefs.edit().putBoolean("run", value).apply()

    /** Serve MCP over HTTP, so agents on other devices can connect. */
    var mcp: Boolean
        get() = prefs.getBoolean("mcp", true)
        set(value) = prefs.edit().putBoolean("mcp", value).apply()

    /** Also accept unencrypted MCP connections, on a VPN. */
    var plainHttp: Boolean
        get() = prefs.getBoolean("plainHttp", false)
        set(value) = prefs.edit().putBoolean("plainHttp", value).apply()

    /** With [plainHttp], accept them on any network, not only a VPN. */
    var anyNetwork: Boolean
        get() = prefs.getBoolean("anyNetwork", false)
        set(value) = prefs.edit().putBoolean("anyNetwork", value).apply()
}
