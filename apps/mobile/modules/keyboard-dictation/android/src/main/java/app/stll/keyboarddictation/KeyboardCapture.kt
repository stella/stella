package app.stll.keyboarddictation

import java.io.File
import kotlin.math.log10

/** Records one piece of a dictation to a file. */
internal interface PieceRecorder {
  val file: File

  /** The loudest sample since the last reading, or null when the recorder gives none. */
  fun amplitude(): Int?

  /** Ends the recording and releases the microphone. The file shows what was kept. */
  fun stop()
}

/** What a piece holds once its recorder has stopped. */
private sealed interface StoppedPiece {
  data class Recorded(
    val file: File,
  ) : StoppedPiece

  /** Nothing was said, as in a tap too short to hold any audio. */
  data object Silent : StoppedPiece

  /** Something may have been said, and the recorder kept none of it. */
  data object Lost : StoppedPiece
}

/**
 * One dictation's audio, a piece at a time: a piece ends at the first pause
 * once it is long enough, or at its longest, and the next recorder starts the
 * next piece. The functions return the pieces they ended, and the dictation is
 * over once one of them is the last.
 */
internal class KeyboardCapture(
  private val request: Request,
  private val startedAtMs: Long,
  private val openRecorder: (index: Int) -> PieceRecorder?,
) {
  data class Request(
    val jobId: String,
    val language: String,
    val modelId: String?,
    val rules: ChunkRules,
  )

  private class OpenPiece(
    val recorder: PieceRecorder,
    val startedAtMs: Long,
  ) {
    var quietSinceMs: Long? = null
    var speechTicks = 0
    var mayHoldSpeech = false
  }

  private var index = 0
  private var piece: OpenPiece? = null

  /** Starts the next piece. False when the microphone does not open. */
  fun open(now: Long): Boolean {
    piece = openRecorder(index)?.let { OpenPiece(it, now) }
    return piece != null
  }

  fun tick(now: Long): List<CapturedPiece> {
    val current = piece ?: return emptyList()
    listen(current, now)
    val elapsed = now - current.startedAtMs
    val paused = current.quietSinceMs?.let { now - it >= request.rules.pauseMs } ?: false
    return when {
      now - startedAtMs >= request.rules.totalMaxMs -> listOf(finish(now))
      elapsed >= request.rules.maximumMs || (elapsed >= request.rules.minimumMs && paused) -> cut(now)
      else -> emptyList()
    }
  }

  /** Ends the dictation with its last piece. */
  fun finish(now: Long): CapturedPiece {
    val durationMs = elapsed(now)
    return when (val stopped = stop()) {
      is StoppedPiece.Recorded -> captured(durationMs, last = true, file = stopped.file)
      StoppedPiece.Silent -> captured(durationMs, last = true)
      StoppedPiece.Lost -> captured(durationMs, last = true, lost = true)
    }
  }

  /** Drops the dictation. Returns the piece that says so when others were already handed over. */
  fun cancel(): CapturedPiece? {
    val recorder = piece?.recorder
    piece = null
    recorder?.stop()
    recorder?.file?.delete()
    return if (index > 0) captured(durationMs = 0L, last = true).copy(cancelled = true) else null
  }

  private fun cut(now: Long): List<CapturedPiece> {
    val durationMs = elapsed(now)
    val ended =
      when (val stopped = stop()) {
        is StoppedPiece.Recorded -> captured(durationMs, last = false, file = stopped.file)
        StoppedPiece.Silent -> null
        StoppedPiece.Lost -> captured(durationMs, last = false, lost = true)
      }
    if (ended != null) index += 1
    val pieces = listOfNotNull(ended)
    // The person is still speaking, so an end here is marked for them.
    return if (open(now)) pieces else pieces + captured(durationMs = 0L, last = true, lost = true)
  }

  private fun stop(): StoppedPiece {
    val ended = piece ?: return StoppedPiece.Silent
    piece = null
    ended.recorder.stop()
    val file = ended.recorder.file
    val holdsAudio = file.length() > 0L
    if (!ended.mayHoldSpeech || !holdsAudio) file.delete()
    return when {
      !ended.mayHoldSpeech -> StoppedPiece.Silent
      holdsAudio -> StoppedPiece.Recorded(file)
      else -> StoppedPiece.Lost
    }
  }

  private fun listen(
    current: OpenPiece,
    now: Long,
  ) {
    val amplitude = current.recorder.amplitude()
    if (amplitude == null) {
      // Without a level this is neither a pause nor silence.
      current.quietSinceMs = null
      current.mayHoldSpeech = true
      return
    }
    if (decibels(amplitude) <= request.rules.silenceDb) {
      current.speechTicks = 0
      current.quietSinceMs = current.quietSinceMs ?: now
      return
    }
    current.quietSinceMs = null
    current.speechTicks += 1
    if (current.speechTicks >= REQUIRED_SPEECH_TICKS) current.mayHoldSpeech = true
  }

  private fun elapsed(now: Long): Long = piece?.let { (now - it.startedAtMs).coerceAtLeast(0L) } ?: 0L

  private fun captured(
    durationMs: Long,
    last: Boolean,
    file: File? = null,
    lost: Boolean = false,
  ) = CapturedPiece(
    jobId = request.jobId,
    index = index,
    uri = file?.toURI()?.toString(),
    language = request.language,
    modelId = request.modelId,
    durationMs = durationMs,
    last = last,
    lost = lost,
  )

  private companion object {
    // Require consecutive non-silent ticks (>= 300ms) so single key-click or
    // tap transients cannot trigger a hallucinated cloud decode.
    const val REQUIRED_SPEECH_TICKS = 3
    const val FULL_SCALE = 32_767.0
    const val DECIBELS_PER_DECADE = 20.0
    const val NO_SOUND_DB = -120.0

    fun decibels(amplitude: Int): Double {
      if (amplitude <= 0) return NO_SOUND_DB
      return DECIBELS_PER_DECADE * log10(amplitude / FULL_SCALE)
    }
  }
}
