package app.stll.keyboarddictation

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.UUID

/** An IME tap belongs to one signed-in listener and can be claimed only once. */
object KeyboardTimer {
  enum class Control(
    val icon: String,
    val label: Int,
  ) {
    QUICK("⏱︎", R.string.keyboard_timers),
    PAUSE("Ⅱ", R.string.keyboard_pause_timer),
    RESUME("▶︎", R.string.keyboard_resume_timer),
    CHOOSE("↗", R.string.keyboard_timer_choose),
  }

  enum class Result(
    val notice: String,
    val label: Int,
    val next: Control = Control.QUICK,
  ) {
    STARTED("timerStarted", R.string.keyboard_timer_started, Control.PAUSE),
    PAUSED("timerPaused", R.string.keyboard_timer_paused, Control.RESUME),
    RESUMED("timerResumed", R.string.keyboard_timer_resumed, Control.PAUSE),
    CHOOSE("timerChoose", R.string.keyboard_timer_choose, Control.CHOOSE),
    DENIED("timerDenied", R.string.keyboard_timer_denied),
    FAILED("timerFailed", R.string.keyboard_timer_failed),
    OFFLINE("timerOffline", R.string.keyboard_timer_offline),
    CHECK_TIMERS("timerUnknown", R.string.keyboard_timer_unknown),
    DISCONNECTED("timerSetup", R.string.keyboard_timer_setup),
  }

  private data class Request(
    val id: String,
    val expires: Long,
    val reply: (Result) -> Unit,
    var taken: Boolean = false,
  )

  private val main = Handler(Looper.getMainLooper())
  private var notifyHost: (() -> Unit)? = null
  private var request: Request? = null
  private var chooser: String? = null
  private var control = Control.QUICK
  var onChange: (() -> Unit)? = null

  @Synchronized
  fun attach(listener: () -> Unit) {
    notifyHost?.let { detach(it) }
    notifyHost = listener
  }

  @Synchronized
  fun detach(listener: () -> Unit) {
    if (listener !== notifyHost) return
    notifyHost = null
    request?.let { expire(it.id) }
    control = Control.QUICK
    chooser = null
    main.post { onChange?.invoke() }
  }

  @Synchronized
  fun display() = control to (request != null)

  @Synchronized
  fun takeChooser(): String? {
    val link = chooser ?: return null
    chooser = null
    control = Control.QUICK
    return link
  }

  // Milliseconds to claim a tap and to answer it.
  @Suppress("MagicNumber")
  @Synchronized
  fun start(
    expected: Control,
    reply: (Result) -> Unit,
  ) {
    val notify = notifyHost
    if (notify == null) {
      reply(Result.DISCONNECTED)
      return
    }
    if (request != null || expected != control || control == Control.CHOOSE) {
      reply(Result.CHECK_TIMERS)
      return
    }
    val id = UUID.randomUUID().toString()
    request = Request(id, SystemClock.elapsedRealtime() + 5000L, reply)
    main.postDelayed({ expire(id) }, 30000L)
    notify()
  }

  // Each early return means that no request can be taken.
  @Suppress("ReturnCount")
  @Synchronized
  fun take(): String? {
    val pending = request ?: return null
    if (pending.taken) return null
    if (SystemClock.elapsedRealtime() >= pending.expires) {
      expire(pending.id)
      return null
    }
    pending.taken = true
    return pending.id
  }

  @Synchronized
  private fun expire(id: String) {
    val pending = request ?: return
    if (pending.id != id) return
    // An unclaimed tap never reached JS, so its previous target still applies.
    if (pending.taken) control = Control.QUICK
    deliver(pending, if (pending.taken) Result.CHECK_TIMERS else Result.DISCONNECTED)
  }

  // Each early return refuses a stale or incomplete answer.
  @Suppress("ReturnCount")
  @Synchronized
  fun finish(
    id: String,
    notice: String,
    link: String?,
  ): Boolean {
    val pending = request ?: return false
    if (!pending.taken || pending.id != id) return false
    val result = Result.entries.firstOrNull { it.notice == notice }
    if (result == null || (result == Result.CHOOSE && link == null)) {
      expire(id)
      return false
    }
    control = result.next
    chooser = if (result == Result.CHOOSE) link else null
    deliver(pending, result)
    return true
  }

  private fun deliver(
    pending: Request,
    result: Result,
  ) {
    request = null
    main.post {
      onChange?.invoke()
      pending.reply(result)
    }
  }
}
