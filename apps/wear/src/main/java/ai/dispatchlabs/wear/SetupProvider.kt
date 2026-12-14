package ai.dispatchlabs.wear

import android.content.*
import android.net.Uri
import android.os.*
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

internal fun Context.agentLabel() =
    getSharedPreferences("display", Context.MODE_PRIVATE).getString("label", null) ?: "Voice"

internal fun Context.liveVoice() = getSharedPreferences("display", Context.MODE_PRIVATE).getString("voice", null)

internal class AccountStore(private val context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "dispatch"))
    private val alias = "dispatch-session"
    private val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key() = keyStore.getKey(alias, null) as? SecretKey
    private fun cipher() = Cipher.getInstance("AES/GCM/NoPadding")

    fun read(): JSONObject {
        val bytes = file.readFully()
        val aes = cipher()
        aes.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        return JSONObject(String(aes.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
    }

    private fun requireOrigin(value: String) {
        val origin = URI(value)
        require(origin.scheme == "https" && origin.host != null && origin.userInfo == null &&
            origin.path.isEmpty() && origin.query == null && origin.fragment == null)
    }

    fun save(payload: ByteArray) {
        val account = JSONObject(String(payload, Charsets.UTF_8))
        requireOrigin(account.getString("origin"))
        // Only a new authenticated setup can select where that session is sent.
        if (account.has("gateway")) {
            requireOrigin(account.getString("gateway"))
            require(Gateway.enrolled())
        }
        require(account.getString("token").matches(Regex("[A-Za-z0-9_-]{32,256}")))
        require(account.getString("chat").isNotBlank())
        val label = account.getString("label").take(32)
        val secret = key() ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
        val aes = cipher()
        aes.init(Cipher.ENCRYPT_MODE, secret)
        val encrypted = aes.iv + aes.doFinal(payload)
        val stream = file.startWrite()
        try {
            stream.write(encrypted)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        context.getSharedPreferences("display", Context.MODE_PRIVATE).edit()
            .putString("label", label).remove("questions").apply()
        context.stopService(Intent(context, QuestionService::class.java))
        ComplicationDataSourceUpdateRequester.create(
            context, ComponentName(context, VoiceComplication::class.java)
        ).requestUpdateAll()
    }
}

// The authorized adb shell writes a single HTTPS session over stdin. Never put it in
// an Intent, an APK, a command argument or an exported readable file.
class SetupProvider : ContentProvider() {
    override fun onCreate() = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        check(Binder.getCallingUid() == Process.SHELL_UID && mode == "w" && uri.path == "/session")
        val pipe = ParcelFileDescriptor.createReliablePipe()
        thread(name = "Dispatch setup") {
            runCatching {
                ParcelFileDescriptor.AutoCloseInputStream(pipe[0]).use {
                    val bytes = it.readNBytes(8193)
                    require(bytes.size <= 8192)
                    AccountStore(requireContext()).save(bytes)
                }
            }
        }
        return pipe[1]
    }

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        check(Binder.getCallingUid() == Process.SHELL_UID)
        if (method == "certificate") {
            val der = Gateway.certificate()
            return Bundle().apply { putString("certificate", der) }
        }
        if (method == "voice" || method == "replyVoice") {
            require(arg == null || if (method == "voice") arg.matches(Regex("[a-z]{2,32}")) else arg.length in 1..128)
            val settings = requireContext().getSharedPreferences("display", Context.MODE_PRIVATE)
            settings.edit().putString(method, arg).apply()
            return Bundle().apply { putString(method, settings.getString(method, null)) }
        }
        if (method == "questions") {
            val context = requireContext()
            val settings = context.getSharedPreferences("display", Context.MODE_PRIVATE)
            if (arg != null) {
                require(arg == "on" || arg == "off")
                val enabled = arg == "on"
                if (enabled) AccountStore(context).read()
                settings.edit().putBoolean("questions", enabled).apply()
                val service = Intent(context, QuestionService::class.java)
                // The shell must start the foreground service itself. A provider
                // in a background process is ineligible on recent Wear OS releases.
                if (!enabled) context.stopService(service)
            }
            return Bundle().apply {
                putBoolean("enabled", settings.getBoolean("questions", false))
                putBoolean("connected", QuestionService.connected)
                putLong("lastSnapshot", QuestionService.received)
                putInt("pending", QuestionService.pending)
            }
        }
        require(method == "receipt")
        val id = runCatching { AccountStore(requireContext()).read().getString("receipt") }.getOrNull()
        return Bundle().apply { putString("receipt", id) }
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?) = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
