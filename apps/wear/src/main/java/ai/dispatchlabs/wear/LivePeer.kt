package ai.dispatchlabs.wear

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer

/** Keep all signalling and disposal on the main thread, outside WebRTC callbacks. */
internal class LivePeer(
    private val context: Context,
    private val input: FirstWords,
    private val offer: (String) -> Unit,
    private val event: (JSONObject) -> Unit,
    private val reconnecting: (Boolean) -> Unit,
    private val fail: (String) -> Unit
) : PeerConnection.Observer, DataChannel.Observer, SdpObserver {
    private val main = Handler(Looper.getMainLooper())
    private var closed = false
    private var finalized = false
    private var afterClose: (() -> Unit)? = null
    private var audio: JavaAudioDeviceModule? = null
    private var factory: PeerConnectionFactory? = null
    private var source: AudioSource? = null
    private var local: AudioTrack? = null
    private var peer: PeerConnection? = null
    private var channel: DataChannel? = null
    private var offered = false

    private fun post(action: () -> Unit) {
        main.post { if (!closed) action() }
    }

    private fun audioError() = post { fail("Check watch audio") }

    fun start() {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions()
        )
        Logging.enableLogToDebugOutput(Logging.Severity.LS_ERROR)
        val device = JavaAudioDeviceModule.builder(context)
            .setInputSampleRate(48000)
            .setAudioBufferCallback { buffer, _, _, _, _, _ -> input.provide(buffer) }
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(message: String) = audioError()
                override fun onWebRtcAudioRecordStartError(
                    code: JavaAudioDeviceModule.AudioRecordStartErrorCode, message: String
                ) = audioError()
                override fun onWebRtcAudioRecordError(message: String) = audioError()
            })
            .setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
                override fun onWebRtcAudioTrackInitError(message: String) = audioError()
                override fun onWebRtcAudioTrackStartError(
                    code: JavaAudioDeviceModule.AudioTrackStartErrorCode, message: String
                ) = audioError()
                override fun onWebRtcAudioTrackError(message: String) = audioError()
            })
            .createAudioDeviceModule()
        audio = device
        device.setAudioRecordEnabled(false)
        val engine = PeerConnectionFactory.builder().setAudioDeviceModule(device).createPeerConnectionFactory()
        factory = engine
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        }
        val pc = checkNotNull(engine.createPeerConnection(config, this))
        peer = pc
        source = engine.createAudioSource(MediaConstraints())
        local = engine.createAudioTrack("voice", source)
        pc.addTrack(local, listOf("dispatch"))
        channel = pc.createDataChannel("oai-events", DataChannel.Init()).also { it.registerObserver(this) }
        pc.setLocalDescription(this)
    }

    override fun onSetSuccess() = post {
        if (!offered) {
            offered = true
            offer(checkNotNull(peer?.localDescription).description)
        }
    }

    fun answer(sdp: String) {
        peer?.setRemoteDescription(this, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    fun live() {
        input.connected = true
        peer?.getStats { report ->
            val stats = report.statsMap
            val pair = stats.values.firstNotNullOfOrNull { it.members["selectedCandidatePairId"] as? String }
            val localId = stats[pair]?.members?.get("localCandidateId") as? String
            val transport = stats[localId]?.members?.get("networkType") as? String
            if (transport != null) Log.i("DispatchVoice", "Media network $transport")
        }
    }

    fun mute(muted: Boolean, reading: Boolean) {
        input.block(muted || reading)
        audio?.setMicrophoneMute(muted || reading)
        local?.setEnabled(!muted && !reading)
        audio?.setSpeakerMute(reading)
    }

    fun send(json: JSONObject): Boolean {
        val data = ByteBuffer.wrap(json.toString().toByteArray())
        return channel?.state() == DataChannel.State.OPEN && channel?.send(DataChannel.Buffer(data, false)) == true
    }

    override fun onMessage(buffer: DataChannel.Buffer) {
        val bytes = ByteArray(buffer.data.remaining())
        buffer.data.get(bytes)
        main.post {
            val message = runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrNull()
            if (message?.optString("type") == "session.closed") {
                finalized = true
                Log.i("DispatchVoice", "Live close confirmed")
                if (closed) dispose()
            }
            if (!closed) {
                if (message != null) event(message) else fail("Invalid live event")
            }
        }
    }

    override fun onStateChange() = post {
        if (channel?.state() == DataChannel.State.CLOSED) fail("Voice disconnected")
    }

    override fun onConnectionChange(state: PeerConnection.PeerConnectionState) = post {
        when (state) {
            PeerConnection.PeerConnectionState.FAILED, PeerConnection.PeerConnectionState.CLOSED ->
                fail("Audio disconnected")
            PeerConnection.PeerConnectionState.DISCONNECTED -> reconnecting(true)
            PeerConnection.PeerConnectionState.CONNECTED -> reconnecting(false)
            else -> Unit
        }
    }

    fun close(finished: () -> Unit) {
        if (closed) return
        closed = true
        afterClose = finished
        mute(muted = true, reading = true)
        // Stop capture immediately. Keep the event channel until Live confirms finalization.
        if (!finalized && send(JSONObject().put("type", "session.close"))) {
            main.postDelayed({ dispose() }, 5000)
        } else dispose()
    }

    private fun dispose() {
        val finished = afterClose ?: return
        afterClose = null
        if (!finalized && input.connected) Log.w("DispatchVoice", "Live close unconfirmed")
        channel?.unregisterObserver()
        channel?.close()
        channel?.dispose()
        peer?.dispose()
        local?.dispose()
        source?.dispose()
        factory?.dispose()
        audio?.release()
        finished()
    }

    override fun onSetFailure(message: String) = post { fail("Voice setup failed") }
    override fun onCreateFailure(message: String) = onSetFailure(message)
    override fun onCreateSuccess(sdp: SessionDescription) {}
    override fun onBufferedAmountChange(previous: Long) {}
    override fun onSignalingChange(state: PeerConnection.SignalingState) {}
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}
    override fun onIceConnectionReceivingChange(receiving: Boolean) {}
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
    override fun onIceCandidate(candidate: IceCandidate) {}
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
    override fun onAddStream(stream: MediaStream) {}
    override fun onRemoveStream(stream: MediaStream) {}
    override fun onDataChannel(channel: DataChannel) {}
    override fun onRenegotiationNeeded() {}
}
