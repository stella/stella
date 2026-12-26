package app.stll.keyboarddictation

import android.app.KeyguardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal object KeyboardPins {
  private const val DURATION_MS = 5 * 60 * 1000L
  private const val MAX_BYTES = 65_536
  private val codeFormat = Regex("[0-9a-fA-F]{64}")
  private val main = Handler(Looper.getMainLooper())

  class Group(
    val name: String,
    val pins: List<String>,
  )

  class Lease(
    val label: String,
    val groups: List<Group>,
    val expiresAt: Long,
  )

  @Volatile private var lease: Lease? = null
  var onChange: (() -> Unit)? = null

  // Early returns refuse malformed input. The sealed format fixes the sizes.
  @Suppress("MagicNumber", "ReturnCount")
  fun open(
    code: String,
    ciphertext: String,
    context: String,
  ): String? {
    if (!codeFormat.matches(code) || ciphertext.length > 87_384) return null
    val key = ByteArray(32) { code.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    return try {
      val sealed = Base64.decode(ciphertext, Base64.NO_WRAP)
      if (sealed.size !in 29..MAX_BYTES) return null
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, sealed, 0, 12))
      cipher.updateAAD(context.toByteArray(Charsets.UTF_8))
      val clear = cipher.doFinal(sealed, 12, sealed.size - 12)
      String(clear, Charsets.UTF_8).also { clear.fill(0) }
    } catch (_: GeneralSecurityException) {
      null
    } catch (_: IllegalArgumentException) {
      null
    } finally {
      key.fill(0)
    }
  }

  private fun unlocked(context: Context): Boolean {
    val manager = context.getSystemService(KeyguardManager::class.java) ?: return false
    return manager.isDeviceSecure && !manager.isDeviceLocked
  }

  // Each early return means that no lease is valid.
  @Suppress("ReturnCount")
  fun active(context: Context): Lease? {
    val current = lease ?: return null
    if (SystemClock.elapsedRealtime() >= current.expiresAt || !unlocked(context)) {
      expire(current)
      return null
    }
    return current
  }

  @Synchronized private fun expire(current: Lease) {
    if (lease === current) clear()
  }

  @Synchronized fun clear() {
    if (lease == null) return
    lease = null
    main.removeCallbacksAndMessages(null)
    main.post {
      onChange?.invoke()
      KeyboardDictationSession.onStatus?.invoke()
    }
  }

  // The IME shares the app process. A process restart always discards the grant.
  // No grant to store returns early as a success, because the old one is cleared.
  // The other early returns refuse a grant that breaks the limits written beside them.
  @Suppress("MagicNumber", "ReturnCount")
  @Synchronized
  fun offer(
    context: Context?,
    json: String?,
  ): Boolean {
    clear()
    if (json == null) return true
    if (context == null || !unlocked(context) || json.length > MAX_BYTES + 1024) return false
    val grant =
      try {
        val input = JSONObject(json)
        val source = input.getJSONArray("groups")
        if (source.length() !in 1..24) return false
        val groups =
          List(source.length()) { index ->
            val group = source.getJSONObject(index)
            val pins = group.getJSONArray("pins")
            if (pins.length() == 0) return false
            Group(group.getString("name"), List(pins.length()) { pins.getString(it) })
          }
        Lease(input.getString("label"), groups, SystemClock.elapsedRealtime() + DURATION_MS)
      } catch (_: JSONException) {
        return false
      }
    lease = grant
    main.post { onChange?.invoke() }
    main.postDelayed({ expire(grant) }, DURATION_MS)
    return true
  }
}
