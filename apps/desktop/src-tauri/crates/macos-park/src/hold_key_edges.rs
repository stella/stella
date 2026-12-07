//! The keys dictation can be held on and what a listener reports about
//! them, shared by the macOS and Windows listeners. The Windows matcher is
//! pure and lives here, so it is tested on every platform.

use std::sync::{
  Arc,
  atomic::{AtomicBool, Ordering},
};

/// A key, or on Windows a pair, held on its own to dictate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HoldKey {
  /// fn (the globe key) on a Mac.
  Fn,
  /// The right Option key on a Mac.
  RightOption,
  /// The right Command key on a Mac.
  RightCommand,
  /// The right Control key, on a Mac or on Windows.
  RightControl,
  /// Control and the Windows key together, either side of each, on Windows.
  ControlWindows,
}

/// One change of the hold key, as a listener sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoldEdge {
  /// The key went down. `others_held`: another modifier was already down,
  /// so this press is part of a shortcut.
  Down { others_held: bool },
  /// The key went up.
  Up,
  /// Another key changed while the hold key was down.
  OtherKey(OtherKey),
  /// Escape went down while the caller claimed it.
  Escape,
}

/// What kind of key changed while the hold key was down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtherKey {
  /// Another modifier (Shift, Control, Option or Alt, Command or Windows,
  /// fn): on its own it types nothing.
  Modifier,
  /// A key that types or completes a shortcut, or a change the listener may
  /// have missed, which could have been one.
  NonModifier,
}

/// What a key other than the hold key is, as a listener reads its code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OtherCode {
  /// Shift, Control, Option or Alt, Command or Windows, fn.
  Modifier,
  /// Caps Lock, and on Windows Num Lock and Scroll Lock: it switches a
  /// state, takes part in no shortcut and types nothing.
  Lock,
  /// Any other key.
  Typing,
}

impl OtherCode {
  /// The one rule both listeners report another key going down by while
  /// the hold key is held, so the platforms cannot drift: a lock key is not
  /// reported at all, a modifier is reported as one, anything else as a key
  /// that is not.
  pub(crate) const fn edge(self) -> Option<HoldEdge> {
    match self {
      Self::Modifier => Some(HoldEdge::OtherKey(OtherKey::Modifier)),
      Self::Lock => None,
      Self::Typing => Some(HoldEdge::OtherKey(OtherKey::NonModifier)),
    }
  }
}

/// Whether a listener takes Escape for dictation, as its caller says: while
/// taken, Escape is reported and never reaches the app in front. Shared
/// with the listener thread.
#[derive(Debug, Clone, Default)]
pub struct EscapeClaim(Arc<AtomicBool>);

impl EscapeClaim {
  pub fn set(&self, escape: Escape) {
    self.0.store(escape == Escape::Take, Ordering::SeqCst);
  }

  pub(crate) fn get(&self) -> Escape {
    if self.0.load(Ordering::SeqCst) {
      Escape::Take
    } else {
      Escape::PassOn
    }
  }
}

/// What a listener does with Escape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Escape {
  PassOn,
  Take,
}

/// What happens to a key event after the matcher read it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
  /// It goes on to the app in front.
  Pass,
  /// It was dictation's: no app sees it.
  Swallow,
}

/// What one key event means, and where it goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fed {
  pub edge: Option<HoldEdge>,
  pub event: Event,
}

impl Fed {
  const fn pass(edge: Option<HoldEdge>) -> Self {
    Self {
      edge,
      event: Event::Pass,
    }
  }
}

/// Windows virtual-key codes the matcher reads (`VK_*`).
pub(crate) mod vk {
  pub const SHIFT: u16 = 0x10;
  pub const MENU: u16 = 0x12;
  pub const CAPITAL: u16 = 0x14;
  pub const NUMLOCK: u16 = 0x90;
  pub const SCROLL: u16 = 0x91;
  pub const LSHIFT: u16 = 0xA0;
  pub const RSHIFT: u16 = 0xA1;
  pub const LCONTROL: u16 = 0xA2;
  pub const RCONTROL: u16 = 0xA3;
  pub const LMENU: u16 = 0xA4;
  pub const RMENU: u16 = 0xA5;
  pub const LWIN: u16 = 0x5B;
  pub const RWIN: u16 = 0x5C;
  pub const CONTROL: u16 = 0x11;
  pub const ESCAPE: u16 = 0x1B;
}

/// The keys a Windows hold key is made of and the modifiers that make a
/// press part of a shortcut.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Down {
  control: [bool; 2],
  windows: [bool; 2],
  shift: [bool; 2],
  alt: [bool; 2],
  right_control: bool,
}

impl Down {
  /// The keys this state tracks, each side of each modifier.
  const TRACKED: [u16; 8] = [
    vk::LCONTROL,
    vk::RCONTROL,
    vk::LWIN,
    vk::RWIN,
    vk::LSHIFT,
    vk::RSHIFT,
    vk::LMENU,
    vk::RMENU,
  ];

  fn set(&mut self, code: u16, down: bool) {
    match code {
      vk::LCONTROL => self.control[0] = down,
      vk::RCONTROL => {
        self.control[1] = down;
        self.right_control = down;
      }
      vk::LWIN => self.windows[0] = down,
      vk::RWIN => self.windows[1] = down,
      vk::LSHIFT => self.shift[0] = down,
      vk::RSHIFT => self.shift[1] = down,
      vk::LMENU => self.alt[0] = down,
      vk::RMENU => self.alt[1] = down,
      _ => {}
    }
  }

  fn any(pair: [bool; 2]) -> bool {
    pair[0] || pair[1]
  }

  /// What kind of key `code` is: a modifier on either side or one of the
  /// side-blind Shift, Control and Alt codes, a lock key, or any other key.
  fn kind(code: u16) -> OtherCode {
    if Self::TRACKED.contains(&code)
      || matches!(code, vk::SHIFT | vk::CONTROL | vk::MENU)
    {
      OtherCode::Modifier
    } else if matches!(code, vk::CAPITAL | vk::NUMLOCK | vk::SCROLL) {
      OtherCode::Lock
    } else {
      OtherCode::Typing
    }
  }
}

/// What the low-level keyboard events mean for one Windows hold key. Pure,
/// so it is tested without a hook. Events the system or another app
/// injected never reach it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowsMatcher {
  key: HoldKey,
  down: Down,
  held: bool,
  /// An Escape press taken for dictation is down: its repeats and its
  /// release are taken too, even once Escape is no longer claimed.
  escape_taken: bool,
}

impl WindowsMatcher {
  /// None for a key Windows keyboards do not have.
  pub fn new(key: HoldKey) -> Option<Self> {
    matches!(key, HoldKey::RightControl | HoldKey::ControlWindows).then_some(Self {
      key,
      down: Down::default(),
      held: false,
      escape_taken: false,
    })
  }

  /// Takes the modifiers already down when listening starts, as `is_down`
  /// reads them, since the hook hears only later changes. Reports nothing:
  /// a hold key already down when listening starts is treated as held, so a
  /// dictation never starts halfway through a hold.
  pub fn sync(&mut self, is_down: impl Fn(u16) -> bool) {
    for code in Down::TRACKED {
      self.down.set(code, is_down(code));
    }
    self.held = self.active();
  }

  /// Takes the keys down now, read by `is_down`, after the hook may have
  /// missed events: a hold whose key is up now is released, an Escape taken
  /// for dictation that is up now is let go, and a hold key found down is
  /// treated as held without a press, so a dictation never starts halfway.
  pub fn recover(&mut self, is_down: impl Fn(u16) -> bool) -> Option<HoldEdge> {
    for code in Down::TRACKED {
      self.down.set(code, is_down(code));
    }
    if self.escape_taken && !is_down(vk::ESCAPE) {
      self.escape_taken = false;
    }
    let held_now = self.active();
    let was_held = std::mem::replace(&mut self.held, held_now);
    (was_held && !held_now).then_some(HoldEdge::Up)
  }

  /// Whether `code` belongs to the hold key itself, so its repeats while held
  /// are not another key.
  fn part_of_key(&self, code: u16) -> bool {
    match self.key {
      HoldKey::ControlWindows => matches!(
        code,
        vk::LCONTROL | vk::RCONTROL | vk::LWIN | vk::RWIN | vk::CONTROL
      ),
      _ => matches!(code, vk::RCONTROL | vk::CONTROL),
    }
  }

  fn active(&self) -> bool {
    match self.key {
      HoldKey::ControlWindows => {
        Down::any(self.down.control) && Down::any(self.down.windows)
      }
      _ => self.down.right_control,
    }
  }

  /// Another modifier down besides the hold key's own.
  fn others_held(&self) -> bool {
    let shift_or_alt = Down::any(self.down.shift) || Down::any(self.down.alt);
    match self.key {
      HoldKey::ControlWindows => shift_or_alt,
      _ => shift_or_alt || self.down.control[0] || Down::any(self.down.windows),
    }
  }

  /// One key event: `code` went down (`down`) or up, with Escape claimed
  /// as `escape` says.
  pub fn feed(&mut self, code: u16, down: bool, escape: Escape) -> Fed {
    if code == vk::ESCAPE {
      if self.escape_taken {
        self.escape_taken = down;
        return Fed {
          edge: None,
          event: Event::Swallow,
        };
      }
      if down && escape == Escape::Take {
        self.escape_taken = true;
        return Fed {
          edge: Some(HoldEdge::Escape),
          event: Event::Swallow,
        };
      }
    }
    Fed::pass(self.hold_edge(code, down))
  }

  fn hold_edge(&mut self, code: u16, down: bool) -> Option<HoldEdge> {
    self.down.set(code, down);
    if self.held {
      if !self.active() {
        self.held = false;
        return Some(HoldEdge::Up);
      }
      // A repeat of the hold key's own keys while held is not another key.
      if !down || self.part_of_key(code) {
        return None;
      }
      return Down::kind(code).edge();
    }
    if down && self.part_of_key(code) && self.active() {
      self.held = true;
      return Some(HoldEdge::Down {
        others_held: self.others_held(),
      });
    }
    None
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn control_windows() -> WindowsMatcher {
    WindowsMatcher::new(HoldKey::ControlWindows).unwrap_or_else(|| unreachable!())
  }

  fn right_control() -> WindowsMatcher {
    WindowsMatcher::new(HoldKey::RightControl).unwrap_or_else(|| unreachable!())
  }

  const KEY_D: u16 = 0x44;

  /// The matcher's hold edge for one event, Escape passed on.
  fn edge(matcher: &mut WindowsMatcher, code: u16, down: bool) -> Option<HoldEdge> {
    let fed = matcher.feed(code, down, Escape::PassOn);
    assert_eq!(fed.event, Event::Pass);
    fed.edge
  }

  #[test]
  fn control_then_windows_is_a_press_and_either_up_a_release() {
    let mut pair = control_windows();

    assert_eq!(edge(&mut pair, vk::LCONTROL, true), None);
    assert_eq!(
      edge(&mut pair, vk::LWIN, true),
      Some(HoldEdge::Down { others_held: false })
    );
    assert_eq!(
      edge(&mut pair, vk::LWIN, true),
      None,
      "a repeat is not another key"
    );
    assert_eq!(edge(&mut pair, vk::LCONTROL, false), Some(HoldEdge::Up));
    assert_eq!(edge(&mut pair, vk::LWIN, false), None);
  }

  #[test]
  fn windows_then_control_is_a_press_too() {
    let mut pair = control_windows();

    edge(&mut pair, vk::RWIN, true);
    assert_eq!(
      edge(&mut pair, vk::RCONTROL, true),
      Some(HoldEdge::Down { others_held: false })
    );
    assert_eq!(edge(&mut pair, vk::RWIN, false), Some(HoldEdge::Up));
  }

  #[test]
  fn a_letter_while_held_is_a_shortcut() {
    let mut pair = control_windows();

    edge(&mut pair, vk::LCONTROL, true);
    edge(&mut pair, vk::LWIN, true);
    assert_eq!(
      edge(&mut pair, KEY_D, true),
      Some(HoldEdge::OtherKey(OtherKey::NonModifier))
    );
    assert_eq!(edge(&mut pair, KEY_D, false), None);
  }

  #[test]
  fn every_other_modifier_while_held_is_reported_as_a_modifier() {
    for code in [
      vk::LSHIFT,
      vk::RSHIFT,
      vk::LMENU,
      vk::RMENU,
      vk::SHIFT,
      vk::MENU,
    ] {
      let mut pair = control_windows();
      edge(&mut pair, vk::LCONTROL, true);
      edge(&mut pair, vk::LWIN, true);
      assert_eq!(
        edge(&mut pair, code, true),
        Some(HoldEdge::OtherKey(OtherKey::Modifier)),
        "{code:#x}"
      );
    }
    let mut control = right_control();
    edge(&mut control, vk::RCONTROL, true);
    for code in [vk::LCONTROL, vk::LWIN, vk::RWIN] {
      assert_eq!(
        edge(&mut control, code, true),
        Some(HoldEdge::OtherKey(OtherKey::Modifier)),
        "{code:#x}"
      );
    }
  }

  #[test]
  fn a_lock_key_while_held_is_not_another_key() {
    for code in [vk::CAPITAL, vk::NUMLOCK, vk::SCROLL] {
      let mut control = right_control();
      edge(&mut control, vk::RCONTROL, true);
      assert_eq!(edge(&mut control, code, true), None, "{code:#x}");
      assert_eq!(edge(&mut control, code, false), None, "{code:#x}");
      assert_eq!(edge(&mut control, vk::RCONTROL, false), Some(HoldEdge::Up));
    }
  }

  #[test]
  fn a_press_with_shift_down_is_a_chord() {
    let mut pair = control_windows();

    edge(&mut pair, vk::LSHIFT, true);
    edge(&mut pair, vk::LCONTROL, true);
    assert_eq!(
      edge(&mut pair, vk::LWIN, true),
      Some(HoldEdge::Down { others_held: true })
    );
  }

  #[test]
  fn right_control_alone() {
    let mut control = right_control();

    assert_eq!(edge(&mut control, vk::LCONTROL, true), None);
    edge(&mut control, vk::LCONTROL, false);
    assert_eq!(
      edge(&mut control, vk::RCONTROL, true),
      Some(HoldEdge::Down { others_held: false })
    );
    assert_eq!(edge(&mut control, vk::RCONTROL, true), None, "a repeat");
    assert_eq!(
      edge(&mut control, vk::RSHIFT, true),
      Some(HoldEdge::OtherKey(OtherKey::Modifier))
    );
    assert_eq!(edge(&mut control, vk::RCONTROL, false), Some(HoldEdge::Up));
  }

  #[test]
  fn right_control_after_the_windows_key_is_a_chord() {
    let mut control = right_control();

    edge(&mut control, vk::LWIN, true);
    assert_eq!(
      edge(&mut control, vk::RCONTROL, true),
      Some(HoldEdge::Down { others_held: true })
    );
  }

  #[test]
  fn shift_already_down_when_listening_starts_makes_a_chord() {
    let mut pair = control_windows();

    pair.sync(|code| code == vk::LSHIFT);
    edge(&mut pair, vk::LCONTROL, true);
    assert_eq!(
      edge(&mut pair, vk::LWIN, true),
      Some(HoldEdge::Down { others_held: true })
    );
  }

  #[test]
  fn nothing_down_when_listening_starts_changes_nothing() {
    let mut control = right_control();

    control.sync(|_code| false);
    assert_eq!(
      edge(&mut control, vk::RCONTROL, true),
      Some(HoldEdge::Down { others_held: false })
    );
  }

  #[test]
  fn a_hold_key_already_down_when_listening_starts_never_records() {
    let mut control = right_control();

    control.sync(|code| code == vk::RCONTROL);
    assert_eq!(edge(&mut control, vk::RCONTROL, true), None, "a repeat");
    assert_eq!(edge(&mut control, vk::RCONTROL, false), Some(HoldEdge::Up));
    assert_eq!(
      edge(&mut control, vk::RCONTROL, true),
      Some(HoldEdge::Down { others_held: false })
    );
  }

  #[test]
  fn escape_is_another_key_unless_it_is_claimed() {
    let mut control = right_control();

    edge(&mut control, vk::RCONTROL, true);
    assert_eq!(
      edge(&mut control, vk::ESCAPE, true),
      Some(HoldEdge::OtherKey(OtherKey::NonModifier))
    );
    edge(&mut control, vk::ESCAPE, false);
    assert_eq!(edge(&mut control, vk::RCONTROL, false), Some(HoldEdge::Up));
    assert_eq!(edge(&mut control, vk::ESCAPE, true), None);
  }

  #[test]
  fn a_claimed_escape_is_reported_once_and_kept_from_apps_to_its_release() {
    let mut control = right_control();
    let taken = Fed {
      edge: None,
      event: Event::Swallow,
    };

    assert_eq!(
      control.feed(vk::ESCAPE, true, Escape::Take),
      Fed {
        edge: Some(HoldEdge::Escape),
        event: Event::Swallow,
      }
    );
    // A repeat and the release, after the dictation let go of Escape.
    assert_eq!(control.feed(vk::ESCAPE, true, Escape::PassOn), taken);
    assert_eq!(control.feed(vk::ESCAPE, false, Escape::PassOn), taken);
    assert_eq!(
      control.feed(vk::ESCAPE, true, Escape::PassOn),
      Fed::pass(None)
    );
  }

  #[test]
  fn a_claimed_escape_while_held_cancels_rather_than_being_another_key() {
    let mut pair = control_windows();

    edge(&mut pair, vk::LCONTROL, true);
    edge(&mut pair, vk::LWIN, true);
    assert_eq!(
      pair.feed(vk::ESCAPE, true, Escape::Take).edge,
      Some(HoldEdge::Escape)
    );
    assert_eq!(edge(&mut pair, vk::LWIN, false), Some(HoldEdge::Up));
  }

  #[test]
  fn the_claim_is_shared_with_the_listener() {
    let claim = EscapeClaim::default();
    let listener_side = claim.clone();
    assert_eq!(listener_side.get(), Escape::PassOn);
    claim.set(Escape::Take);
    assert_eq!(listener_side.get(), Escape::Take);
  }

  #[test]
  fn a_release_the_hook_missed_is_recovered_from_the_keys_down_now() {
    let mut pair = control_windows();

    edge(&mut pair, vk::LCONTROL, true);
    edge(&mut pair, vk::LWIN, true);
    // Still held: nothing to report.
    assert_eq!(
      pair.recover(|code| code == vk::LCONTROL || code == vk::LWIN),
      None
    );
    // The release went unseen.
    assert_eq!(pair.recover(|_code| false), Some(HoldEdge::Up));
    assert_eq!(pair.recover(|_code| false), None);
    assert_eq!(
      edge(&mut pair, vk::LWIN, true),
      None,
      "Control is up, as recovered"
    );
  }

  #[test]
  fn a_hold_key_found_down_on_recovery_is_held_without_a_press() {
    let mut control = right_control();

    assert_eq!(control.recover(|code| code == vk::RCONTROL), None);
    assert_eq!(edge(&mut control, vk::RCONTROL, true), None, "a repeat");
    assert_eq!(edge(&mut control, vk::RCONTROL, false), Some(HoldEdge::Up));
  }

  #[test]
  fn a_taken_escape_whose_release_was_missed_is_let_go() {
    let mut control = right_control();

    control.feed(vk::ESCAPE, true, Escape::Take);
    control.recover(|_code| false);
    assert_eq!(
      control.feed(vk::ESCAPE, true, Escape::PassOn),
      Fed::pass(None)
    );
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

  /// Random key changes, repeats included, with Escape claimed at random:
  /// a press is reported only when one of the hold key's own keys goes down
  /// and completes it, never twice without a release; another key only while
  /// held; and every event reaches the app in front except an Escape taken
  /// for dictation, so a shortcut typed on the key is never kept from it.
  #[test]
  fn random_key_changes_report_real_down_edges_and_pass_every_other_key() {
    let codes = [
      vk::LCONTROL,
      vk::RCONTROL,
      vk::LWIN,
      vk::RWIN,
      vk::LSHIFT,
      vk::RSHIFT,
      vk::LMENU,
      vk::RMENU,
      vk::ESCAPE,
      vk::CAPITAL,
      KEY_D,
    ];
    let mut random = SplitMix(0xC4_0AD5_EED0_0003);
    for _sequence in 0..3_000 {
      let mut matcher = if random.below(2) == 0 {
        control_windows()
      } else {
        right_control()
      };
      let mut held = false;
      let mut escape_down_taken = false;
      for _step in 0..60 {
        let code = codes[random.below(codes.len() as u64) as usize];
        let down = random.below(2) == 0;
        let escape = if random.below(2) == 0 {
          Escape::Take
        } else {
          Escape::PassOn
        };
        let fed = matcher.feed(code, down, escape);
        if code == vk::ESCAPE && (escape_down_taken || (down && escape == Escape::Take))
        {
          assert_eq!(fed.event, Event::Swallow, "a taken Escape reached apps");
          escape_down_taken = down;
        } else {
          assert_eq!(fed.event, Event::Pass, "a key was kept from apps");
        }
        match fed.edge {
          Some(HoldEdge::Down { .. }) => {
            assert!(!held, "a second press without a release");
            assert!(down && matcher.part_of_key(code), "a press on no down edge");
            held = true;
          }
          Some(HoldEdge::Up) => {
            assert!(held, "a release without a press");
            held = false;
          }
          Some(HoldEdge::OtherKey(kind)) => {
            assert!(held && down, "another key while not held");
            assert!(!matcher.part_of_key(code), "the key's own repeat");
            let modifier = Down::TRACKED.contains(&code);
            assert_eq!(
              kind == OtherKey::Modifier,
              modifier,
              "a letter or Escape reported as a modifier, or a modifier as a typed key"
            );
            assert_ne!(code, vk::CAPITAL, "Caps Lock reported as another key");
          }
          Some(HoldEdge::Escape) => assert_eq!(escape, Escape::Take),
          None => {}
        }
        assert_eq!(held, matcher.held);
      }
    }
  }

  #[test]
  fn mac_keys_have_no_windows_matcher() {
    assert!(WindowsMatcher::new(HoldKey::Fn).is_none());
    assert!(WindowsMatcher::new(HoldKey::RightOption).is_none());
  }
}
