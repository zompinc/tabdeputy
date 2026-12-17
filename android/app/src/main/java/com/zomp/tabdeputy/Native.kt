package com.zomp.tabdeputy

/** The Rust side of tabdeputy (src/android.rs), loaded from libtabdeputy.so. */
object Native {
    init {
        System.loadLibrary("tabdeputy")
    }

    /**
     * Starts `tabdeputy serve` with its files in [dataDir], and MCP over HTTPS on
     * [mcpPort] unless it is 0, with unencrypted HTTP too on a VPN if
     * [plainHttp] (on any network if [anyNetwork]). Returns an empty string, or
     * why it failed.
     */
    @JvmStatic external fun start(dataDir: String, port: Int, mcpPort: Int, plainHttp: Boolean, anyNetwork: Boolean): String

    /** Stops `tabdeputy serve`. */
    @JvmStatic external fun stop()

    /** tabdeputy's version, such as `0.2.20+0123abcd`. */
    @JvmStatic external fun version(): String

    /**
     * The addresses an agent on another device can use, one per line: those
     * on a VPN, or with [anyNetwork], all of them.
     */
    @JvmStatic external fun addresses(anyNetwork: Boolean): String

    /** The browsers connected to `tabdeputy serve`, as a JSON array. */
    @JvmStatic external fun browsers(): String

    /**
     * The app in a release's SHA256SUMS ([sums]) if it is newer than this
     * one, as a JSON object with its name, version and sha256; otherwise an
     * empty string.
     */
    @JvmStatic external fun newerApk(sums: String): String
}
