package ai.dispatchlabs.wear

import android.net.Network
import android.net.Uri
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.IOException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.HttpsURLConnection

internal class Rejected(val code: Int) : IOException()

/** Bound to one setup session, origin and private chat. Only SDP and text go to the host. */
internal class Dispatch(account: JSONObject) {
    private val origin = account.getString("origin")
    private val cookie = "__Host-dispatch_session=" + account.getString("token")
    val chat = account.getString("chat")
    @Volatile var network: Network? = null
    private val active = ConcurrentHashMap.newKeySet<HttpsURLConnection>()

    private suspend fun <T> request(
        path: String, payload: JSONObject? = null, read: suspend (HttpsURLConnection) -> T
    ): T = withContext(Dispatchers.IO) {
        val url = URL("$origin/api/chats/${Uri.encode(chat)}$path")
        val wifi = network ?: throw IOException("Offline")
        val connection = wifi.openConnection(url) as HttpsURLConnection
        active.add(connection)
        try {
            ensureActive()
            connection.apply {
                instanceFollowRedirects = false
                useCaches = false
                connectTimeout = 7000
                readTimeout = if (path == "/events") 24000 else 15000
                setRequestProperty("Origin", origin)
                setRequestProperty("Cookie", cookie)
                setRequestProperty("Accept", if (path == "/events") "text/event-stream" else "application/json")
                if (payload != null) {
                    val data = payload.toString().toByteArray()
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setFixedLengthStreamingMode(data.size)
                    outputStream.use { it.write(data) }
                }
            }
            if (connection.responseCode !in 200..299) throw Rejected(connection.responseCode)
            read(connection)
        } finally {
            active.remove(connection)
            connection.disconnect()
        }
    }

    private suspend fun post(path: String, body: JSONObject) = request(path, body) {
        JSONObject(it.inputStream.bufferedReader().use { stream -> stream.readText() })
    }

    suspend fun answer(offer: String, voice: String?) =
        post("/voice", JSONObject().put("sdp", offer).put("voice", voice)).getString("sdp")

    suspend fun submit(id: String, text: String) {
        val payload = JSONObject().put("requestId", id).put("text", "[Live voice] $text")
        // A lost HTTPS acknowledgement may follow admission. Reuse the exact receipt key.
        try {
            post("/messages", payload).getLong("submissionId")
        } catch (e: IOException) {
            if (e is Rejected && e.code < 500) throw e
            delay(900)
            post("/messages", payload).getLong("submissionId")
        }
    }

    suspend fun observe(receive: (JSONObject) -> Unit) = request("/events") { connection ->
        connection.inputStream.bufferedReader().use { lines ->
            var snapshot = false
            while (currentCoroutineContext().isActive) {
                val line = lines.readLine() ?: break
                when {
                    line == "event: failure" -> break
                    line.startsWith("event:") -> snapshot = line == "event: snapshot"
                    snapshot && line.startsWith("data:") -> {
                        val value = JSONObject(line.substringAfter(':'))
                        withContext(Dispatchers.Main) { receive(value) }
                        snapshot = false
                    }
                }
            }
        }
    }

    fun close() {
        network = null
        val pending = active.toList()
        if (pending.isNotEmpty()) kotlin.concurrent.thread {
            pending.forEach { it.disconnect() }
        }
    }
}
