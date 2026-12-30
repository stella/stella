package app.stll.keyboarddictation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class KeyboardHapticsTest {
  @Test
  fun restoresTheLastStrengthWithoutStoringOn() {
    val initial = HapticPreference("off", null)
    assertEquals("light", initial.change("on")?.strength)
    val disabled = initial.change("strong")?.change("off")?.change("off")
    assertEquals(HapticPreference("off", "strong"), disabled)
    assertEquals("strong", disabled?.change("on")?.strength)
    assertEquals("light", HapticPreference("off", "invalid").change("on")?.strength)
    assertNull(initial.change("invalid"))
  }
}
