package ai.dispatchlabs.wear

import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.util.UUID

internal class Conversation(
    private val scope: CoroutineScope,
    private val web: Dispatch,
    private val peer: LivePeer,
    private val update: () -> Unit,
    private val problem: (String) -> Unit
) {
    private data class Fragment(val start: Long, val end: Long, val text: String)
    private data class Announcement(val id: String, val sent: Long, var acceptedAt: Long? = null)
    private val token = UUID.randomUUID().toString()
    private val receipts = mutableSetOf<String>()
    private val fragments = ArrayDeque<Fragment>()
    private val sendLock = Mutex()
    private val delegations = mutableMapOf<Long, String>()
    private var initialEntry: Long? = null
    private val offered = mutableSetOf<Long>()
    private val parts = ArrayDeque<Reply>()
    private var announcement: Announcement? = null
    private var history = ""
    private var lastEnd = -1L
    private var captionEnd: Long? = null
    private var replies = emptyList<Reply>()
    private var waiting = 0
    var captions = ""
        private set
    var working = false
        private set
    var observing = false
        private set
    var lastSpeech = 0L
        private set
    val latest get() = replies.lastOrNull()
    var saved = false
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
        val chatReplies = ChatReplies(snapshot)
        if (initialEntry == null) {
            initialEntry = chatReplies.lastEntry
            history = chatReplies.history
        }
        replies = chatReplies.replies
        working = chatReplies.working
        update()
    }

    fun readManually(entry: Long) {
        offered.add(entry)
        parts.removeAll { it.entry == entry }
        announcement = null
        saved = false
    }

    // A receipt confirms context injection only. Never replay an uncertain or
    // interrupted announcement. The saved text remains available independently.
    fun accepted(event: JSONObject) {
        val current = announcement ?: return
        if (event.optString("client_event_id") != current.id) return
        current.acceptedAt = event.optLong("end_ms")
        Log.i("DispatchVoice", "Live accepted reply context")
    }

    fun rejected(event: JSONObject): Boolean {
        val id = event.optJSONObject("error")?.optString("client_event_id") ?: return false
        if (announcement?.id != id) return false
        announcement = null
        saved = true
        Log.i("DispatchVoice", "Live declined reply context")
        return true
    }

    fun offerReply(now: Long) {
        val baseline = initialEntry ?: return
        if (waiting > 0 || !observing) return
        announcement?.let {
            if (now - it.sent < 8000) return
            announcement = null
            saved = true
            update()
        }
        // A slow first snapshot may already contain a reply to this call.
        fun Reply.delegation() = delegations[submission] ?: delegations[request]
        if (parts.isEmpty()) {
            val next = replies.firstOrNull {
                it.entry !in offered && (it.entry > baseline || it.delegation() != null)
            } ?: return
            offered.add(next.entry)
            for (part in speechParts(speechText(next.text))) parts.addLast(next.copy(text = part))
        }
        val reply = parts.removeFirst()
        val event = Announcement(UUID.randomUUID().toString(), now)
        val sent = peer.send(JSONObject().put("type", "session.commentary.append")
            .put("event_id", event.id).put("delegation_id", reply.delegation() ?: JSONObject.NULL)
            .put("content", reply.text))
        saved = !sent
        if (sent) announcement = event
        Log.i("DispatchVoice", if (sent) "Offered reply to Live" else "Reply saved in chat")
        update()
    }

    private fun remember(text: String, id: String? = null) {
        peer.send(JSONObject().put("type", "session.thinking.append")
            .put("event_id", UUID.randomUUID().toString()).put("delegation_id", id ?: JSONObject.NULL)
            .put("content", text))
    }

    // Supply call capabilities before speech starts. Even an empty thinking
    // append during delegation cancels Live's pending acknowledgments.
    fun connected() {
        remember("The caller can keep talking and start another topic immediately. " +
            "Independent assignments can run in parallel and finish in any order. " +
            "The agent confirms each actual handoff and result.")
    }

    private fun caption(text: String, start: Long, end: Long) {
        // Deltas can split a word or consist of just the space between words.
        val previous = captionEnd
        val newLine = previous == null || start - previous >= 2000
        if (newLine && text.isBlank()) return
        captions += when {
            !newLine -> text
            captions.isEmpty() -> text.trimStart()
            else -> "\n${text.trimStart()}"
        }
        captionEnd = end
    }

    fun transcript(event: JSONObject, user: Boolean) {
        val text = event.optString("delta")
        val start = event.optLong("start_ms")
        val end = event.optLong("end_ms")
        if (!user) caption(text, start, end)
        if (text.isNotBlank()) {
            if (user) captionEnd = null
            lastSpeech = SystemClock.elapsedRealtime()
            if (!user && start >= (announcement?.acceptedAt ?: Long.MAX_VALUE)) {
                announcement = null
                Log.i("DispatchVoice", "Live output after reply context")
            }
        }
        if (user && end > lastEnd) {
            if (text.isNotBlank() && history.isNotEmpty()) {
                remember("Saved chat history only. Do not read aloud or repeat prior actions.\n$history")
                history = ""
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
                if (text.isEmpty()) {
                    warning = "Please repeat"
                } else {
                    try {
                        val submission = web.submit("voice-$token-$id", text)
                        delegations[submission] = id
                        warning = null
                        Log.i("DispatchVoice", "Dispatch accepted")
                    } catch (_: java.io.IOException) {
                        warning = "Check chat for receipt"
                        remember("Delivery unconfirmed. Ask the user to check the chat.", id)
                    }
                }
                waiting--
                update()
            }
        }
    }
}
