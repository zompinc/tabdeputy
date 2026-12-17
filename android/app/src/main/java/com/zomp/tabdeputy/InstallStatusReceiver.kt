package com.zomp.tabdeputy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build

/**
 * Where Android's package installer reports on an update: it may need the
 * user to confirm, or have failed. Not exported, so only the installer's
 * PendingIntent reaches it, never another app. The app is on screen then,
 * so it may open the confirmation. On success Android stops this process.
 */
class InstallStatusReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION ->
                if (!confirm(context, intent)) {
                    Updates.failure = "the confirmation did not come from the system's installer"
                }
            PackageInstaller.STATUS_SUCCESS -> {}
            else -> Updates.failure = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
        }
    }

    // The installer's own confirmation screen: opened only if it belongs to
    // a system app, so this app never starts something else on another's
    // behalf.
    private fun confirm(context: Context, intent: Intent): Boolean {
        val confirm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        } ?: return false
        val target = context.packageManager.resolveActivity(confirm, PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo?.applicationInfo ?: return false
        if (target.flags and ApplicationInfo.FLAG_SYSTEM == 0) return false
        context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }
}
