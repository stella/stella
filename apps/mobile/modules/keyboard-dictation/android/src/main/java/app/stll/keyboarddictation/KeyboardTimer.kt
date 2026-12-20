package app.stll.keyboarddictation

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.UUID

/** An IME tap belongs to one signed-in listener and can be claimed only once. */
object KeyboardTimer {
  enum class Result { STARTED, CHECK_TIMERS, DISCONNECTED }

  private data class Request(
    val id: String,
    val expires: Long,
    val reply: (Result) -> Unit,
    var taken: Boolean = false,
  )

  private val main = Handler(Looper.getMainLooper())
  private var notifyHost: (() -> Unit)? = null
  private var request: Request? = null

  @Synchronized
  fun attach(listener: () -> Unit) {
    notifyHost?.let { detach(it) }
    notifyHost = listener
  }

  @Synchronized
  fun detach(listener: () -> Unit) {
    if (listener !== notifyHost) return
    notifyHost = null
    request?.let { finish(it.id, false) }
  }

  @Synchronized
  fun start(reply: (Result) -> Unit) {
    val notify = notifyHost
    if (notify == null) {
      reply(Result.DISCONNECTED)
      return
    }
    if (request != null) {
      reply(Result.CHECK_TIMERS)
      return
    }
    val id = UUID.randomUUID().toString()
    request = Request(id, SystemClock.elapsedRealtime() + 5000L, reply)
    main.postDelayed({ finish(id, false) }, 30000L)
    notify()
  }

  @Synchronized
  fun take(): String? {
    val pending = request ?: return null
    if (pending.taken) return null
    if (SystemClock.elapsedRealtime() >= pending.expires) {
      finish(pending.id, false)
      return null
    }
    pending.taken = true
    return pending.id
  }

  @Synchronized
  fun finish(id: String, started: Boolean) {
    val pending = request ?: return
    if (pending.id != id) return
    request = null
    val result = when {
      started -> Result.STARTED
      pending.taken -> Result.CHECK_TIMERS
      else -> Result.DISCONNECTED
    }
    main.post { pending.reply(result) }
  }
}
