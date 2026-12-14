package com.zomp.tabdeputy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Starts tabdeputy again once the app has been updated, from a release or from
 * Play: installing stops the old version's process, service and all.
 */
class UpdatedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED && Settings(context).run) {
            TabdeputyService.start(context)
        }
    }
}
