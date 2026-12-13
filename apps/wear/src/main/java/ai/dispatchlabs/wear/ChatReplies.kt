package ai.dispatchlabs.wear

import org.json.JSONObject

internal data class Reply(val entry: Long, val text: String, val request: Long?, val submission: Long?)

// The UI keeps the saved text. Live receives public prose only, including in its history.
private val citation = Regex("""(?m)^[ \t]*!?\[[^\]\n]*\]\([^)\n]*\)[ \t]*$""")
private val link = Regex("""!?\[([^\]]*)\]\([^)]*\)""")
private val url = Regex("""(?i)<?(?:https?://|www\.)\S+""")
private val code = Regex("""```[\s\S]*?(?:```|$)""")
private val formatting = Regex("""(?m)^[ \t]*[#>]+\s*|\*\*|__|`""")
private val whitespace = Regex("""\s+""")
private val sentenceEnd = Regex("""[.?!。？！](?=\s)""")

internal fun speechText(text: String): String = text.replace(code, " ").replace(citation, "")
    .replace(link, "$1").replace(url, "").replace(formatting, "")
    .replace(whitespace, " ").trim().ifEmpty { "See the saved reply in chat." }

// Live accepts 500 tokens per append. A UTF-8 byte bound also covers dense text.
internal fun liveExcerpt(text: String): String {
    val bytes = text.toByteArray()
    if (bytes.size <= 480) return text
    val prefix = bytes.decodeToString(0, 440)
    val end = sentenceEnd.findAll(prefix).lastOrNull() ?: return "A longer reply is saved in chat."
    return prefix.take(end.range.last + 1) + " More in chat."
}

/** A finished turn can still be waiting on a worker. Follow its input back to the
 * original request. Only the public assistant message can become speech. */
internal class ChatReplies(snapshot: JSONObject) {
    val replies = mutableListOf<Reply>()
    private val recent = ArrayDeque<Pair<String, String>>()
    val history get() = recent.joinToString("\n") { (role, text) -> "$role: ${speechText(text).take(155)}" }
        .toByteArray().run { decodeToString((size - 400).coerceAtLeast(0)) }
    var lastEntry = 0L
    var working = snapshot.optBoolean("running") || snapshot.optInt("queued") > 0

    init {
        val turns = snapshot.rows("turns").associateBy { it.optLong("entryId") }
        val requests = mutableMapOf<Long, JSONObject>()
        val workers = mutableSetOf<String>()
        for (call in snapshot.rows("toolCalls")) {
            if (call.optString("status") != "completed") continue
            val details = call.optJSONObject("details") ?: continue
            when (call.optString("name")) {
                "message_agent" -> details.optString("to").takeIf { it.isNotBlank() }?.let(workers::add)
                "request_status" -> for (id in details.optString("inputs").split(',')) {
                    id.toLongOrNull()?.let { requests[it] = details }
                }
            }
        }

        var turn: JSONObject? = null
        var waiting = false
        for (row in snapshot.rows("messages")) {
            val entry = row.optString("id").substringBefore(':').toLongOrNull() ?: continue
            lastEntry = maxOf(lastEntry, entry)
            if (row.optString("provenance") == "runtime") continue
            val role = row.optString("role")
            val text = row.optString("text", "")
            if (role == "user") {
                turn = turns[entry]
                if (row.optString("provenance") == "user" && text.isNotBlank()) {
                    remember("user", text.removePrefix("[Live voice] "))
                }
                continue
            }
            if (role != "assistant" || row.optString("commentary", "").isNotBlank()) continue
            val background = row.optBoolean("background")
            if (background && row.isNull("author")) continue
            val input = turn.takeUnless { background }
            val failed = !row.isNull("error")
            if (!failed && (text.isBlank() || input?.optString("status") == "placed")) continue
            val submission = input?.optLong("submissionId")
            val request = requests[submission]
            val status = request?.optString("status")
            val worker = status == "needs_input" && workers.any { request.optString("needsInput").contains(it) }
            waiting = !failed && (status == "active" || worker) &&
                speechText(text.take(800)).none { it == '?' || it == '？' }
            if (waiting) continue
            val answer = if (failed) "A request failed. Check the chat." else text
            replies.add(Reply(entry, answer.take(800), request?.optString("id")?.toLongOrNull(), submission))
            if (!background) remember("assistant", answer)
        }
        working = working || waiting
    }

    private fun remember(role: String, text: String) {
        recent.addLast(role to text.take(800))
        if (recent.size > 4) recent.removeFirst()
    }

    private fun JSONObject.rows(name: String) = sequence {
        val rows = optJSONArray(name) ?: return@sequence
        for (index in 0 until rows.length()) yield(rows.getJSONObject(index))
    }
}
