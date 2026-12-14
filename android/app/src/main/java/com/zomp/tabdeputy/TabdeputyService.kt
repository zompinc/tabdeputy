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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
        private const val UPDATE_CHANNEL = "update"
        private const val UPDATE_NOTIFICATION = 2

        /** How often a running tabdeputy looks for a newer release. */
        private const val UPDATE_CHECK_MS = 24 * 60 * 60 * 1000L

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
    private val handler = Handler(Looper.getMainLooper())

    // The app is rarely opened once set up, so the service looks for updates
    // and says when there is one.
    private val checkForUpdate = object : Runnable {
        override fun run() {
            Updates.checkSoon { apk -> if (apk != null) handler.post { notifyUpdate(apk) } }
            handler.postDelayed(this, UPDATE_CHECK_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            Settings(this).run = false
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
        settings.run = true
        handler.removeCallbacks(checkForUpdate)
        handler.post(checkForUpdate)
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
        handler.removeCallbacks(checkForUpdate)
        Native.stop()
        running = false
        releaseWakeLock()
        super.onDestroy()
    }

    private fun shutDown() {
        handler.removeCallbacks(checkForUpdate)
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

    private fun notifyUpdate(apk: Updates.Apk) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(UPDATE_CHANNEL, getString(R.string.update_channel), NotificationManager.IMPORTANCE_DEFAULT),
        )
        val open = PendingIntent.getActivity(
            this,
            1,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        manager.notify(
            UPDATE_NOTIFICATION,
            Notification.Builder(this, UPDATE_CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(getString(R.string.update_available, apk.version))
                .setContentText(getString(R.string.update_tap))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build(),
        )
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
