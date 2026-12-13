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

internal data class Link(val network: Network, val cellular: Boolean)

/** Bound to one setup session, origin and private chat. Only SDP and text go to the host. */
internal class Dispatch(account: JSONObject) {
    private val origin = account.getString("origin")
    private val gateway = account.optString("gateway").takeIf { it.isNotBlank() }?.let(::Gateway)
    private val cookie = "__Host-dispatch_session=" + account.getString("token")
    val chat = account.getString("chat")
    @Volatile var link: Link? = null
    private val active = ConcurrentHashMap.newKeySet<HttpsURLConnection>()

    private suspend fun <T> request(
        path: String, payload: JSONObject? = null, read: suspend (HttpsURLConnection) -> T
    ): T = withContext(Dispatchers.IO) {
        val route = link ?: throw IOException("Offline")
        val data = payload?.toString()?.toByteArray()
        fun connect(relay: Gateway?): HttpsURLConnection {
            ensureActive()
            val url = URL("${relay?.origin ?: origin}/api/chats/${Uri.encode(chat)}$path")
            val connection = route.network.openConnection(url) as HttpsURLConnection
            active.add(connection)
            try {
                return connection.apply {
                    if (relay != null) sslSocketFactory = relay.sockets
                    instanceFollowRedirects = false
                    useCaches = false
                    connectTimeout = if (relay == null && gateway != null) 2000 else 10000
                    readTimeout = if (path == "/events") 24000 else 15000
                    setRequestProperty("Origin", origin)
                    setRequestProperty("Cookie", cookie)
                    setRequestProperty("Accept", if (path == "/events") "text/event-stream" else "application/json")
                    if (data != null) {
                        requestMethod = "POST"
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json")
                        setFixedLengthStreamingMode(data.size)
                    }
                    connect()
                }
            } catch (error: Exception) {
                active.remove(connection)
                connection.disconnect()
                throw error
            }
        }
        // Away Wi-Fi can be online without a route to the private host. Only switch
        // destinations before writing a body. Never replay an uncertain Live offer.
        val connection = if (route.cellular) connect(gateway) else try {
            connect(null)
        } catch (error: IOException) {
            connect(gateway ?: throw error)
        }
        try {
            ensureActive()
            if (data != null) connection.outputStream.use { it.write(data) }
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

    suspend fun submit(id: String, text: String): Long {
        val payload = JSONObject().put("requestId", id).put("text", "[Live voice] $text")
        // A lost HTTPS acknowledgement may follow admission. Reuse the exact receipt key.
        return try {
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
        link = null
        val pending = active.toList()
        if (pending.isNotEmpty()) kotlin.concurrent.thread {
            pending.forEach { it.disconnect() }
        }
    }
}
