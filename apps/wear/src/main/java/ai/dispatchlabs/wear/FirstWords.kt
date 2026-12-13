package ai.dispatchlabs.wear

import android.annotation.SuppressLint
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Process
import android.os.SystemClock
import java.nio.ByteBuffer
import java.util.concurrent.locks.LockSupport
import kotlin.concurrent.thread
import kotlin.math.abs

/** Start the watch microphone independently of WebRTC, without switching recorders mid-sentence. */
internal class FirstWords(private val vibrator: Vibrator?, private val launch: Long) {
    companion object {
        // A cold watch radio may spend tens of seconds registering with the carrier.
        const val CONNECT_TIMEOUT_MS = 45000
    }

    @Volatile var captured = false
        private set
    @Volatile var failed = false
        private set
    private val silence = ByteArray(960) // 10 ms of 48 kHz mono PCM16
    private val frames = Array((CONNECT_TIMEOUT_MS + 2000) / 10) { ByteArray(silence.size) }
    private val quiet = BooleanArray(frames.size)
    private var head = 0
    private var size = 0
    private var pause = 0
    private var deadline = 0L
    private var blocked = false
    @Volatile private var closed = false
    @Volatile var connected = false

    @SuppressLint("MissingPermission") // Checked before launching the microphone service.
    fun start() = thread(name = "Voice capture") {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        var recorder: AudioRecord? = null
        val bytes = ByteArray(silence.size)
        try {
            recorder = AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(48000).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build())
                .setBufferSizeInBytes(19200).build()
            if (closed) return@thread
            recorder.startRecording()
            var first = true
            while (!closed) {
                check(recorder.read(bytes, 0, bytes.size) == bytes.size)
                if (closed) break
                if (first) {
                    val time = SystemClock.elapsedRealtime()
                    captured = true
                    Log.i("DispatchVoice", "First PCM at $time ms, ${time - launch} ms from activity")
                    vibrator?.vibrate(
                        VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK)
                    )
                    first = false
                }
                enqueue(bytes)
            }
        } catch (_: RuntimeException) {
            if (!closed) failed = true
        } finally {
            bytes.fill(0)
            recorder?.release()
        }
    }

    @Synchronized private fun enqueue(bytes: ByteArray) {
        if (blocked || closed) return
        check(size < frames.size)
        val tail = (head + size) % frames.size
        bytes.copyInto(frames[tail])
        quiet[tail] = quietFrame(bytes)
        size++
    }

    private fun quietFrame(bytes: ByteArray): Boolean {
        for (i in bytes.indices step 2) {
            val sample = (bytes[i + 1].toInt() shl 8) or (bytes[i].toInt() and 255)
            if (abs(sample) >= 190) return false
        }
        return true
    }

    private fun discard() {
        frames[head].fill(0)
        head = (head + 1) % frames.size
        size--
    }

    @Synchronized fun block(value: Boolean) {
        blocked = value
        if (blocked) {
            while (size > 0) discard()
            pause = 0
        }
    }

    // External-input mode has no blocking read inside WebRTC. Pace it at the negotiated 10 ms.
    fun provide(buffer: ByteBuffer): Long {
        val now = System.nanoTime()
        deadline = maxOf(deadline + 10_000_000L, now)
        LockSupport.parkNanos(deadline - now)
        buffer.clear()
        synchronized(this) {
            if (buffer.capacity() != silence.size) {
                failed = true
            } else if (!connected || blocked || size == 0) {
                buffer.put(silence)
            } else {
                // Catch up in quiet gaps, keeping syllables and at least 180 ms of each pause.
                pause = if (quiet[head]) pause + 1 else 0
                if (pause > 18) while (size > 2 && quiet[head]) discard()
                buffer.put(frames[head])
                discard()
            }
        }
        buffer.rewind()
        return deadline
    }

    fun close() {
        closed = true
        block(true)
    }
}
