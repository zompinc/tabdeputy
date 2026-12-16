package com.zomp.tabhand

/** The Rust side of tabhand (src/android.rs), loaded from libtabhand.so. */
object Native {
    init {
        System.loadLibrary("tabhand")
    }

    /**
     * Starts `tabhand serve` with its files in [dataDir], and MCP over HTTPS on
     * [mcpPort] unless it is 0, with unencrypted HTTP too on a VPN if
     * [plainHttp] (on any network if [anyNetwork]). Returns an empty string, or
     * why it failed.
     */
    @JvmStatic external fun start(dataDir: String, port: Int, mcpPort: Int, plainHttp: Boolean, anyNetwork: Boolean): String

    /** Stops `tabhand serve`. */
    @JvmStatic external fun stop()

    /** tabhand's version, such as `0.2.20+0123abcd`. */
    @JvmStatic external fun version(): String

    /**
     * The addresses an agent on another device can use, one per line: those
     * on a VPN, or with [anyNetwork], all of them.
     */
    @JvmStatic external fun addresses(anyNetwork: Boolean): String

    /** The browsers connected to `tabhand serve`, as a JSON array. */
    @JvmStatic external fun browsers(): String
}
