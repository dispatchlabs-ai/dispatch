package ai.dispatchlabs.wear

import android.Manifest.permission
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.net.*
import kotlinx.coroutines.*
import org.json.JSONObject
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

class QuestionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (context.getSharedPreferences("display", Context.MODE_PRIVATE).getBoolean("questions", false))
            context.startForegroundService(Intent(context, QuestionService::class.java))
    }
}

/** A read-only stream independent of calls. It never opens a microphone or requests a radio. */
class QuestionService : Service() {
    companion object {
        @Volatile internal var received = 0L
        @Volatile internal var pending = 0
        @Volatile internal var connected = false
        private const val STATUS = "question-stream"
        private const val ALERTS = "questions"
    }

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val manager by lazy { getSystemService(NotificationManager::class.java)!! }
    private val networks by lazy { getSystemService(ConnectivityManager::class.java)!! }
    @Volatile private var stream: HttpsURLConnection? = null
    private var observing = false
    private val changes = object : ConnectivityManager.NetworkCallback() {
        private var current: Network? = null
        override fun onAvailable(network: Network) {
            if (current != null && current != network) stream?.disconnect()
            current = network
        }
        override fun onLost(network: Network) { stream?.disconnect() }
    }

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        // Shell setup and protected system broadcasts may only start an enrolled account.
        if (!getSharedPreferences("display", MODE_PRIVATE).getBoolean("questions", false)) {
            stopSelf()
            return
        }
        manager.createNotificationChannel(NotificationChannel(STATUS, "Question connection",
            NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) })
        manager.createNotificationChannel(NotificationChannel(ALERTS, "Questions",
            NotificationManager.IMPORTANCE_HIGH).apply { enableVibration(true) })
        startForeground(2, Notification.Builder(this, STATUS)
            .setSmallIcon(R.drawable.voice).setContentTitle("Dispatch questions")
            .setContentText("Checking for questions").setOngoing(true).setOnlyAlertOnce(true)
            .setLocalOnly(true).build())
        networks.registerDefaultNetworkCallback(changes)
        observing = true
        scope.launch {
            var retry = 1000L
            while (isActive) {
                try {
                    listen(AccountStore(this@QuestionService).read()) { connected = true; retry = 1000L }
                } catch (_: Exception) {
                    ensureActive()
                } finally {
                    connected = false
                    stream?.disconnect()
                    stream = null
                }
                delay(retry)
                retry = minOf(60000L, retry * 2)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onDestroy() {
        if (observing) networks.unregisterNetworkCallback(changes)
        scope.cancel()
        kotlin.concurrent.thread { stream?.disconnect() }
        manager.activeNotifications.filter { it.id == 3 }.forEach { manager.cancel(it.tag, it.id) }
        received = 0
        pending = 0
        super.onDestroy()
    }

    private suspend fun listen(account: JSONObject, connected: () -> Unit) {
        val origin = account.getString("origin")
        val gateway = account.optString("gateway").takeIf { it.isNotBlank() }?.let(::Gateway)
        val connection = URL("${gateway?.origin ?: origin}/api/questions/events").openConnection() as HttpsURLConnection
        stream = connection
        connection.apply {
            if (gateway != null) sslSocketFactory = gateway.sockets
            instanceFollowRedirects = false
            useCaches = false
            connectTimeout = 15000
            readTimeout = 130000
            setRequestProperty("Origin", origin)
            setRequestProperty("Cookie", "__Host-dispatch_session=" + account.getString("token"))
            setRequestProperty("Accept", "text/event-stream")
        }
        check(connection.responseCode == 200 && connection.contentType.startsWith("text/event-stream"))
        connection.inputStream.bufferedReader().use { reader ->
            var snapshot = false
            while (currentCoroutineContext().isActive) {
                val line = reader.readLine() ?: return
                if (line.startsWith("event:")) snapshot = line == "event: snapshot"
                if (snapshot && line.startsWith("data:")) {
                    val data = JSONObject(line.substringAfter(':')).getJSONArray("questions")
                    val items = (0 until data.length()).map { data.getJSONObject(it) }
                    currentCoroutineContext().ensureActive()
                    showQuestions(account.getString("receipt"), items)
                    connected()
                    snapshot = false
                }
            }
        }
    }

    private fun showQuestions(account: String, items: List<JSONObject>) {
        val prefs = getSharedPreferences("question-history", MODE_PRIVATE)
        val seen = prefs.getStringSet(account, null)
        val current = items.associateBy {
            val identity = listOf(it.getString("chatId"), it.getString("id"), it.getString("text"))
            MessageDigest.getInstance("SHA-256").digest(org.json.JSONArray(identity).toString().toByteArray())
                .joinToString("") { byte -> "%02x".format(byte) }
        }
        if (checkSelfPermission(permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val active = manager.activeNotifications.filter { it.id == 3 }
        active.filter { it.tag !in current }.forEach { manager.cancel(it.tag, it.id) }
        for ((key, question) in current) {
            // First enrollment shows the backlog quietly. Never buzz again on a
            // reconnect, a reordering, a dismissed notification or an app update.
            if (seen != null && key in seen) continue
            val text = question.getString("text")
            val detail = question.optString("recommendation").takeIf { it.isNotBlank() }
            val channel = if (seen == null) STATUS else ALERTS
            manager.notify(key, 3, Notification.Builder(this, channel)
                .setSmallIcon(R.drawable.voice).setContentTitle(agentLabel() + " · Needs input")
                .setContentText(text).setVisibility(Notification.VISIBILITY_PRIVATE)
                .setStyle(Notification.BigTextStyle().bigText(if (detail == null) text else "$text\n\n$detail"))
                .setLocalOnly(true).setOnlyAlertOnce(true).build())
        }
        if (seen == null || !seen.containsAll(current.keys))
            prefs.edit().putStringSet(account, seen.orEmpty() + current.keys).apply()
        received = System.currentTimeMillis()
        pending = items.size
    }
}
