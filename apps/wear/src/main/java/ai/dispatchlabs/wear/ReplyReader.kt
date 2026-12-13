package ai.dispatchlabs.wear

import android.content.Context
import android.media.AudioAttributes
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.UUID

/** Play saved words verbatim. Never ask the live model to reconstruct a reply. */
internal class ReplyReader(
    context: Context,
    private val done: (Conversation.Reply, Boolean) -> Unit
) : UtteranceProgressListener() {
    private val main = Handler(Looper.getMainLooper())
    private val preferred = context.getSharedPreferences("display", Context.MODE_PRIVATE).getString("replyVoice", null)
    private val tts = TextToSpeech(context) { status ->
        main.post {
            if (!closed) {
                ready = status == TextToSpeech.SUCCESS && setup()
                speak()
            }
        }
    }
    private var ready: Boolean? = null
    private var id: String? = null
    private var closed = false
    private var reply: Conversation.Reply? = null
    val active get() = reply != null

    private fun setup(): Boolean {
        tts.setOnUtteranceProgressListener(this)
        tts.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        val language = java.util.Locale.getDefault()
        val local = tts.voices.orEmpty().filter {
            !it.isNetworkConnectionRequired && TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features
        }
        val voice = local.find { it.name == preferred } ?: local.filter { it.locale.language == language.language }
            .maxByOrNull { it.quality + if (it.locale.country == language.country) 1000 else 0 }
        return voice != null && tts.setVoice(voice) == TextToSpeech.SUCCESS
    }

    fun read(value: Conversation.Reply) {
        id = UUID.randomUUID().toString()
        reply = value
        armTimeout()
        speak()
    }

    private fun speak() {
        val value = reply ?: return
        if (ready == null) return
        if (ready == false || tts.speak(value.text, TextToSpeech.QUEUE_FLUSH, null, id) == TextToSpeech.ERROR) {
            finish(false)
        }
    }

    private val timeout = Runnable { finish(false) }
    private fun armTimeout() {
        main.removeCallbacks(timeout)
        main.postDelayed(timeout, 8000)
    }

    override fun onStart(utteranceId: String?) = progress(utteranceId)
    override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) = progress(utteranceId)
    private fun progress(value: String?) { main.post { if (id == value && active) armTimeout() } }
    override fun onDone(utteranceId: String?) { main.post { if (id == utteranceId) finish(true) } }
    @Deprecated("Required TTS callback")
    override fun onError(utteranceId: String?) { main.post { if (id == utteranceId) finish(false) } }

    fun finish(complete: Boolean) {
        val value = reply ?: return
        id = null
        reply = null
        main.removeCallbacks(timeout)
        if (!complete) tts.stop()
        done(value, complete)
    }

    fun close() {
        closed = true
        id = null
        reply = null
        main.removeCallbacksAndMessages(null)
        tts.stop()
        tts.shutdown()
    }
}
