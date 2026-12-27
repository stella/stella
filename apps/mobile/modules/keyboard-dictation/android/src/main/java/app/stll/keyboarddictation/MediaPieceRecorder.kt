package app.stll.keyboarddictation

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import java.io.File

/** One piece recorded with Android's own recorder. */
internal class MediaPieceRecorder private constructor(
  private val recorder: MediaRecorder,
  override val file: File,
) : PieceRecorder {
  override fun amplitude(): Int? =
    try {
      recorder.maxAmplitude
    } catch (_: RuntimeException) {
      null
    }

  override fun stop() {
    try {
      recorder.stop()
    } catch (_: RuntimeException) {
      // Android refuses a recording it calls invalid, one without any audio
      // among them. The file is kept, and its size tells the caller which it was.
    } finally {
      recorder.release()
    }
  }

  companion object {
    /**
     * Null when the microphone does not open.
     *
     * The sampling rate and bit rate sit in the setters that name them.
     */
    @Suppress("MagicNumber")
    fun open(
      context: Context,
      audioSource: Int,
      file: File,
    ): MediaPieceRecorder? {
      val recorder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          MediaRecorder(context)
        } else {
          @Suppress("DEPRECATION")
          MediaRecorder()
        }
      return try {
        recorder.setAudioSource(audioSource)
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
        recorder.setAudioSamplingRate(16_000)
        recorder.setAudioEncodingBitRate(32_000)
        recorder.setAudioChannels(1)
        recorder.setOutputFile(file.absolutePath)
        recorder.prepare()
        recorder.start()
        MediaPieceRecorder(recorder, file)
      } catch (_: Exception) {
        recorder.release()
        file.delete()
        null
      }
    }
  }
}
