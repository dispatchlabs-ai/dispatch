package ai.dispatchlabs.wear

import android.annotation.SuppressLint
import android.app.*
import android.content.Intent
import android.media.*
import android.net.*
import android.os.*
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import org.json.JSONObject

internal data class CallState(
    val status: String = "Starting…",
    val muted: Boolean = false,
    val reading: Boolean = false,
    val replay: Boolean = false,
    val captions: String = "",
    val ended: Boolean = false
)

class VoiceService : Service() {
    companion object {
        internal val state = MutableStateFlow<CallState?>(null)
        const val START = "start"
        const val MUTE = "mute"
        const val END = "end"
        const val PLAY = "play"
        private const val TAG = "DispatchVoice"
        private const val CHANNEL = "voice"

        // The visible activity starts capture before inflating controls. Keep that same recorder
        // for the foreground service, including through wrist-down and activity recreation.
        private var microphone: FirstWords? = null
        private var claimed = false

        internal fun prepare(context: android.content.Context, launch: Long) {
            if (microphone != null) return
            val vibrator = context.applicationContext.getSystemService(VibratorManager::class.java)
            val input = FirstWords(vibrator?.defaultVibrator, launch)
            microphone = input
            input.start()
            Handler(Looper.getMainLooper()).postDelayed({
                if (microphone === input && !claimed) abandon()
            }, 5000)
        }

        internal fun abandon() {
            if (!claimed) {
                microphone?.close()
                microphone = null
            }
        }
    }

    private val scope = CoroutineScope(Dispatchers.Main.immediate + SupervisorJob() +
        CoroutineExceptionHandler { _, error ->
            Log.e(TAG, "Call failed ${error.javaClass.simpleName}")
            stop("Connection failed")
        })
    private val link = MutableStateFlow<Link?>(null)
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java)!! }
    private val manager by lazy { getSystemService(AudioManager::class.java)!! }
    private val notifications by lazy { getSystemService(NotificationManager::class.java)!! }
    private var focus: AudioFocusRequest? = null
    private var wake: PowerManager.WakeLock? = null
    private var web: Dispatch? = null
    private var conversation: Conversation? = null
    private var reader: ReplyReader? = null
    private var peer: LivePeer? = null
    private var muted = false
    private var started = 0L
    private var ready = 0L
    private var disconnected = 0L
    private var offline = 0L
    private var resumed = 0L
    private var interrupted: Long? = null
    private var stopped = false
    private fun now() = SystemClock.elapsedRealtime()

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(value: Network, capabilities: NetworkCapabilities) {
            if (stopped) return
            val next = Link(value, capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))
            if (link.value == next) return
            Log.i(TAG, if (next.cellular) "Cellular network" else "Wi-Fi network")
            link.value = next
            web?.link = next
            offline = 0
            render()
        }

        override fun onLost(value: Network) {
            if (value != link.value?.network || stopped) return
            link.value = null
            web?.link = null
            offline = now()
            render()
        }
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == START && peer == null && !stopped) {
            started = intent.getLongExtra("launch", now())
            try {
                begin()
            } catch (error: Exception) {
                Log.e(TAG, "Start failed ${error.javaClass.simpleName}")
                stop("Check audio and data")
            }
        } else if (peer == null || stopped) {
            stopSelf()
        } else when (intent?.action) {
            END -> stop("")
            MUTE -> {
                muted = !muted
                peer?.mute(muted, reader?.active == true)
                notifications.notify(1, notification())
                if (!muted) resumed = now()
                Log.i(TAG, if (muted) "Muted" else "Unmuted")
                render()
            }
            PLAY -> {
                if (reader?.active == true) reader?.finish(false)
                else conversation?.latest?.let { readOnDevice(it) }
            }
        }
        return START_NOT_STICKY
    }

    private fun notification(): Notification {
        fun action(name: String, label: Int): Notification.Action {
            val target = Intent(this, VoiceService::class.java).setAction(name)
            val tap = PendingIntent.getService(this, 0, target, PendingIntent.FLAG_IMMUTABLE)
            return Notification.Action.Builder(null, getString(label), tap).build()
        }
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.voice)
            .setContentTitle(agentLabel())
            .setContentText(if (muted) "Microphone muted" else "GPT-Live call")
            .setOngoing(true)
            .setContentIntent(callIntent())
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(action(MUTE, if (muted) R.string.unmute else R.string.mute))
            .addAction(action(END, R.string.hang_up))
            .build()
    }

    @SuppressLint("WakelockTimeout") // Hold through wrist-down until stop(), also called by onDestroy().
    private fun begin() {
        state.value = CallState()
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.app_name), NotificationManager.IMPORTANCE_LOW)
        )
        startForeground(1, notification())
        val input = checkNotNull(microphone)
        claimed = true
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener { if (it < 0) stop("Audio interrupted") }.build()
        check(manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        focus = request
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        wake = getSystemService(PowerManager::class.java)!!.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK, "Dispatch:voice"
        ).apply { acquire() }
        connectivity.requestNetwork(NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), networks, Handler(mainLooper))

        val account = scope.async(Dispatchers.IO) {
            Dispatch(AccountStore(this@VoiceService).read())
        }
        val media = LivePeer(applicationContext, input, { offer ->
            scope.launch {
                val dispatch = try {
                    account.await()
                } catch (_: Exception) {
                    return@launch stop("Set up Dispatch")
                }
                web = dispatch
                dispatch.link = link.first { it != null }
                val chat = Conversation(scope, dispatch, checkNotNull(peer), ::render, ::stop)
                conversation = chat
                launch { chat.watch() }
                try {
                    val answer = dispatch.answer(offer, liveVoice())
                    peer?.answer(answer)
                } catch (error: Rejected) {
                    stop(when (error.code) {
                        401, 403 -> "Check sign-in"
                        429 -> "Live busy or limited"
                        else -> "Live unavailable"
                    })
                } catch (_: java.io.IOException) {
                    stop("Check Wi-Fi or LTE")
                }
            }
        }, ::event, { lost ->
            disconnected = if (lost) now() else 0
            render()
        }, ::stop)
        peer = media
        media.start()
        scope.launch { monitor() }
    }

    private fun event(json: JSONObject) {
        val chat = conversation ?: return
        when (json.optString("type")) {
            "session.started" -> {
                ready = now()
                Log.i(TAG, "GPT-Live ready after ${ready - started} ms")
                chat.connected()
                peer?.live()
            }
            "session.commentary.appended" -> chat.accepted(json)
            "session.input_transcript.delta" -> if (!muted && reader?.active != true) chat.transcript(json, true)
            "session.output_transcript.delta" -> if (reader?.active != true) chat.transcript(json, false)
            "session.delegation.created" -> chat.delegate(json)
            "session.closed" -> return stop("Session ended")
            "error" -> if (!chat.rejected(json)) return stop("Live unavailable")
        }
        render()
    }

    private fun readOnDevice(value: Reply) {
        val player = reader ?: ReplyReader(this) { reply, completed ->
            Log.i(TAG, if (completed) "Device readout complete" else "Device readout interrupted")
            interrupted = if (completed) null else reply.entry
            peer?.mute(muted, false)
            resumed = now()
            render()
        }.also { reader = it }
        conversation?.readManually(value.entry)
        peer?.mute(muted, true)
        player.read(value.copy(text = value.text.take(800)))
        render()
    }

    private fun render() {
        if (stopped) return
        val chat = conversation
        val reading = reader?.active == true
        val status = when {
            reading -> "Device voice"
            muted -> "Muted"
            disconnected != 0L || offline != 0L -> "Reconnecting…"
            microphone?.captured != true -> "Starting…"
            ready == 0L && link.value == null && now() - started > 3000 -> "Finding network…"
            ready == 0L -> "Speak now"
            chat?.warning != null -> chat.warning!!
            chat?.saved == true || interrupted != null && interrupted == chat?.latest?.entry -> "Reply saved"
            chat?.observing != true -> "Connecting chat…"
            chat.working -> "Listening · Working"
            else -> "Listening"
        }
        state.value = CallState(status, muted, reading,
            replay = ready != 0L && chat?.latest != null, captions = chat?.captions.orEmpty())
    }

    private suspend fun monitor() {
        val lock = getSystemService(KeyguardManager::class.java)!!
        while (!stopped) {
            delay(250)
            val time = now()
            if (microphone?.failed == true) return stop("Microphone unavailable")
            val last = maxOf(ready, resumed, conversation?.lastSpeech ?: 0L)
            when {
                lock.isDeviceLocked -> return stop("")
                ready == 0L && time - started > FirstWords.CONNECT_TIMEOUT_MS -> return stop("Check Wi-Fi or LTE")
                disconnected > 0 && time - disconnected > 8000 -> return stop("Audio disconnected")
                offline > 0 && time - offline > 8000 -> return stop("Network lost")
                ready == 0L || reader?.active == true -> render()
                time - last > 1200 && !muted && disconnected == 0L && offline == 0L -> conversation?.offerReply(time)
            }
        }
    }

    private fun stop(reason: String) {
        if (stopped) return
        stopped = true
        wake?.release()
        state.value = CallState(reason, ended = true)
        scope.cancel()
        claimed = false
        abandon()
        reader?.close()
        val releaseNetwork: () -> Unit = {
            runCatching { connectivity.unregisterNetworkCallback(networks) }
        }
        peer?.close(releaseNetwork) ?: releaseNetwork()
        peer = null
        web?.close()
        focus?.let {
            manager.mode = AudioManager.MODE_NORMAL
            manager.abandonAudioFocusRequest(it)
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        Log.i(TAG, "Stopped after ${now() - started} ms $reason")
    }

    override fun onTaskRemoved(rootIntent: Intent?) = stop("")

    override fun onDestroy() {
        stop("")
        super.onDestroy()
    }
}
