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
private val sentenceEnd = Regex("""(?:[?!。？！]|(?<!\d)\.)(?=\s)""")

internal fun speechText(text: String): String = text.replace(code, " ").replace(citation, "")
    .replace(link, "$1").replace(url, "").replace(formatting, "")
    .replace(whitespace, " ").trim().ifEmpty { "See the saved reply in chat." }

// Live accepts 500 tokens per append. A UTF-8 byte bound also covers dense text.
// Prefer complete sentences, then words, and never cut inside a code point.
internal fun speechParts(text: String) = sequence {
    val bytes = text.toByteArray()
    var start = 0
    while (bytes.size - start > 480) {
        var end = start + 480
        while ((bytes[end].toInt() and 0xc0) == 0x80) end--
        val prefix = bytes.decodeToString(start, end)
        val cut = sentenceEnd.findAll(prefix).lastOrNull()?.range?.last?.plus(1)
            ?: prefix.lastIndexOf(' ').takeIf { it > 0 } ?: prefix.length
        val part = prefix.take(cut)
        yield(part)
        start += part.toByteArray().size
        while (start < bytes.size && bytes[start] == ' '.code.toByte()) start++
    }
    if (start < bytes.size) yield(bytes.decodeToString(start))
}

/** Correlate replies with their original requests. Only public assistant text
 * becomes speech, including progress, questions and replies during other work. */
internal class ChatReplies(snapshot: JSONObject) {
    val replies = mutableListOf<Reply>()
    private val recent = ArrayDeque<Pair<String, String>>()
    val history get() = recent.joinToString("\n") { (role, text) -> "$role: ${speechText(text).take(155)}" }
        .toByteArray().run { decodeToString((size - 400).coerceAtLeast(0)) }
    var lastEntry = 0L
    val working = snapshot.optBoolean("running") || snapshot.optInt("queued") > 0 ||
        snapshot.optBoolean("background")

    init {
        val turns = snapshot.rows("turns").associateBy { it.optLong("entryId") }
        val requests = mutableMapOf<Long, Long>()
        for (call in snapshot.rows("toolCalls")) {
            if (call.optString("name") != "request_status" || call.optString("status") != "completed") continue
            val details = call.optJSONObject("details") ?: continue
            val request = details.optString("id").toLongOrNull() ?: continue
            for (id in details.optString("inputs").split(',')) {
                id.toLongOrNull()?.let { requests[it] = request }
            }
        }

        var turn: JSONObject? = null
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
            if (role != "assistant" || row.optString("provenance") != "agent") continue
            val background = row.optBoolean("background")
            val input = turn.takeUnless { background }
            val submission = input?.optLong("submissionId")
            // An empty error entry can be a transient retry on a successful turn.
            val answer = when {
                text.isNotBlank() -> text
                !row.isNull("error") && input?.optString("status") == "unanswered" ->
                    "A request failed. Check the chat."
                else -> continue
            }
            replies.add(Reply(entry, answer, requests[submission], submission))
            if (!background) remember("assistant", answer)
        }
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
