package com.zomp.tabdeputy

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * Runs `tabdeputy serve` in this process for as long as the user wants it, as a
 * foreground service so Android doesn't stop it in the background. Firefox's
 * add-on connects to it on [BROWSER_PORT], and agents on [MCP_PORT].
 */
class TabdeputyService : Service() {
    companion object {
        const val BROWSER_PORT = 47390
        const val MCP_PORT = 47391
        private const val ACTION_STOP = "com.zomp.tabdeputy.STOP"
        private const val CHANNEL = "serve"
        private const val NOTIFICATION = 1

        /** Whether `serve` is running. */
        @Volatile
        var running = false
            private set

        /** Why `serve` last failed to start, if it did. */
        @Volatile
        var error: String? = null
            private set

        /** Starts `serve`, or restarts it with the current settings. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, TabdeputyService::class.java))
        }

        /** Stops `serve`. */
        fun stop(context: Context) {
            context.startService(Intent(context, TabdeputyService::class.java).setAction(ACTION_STOP))
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            shutDown()
            return START_NOT_STICKY
        }
        // Android requires this within seconds of startForegroundService.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION, notification())
        }
        val settings = Settings(this)
        val mcpPort = if (settings.mcp) MCP_PORT else 0
        Thread {
            val failure = Native.start(filesDir.path, BROWSER_PORT, mcpPort, settings.plainHttp, settings.anyNetwork)
            if (failure.isEmpty()) {
                error = null
                running = true
                holdWakeLock()
            } else {
                error = failure
                shutDown()
            }
        }.start()
        // If Android stops the process anyway, it starts this again.
        return START_STICKY
    }

    override fun onDestroy() {
        Native.stop()
        running = false
        releaseWakeLock()
        super.onDestroy()
    }

    private fun shutDown() {
        Native.stop()
        running = false
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // Keeps the CPU on with the screen off, so agents can still be answered.
    private fun holdWakeLock() {
        if (wakeLock == null) {
            val power = getSystemService(PowerManager::class.java)
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tabdeputy:serve").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.release()
        wakeLock = null
    }

    private fun notification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW),
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this,
            0,
            Intent(this, TabdeputyService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(
                Notification.Action.Builder(null, getString(R.string.stop), stop).build(),
            )
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                }
            }
            .build()
    }
}
