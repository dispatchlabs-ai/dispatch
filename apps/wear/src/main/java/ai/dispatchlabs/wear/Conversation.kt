package ai.dispatchlabs.wear

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.util.UUID

internal class Conversation(
    context: Context,
    private val scope: CoroutineScope,
    private val web: Dispatch,
    private val peer: LivePeer,
    private val update: () -> Unit,
    private val problem: (String) -> Unit
) {
    data class Reply(val entry: Long, val text: String)
    private data class Fragment(val start: Long, val end: Long, val text: String)
    private val token = UUID.randomUUID().toString()
    private val receipts = mutableSetOf<String>()
    private val fragments = ArrayDeque<Fragment>()
    private val sendLock = Mutex()
    private val cursor = context.getSharedPreferences("played", Context.MODE_PRIVATE)
    private var delivered = cursor.getLong(web.chat, -1L)
    private var history = ""
    private var lastEnd = -1L
    private var contextPending = true
    private var available = emptyList<Reply>()
    private var waiting = 0
    var working = false
        private set
    var observing = false
        private set
    var lastSpeech = 0L
        private set
    var latest: Reply? = null
        private set
    var pending: Reply? = null
        private set
    var warning: String? = null
        private set

    suspend fun watch() {
        var delayMs = 500L
        while (currentCoroutineContext().isActive) {
            try {
                web.observe { snapshot ->
                    observing = true
                    delayMs = 500L
                    receive(snapshot)
                }
            } catch (error: Rejected) {
                if (error.code in listOf(401, 403, 404)) return problem("Check sign-in")
            } catch (_: java.io.IOException) {
                // Reopen the same snapshot stream after a brief network loss.
            }
            observing = false
            update()
            delay(delayMs)
            delayMs = (delayMs * 2).coerceAtMost(5000)
        }
    }

    private fun receive(snapshot: JSONObject) {
        val chat = snapshot.getJSONObject("chat")
        if (chat.getString("id") != web.chat || chat.optString("visibility") != "private") {
            problem("Private chat required")
            return
        }
        val messages = snapshot.getJSONArray("messages")
        val recent = ArrayDeque<String>()
        val replies = mutableListOf<Reply>()
        var last = 0L
        for (i in 0 until messages.length()) {
            val row = messages.getJSONObject(i)
            val entry = row.optString("id").substringBefore(':').toLongOrNull() ?: continue
            last = maxOf(last, entry)
            if (row.optString("provenance") == "runtime" || row.optString("commentary", "").isNotBlank()) continue
            val role = row.optString("role")
            val text = row.optString("text", "")
            val background = row.optBoolean("background")
            if (role == "assistant" && (!background || !row.isNull("author"))) {
                if (!row.isNull("error")) replies.add(Reply(entry, "A request failed. Check the chat."))
                else if (text.isNotBlank()) replies.add(Reply(entry, text.take(800)))
            }
            if ((role == "user" || role == "assistant" && !background) && text.isNotBlank()) {
                recent.addLast("$role: ${text.take(155)}")
                if (recent.size > 4) recent.removeFirst()
            }
        }
        if (delivered < 0) markPlayed(last)
        latest = replies.lastOrNull()
        available = replies.filter { it.entry > delivered }
        pending = available.firstOrNull()
        history = recent.joinToString("\n")
        working = snapshot.optBoolean("running") || snapshot.optInt("queued") > 0
        update()
    }

    fun markPlayed(entry: Long) {
        delivered = maxOf(delivered, entry)
        cursor.edit().putLong(web.chat, delivered).apply()
        pending = available.firstOrNull { it.entry > delivered }
        contextPending = true
    }

    private fun remember(text: String, id: String? = null) {
        peer.send(JSONObject().put("type", "session.thinking.append")
            .put("event_id", UUID.randomUUID().toString()).put("delegation_id", id ?: JSONObject.NULL)
            .put("content", text.take(800)))
    }

    fun transcript(event: JSONObject, user: Boolean) {
        val text = event.optString("delta")
        val start = event.optLong("start_ms")
        val end = event.optLong("end_ms")
        if (text.isNotBlank()) lastSpeech = SystemClock.elapsedRealtime()
        if (user && end > lastEnd) {
            if (contextPending && text.isNotBlank() && history.isNotEmpty()) {
                contextPending = false
                remember("Saved chat history only. Do not read aloud or repeat prior actions.\n$history")
            }
            if (waiting == 0 && start - (fragments.lastOrNull()?.end ?: start) > 3200) fragments.clear()
            fragments.addLast(Fragment(start, end, text))
        } else if (!user && waiting == 0 && text.trim().length > 3) {
            while (fragments.isNotEmpty() && fragments.first().end < start - 1800) fragments.removeFirst()
        }
    }

    fun delegate(event: JSONObject) {
        val delegation = event.optJSONObject("delegation") ?: return
        val id = delegation.optString("id")
        if (delegation.optString("target") != "client" || id.isBlank() || !receipts.add(id)) return
        val cutoff = event.getLong("offset_ms") + 200
        remember("", id)
        waiting++
        scope.launch {
            // Delegation may arrive just before the last transcript fragments.
            delay(420)
            sendLock.withLock {
                if (fragments.isEmpty()) delay(1150)
                val text = buildString {
                    while (fragments.isNotEmpty() && fragments.first().start <= cutoff) {
                        val part = fragments.removeFirst()
                        lastEnd = part.end
                        append(part.text)
                    }
                }.trim()
                waiting--
                if (text.isEmpty()) {
                    warning = "Please repeat"
                } else {
                    try {
                        web.submit("voice-$token-$id", text)
                        warning = null
                        android.util.Log.i("DispatchVoice", "Dispatch accepted")
                        remember("Dispatch accepted this request. Work may still be pending.", id)
                    } catch (_: java.io.IOException) {
                        warning = "Check chat for receipt"
                        remember("Delivery unconfirmed. Ask the user to check the chat.", id)
                    }
                }
                update()
            }
        }
    }
}
