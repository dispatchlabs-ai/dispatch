package ai.dispatchlabs.wear

import android.Manifest.permission
import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.window.OnBackInvokedDispatcher
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlinx.coroutines.*

private val mint = Color.rgb(147, 242, 206)
private val slate = Color.rgb(37, 49, 54)
private val coral = Color.rgb(255, 125, 127)

abstract class RoundActivity : Activity() {
    protected lateinit var column: LinearLayout
    private val diameter get() = resources.configuration.run { minOf(screenWidthDp, screenHeightDp) }
    private val compact get() = diameter < 210
    protected open fun beforeLayout() {}
    protected fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        beforeLayout()
        column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
        }
        setContentView(column)
        if (!compact) column.addView(ImageView(this).apply {
            setImageResource(R.drawable.voice)
            setColorFilter(mint)
        }, dp(28), dp(28))
        label(agentLabel(), if (compact) 17f else 21f, Color.WHITE).apply {
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
    }

    protected fun label(value: String, size: Float, color: Int) = TextView(this).apply {
        text = value
        textSize = size
        gravity = Gravity.CENTER
        setTextColor(color)
        column.addView(this, dp(minOf(184, diameter * 4 / 5)), LinearLayout.LayoutParams.WRAP_CONTENT)
    }

    protected fun button(row: LinearLayout, title: String, fill: Int, width: Int, action: () -> Unit) =
        Button(this).apply {
            isAllCaps = false
            text = title
            maxLines = 1
            setAutoSizeTextTypeUniformWithConfiguration(11, 15, 1, TypedValue.COMPLEX_UNIT_SP)
            setTextColor(if (fill == slate) Color.WHITE else Color.BLACK)
            setPadding(0, 0, 0, 0)
            background = GradientDrawable().apply {
                cornerRadius = dp(30).toFloat()
                setColor(fill)
            }
            setOnClickListener { action() }
            val limit = diameter * (if (row == column) 50 else 36) / 100
            row.addView(this, LinearLayout.LayoutParams(dp(minOf(width, limit)), dp(48)).apply {
                setMargins(dp(3), if (compact) dp(3) else dp(6), dp(3), 0)
            })
        }
}

/** An explicit tap is required before an ordinary launcher intent can open the microphone. */
class HomeActivity : RoundActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (getSharedPreferences("display", MODE_PRIVATE).contains("label")) {
            label("GPT-Live", 15f, mint)
            button(column, "Talk", mint, 108) {
                startActivity(Intent(this, CallActivity::class.java))
                finish()
            }
        } else {
            label("Connect with the Dispatch setup script", 15f, mint)
        }
    }
}

class CallActivity : RoundActivity() {
    private val ui by lazy { MainScope() }
    private var started = false
    private val launch = SystemClock.elapsedRealtime()
    private lateinit var status: TextView
    private lateinit var mute: Button
    private lateinit var end: Button
    private lateinit var play: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        status = label("Starting…", 15f, mint).apply {
            maxLines = 1
            setAutoSizeTextTypeUniformWithConfiguration(10, 15, 1, TypedValue.COMPLEX_UNIT_SP)
        }
        // Center only horizontally. Vertical centering counts the top margin twice and clips the pills.
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER_HORIZONTAL or Gravity.TOP }
        column.addView(row)
        mute = button(row, getString(R.string.mute), slate, 83) { command(VoiceService.MUTE) }
        end = button(row, getString(R.string.hang_up), coral, 74) { hangUp() }
        play = button(column, "Read text", slate, 97) { command(VoiceService.PLAY) }
        play.visibility = View.GONE
        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { hangUp() }
        if (!getSharedPreferences("display", MODE_PRIVATE).contains("label")) {
            show(CallState("Set up Dispatch", ended = true))
            return
        }
        val required = missingPermissions()
        if (required.isEmpty()) connect() else requestPermissions(required.toTypedArray(), 1)
    }

    private fun missingPermissions() = buildList {
            add(permission.RECORD_AUDIO)
            add(permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 37) add(permission.ACCESS_LOCAL_NETWORK)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }

    override fun beforeLayout() {
        if (getSharedPreferences("display", MODE_PRIVATE).contains("label") &&
            missingPermissions().isEmpty() && !getSystemService(KeyguardManager::class.java)!!.isDeviceLocked) {
            VoiceService.prepare(this, launch)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grants: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grants)
        if (grants.isNotEmpty() && grants.all { it == PackageManager.PERMISSION_GRANTED }) connect()
        else show(CallState("Check permissions", ended = true))
    }

    private fun connect() {
        if (getSystemService(KeyguardManager::class.java)!!.isDeviceLocked) {
            VoiceService.abandon()
            show(CallState("Unlock your watch", ended = true))
            return
        }
        VoiceService.prepare(this, launch)
        if (VoiceService.state.value?.ended == true) VoiceService.state.value = null
        Log.i("DispatchVoice", "Activity at $launch ms")
        val intent = Intent(this, VoiceService::class.java).setAction(VoiceService.START).putExtra("launch", launch)
        try {
            startForegroundService(intent)
        } catch (_: RuntimeException) {
            VoiceService.abandon()
            show(CallState("Check permissions", ended = true))
            return
        }
        started = true
        ui.launch { VoiceService.state.collect { it?.let(::show) } }
    }

    private fun show(state: CallState) {
        if (state.ended && state.status.isEmpty()) {
            finish()
            return
        }
        status.text = state.status
        status.setTextColor(if (state.ended || state.muted) coral else mint)
        mute.visibility = if (state.ended) View.GONE else View.VISIBLE
        mute.setText(if (state.muted) R.string.unmute else R.string.mute)
        end.text = if (state.ended) "Close" else getString(R.string.hang_up)
        play.visibility = if (state.replay || state.reading) View.VISIBLE else View.GONE
        play.text = if (state.reading) "Interrupt" else "Read text"
        if (state.ended) {
            started = false
            ui.launch {
                delay(4000)
                finish()
            }
        }
    }

    private fun command(action: String) {
        if (started) startService(Intent(this, VoiceService::class.java).setAction(action))
    }

    private fun hangUp() {
        command(VoiceService.END)
        started = false
        finish()
    }

    override fun onDestroy() {
        ui.cancel()
        if (isFinishing && VoiceService.state.value?.ended != true) command(VoiceService.END)
        super.onDestroy()
    }
}
