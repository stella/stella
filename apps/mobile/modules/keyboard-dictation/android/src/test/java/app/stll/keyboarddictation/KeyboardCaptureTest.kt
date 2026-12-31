package app.stll.keyboarddictation

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.URI
import java.nio.file.Files

class KeyboardCaptureTest {
  /** What one recorder hears and leaves behind; `null` amplitude is a recorder that gives no level. */
  private class Take(
    val amplitude: Int? = SPEECH,
    val audio: String = "audio",
  )

  private class FakeRecorder(
    private val take: Take,
    override val file: File,
  ) : PieceRecorder {
    var stopped = false

    init {
      file.writeText(take.audio)
    }

    override fun amplitude(): Int? = take.amplitude

    override fun stop() {
      stopped = true
    }
  }

  private val folder = Files.createTempDirectory("keyboard-capture").toFile()
  private val recorders = mutableListOf<FakeRecorder>()

  /** One recorder per take, then a microphone that does not open. */
  private fun capture(vararg takes: Take) =
    KeyboardCapture(
      KeyboardCapture.Request(
        jobId = "job",
        language = "cs",
        modelId = "model",
        rules =
          ChunkRules(
            minimumMs = 1_000L,
            maximumMs = 2_000L,
            silenceDb = -45.0,
            pauseMs = 300L,
            totalMaxMs = 5_000L,
          ),
      ),
      startedAtMs = 0L,
    ) { index ->
      takes.getOrNull(recorders.size)?.let { take ->
        FakeRecorder(take, File(folder, "$index.m4a")).also(recorders::add)
      }
    }

  /** Ticks until `untilMs`, or until the dictation ends by itself. */
  private fun KeyboardCapture.record(untilMs: Long): List<CapturedPiece> {
    assertTrue(open(0L))
    val pieces = mutableListOf<CapturedPiece>()
    for (now in TICK_MS..untilMs step TICK_MS) {
      pieces += tick(now)
      if (pieces.lastOrNull()?.last == true) break
    }
    return pieces
  }

  private fun CapturedPiece.audio(): String? = uri?.let { File(URI(it)).readText() }

  @Test
  fun `pieces come in spoken order and the last one ends the dictation`() {
    val capture = capture(Take(audio = "one"), Take(audio = "two"), Take(audio = "three"))
    val pieces = capture.record(untilMs = 4_500L) + capture.finish(4_500L)
    assertEquals(listOf("one", "two", "three"), pieces.map { it.audio() })
    assertEquals(listOf(0, 1, 2), pieces.map { it.index })
    assertEquals(listOf(false, false, true), pieces.map { it.last })
    assertEquals(listOf(2_000L, 2_000L, 500L), pieces.map { it.durationMs })
    assertTrue(pieces.none { it.lost })
    assertTrue(recorders.all { it.stopped })
  }

  @Test
  fun `a piece without audio keeps its place and is marked`() {
    val capture = capture(Take(), Take(audio = ""), Take())
    val pieces = capture.record(untilMs = 4_500L) + capture.finish(4_500L)
    assertEquals(listOf(0, 1, 2), pieces.map { it.index })
    assertEquals(listOf(false, true, false), pieces.map { it.lost })
    assertNull(pieces[1].uri)
  }

  @Test
  fun `a last piece without audio is marked`() {
    val capture = capture(Take(audio = ""))
    assertEquals(emptyList<CapturedPiece>(), capture.record(untilMs = 1_500L))
    val last = capture.finish(1_500L)
    assertTrue(last.last)
    assertTrue(last.lost)
  }

  @Test
  fun `a dictation that ends at a cut ends with a marked piece`() {
    val pieces = capture(Take(audio = "one")).record(untilMs = 4_500L)
    assertEquals(listOf("one", null), pieces.map { it.audio() })
    assertEquals(listOf(false, true), pieces.map { it.last })
    assertEquals(listOf(false, true), pieces.map { it.lost })
    assertEquals(listOf(0, 1), pieces.map { it.index })
  }

  @Test
  fun `audio recorded without a level is kept and is no pause`() {
    val capture = capture(Take(amplitude = null, audio = "one"), Take())
    val pieces = capture.record(untilMs = 1_900L)
    assertEquals(emptyList<CapturedPiece>(), pieces)
    assertEquals("one", capture.finish(1_900L).audio())
  }

  @Test
  fun `a tap too short to hold audio is silent`() {
    val capture = capture(Take(audio = ""))
    assertTrue(capture.open(0L))
    val last = capture.finish(50L)
    assertTrue(last.last)
    assertFalse(last.lost)
    assertNull(last.uri)
  }

  @Test
  fun `silence is dropped and takes no place`() {
    val capture = capture(Take(amplitude = 0), Take(audio = "one"))
    val pieces = capture.record(untilMs = 1_900L) + capture.finish(1_900L)
    assertEquals(listOf("one"), pieces.map { it.audio() })
    assertEquals(0, pieces.single().index)
    assertFalse(pieces.single().lost)
  }

  @Test
  fun `a cancelled dictation deletes the piece under way and releases those handed over`() {
    val capture = capture(Take(), Take())
    assertEquals(1, capture.record(untilMs = 2_500L).size)
    val marker = capture.cancel()
    assertEquals(true, marker?.cancelled)
    assertTrue(recorders.all { it.stopped })
    assertArrayEquals(arrayOf("0.m4a"), folder.list())
  }

  @Test
  fun `a dictation cancelled in its first piece hands nothing over`() {
    val capture = capture(Take())
    assertEquals(emptyList<CapturedPiece>(), capture.record(untilMs = 500L))
    assertNull(capture.cancel())
    assertArrayEquals(emptyArray<String>(), folder.list())
  }

  @Test
  fun `the longest dictation ends by itself with every piece`() {
    val pieces = capture(Take(), Take(), Take()).record(untilMs = 9_000L)
    assertEquals(5_000L, pieces.sumOf { it.durationMs })
    assertTrue(pieces.last().last)
    assertTrue(pieces.none { it.lost })
  }

  private companion object {
    const val SPEECH = 20_000
    const val TICK_MS = 100L
  }
}
