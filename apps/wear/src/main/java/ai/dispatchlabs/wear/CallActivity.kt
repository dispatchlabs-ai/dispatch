package ai.dispatchlabs.wear

import android.Manifest.permission
import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.text.LineBreaker
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.window.OnBackInvokedDispatcher
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import kotlinx.coroutines.*

private val mint = Color.rgb(147, 242, 206)
private val slate = Color.rgb(37, 49, 54)
private val coral = Color.rgb(255, 125, 127)
private val Context.diameter get() = resources.configuration.run { minOf(screenWidthDp, screenHeightDp) }
private val Context.compact get() = diameter < 210

abstract class RoundActivity : Activity() {
    protected lateinit var column: LinearLayout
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
    }

    protected fun icon() = ImageView(this).apply {
        setImageResource(R.drawable.voice)
        setColorFilter(mint)
    }

    protected fun title(size: Float, width: Int) =
        label(agentLabel(), size, Color.WHITE, width).apply {
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }

    protected fun label(value: String, size: Float, color: Int, width: Int = minOf(184, diameter * 4 / 5)) =
        TextView(this).apply {
            text = value
            textSize = size
            gravity = Gravity.CENTER
            setTextColor(color)
            column.addView(this, dp(width), LinearLayout.LayoutParams.WRAP_CONTENT)
        }

    protected fun button(title: String, fill: Int, action: () -> Unit) =
        Button(this).apply {
            isAllCaps = false
            text = title
            maxLines = 1
            setAutoSizeTextTypeUniformWithConfiguration(9, 15, 1, TypedValue.COMPLEX_UNIT_DIP)
            setTextColor(if (fill == slate) Color.WHITE else Color.BLACK)
            setPadding(dp(4), 0, dp(4), 0)
            background = GradientDrawable().apply {
                cornerRadius = dp(30).toFloat()
                setColor(fill)
            }
            setOnClickListener { action() }
        }
}

/** An explicit tap is required before an ordinary launcher intent can open the microphone. */
class HomeActivity : RoundActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!compact) column.addView(icon(), dp(28), dp(28))
        title(if (compact) 17f else 21f, minOf(184, diameter * 4 / 5))
        if (getSharedPreferences("display", MODE_PRIVATE).contains("label")) {
            label("GPT-Live", 15f, mint)
            val talk = button("Talk", mint) {
                startActivity(Intent(this, CallActivity::class.java))
                finish()
            }
            column.addView(talk, LinearLayout.LayoutParams(dp(minOf(108, diameter / 2)), dp(48)).apply {
                topMargin = dp(if (compact) 3 else 6)
            })
        } else {
            label("Connect with the Dispatch setup script", 15f, mint)
        }
    }
}

private class Captions(context: Context) : ScrollView(context) {
    private val releaseScreen = Runnable { keepScreenOn = false }
    private val words = TextView(context).apply {
        textSize = if (context.compact) 15f else 17f
        setTextColor(Color.WHITE)
        includeFontPadding = false
        breakStrategy = LineBreaker.BREAK_STRATEGY_SIMPLE
        isSaveEnabled = false
    }

    init {
        addView(words)
        visibility = GONE
    }

    fun show(text: String) {
        // The call only appends words. Reflow the new portion and leave older lines alone.
        if (text.length == words.length()) return
        removeCallbacks(releaseScreen)
        if (text.isEmpty()) {
            words.text = ""
            keepScreenOn = false
        } else {
            words.append(text, words.length(), text.length)
            keepScreenOn = true
            postDelayed(releaseScreen, 4000)
        }
        visibility = if (text.isEmpty()) GONE else VISIBLE
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        // Keep whole lines in view at both ends of the scroll range.
        val height = MeasureSpec.getSize(heightMeasureSpec)
        setPadding(0, 0, verticalScrollbarWidth, height % words.lineHeight)
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        // Check the old bottom before laying out the newly arrived words.
        val follow = !canScrollVertically(1)
        super.onLayout(changed, l, t, r, b)
        if (follow) scrollTo(0, words.height)
    }

    fun rotate(lines: Float) = scrollBy(0, (-lines * words.lineHeight).toInt())
}

class CallActivity : RoundActivity() {
    private val ui by lazy { MainScope() }
    private var started = false
    private val launch = SystemClock.elapsedRealtime()
    private lateinit var status: TextView
    private lateinit var captions: Captions
    private lateinit var waveform: ImageView
    private lateinit var mute: Button
    private lateinit var end: Button
    private lateinit var play: Button
    private var controls: CallState? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setRecentsScreenshotEnabled(false)
        column.setPadding(0, dp(diameter / 18), 0, dp(diameter / 4 - 24))
        title(if (compact) 15f else 17f, diameter / 2).includeFontPadding = false
        val statusSize = if (compact) 13 else 14
        status = label("Starting…", statusSize.toFloat(), mint, diameter * 2 / 3).apply {
            maxLines = 1
            includeFontPadding = false
            setAutoSizeTextTypeUniformWithConfiguration(10, statusSize, 1, TypedValue.COMPLEX_UNIT_SP)
        }
        captions = Captions(this)
        waveform = icon().apply { scaleType = ImageView.ScaleType.CENTER }
        column.addView(waveform, LinearLayout.LayoutParams(dp(32), 0, 1f))
        column.addView(captions, LinearLayout.LayoutParams(dp(diameter * 4 / 5), 0, 1f).apply {
            topMargin = dp(2)
            bottomMargin = dp(3)
        })
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER }
        column.addView(row, dp(diameter * 4 / 5), dp(48))
        mute = button(getString(R.string.mute), slate) { command(VoiceService.MUTE) }
        play = button("Read text", slate) { command(VoiceService.PLAY) }.apply {
            if (compact) maxLines = 2
        }
        end = button(getString(R.string.hang_up), coral) { hangUp() }
        fun control(view: Button, weight: Float) {
            row.addView(view, LinearLayout.LayoutParams(dp(48), dp(48), weight).apply {
                setMargins(dp(2), 0, dp(2), 0)
            })
        }
        control(mute, 1f)
        control(play, 2f)
        control(end, 0.5f)
        play.visibility = View.GONE
        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { hangUp() }
        if (!getSharedPreferences("display", MODE_PRIVATE).contains("label")) {
            show(CallState("Set up Dispatch", ended = true))
            return
        }
        val required = missingPermissions()
        if (required.isEmpty()) connect() else requestPermissions(required.toTypedArray(), 1)
    }

    override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean {
        if (captions.isShown && event.action == MotionEvent.ACTION_SCROLL &&
            event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER)) {
            captions.rotate(event.getAxisValue(MotionEvent.AXIS_SCROLL))
            return true
        }
        return super.dispatchGenericMotionEvent(event)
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
        captions.show(state.captions)
        waveform.visibility = if (state.captions.isEmpty()) View.VISIBLE else View.GONE
        val next = state.copy(captions = "")
        if (next == controls) return
        controls = next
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
