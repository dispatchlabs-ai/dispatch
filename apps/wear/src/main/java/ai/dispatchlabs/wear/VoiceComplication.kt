package ai.dispatchlabs.wear

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.*
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceService
import androidx.wear.watchface.complications.datasource.ComplicationRequest

fun Context.callIntent(): PendingIntent = PendingIntent.getActivity(
    this, 0, Intent(this, CallActivity::class.java), PendingIntent.FLAG_IMMUTABLE
)

class VoiceComplication : ComplicationDataSourceService() {
    override fun onComplicationRequest(request: ComplicationRequest, listener: ComplicationRequestListener) {
        listener.onComplicationData(data(request.complicationType, callIntent()))
    }

    override fun getPreviewData(type: ComplicationType) = data(type, null)

    private fun data(type: ComplicationType, tap: PendingIntent?): ComplicationData? {
        val label = agentLabel()
        val description = PlainComplicationText.Builder(getString(R.string.talk, label)).build()
        val icon = Icon.createWithResource(this, R.drawable.voice)
        val image = MonochromaticImage.Builder(icon).build()
        return when (type) {
            ComplicationType.SHORT_TEXT -> ShortTextComplicationData.Builder(
                PlainComplicationText.Builder(label.take(7)).build(), description
            ).setMonochromaticImage(image).setTapAction(tap).build()
            ComplicationType.LONG_TEXT -> LongTextComplicationData.Builder(description, description)
                .setMonochromaticImage(image).setTapAction(tap).build()
            ComplicationType.MONOCHROMATIC_IMAGE -> MonochromaticImageComplicationData.Builder(image, description)
                .setTapAction(tap).build()
            ComplicationType.SMALL_IMAGE -> SmallImageComplicationData.Builder(
                SmallImage.Builder(icon, SmallImageType.ICON).build(), description
            ).setTapAction(tap).build()
            else -> null
        }
    }
}
