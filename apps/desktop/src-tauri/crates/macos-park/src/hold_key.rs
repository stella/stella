//! Watches one modifier key held on its own, for hold-to-talk dictation.
//!
//! A listen-only event tap at the session level receives modifier changes
//! (`flagsChanged`) and nothing else: it never sees what is typed, password
//! fields included, and it returns every event unchanged. (fn has a second
//! tap, below, on only around its own presses.) It is created only
//! once stella has Accessibility access, which dictation already asks for to
//! type its text, so macOS never asks for Input Monitoring; until then the
//! listener waits.
//!
//! Left and right share one `CGEventFlags` bit, so a side is matched by the
//! keycode each `flagsChanged` event carries, and the other side by the
//! per-side bits the event's flags also carry; fn is matched by its flag.
//! The listener reports a press made while another modifier is down, and
//! another key changing while the key is held, saying whether it was a
//! modifier, for the caller to tell a shortcut from a dictation.
//!
//! The tap cannot see the C in Command-C. Instead, the listener reads how
//! many keys have gone down in the session so far: a count that needs no
//! permission and names no key. It reads it each time the hold key changes
//! and every [`POLL_SECONDS`] while the key is down, so a shortcut typed on
//! the key discards the dictation at once, before its start sound. If the
//! count moved while the key was held, a key was typed on it, and that is
//! reported as another key that is not a modifier. Presses of the keys dictation takes
//! through its own shortcuts while the key is down (Escape, Space) are in
//! that count too, so the caller counts them ([`ClaimedPresses`]) and they
//! are taken off it.
//!
//! After fn is released on its own, macOS sends one more key, Globe
//! ([`GLOBE_KEYCODE`]), and acts on it as the system's globe key setting
//! says: by default it opens the emoji picker, which takes the focus from
//! the field being dictated into. So for fn a second tap drops that key and
//! returns every other event unchanged. It must receive key presses to do
//! so; it is on only while fn is down and for [`GLOBE_WAIT`] after
//! ([`GlobeWatch`]), and reads nothing of them but whether they are Globe.
//!
//! macOS disables a tap that is slow to answer or that user input disables.
//! The listener re-enables it at once and checks it every second in case a
//! disable went unseen. A tap that will not come back on is replaced by a
//! new one, after 5, 10, 20 and 40 seconds and then every minute, and the
//! old one is invalidated ([`TapHealth`]). A hold the tap was off for may
//! have missed a key or a release, so it is reported as interrupted, with
//! the release if the key is up by then.

use std::{
  cell::Cell,
  ffi::c_void,
  ptr::NonNull,
  sync::{
    Arc,
    atomic::{AtomicBool, AtomicU32, Ordering},
  },
  thread,
  time::{Duration, Instant},
};

use objc2_core_foundation::{
  CFMachPort, CFNumber, CFPreferencesCopyAppValue, CFRetained, CFRunLoop, CFString,
  kCFRunLoopCommonModes, kCFRunLoopDefaultMode,
};
use objc2_core_graphics::{
  CGEvent, CGEventField, CGEventFlags, CGEventMask, CGEventSource,
  CGEventSourceStateID, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
  CGEventTapProxy, CGEventType,
};

use crate::hold_key_edges::{HoldEdge, HoldKey, OtherCode, OtherKey};

/// How long the run loop waits before the stop flag and the tap are checked.
const TICK_SECONDS: f64 = 1.0;
/// How often the count of key presses is read while the key is down.
const POLL_SECONDS: f64 = 0.02;
/// How long a listener without Accessibility access waits before it tries
/// to create the tap again.
const RETRY: Duration = Duration::from_secs(1);
/// How long a tap may stay off before a new one replaces it, by how many
/// replacements came before; the last one repeats.
const REBUILD_AFTER: [Duration; 5] = [
  Duration::from_secs(5),
  Duration::from_secs(10),
  Duration::from_secs(20),
  Duration::from_secs(40),
  Duration::from_secs(60),
];
/// A tap that stays on this long starts the replacements over.
const HEALTHY: Duration = Duration::from_secs(60);

/// The key macOS sends after fn is released on its own. Carbon's list of key
/// codes does not name it.
const GLOBE_KEYCODE: i64 = 179;
/// How long after fn is released the Globe key may still come.
const GLOBE_WAIT: Duration = Duration::from_millis(250);

/// Whether the tap that drops the Globe key is on. Pure: `now` is any
/// monotonic time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GlobeWatch {
  Off,
  /// fn is down.
  Held,
  /// fn went up: the Globe key may come until then.
  Released {
    until: Duration,
  },
}

impl GlobeWatch {
  fn next(self, held: bool, now: Duration) -> Self {
    if held {
      return Self::Held;
    }
    match self {
      Self::Held => Self::Released {
        until: now.saturating_add(GLOBE_WAIT),
      },
      Self::Released { until } if now < until => self,
      Self::Off | Self::Released { .. } => Self::Off,
    }
  }

  const fn on(self) -> bool {
    match self {
      Self::Held | Self::Released { .. } => true,
      Self::Off => false,
    }
  }
}

/// What to do with the tap after a check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
  Keep,
  /// It stayed off past its wait: invalidate it and create a new one.
  Rebuild,
}

/// Decides when a tap that will not come back on is replaced. Pure: `now`
/// is any monotonic time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct TapHealth {
  /// Replacements since the last tap that stayed healthy.
  rebuilds: usize,
  /// When the current tap was created.
  since: Duration,
  /// When the current tap was last seen on.
  last_on: Duration,
}

impl TapHealth {
  /// A new tap exists from `now`.
  const fn created(&mut self, now: Duration) {
    self.since = now;
    self.last_on = now;
  }

  /// The tap was checked at `now` and found on or, re-enabling failed, off.
  fn check(&mut self, on: bool, now: Duration) -> Verdict {
    if on {
      self.last_on = now;
      if now.saturating_sub(self.since) >= HEALTHY {
        self.rebuilds = 0;
      }
      return Verdict::Keep;
    }
    let wait = REBUILD_AFTER[self.rebuilds.min(REBUILD_AFTER.len() - 1)];
    if now.saturating_sub(self.last_on) < wait {
      return Verdict::Keep;
    }
    self.rebuilds += 1;
    Verdict::Rebuild
  }
}

/// The modifier keycodes that count as another key while the hold key is
/// down: both sides of Command, Shift, Option and Control, and fn. Caps Lock
/// does not count.
const MODIFIER_KEYCODES: [i64; 9] = [54, 55, 56, 58, 59, 60, 61, 62, 63];

/// `kVK_CapsLock`.
const CAPS_LOCK_KEYCODE: i64 = 57;

/// What another key a `flagsChanged` event names is. Typed keys never reach
/// the tap; an unknown keycode names no other key.
fn other_code(keycode: i64) -> Option<OtherCode> {
  if MODIFIER_KEYCODES.contains(&keycode) {
    Some(OtherCode::Modifier)
  } else if keycode == CAPS_LOCK_KEYCODE {
    Some(OtherCode::Lock)
  } else {
    None
  }
}

/// The keycodes of the modifiers besides fn, Caps Lock included: a
/// `flagsChanged` event for one of them is that key changing, even when fn's
/// flag is set, so it is never fn going down.
const NOT_FN_KEYCODES: [i64; 9] = [54, 55, 56, 57, 58, 59, 60, 61, 62];
/// A keyless `flagsChanged` event (e.g. from Mission Control or trackpad
/// gestures) carries keycode 0; it never represents a real Fn press or release.
const KEYLESS_MODIFIER_KEYCODE: i64 = 0;

/// `kVK_Escape` and `kVK_Space`: the keys a dictation may take through its
/// own shortcuts while the hold key is down. While one is down, a press it
/// added to the count may not be counted as taken yet.
const CLAIMABLE_KEYCODES: [u16; 2] = [53, 49];

/// The modifiers that make a press part of a shortcut, fn included. The hold
/// key's own flag is taken out when it is matched.
const OTHER_MODIFIERS: CGEventFlags = CGEventFlags::MaskShift
  .union(CGEventFlags::MaskControl)
  .union(CGEventFlags::MaskAlternate)
  .union(CGEventFlags::MaskCommand)
  .union(CGEventFlags::MaskSecondaryFn);

/// The per-side bits of the left modifiers in an event's raw flags
/// (`NX_DEVICELCTLKEYMASK`, `NX_DEVICELALTKEYMASK`, `NX_DEVICELCMDKEYMASK`).
const LEFT_CONTROL_SIDE: u64 = 0x01;
const LEFT_OPTION_SIDE: u64 = 0x20;
const LEFT_COMMAND_SIDE: u64 = 0x08;

impl HoldKey {
  /// `kVK_Function`, `kVK_RightOption`, `kVK_RightCommand`,
  /// `kVK_RightControl`; None for a key macOS does not have.
  const fn keycode(self) -> Option<i64> {
    match self {
      Self::Fn => Some(63),
      Self::RightOption => Some(61),
      Self::RightCommand => Some(54),
      Self::RightControl => Some(62),
      Self::ControlWindows => None,
    }
  }

  const fn flag(self) -> CGEventFlags {
    match self {
      Self::Fn => CGEventFlags::MaskSecondaryFn,
      Self::RightOption => CGEventFlags::MaskAlternate,
      Self::RightCommand => CGEventFlags::MaskCommand,
      Self::RightControl | Self::ControlWindows => CGEventFlags::MaskControl,
    }
  }

  /// The per-side bit of the left key that shares this key's flag; 0 for fn.
  const fn other_side(self) -> u64 {
    match self {
      Self::Fn => 0,
      Self::RightOption => LEFT_OPTION_SIDE,
      Self::RightCommand => LEFT_COMMAND_SIDE,
      Self::RightControl | Self::ControlWindows => LEFT_CONTROL_SIDE,
    }
  }
}

/// What the `flagsChanged` events mean for one key. Pure, so the matching is
/// tested without a tap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Matcher {
  key: HoldKey,
  keycode: i64,
  held: bool,
  /// The session's count of key presses when the hold began, or when a key
  /// typed during it was last reported.
  key_downs: u32,
}

impl Matcher {
  const fn new(key: HoldKey, keycode: i64) -> Self {
    Self {
      key,
      keycode,
      held: false,
      key_downs: 0,
    }
  }

  /// One `flagsChanged` event, with the session's count of key presses read
  /// as it arrived. At most two edges: another key, then the release.
  /// - Press: the key's own down edge, its keycode arriving with its flag
  ///   set (fn: its flag set on an event that is not another modifier's,
  ///   since fn reaches some keyboards' events under other codes). It is part
  ///   of a shortcut when another modifier is down, the other side of the
  ///   same key included.
  /// - Release: the key's keycode arrives again, or its flag is clear on any
  ///   event while held, which also covers a missed release.
  /// - Another modifier's keycode while held is another key, a modifier; a
  ///   count of key presses that moved since the press is another key that
  ///   is not, reported instead.
  fn feed(
    &mut self,
    keycode: i64,
    flags: CGEventFlags,
    key_downs: u32,
  ) -> Vec<HoldEdge> {
    let flag = self.key.flag();
    let flag_set = flags.contains(flag);
    if self.key == HoldKey::Fn && keycode == KEYLESS_MODIFIER_KEYCODE {
      return if self.held {
        self.typed_since_press(key_downs).into_iter().collect()
      } else {
        Vec::new()
      };
    }
    if self.held {
      let mut edges: Vec<HoldEdge> =
        self.typed_since_press(key_downs).into_iter().collect();
      // Our side went up while the other side still holds the shared flag.
      let side_released = self.key != HoldKey::Fn && keycode == self.keycode;
      if !flag_set || side_released {
        self.held = false;
        edges.push(HoldEdge::Up);
      } else if edges.is_empty()
        && keycode != self.keycode
        && let Some(edge) = other_code(keycode).and_then(OtherCode::edge)
      {
        edges.push(edge);
      }
      return edges;
    }
    if !flag_set || !self.goes_down_with(keycode) {
      return Vec::new();
    }
    self.held = true;
    self.key_downs = key_downs;
    let others = flags & OTHER_MODIFIERS & !flag;
    let other_side = (flags.0 & self.key.other_side()) != 0;
    vec![HoldEdge::Down {
      others_held: !others.is_empty() || other_side,
    }]
  }

  /// Whether an event for `keycode` with the key's flag set is the key
  /// going down.
  fn goes_down_with(&self, keycode: i64) -> bool {
    match self.key {
      HoldKey::Fn => {
        keycode != KEYLESS_MODIFIER_KEYCODE && !NOT_FN_KEYCODES.contains(&keycode)
      }
      HoldKey::RightOption
      | HoldKey::RightCommand
      | HoldKey::RightControl
      | HoldKey::ControlWindows => keycode == self.keycode,
    }
  }

  /// Another key, if keys went down since the press or the last report.
  fn typed_since_press(&mut self, key_downs: u32) -> Option<HoldEdge> {
    if key_downs == self.key_downs {
      return None;
    }
    self.key_downs = key_downs;
    Some(HoldEdge::OtherKey(OtherKey::NonModifier))
  }

  /// Between events while the key is held, with the session's count of key
  /// presses now: another key once one was typed since the press. Waits
  /// while a key dictation may take is down (`claimable_down`), until its
  /// shortcut has counted it.
  fn poll(&mut self, key_downs: u32, claimable_down: bool) -> Option<HoldEdge> {
    if !self.held || claimable_down {
      return None;
    }
    self.typed_since_press(key_downs)
  }

  /// After the tap was off, from the flags, whether the key itself is down
  /// and the count of key presses now. A hold in progress may have missed a
  /// key or a release, so it is reported as interrupted (another key, not a
  /// modifier), with
  /// the release if the key is up now. A press missed meanwhile is not
  /// reported, so a dictation never starts halfway through a hold.
  fn resync(
    &mut self,
    flags_now: CGEventFlags,
    key_down_now: bool,
    key_downs: u32,
  ) -> Vec<HoldEdge> {
    if !self.held {
      return Vec::new();
    }
    self.key_downs = key_downs;
    // The other side can hold the shared flag; the key's own state says
    // whether our side is still down.
    let released = !flags_now.contains(self.key.flag())
      || (self.key != HoldKey::Fn && !key_down_now);
    let mut edges = vec![HoldEdge::OtherKey(OtherKey::NonModifier)];
    if released {
      self.held = false;
      edges.push(HoldEdge::Up);
    }
    edges
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HoldKeyUnsupported;

/// How many presses dictation's own shortcuts took, counted by the caller as
/// each one arrives. Shared with the listener thread.
#[derive(Debug, Clone, Default)]
pub struct ClaimedPresses(Arc<AtomicU32>);

impl ClaimedPresses {
  pub fn count(&self) {
    self.0.fetch_add(1, Ordering::SeqCst);
  }

  fn get(&self) -> u32 {
    self.0.load(Ordering::SeqCst)
  }
}

/// The session's count of key presses without those dictation's shortcuts
/// took: what moves only when a key is typed by hand. Both counts wrap.
const fn typed_presses(key_downs: u32, claimed: u32) -> u32 {
  key_downs.wrapping_sub(claimed)
}

/// Listens while it lives. Dropping it stops the listener within a second;
/// no edge is reported after the drop.
pub struct HoldKeyListener {
  stop: Arc<AtomicBool>,
  claimed: ClaimedPresses,
}

impl HoldKeyListener {
  /// Where the caller counts each press its shortcuts take.
  pub fn claimed_presses(&self) -> ClaimedPresses {
    self.claimed.clone()
  }
}

impl Drop for HoldKeyListener {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::SeqCst);
  }
}

/// Starts listening for `key` on a thread of its own. `on_edge` runs on that
/// thread and must return quickly: a slow tap is disabled by macOS.
/// `on_listening` says whether the tap exists, false while Accessibility
/// access is missing.
pub fn listen_for_hold_key(
  key: HoldKey,
  on_edge: impl Fn(HoldEdge) + Send + 'static,
  on_listening: impl Fn(bool) + Send + 'static,
) -> Result<HoldKeyListener, HoldKeyUnsupported> {
  let keycode = key.keycode().ok_or(HoldKeyUnsupported)?;
  let stop = Arc::new(AtomicBool::new(false));
  let thread_stop = Arc::clone(&stop);
  let claimed = ClaimedPresses::default();
  let thread_claimed = claimed.clone();
  thread::Builder::new()
    .name("dictation-hold-key".to_string())
    .spawn(move || {
      // Built on the thread: the tap pointer it holds never leaves it.
      let context = Context {
        matcher: Cell::new(Matcher::new(key, keycode)),
        tap: Cell::new(None),
        globe_tap: Cell::new(None),
        globe_watch: Cell::new(GlobeWatch::Off),
        started: Instant::now(),
        stop: thread_stop,
        claimed: thread_claimed,
        on_edge: Box::new(on_edge),
      };
      run(&context, &on_listening);
    })
    .map_err(|_spawn_failed| HoldKeyUnsupported)?;
  Ok(HoldKeyListener { stop, claimed })
}

/// The system's own setting for the globe (fn) key, `AppleFnUsageType` in
/// `com.apple.HIToolbox`, as stored: `None` while it was never changed. The
/// system acts on it when fn is pressed on its own, except while a listener
/// for fn drops the Globe key.
pub fn globe_key_usage() -> Option<i64> {
  let value = CFPreferencesCopyAppValue(
    &CFString::from_static_str("AppleFnUsageType"),
    &CFString::from_static_str("com.apple.HIToolbox"),
  )?;
  value.downcast::<CFNumber>().ok()?.as_i64()
}

/// What the tap callback reads. Owned by the listener thread, which is the
/// only thread the callback runs on.
struct Context {
  matcher: Cell<Matcher>,
  /// The tap while it exists, for the callback to re-enable it.
  tap: Cell<Option<NonNull<CFMachPort>>>,
  /// The tap that drops the Globe key while it exists; only for fn.
  globe_tap: Cell<Option<NonNull<CFMachPort>>>,
  globe_watch: Cell<GlobeWatch>,
  started: Instant,
  stop: Arc<AtomicBool>,
  claimed: ClaimedPresses,
  on_edge: Box<dyn Fn(HoldEdge)>,
}

impl Context {
  fn stopped(&self) -> bool {
    self.stop.load(Ordering::SeqCst)
  }

  fn emit(&self, edges: Vec<HoldEdge>) {
    for edge in edges {
      if self.stopped() {
        return;
      }
      (self.on_edge)(edge);
    }
  }

  fn feed(&self, keycode: i64, flags: CGEventFlags) {
    let mut matcher = self.matcher.get();
    let edges = matcher.feed(keycode, flags, self.typed_presses());
    self.matcher.set(matcher);
    // Before the caller hears of the press: a tap of fn can be short.
    self.watch_globe();
    self.emit(edges);
  }

  /// Turns the tap that drops the Globe key on or off as fn's state asks,
  /// and back on if macOS turned it off. Whether it is as asked.
  fn watch_globe(&self) -> bool {
    let Some(tap) = self.globe_tap.get() else {
      return true;
    };
    // SAFETY: the pointer is set only while `serve` holds the tap alive.
    let tap = unsafe { tap.as_ref() };
    let watch = self
      .globe_watch
      .get()
      .next(self.held(), self.started.elapsed());
    self.globe_watch.set(watch);
    if CGEvent::tap_is_enabled(tap) == watch.on() {
      return true;
    }
    CGEvent::tap_enable(tap, watch.on());
    CGEvent::tap_is_enabled(tap) == watch.on()
  }

  /// Reads the count of key presses while the key is held.
  fn poll(&self) {
    let mut matcher = self.matcher.get();
    if !matcher.held {
      return;
    }
    let claimable_down = CLAIMABLE_KEYCODES.iter().any(|&keycode| {
      CGEventSource::key_state(CGEventSourceStateID::CombinedSessionState, keycode)
    });
    let edge = matcher.poll(self.typed_presses(), claimable_down);
    self.matcher.set(matcher);
    self.emit(edge.into_iter().collect());
  }

  fn held(&self) -> bool {
    self.matcher.get().held
  }

  /// Turns the tap back on if macOS turned it off, then reports the hold it
  /// interrupted, if any. Whether the tap is on.
  fn ensure_enabled(&self, tap: &CFMachPort) -> bool {
    if CGEvent::tap_is_enabled(tap) {
      return true;
    }
    CGEvent::tap_enable(tap, true);
    if !CGEvent::tap_is_enabled(tap) {
      return false;
    }
    self.resync();
    true
  }

  /// A shortcut's press reaches the window server's count before its
  /// handler counts it, so a modifier change in between still reads as a
  /// typed key: a dictation discarded, never text typed.
  fn typed_presses(&self) -> u32 {
    typed_presses(key_downs(), self.claimed.get())
  }

  /// Reports the hold a tap that was off interrupted, from the key's state
  /// now.
  fn resync(&self) {
    let mut matcher = self.matcher.get();
    let key_down_now = u16::try_from(matcher.keycode).is_ok_and(|keycode| {
      CGEventSource::key_state(CGEventSourceStateID::CombinedSessionState, keycode)
    });
    let edges = matcher.resync(
      CGEventSource::flags_state(CGEventSourceStateID::CombinedSessionState),
      key_down_now,
      self.typed_presses(),
    );
    self.matcher.set(matcher);
    self.emit(edges);
  }
}

/// How many keys have gone down in this login session: a count, not which
/// keys, read without any permission.
fn key_downs() -> u32 {
  CGEventSource::counter_for_event_type(
    CGEventSourceStateID::CombinedSessionState,
    CGEventType::KeyDown,
  )
}

/// Why `serve` returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Served {
  /// The listener stopped, or the tap could not be added to the run loop.
  Ended,
  /// The tap stayed off: a new one replaces it.
  Replace,
}

fn run(context: &Context, on_listening: &dyn Fn(bool)) {
  let mut health = TapHealth::default();
  let mut listening = None;
  let mut replacing = false;
  while !context.stopped() {
    let Some(taps) = Taps::create(context) else {
      if listening != Some(false) {
        listening = Some(false);
        on_listening(false);
      }
      thread::sleep(RETRY);
      continue;
    };
    health.created(context.started.elapsed());
    if listening != Some(true) {
      listening = Some(true);
      on_listening(true);
    }
    if replacing {
      // The old tap was off: a key or a release may have gone unseen.
      context.resync();
    }
    let served = serve(context, &taps, &mut health);
    replacing = served == Served::Replace;
    // Leaving with the key still down: the caller hears no release, but it
    // drops a stopped listener's edges anyway.
    if !context.stopped() && !replacing {
      on_listening(false);
      listening = Some(false);
    }
  }
}

/// The taps a listener needs, created and replaced together.
struct Taps {
  modifiers: CFRetained<CFMachPort>,
  /// Drops the Globe key; only for fn.
  globe: Option<CFRetained<CFMachPort>>,
}

impl Taps {
  /// None unless every tap the key needs was created.
  fn create(context: &Context) -> Option<Self> {
    // Without Accessibility access, creating a keyboard tap would make macOS
    // ask for Input Monitoring, which stella never asks for: wait instead.
    if !crate::accessibility_trusted() {
      return None;
    }
    let modifiers = create_modifier_tap(context)?;
    let globe = match context.matcher.get().key {
      HoldKey::Fn => {
        let Some(globe) = create_globe_tap() else {
          modifiers.invalidate();
          return None;
        };
        Some(globe)
      }
      HoldKey::RightOption
      | HoldKey::RightCommand
      | HoldKey::RightControl
      | HoldKey::ControlWindows => None,
    };
    Some(Self { modifiers, globe })
  }

  fn invalidate(&self) {
    self.modifiers.invalidate();
    if let Some(globe) = &self.globe {
      globe.invalidate();
    }
  }
}

/// The tap that drops the Globe key. macOS creates a tap on; it is turned
/// off at once, until fn goes down.
fn create_globe_tap() -> Option<CFRetained<CFMachPort>> {
  let mask: CGEventMask = (1 << CGEventType::KeyDown.0) | (1 << CGEventType::KeyUp.0);
  // SAFETY: `on_key_event` matches the callback signature and reads no user
  // info.
  let tap = unsafe {
    CGEvent::tap_create(
      CGEventTapLocation::SessionEventTap,
      CGEventTapPlacement::HeadInsertEventTap,
      CGEventTapOptions::Default,
      mask,
      Some(on_key_event),
      std::ptr::null_mut(),
    )
  }?;
  CGEvent::tap_enable(&tap, false);
  Some(tap)
}

fn create_modifier_tap(context: &Context) -> Option<CFRetained<CFMachPort>> {
  let mask: CGEventMask = 1 << CGEventType::FlagsChanged.0;
  // SAFETY: `on_event` matches the callback signature, and `context` outlives
  // the tap: `serve` invalidates it before returning, and the context lives
  // until the thread ends.
  unsafe {
    CGEvent::tap_create(
      CGEventTapLocation::SessionEventTap,
      CGEventTapPlacement::HeadInsertEventTap,
      CGEventTapOptions::ListenOnly,
      mask,
      Some(on_event),
      std::ptr::from_ref(context).cast_mut().cast::<c_void>(),
    )
  }
}

/// Runs the taps until the listener stops or one stays off too long, and
/// invalidates them either way.
fn serve(context: &Context, taps: &Taps, health: &mut TapHealth) -> Served {
  let tap: &CFMachPort = &taps.modifiers;
  let globe_tap = taps.globe.as_deref();
  let sources: Option<Vec<_>> = std::iter::once(tap)
    .chain(globe_tap)
    .map(|port| CFMachPort::new_run_loop_source(None, Some(port), 0))
    .collect();
  let (Some(sources), Some(run_loop)) = (sources, CFRunLoop::current()) else {
    taps.invalidate();
    return Served::Ended;
  };
  // SAFETY: the run loop mode constants are immutable statics of
  // CoreFoundation, valid for the life of the process.
  let (common, default) = unsafe { (kCFRunLoopCommonModes, kCFRunLoopDefaultMode) };
  context.tap.set(Some(NonNull::from(tap)));
  context.globe_tap.set(globe_tap.map(NonNull::from));
  for source in &sources {
    run_loop.add_source(Some(source), common);
  }
  CGEvent::tap_enable(tap, true);
  let mut served = Served::Ended;
  while !context.stopped() {
    let tick = if context.globe_watch.get().on() || context.held() {
      POLL_SECONDS
    } else {
      TICK_SECONDS
    };
    // Back after each event too, so a press starts the polling at once.
    CFRunLoop::run_in_mode(default, tick, true);
    context.poll();
    let modifiers_on = context.ensure_enabled(tap);
    // After the check above, which may find that fn went up.
    let globe_as_asked = context.watch_globe();
    let on = modifiers_on && globe_as_asked;
    if health.check(on, context.started.elapsed()) == Verdict::Rebuild {
      served = Served::Replace;
      break;
    }
  }
  CGEvent::tap_enable(tap, false);
  if let Some(globe_tap) = globe_tap {
    CGEvent::tap_enable(globe_tap, false);
  }
  for source in &sources {
    run_loop.remove_source(Some(source), common);
  }
  taps.invalidate();
  context.tap.set(None);
  context.globe_tap.set(None);
  served
}

/// Drops the Globe key and returns every other event unchanged.
unsafe extern "C-unwind" fn on_key_event(
  _proxy: CGEventTapProxy,
  kind: CGEventType,
  event: NonNull<CGEvent>,
  _user_info: *mut c_void,
) -> *mut CGEvent {
  // macOS also reports here that it turned the tap off: not a key.
  if kind == CGEventType::KeyDown || kind == CGEventType::KeyUp {
    // SAFETY: the event is valid for the duration of the callback.
    let event_ref = unsafe { event.as_ref() };
    let keycode =
      CGEvent::integer_value_field(Some(event_ref), CGEventField::KeyboardEventKeycode);
    if keycode == GLOBE_KEYCODE {
      return std::ptr::null_mut();
    }
  }
  event.as_ptr()
}

/// Returns every event unchanged: the tap only listens.
unsafe extern "C-unwind" fn on_event(
  _proxy: CGEventTapProxy,
  kind: CGEventType,
  event: NonNull<CGEvent>,
  user_info: *mut c_void,
) -> *mut CGEvent {
  // SAFETY: `user_info` is the listener thread's `Context`, which outlives
  // the tap (see `create_tap`); the callback runs only on that thread, from
  // its run loop.
  let context = unsafe { &*user_info.cast::<Context>().cast_const() };
  if kind == CGEventType::TapDisabledByTimeout
    || kind == CGEventType::TapDisabledByUserInput
  {
    if let Some(tap) = context.tap.get() {
      // SAFETY: the pointer is set only while `serve` holds the tap alive.
      // One that stays off is replaced at the next check in `serve`.
      context.ensure_enabled(unsafe { tap.as_ref() });
    }
  } else if kind == CGEventType::FlagsChanged {
    // SAFETY: the event is valid for the duration of the callback.
    let event_ref = unsafe { event.as_ref() };
    let keycode =
      CGEvent::integer_value_field(Some(event_ref), CGEventField::KeyboardEventKeycode);
    context.feed(keycode, CGEvent::flags(Some(event_ref)));
  }
  event.as_ptr()
}

#[cfg(test)]
mod tests {
  use super::*;

  const NONE: CGEventFlags = CGEventFlags::empty();
  /// The per-side bits of right Option and right Command.
  const RIGHT_OPTION_SIDE: u64 = 0x40;
  const RIGHT_COMMAND_SIDE: u64 = 0x10;
  /// No key typed: the count of key presses stays put.
  const COUNT: u32 = 7;
  const DOWN_ALONE: HoldEdge = HoldEdge::Down { others_held: false };
  const DOWN_IN_A_CHORD: HoldEdge = HoldEdge::Down { others_held: true };
  /// A key typed on the hold key, or one the tap may have missed.
  const TYPED: HoldEdge = HoldEdge::OtherKey(OtherKey::NonModifier);

  fn matcher(key: HoldKey) -> Matcher {
    Matcher::new(key, key.keycode().unwrap_or_default())
  }

  fn with_sides(flags: CGEventFlags, sides: u64) -> CGEventFlags {
    CGEventFlags(flags.0 | sides)
  }

  #[test]
  fn the_globe_key_is_watched_for_from_the_press_until_it_can_no_longer_come() {
    let released = Duration::from_millis(80);
    let held = GlobeWatch::Off.next(true, Duration::ZERO);
    assert!(held.on());

    let after = held.next(false, released);
    assert!(after.on(), "it comes after the release");
    let last = released + GLOBE_WAIT;
    assert!(after.next(false, last - Duration::from_millis(1)).on());
    assert_eq!(after.next(false, last), GlobeWatch::Off);

    // The second press of a double tap keeps it on, and its release waits
    // anew.
    let second = after.next(true, released + Duration::from_millis(100));
    assert_eq!(second, GlobeWatch::Held);
    assert!(second.next(false, last).next(false, last).on());
  }

  #[test]
  fn no_key_is_watched_while_fn_stays_up() {
    for millis in 0..1_000 {
      let now = Duration::from_millis(millis);
      assert_eq!(GlobeWatch::Off.next(false, now), GlobeWatch::Off);
    }
  }

  #[test]
  fn fn_press_and_release() {
    let mut fn_key = matcher(HoldKey::Fn);

    assert_eq!(
      fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT),
      [DOWN_ALONE]
    );
    assert_eq!(fn_key.feed(63, NONE, COUNT), [HoldEdge::Up]);
  }

  #[test]
  fn a_keyless_flags_change_never_presses_or_releases_fn() {
    let mut fn_key = matcher(HoldKey::Fn);

    assert_eq!(fn_key.feed(0, CGEventFlags::MaskSecondaryFn, COUNT), []);
    assert_eq!(
      fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT),
      [DOWN_ALONE]
    );
    assert_eq!(fn_key.feed(0, NONE, COUNT), []);
    assert_eq!(fn_key.feed(0, CGEventFlags::MaskSecondaryFn, COUNT), []);
    assert_eq!(fn_key.feed(63, NONE, COUNT), [HoldEdge::Up]);
  }

  #[test]
  fn the_left_side_does_not_count_for_the_right() {
    let mut right = matcher(HoldKey::RightOption);
    let left_down = with_sides(CGEventFlags::MaskAlternate, LEFT_OPTION_SIDE);

    assert_eq!(right.feed(58, left_down, COUNT), []);
    assert_eq!(right.feed(58, NONE, COUNT), []);
    assert_eq!(
      right.feed(
        61,
        with_sides(CGEventFlags::MaskAlternate, RIGHT_OPTION_SIDE),
        COUNT
      ),
      [DOWN_ALONE]
    );
  }

  #[test]
  fn a_press_while_the_other_side_is_down_is_a_chord() {
    let mut right = matcher(HoldKey::RightOption);
    let left_down = with_sides(CGEventFlags::MaskAlternate, LEFT_OPTION_SIDE);

    right.feed(58, left_down, COUNT);
    assert_eq!(
      right.feed(61, with_sides(left_down, RIGHT_OPTION_SIDE), COUNT),
      [DOWN_IN_A_CHORD]
    );
  }

  #[test]
  fn releasing_our_side_while_the_other_holds_the_flag_is_a_release() {
    let mut right = matcher(HoldKey::RightCommand);

    right.feed(54, CGEventFlags::MaskCommand, COUNT);
    assert_eq!(
      right.feed(55, CGEventFlags::MaskCommand, COUNT),
      [HoldEdge::OtherKey(OtherKey::Modifier)]
    );
    assert_eq!(
      right.feed(54, CGEventFlags::MaskCommand, COUNT),
      [HoldEdge::Up]
    );
  }

  #[test]
  fn a_press_with_another_modifier_down_is_a_chord() {
    let mut fn_key = matcher(HoldKey::Fn);

    assert_eq!(
      fn_key.feed(
        63,
        CGEventFlags::MaskSecondaryFn | CGEventFlags::MaskShift,
        COUNT
      ),
      [DOWN_IN_A_CHORD]
    );
  }

  #[test]
  fn a_press_with_fn_down_is_a_chord() {
    let mut command = matcher(HoldKey::RightCommand);

    assert_eq!(
      command.feed(
        54,
        with_sides(
          CGEventFlags::MaskCommand | CGEventFlags::MaskSecondaryFn,
          RIGHT_COMMAND_SIDE
        ),
        COUNT
      ),
      [DOWN_IN_A_CHORD]
    );
  }

  #[test]
  fn another_modifier_while_held_is_reported() {
    let mut control = matcher(HoldKey::RightControl);

    control.feed(62, CGEventFlags::MaskControl, COUNT);
    assert_eq!(
      control.feed(
        56,
        CGEventFlags::MaskControl | CGEventFlags::MaskShift,
        COUNT
      ),
      [HoldEdge::OtherKey(OtherKey::Modifier)]
    );
  }

  #[test]
  fn a_key_typed_while_held_is_reported_before_the_release() {
    let mut command = matcher(HoldKey::RightCommand);

    command.feed(54, CGEventFlags::MaskCommand, COUNT);
    // Command-C: the C is counted, never seen.
    assert_eq!(command.feed(54, NONE, COUNT + 1), [TYPED, HoldEdge::Up]);
  }

  #[test]
  fn a_key_typed_while_held_is_reported_on_the_next_modifier_change() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    assert_eq!(
      fn_key.feed(
        56,
        CGEventFlags::MaskSecondaryFn | CGEventFlags::MaskShift,
        COUNT + 2
      ),
      [TYPED]
    );
    assert_eq!(fn_key.feed(63, NONE, COUNT + 2), [HoldEdge::Up]);
  }

  #[test]
  fn keys_typed_before_the_press_do_not_count() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    fn_key.feed(63, NONE, COUNT);
    assert_eq!(
      fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT + 5),
      [DOWN_ALONE]
    );
    assert_eq!(fn_key.feed(63, NONE, COUNT + 5), [HoldEdge::Up]);
  }

  #[test]
  fn a_press_a_dictation_shortcut_took_is_not_a_typed_key() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, typed_presses(COUNT, 0));
    // Escape went down and its shortcut counted it.
    assert_eq!(
      fn_key.feed(63, NONE, typed_presses(COUNT + 1, 1)),
      [HoldEdge::Up]
    );
    fn_key.feed(
      63,
      CGEventFlags::MaskSecondaryFn,
      typed_presses(COUNT + 1, 1),
    );
    // Escape and a typed key; both counts wrap.
    assert_eq!(
      fn_key.feed(63, NONE, typed_presses(COUNT + 3, 2)),
      [TYPED, HoldEdge::Up]
    );
    assert_eq!(typed_presses(1, u32::MAX), 2);
  }

  #[test]
  fn a_count_that_wraps_still_moved() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, u32::MAX);
    assert_eq!(fn_key.feed(63, NONE, 0), [TYPED, HoldEdge::Up]);
  }

  #[test]
  fn a_modifier_changing_while_the_fn_flag_is_set_is_not_an_fn_press() {
    let mut fn_key = matcher(HoldKey::Fn);
    let fn_and_shift = CGEventFlags::MaskSecondaryFn | CGEventFlags::MaskShift;

    // fn already down when listening began, or its flag carried by another
    // key: Shift and Caps Lock changing say nothing about fn.
    assert_eq!(fn_key.feed(56, fn_and_shift, COUNT), []);
    assert_eq!(fn_key.feed(56, CGEventFlags::MaskSecondaryFn, COUNT), []);
    assert_eq!(
      fn_key.feed(
        57,
        CGEventFlags::MaskSecondaryFn | CGEventFlags::MaskAlphaShift,
        COUNT
      ),
      []
    );
    assert_eq!(fn_key.feed(63, NONE, COUNT), []);
    // The next real press counts, also under a code other than fn's own.
    assert_eq!(
      fn_key.feed(179, CGEventFlags::MaskSecondaryFn, COUNT),
      [DOWN_ALONE]
    );
  }

  #[test]
  fn a_key_typed_while_held_is_reported_before_the_next_modifier_change() {
    let mut option = matcher(HoldKey::RightOption);

    assert_eq!(option.poll(COUNT + 1, false), None, "not held yet");
    option.feed(61, CGEventFlags::MaskAlternate, COUNT);
    assert_eq!(option.poll(COUNT, false), None);
    // Option-1: reported at the next poll, once.
    assert_eq!(option.poll(COUNT + 1, false), Some(TYPED));
    assert_eq!(option.poll(COUNT + 1, false), None);
    assert_eq!(option.feed(61, NONE, COUNT + 1), [HoldEdge::Up]);
  }

  #[test]
  fn polling_waits_while_a_key_dictation_may_take_is_down() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    // Escape is down, its shortcut has not counted it yet.
    assert_eq!(fn_key.poll(COUNT + 1, true), None);
    // Counted by the time it is up: nothing was typed.
    assert_eq!(fn_key.poll(COUNT, false), None);
    // Space down and never taken (no shortcut claims it): typed once up.
    assert_eq!(fn_key.poll(COUNT + 1, true), None);
    assert_eq!(fn_key.poll(COUNT + 1, false), Some(TYPED));
  }

  /// A seeded generator, so every run checks the same sequences.
  struct SplitMix(u64);

  impl SplitMix {
    fn below(&mut self, bound: u64) -> u64 {
      self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
      let mut z = self.0;
      z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
      z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
      (z ^ (z >> 31)) % bound
    }
  }

  /// Random `flagsChanged` events, counts and polls for every Mac key: a
  /// press is reported only on the key's own down edge and never twice
  /// without a release between, a release only after a press, and another
  /// key only while held.
  #[test]
  fn random_modifier_changes_report_presses_only_on_real_down_edges() {
    let keys = [
      HoldKey::Fn,
      HoldKey::RightOption,
      HoldKey::RightCommand,
      HoldKey::RightControl,
    ];
    let keycodes = [0, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 179];
    let flags = [
      CGEventFlags::MaskSecondaryFn,
      CGEventFlags::MaskAlternate,
      CGEventFlags::MaskCommand,
      CGEventFlags::MaskControl,
      CGEventFlags::MaskShift,
      CGEventFlags::MaskAlphaShift,
    ];
    let mut random = SplitMix(0xC4_0AD5_EED0_0002);
    for _sequence in 0..3_000 {
      let key = keys[random.below(keys.len() as u64) as usize];
      let mut matcher = matcher(key);
      let mut count = COUNT;
      let mut held = false;
      for _step in 0..40 {
        count = count.wrapping_add(u32::from(random.below(4) == 0));
        let edges = if random.below(3) == 0 {
          let polled = matcher.poll(count, random.below(2) == 0);
          assert_ne!(
            polled,
            Some(HoldEdge::OtherKey(OtherKey::Modifier)),
            "a poll sees typed keys only"
          );
          polled.into_iter().collect()
        } else {
          let keycode = keycodes[random.below(keycodes.len() as u64) as usize];
          let set = flags
            .iter()
            .filter(|_| random.below(3) == 0)
            .fold(NONE, |all, flag| all | *flag);
          let edges = matcher.feed(keycode, set, count);
          if edges.contains(&HoldEdge::OtherKey(OtherKey::Modifier)) {
            assert!(
              MODIFIER_KEYCODES.contains(&keycode),
              "a modifier reported for keycode {keycode}"
            );
          }
          if edges
            .iter()
            .any(|edge| matches!(edge, HoldEdge::Down { .. }))
          {
            assert!(set.contains(key.flag()), "a press without the key's flag");
            match key {
              HoldKey::Fn => assert!(
                keycode != KEYLESS_MODIFIER_KEYCODE
                  && !NOT_FN_KEYCODES.contains(&keycode)
              ),
              _ => assert_eq!(Some(keycode), key.keycode()),
            }
          }
          edges
        };
        for edge in edges {
          match edge {
            HoldEdge::Down { .. } => {
              assert!(!held, "a second press without a release");
              held = true;
            }
            HoldEdge::Up => {
              assert!(held, "a release without a press");
              held = false;
            }
            HoldEdge::OtherKey(_) => assert!(held, "another key while not held"),
            HoldEdge::Escape => panic!("the Mac listener never reports Escape"),
          }
        }
        assert_eq!(held, matcher.held);
      }
    }
  }

  #[test]
  fn caps_lock_is_not_another_modifier() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    assert_eq!(
      fn_key.feed(
        57,
        CGEventFlags::MaskSecondaryFn | CGEventFlags::MaskAlphaShift,
        COUNT
      ),
      []
    );
  }

  #[test]
  fn a_flag_cleared_on_any_event_is_a_missed_release() {
    let mut fn_key = matcher(HoldKey::Fn);

    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    assert_eq!(
      fn_key.feed(56, CGEventFlags::MaskShift, COUNT),
      [HoldEdge::Up]
    );
  }

  #[test]
  fn resync_interrupts_a_hold_and_reports_a_missed_release() {
    let mut fn_key = matcher(HoldKey::Fn);

    assert_eq!(fn_key.resync(NONE, false, COUNT), []);
    fn_key.feed(63, CGEventFlags::MaskSecondaryFn, COUNT);
    assert_eq!(
      fn_key.resync(CGEventFlags::MaskSecondaryFn, true, COUNT),
      [TYPED]
    );
    assert_eq!(fn_key.resync(NONE, false, COUNT), [TYPED, HoldEdge::Up]);
    assert_eq!(fn_key.resync(NONE, false, COUNT), []);
  }

  #[test]
  fn resync_reads_our_side_when_the_other_holds_the_flag() {
    let mut right = matcher(HoldKey::RightCommand);

    right.feed(54, CGEventFlags::MaskCommand, COUNT);
    assert_eq!(
      right.resync(CGEventFlags::MaskCommand, false, COUNT),
      [TYPED, HoldEdge::Up]
    );
    assert_eq!(right.feed(55, NONE, COUNT), []);
  }

  #[test]
  fn a_press_missed_while_the_tap_was_off_is_not_reported() {
    let mut fn_key = matcher(HoldKey::Fn);

    assert_eq!(
      fn_key.resync(CGEventFlags::MaskSecondaryFn, true, COUNT),
      []
    );
  }

  fn seconds(value: u64) -> Duration {
    Duration::from_secs(value)
  }

  #[test]
  fn a_tap_that_comes_back_on_is_kept() {
    let mut health = TapHealth::default();
    health.created(seconds(0));
    for second in 1..200 {
      assert_eq!(health.check(true, seconds(second)), Verdict::Keep);
    }
  }

  #[test]
  fn a_tap_that_stays_off_is_replaced_after_a_growing_wait() {
    let mut health = TapHealth::default();
    let mut now = 0;
    health.created(seconds(now));
    for wait in [5, 10, 20, 40, 60, 60, 60] {
      assert_eq!(health.check(false, seconds(now + wait - 1)), Verdict::Keep);
      assert_eq!(health.check(false, seconds(now + wait)), Verdict::Rebuild);
      now += wait;
      health.created(seconds(now));
    }
  }

  #[test]
  fn a_tap_off_for_a_moment_waits_from_when_it_was_last_on() {
    let mut health = TapHealth::default();
    health.created(seconds(0));
    assert_eq!(health.check(true, seconds(30)), Verdict::Keep);
    assert_eq!(health.check(false, seconds(34)), Verdict::Keep);
    assert_eq!(health.check(false, seconds(35)), Verdict::Rebuild);
  }

  #[test]
  fn a_replacement_that_stays_healthy_starts_the_waits_over() {
    let mut health = TapHealth::default();
    health.created(seconds(0));
    assert_eq!(health.check(false, seconds(5)), Verdict::Rebuild);
    health.created(seconds(5));
    assert_eq!(health.check(false, seconds(15)), Verdict::Rebuild);
    health.created(seconds(15));
    // On for a minute: the next failure waits 5 s again.
    assert_eq!(health.check(true, seconds(75)), Verdict::Keep);
    assert_eq!(health.check(false, seconds(79)), Verdict::Keep);
    assert_eq!(health.check(false, seconds(80)), Verdict::Rebuild);
  }

  #[test]
  fn control_windows_is_not_a_mac_key() {
    assert!(
      listen_for_hold_key(HoldKey::ControlWindows, |_edge| {}, |_listening| {})
        .is_err()
    );
  }
}
