//! What dictation does to other sound while it records: nothing, lower the
//! output volume (the default), or pause what plays (on a Mac, Music and
//! Spotify; on Windows, every player in the system media controls), so it
//! does not end up in the transcript. Unless the speaker turns that off,
//! only while sound plays through speakers: a microphone does not hear
//! headphones.
//!
//! Whatever is changed is put back when recording stops, however the
//! dictation ends. The guard puts it back when it is dropped: at the end of
//! recording, on a cancel, when dictation is turned off, and when a panic
//! unwinds the dictation thread. Quitting puts back what a dictation still
//! holds. A record written before the volume changes lets the next launch
//! put back what a crash left. A volume the speaker changed meanwhile is
//! left as they set it, and a player the speaker paused is never resumed:
//! only what was playing and dictation paused is played again.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine record")
)]

use std::{
  sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
  },
  thread::{self, JoinHandle},
  time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

use crate::device_preference::DevicePreference;

pub const PREFERENCE_FILE_NAME: &str = "dictation-while-dictating";
/// On unless the speaker turned it off.
pub const SPEAKERS_ONLY_PREFERENCE_FILE_NAME: &str = "dictation-media-speakers-only";
/// What a dictation changed and has not put back yet; empty otherwise.
const HELD_FILE_NAME: &str = "dictation-media-held";
/// Outputs unplugged while lowered, put back once they are connected again.
const UNPLUGGED_FILE_NAME: &str = "dictation-media-unplugged";
/// The oldest unplugged output is forgotten beyond this many.
const MAX_UNPLUGGED: usize = 8;
/// The volume goes down to this share of what it was.
const LOWERED_SHARE: f32 = 0.2;
/// At or below this the output is silent already: nothing to lower.
const SILENT: f32 = 0.01;
/// A volume within this of the one read back after lowering is still that
/// one. Less than the finest step of a Mac's volume keys, 1/64.
const SAME_VOLUME: f32 = 0.005;
/// The same for a lowered volume that was not read back: an output with
/// sixteen steps rounds it by up to 1/32.
const SAME_VOLUME_ROUNDED: f32 = 0.032;

/// What happens to other sound while dictation records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WhileDictating {
  Nothing,
  Lower,
  #[cfg_attr(
    not(any(target_os = "macos", target_os = "windows")),
    allow(dead_code, reason = "offered on a Mac and on Windows only")
  )]
  Pause,
}

impl WhileDictating {
  /// Pausing reaches the Mac's music players and Windows' media sessions.
  pub const OFFERED: &'static [Self] =
    if cfg!(any(target_os = "macos", target_os = "windows")) {
      &[Self::Nothing, Self::Lower, Self::Pause]
    } else {
      &[Self::Nothing, Self::Lower]
    };

  /// The stored preference. Until the speaker chooses, other sound is
  /// lowered, which asks for no permission; a stored choice that is unknown
  /// or not offered here is nothing.
  pub fn parse(stored: Option<&str>) -> Self {
    let Some(stored) = stored else {
      return Self::Lower;
    };
    Self::OFFERED
      .iter()
      .copied()
      .find(|choice| choice.stored() == stored)
      .unwrap_or(Self::Nothing)
  }

  /// A stored choice that cannot be read may be "nothing", so nothing
  /// changes then.
  pub fn from_stored(stored: Result<Option<String>, String>) -> Self {
    match stored {
      Ok(stored) => Self::parse(stored.as_deref()),
      Err(error) => {
        tracing::warn!(%error, "the choice for other sound was not read");
        Self::Nothing
      }
    }
  }

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Nothing => "nothing",
      Self::Lower => "lower",
      Self::Pause => "pause",
    }
  }
}

/// A music player whose playback a dictation can pause.
#[cfg_attr(
  not(target_os = "macos"),
  allow(dead_code, reason = "pausing is offered on a Mac only")
)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Player {
  Music,
  Spotify,
}

/// What a dictation changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Held {
  /// The output `device` went from `previous` down to `lowered`.
  Lowered {
    device: String,
    previous: f32,
    lowered: f32,
    /// Whether `lowered` is what the output said, not only what was asked.
    #[serde(default)]
    read_back: bool,
  },
  /// These Mac players were playing and were paused.
  Paused { players: Vec<Player> },
  /// Windows media sessions that were playing and were paused, by the app
  /// that owns each: one entry per session.
  #[cfg_attr(
    not(target_os = "windows"),
    allow(dead_code, reason = "Windows pauses media sessions")
  )]
  PausedSessions { apps: Vec<String> },
}

/// What the running dictation holds, for the guard and for quitting.
static HELD: Mutex<Option<Held>> = Mutex::new(None);
static CHANGES: Changes = Changes::new();

/// Lets a change of other sound and quitting happen only one after the
/// other: quitting puts back a change that began before it, and none begins
/// after it.
struct Changes {
  quitting: Mutex<bool>,
}

impl Changes {
  const fn new() -> Self {
    Self {
      quitting: Mutex::new(false),
    }
  }

  /// Runs `change`, up to what it holds being recorded, unless the app
  /// quits.
  fn change(&self, change: impl FnOnce()) {
    let quitting = self
      .quitting
      .lock()
      .unwrap_or_else(|error| error.into_inner());
    if !*quitting {
      change();
    }
  }

  /// Waits for a change in progress, then runs `restore`.
  fn quit(&self, restore: impl FnOnce()) {
    *self
      .quitting
      .lock()
      .unwrap_or_else(|error| error.into_inner()) = true;
    restore();
  }
}

/// Changes other sound for one recording and puts it back when dropped.
pub struct MediaGuard {
  apply: Option<JoinHandle<()>>,
  ended: Arc<AtomicBool>,
}

/// Starts `choice` after `delay` (the start sound plays at full volume
/// first), off the dictation thread, so a slow player never delays
/// recording. `None` when there is nothing to do.
pub fn begin(
  choice: WhileDictating,
  speakers_only: bool,
  delay: Duration,
) -> Option<MediaGuard> {
  if choice == WhileDictating::Nothing {
    return None;
  }
  let ended = Arc::new(AtomicBool::new(false));
  let ended_before = Arc::clone(&ended);
  let apply = thread::Builder::new()
    .name("dictation-media".to_string())
    .spawn(move || {
      wait_unless_ended(delay, &ended_before);
      CHANGES.change(|| {
        if !ended_before.load(Ordering::SeqCst) {
          apply_choice(choice, speakers_only);
        }
      });
    })
    .inspect_err(|error| {
      tracing::warn!(%error, "dictation could not change other sound");
    })
    .ok();
  Some(MediaGuard { apply, ended })
}

/// Changes other sound now and holds what was changed.
fn apply_choice(choice: WhileDictating, speakers_only: bool) {
  put_back_unplugged();
  if speakers_only && platform::plays_on_headphones() {
    tracing::info!("dictation left other sound alone: it plays on headphones");
    return;
  }
  let held = match choice {
    WhileDictating::Lower => lower(),
    WhileDictating::Pause => platform::pause(),
    WhileDictating::Nothing => None,
  };
  if let Some(held) = held {
    hold(held);
  }
}

impl Drop for MediaGuard {
  fn drop(&mut self) {
    self.ended.store(true, Ordering::SeqCst);
    // A change in progress finishes first, so it is put back too.
    if let Some(apply) = self.apply.take() {
      apply.thread().unpark();
      if apply.join().is_err() {
        tracing::warn!("changing other sound for dictation panicked");
      }
    }
    restore();
  }
}

/// Waits for `delay`, or until `ended` is set and the thread unparked.
fn wait_unless_ended(delay: Duration, ended: &AtomicBool) {
  let started = Instant::now();
  while !ended.load(Ordering::SeqCst) {
    let Some(left) = delay
      .checked_sub(started.elapsed())
      .filter(|left| !left.is_zero())
    else {
      return;
    };
    thread::park_timeout(left);
  }
}

/// On quit: puts back what is held and lets no later change begin.
pub fn quit() {
  CHANGES.quit(restore);
}

/// At launch: puts back what a crash left and outputs connected again.
pub fn launch() {
  restore();
}

/// Puts back what a dictation still holds, or what a record left by a
/// crash says one held. Run when the guard drops, at launch and on quit.
pub fn restore() {
  let held = HELD
    .lock()
    .unwrap_or_else(|error| error.into_inner())
    .take()
    .or_else(read_record);
  if let Some(held) = held {
    undo(held);
  }
  write_record(None);
  put_back_unplugged();
}

fn hold(held: Held) {
  write_record(Some(&held));
  *HELD.lock().unwrap_or_else(|error| error.into_inner()) = Some(held);
}

/// Reads and sets the volume of an output by its id.
trait Volumes {
  fn read(&self, device: &str) -> Option<f32>;
  /// Whether it took.
  fn set(&self, device: &str, volume: f32) -> bool;
}

/// The outputs of this computer.
struct Outputs;

impl Volumes for Outputs {
  fn read(&self, device: &str) -> Option<f32> {
    platform::output_volume(device)
  }

  fn set(&self, device: &str, volume: f32) -> bool {
    platform::set_output_volume(device, volume)
  }
}

fn lower() -> Option<Held> {
  lower_output(
    &Outputs,
    &read_unplugged(),
    platform::default_output_device_id()?,
    write_record,
  )
}

/// Lowers `device` and returns what to put back, also when setting it
/// reports an error but the volume went down or cannot be read any more. One
/// still `waiting` to be put back is low already: its volume is not the
/// speaker's own.
fn lower_output(
  outputs: &impl Volumes,
  waiting: &[Unplugged],
  device: String,
  record: impl Fn(Option<&Held>),
) -> Option<Held> {
  if waiting.iter().any(|output| output.device == device) {
    return None;
  }
  let previous = outputs.read(&device)?;
  if previous <= SILENT {
    return None;
  }
  let lowered = previous * LOWERED_SHARE;
  // Recorded before the change, so a crash right after it is put back.
  record(Some(&Held::Lowered {
    device: device.clone(),
    previous,
    lowered,
    read_back: false,
  }));
  let took = outputs.set(&device, lowered);
  let now = outputs.read(&device);
  if !took && now.is_some_and(|now| now >= previous) {
    record(None);
    return None;
  }
  tracing::info!(took, "dictation lowered other sound");
  // The device may round the volume set: what it reads back is what is
  // compared when it is put back.
  Some(Held::Lowered {
    device,
    previous,
    lowered: now.unwrap_or(lowered),
    read_back: now.is_some(),
  })
}

fn undo(held: Held) {
  match held {
    Held::Lowered {
      device,
      previous,
      lowered,
      read_back,
    } => {
      let output = Unplugged {
        device,
        previous,
        lowered,
        read_back,
      };
      if !output.put_back(&Outputs) {
        remember_unplugged(output);
      }
    }
    Held::Paused { players } => platform::resume(&players),
    Held::PausedSessions { apps } => platform::resume_sessions(&apps),
  }
}

/// An output whose volume could not be put back: it was gone, or refused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Unplugged {
  device: String,
  previous: f32,
  lowered: f32,
  #[serde(default)]
  read_back: bool,
}

impl Unplugged {
  /// Puts the volume back if it is still the one dictation set. Whether
  /// this is settled: false while the output is not there or refuses.
  fn put_back(&self, outputs: &impl Volumes) -> bool {
    let Some(now) = outputs.read(&self.device) else {
      return false;
    };
    if !should_restore_volume(now, self.lowered, self.read_back) {
      return true;
    }
    let took = outputs.set(&self.device, self.previous);
    if took {
      tracing::info!("dictation put the volume back");
    } else {
      tracing::warn!("dictation could not put the volume back");
    }
    took
  }
}

/// Adds `output`. One already waiting under the same device keeps the volume
/// it had first.
fn with_unplugged(mut waiting: Vec<Unplugged>, output: Unplugged) -> Vec<Unplugged> {
  if waiting.iter().all(|other| other.device != output.device) {
    waiting.push(output);
  }
  let excess = waiting.len().saturating_sub(MAX_UNPLUGGED);
  waiting.drain(..excess);
  waiting
}

fn remember_unplugged(output: Unplugged) {
  write_unplugged(&with_unplugged(read_unplugged(), output));
}

/// Puts back every unplugged output that is connected again. Run at launch
/// and before a dictation changes other sound, so a lowered volume is never
/// taken for the one the speaker chose.
fn put_back_unplugged() {
  let waiting = read_unplugged();
  if waiting.is_empty() {
    return;
  }
  let left = still_waiting(&Outputs, &waiting);
  if left != waiting {
    write_unplugged(&left);
  }
}

/// Puts back each of `waiting` whose volume still stands where dictation
/// left it. What stays to be tried again: one the speaker changed does not.
fn still_waiting(outputs: &impl Volumes, waiting: &[Unplugged]) -> Vec<Unplugged> {
  waiting
    .iter()
    .filter(|output| !output.put_back(outputs))
    .cloned()
    .collect()
}

fn read_unplugged() -> Vec<Unplugged> {
  DevicePreference::in_app_data(UNPLUGGED_FILE_NAME)
    .read()
    .and_then(|stored| {
      serde_json::from_str(&stored)
        .inspect_err(|error| {
          tracing::warn!(%error, "the record of unplugged outputs was not read");
        })
        .ok()
    })
    .unwrap_or_default()
}

fn write_unplugged(outputs: &[Unplugged]) {
  let record = DevicePreference::in_app_data(UNPLUGGED_FILE_NAME);
  let written = if outputs.is_empty() {
    record.remove()
  } else {
    serde_json::to_string(outputs)
      .map_err(|error| error.to_string())
      .and_then(|value| record.write(&value))
  };
  if let Err(error) = written {
    tracing::warn!(%error, "the record of unplugged outputs was not stored");
  }
}

/// Which of the sessions paused now to resume when only the apps whose
/// sessions dictation paused are known (a record a crash left): as many of
/// each app's paused sessions as were held. An app with more sessions paused
/// now than were held is left alone, since which of them the speaker paused
/// cannot be told. `paused_now` holds the owning app of each paused session.
#[cfg_attr(
  not(all(dictation, target_os = "windows")),
  allow(dead_code, reason = "Windows pauses media sessions")
)]
fn sessions_to_resume(held: &[String], paused_now: &[Option<String>]) -> Vec<usize> {
  let held_count = |app: &str| held.iter().filter(|held| *held == app).count();
  let paused_count = |app: &str| {
    paused_now
      .iter()
      .filter(|now| now.as_deref() == Some(app))
      .count()
  };
  paused_now
    .iter()
    .enumerate()
    .filter(|(_, app)| {
      app.as_deref().is_some_and(|app| {
        let held = held_count(app);
        held > 0 && paused_count(app) <= held
      })
    })
    .map(|(index, _)| index)
    .collect()
}

/// Whether the volume is still the one dictation set: one the speaker
/// changed meanwhile is left alone.
fn should_restore_volume(now: f32, lowered: f32, read_back: bool) -> bool {
  let same = if read_back {
    SAME_VOLUME
  } else {
    SAME_VOLUME_ROUNDED
  };
  (now - lowered).abs() <= same
}

fn record() -> DevicePreference {
  DevicePreference::in_app_data(HELD_FILE_NAME)
}

fn read_record() -> Option<Held> {
  let stored = record().read()?;
  serde_json::from_str(&stored)
    .inspect_err(|error| {
      tracing::warn!(%error, "the record of a dictation's sound change was not read");
    })
    .ok()
}

fn write_record(held: Option<&Held>) {
  // Nothing held and nothing recorded: no file is written.
  if held.is_none() && record().read().is_none() {
    return;
  }
  let value = held
    .map(serde_json::to_string)
    .transpose()
    .unwrap_or_else(|error| {
      tracing::warn!(%error, "the record of a dictation's sound change was not made");
      None
    })
    .unwrap_or_default();
  if let Err(error) = record().write(&value) {
    tracing::warn!(%error, "the record of a dictation's sound change was not stored");
  }
}

#[cfg(all(dictation, target_os = "macos"))]
mod platform {
  use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
  };

  use super::{Held, Player};

  pub use stella_desktop_macos::{
    default_output_device_id, output_volume, set_output_volume,
  };

  /// A player that does not answer in this long is left as it is.
  const SCRIPT_TIMEOUT: Duration = Duration::from_secs(3);
  const SCRIPT_POLL: Duration = Duration::from_millis(20);

  impl Player {
    const ALL: [Self; 2] = [Self::Music, Self::Spotify];

    const fn bundle_id(self) -> &'static str {
      match self {
        Self::Music => "com.apple.Music",
        Self::Spotify => "com.spotify.client",
      }
    }
  }

  pub fn plays_on_headphones() -> bool {
    default_output_device_id()
      .and_then(|id| stella_desktop_macos::output_plays_on_headphones(&id))
      .unwrap_or(false)
  }

  /// Pauses each player that is running and playing. A player that is not
  /// running is never asked, so none is launched.
  pub fn pause() -> Option<Held> {
    let players = Player::ALL
      .into_iter()
      .filter(|player| {
        script(&format!("application id \"{}\" is running", player.bundle_id()))
          .as_deref()
          == Some("true")
      })
      .filter(|player| {
        script(&format!(
          "tell application id \"{}\"\nif player state is playing then\npause\nreturn \"paused\"\nend if\nend tell\nreturn \"\"",
          player.bundle_id()
        ))
        .as_deref()
          == Some("paused")
      })
      .collect::<Vec<_>>();
    if players.is_empty() {
      return None;
    }
    tracing::info!(count = players.len(), "dictation paused music");
    Some(Held::Paused { players })
  }

  /// Windows media sessions are never held on a Mac.
  pub fn resume_sessions(_apps: &[String]) {}

  pub fn resume(players: &[Player]) {
    for player in players {
      if script(&format!(
        "tell application id \"{}\" to play",
        player.bundle_id()
      ))
      .is_none()
      {
        tracing::warn!("dictation could not resume music");
      }
    }
  }

  /// Runs one AppleScript and returns what it printed; `None` when it fails,
  /// is refused permission to control the player, or does not finish in
  /// time.
  fn script(source: &str) -> Option<String> {
    let mut child = Command::new("/usr/bin/osascript")
      .arg("-e")
      .arg(source)
      .stdin(Stdio::null())
      .stdout(Stdio::piped())
      .stderr(Stdio::null())
      .spawn()
      .inspect_err(|error| tracing::debug!(%error, "osascript did not start"))
      .ok()?;
    let started = Instant::now();
    loop {
      match child.try_wait() {
        Ok(Some(status)) => {
          let mut printed = String::new();
          child.stdout.take()?.read_to_string(&mut printed).ok()?;
          return status.success().then(|| printed.trim().to_string());
        }
        Ok(None) if started.elapsed() < SCRIPT_TIMEOUT => thread::sleep(SCRIPT_POLL),
        Ok(None) | Err(_) => {
          if let Err(error) = child.kill() {
            tracing::debug!(%error, "osascript could not be stopped");
          }
          if let Err(error) = child.wait() {
            tracing::debug!(%error, "osascript was not reaped");
          }
          return None;
        }
      }
    }
  }
}

#[cfg(all(dictation, not(target_os = "macos")))]
mod platform {
  use cpal::{
    DeviceType, InterfaceType,
    traits::{DeviceTrait, HostTrait},
  };

  use std::sync::Mutex;

  use stella_desktop_macos::{MediaPlayback, MediaSession, media_sessions};

  use super::{Held, Player, sessions_to_resume};

  pub use stella_desktop_macos::{
    default_output_device_id, output_volume, set_output_volume,
  };

  /// The sessions the running dictation paused.
  static PAUSED: Mutex<Vec<MediaSession>> = Mutex::new(Vec::new());

  /// What the default endpoint says it is: headphones and headsets by their
  /// form factor, and Bluetooth devices, most of which are worn.
  pub fn plays_on_headphones() -> bool {
    cpal::default_host()
      .default_output_device()
      .and_then(|device| device.description().ok())
      .is_some_and(|description| {
        matches!(
          description.device_type(),
          DeviceType::Headphones
            | DeviceType::Headset
            | DeviceType::Earpiece
            | DeviceType::Handset
            | DeviceType::HearingAid
        ) || description.interface_type() == InterfaceType::Bluetooth
      })
  }

  /// Pauses each media session that is playing. The sessions themselves
  /// are kept, so exactly those are played again; the record keeps their
  /// apps, for a crash.
  pub fn pause() -> Option<Held> {
    let paused = media_sessions()?
      .into_iter()
      .filter(|session| session.playback() == Some(MediaPlayback::Playing))
      .filter(MediaSession::pause)
      .collect::<Vec<_>>();
    if paused.is_empty() {
      return None;
    }
    tracing::info!(count = paused.len(), "dictation paused media");
    let apps = paused
      .iter()
      .map(|session| session.app().unwrap_or_default())
      .collect();
    *PAUSED.lock().unwrap_or_else(|error| error.into_inner()) = paused;
    Some(Held::PausedSessions { apps })
  }

  /// Plays again each session this dictation paused that is still paused:
  /// one the speaker played, stopped or closed meanwhile is left alone.
  /// Without the sessions (a record a crash left), goes by their apps.
  pub fn resume_sessions(apps: &[String]) {
    let paused =
      std::mem::take(&mut *PAUSED.lock().unwrap_or_else(|error| error.into_inner()));
    let to_resume = if paused.is_empty() {
      let Some(now) = media_sessions() else {
        tracing::warn!("dictation could not list media to resume");
        return;
      };
      let paused_now = now
        .into_iter()
        .filter(|session| session.playback() == Some(MediaPlayback::Paused))
        .collect::<Vec<_>>();
      let paused_apps = paused_now.iter().map(MediaSession::app).collect::<Vec<_>>();
      let picked = sessions_to_resume(apps, &paused_apps);
      paused_now
        .into_iter()
        .enumerate()
        .filter(|(index, _)| picked.contains(index))
        .map(|(_, session)| session)
        .collect::<Vec<_>>()
    } else {
      paused
        .into_iter()
        .filter(|session| session.playback() == Some(MediaPlayback::Paused))
        .collect::<Vec<_>>()
    };
    for session in to_resume {
      if !session.play() {
        tracing::warn!("dictation could not resume media");
      }
    }
  }

  /// Not held on Windows: its players are media sessions.
  pub fn resume(_players: &[Player]) {}
}

/// Builds without the speech engine never record.
#[cfg(not(dictation))]
mod platform {
  use super::{Held, Player};

  pub const fn plays_on_headphones() -> bool {
    false
  }

  pub const fn default_output_device_id() -> Option<String> {
    None
  }

  pub const fn output_volume(_id: &str) -> Option<f32> {
    None
  }

  pub const fn set_output_volume(_id: &str, _volume: f32) -> bool {
    false
  }

  pub const fn pause() -> Option<Held> {
    None
  }

  pub fn resume(_players: &[Player]) {}

  pub fn resume_sessions(_apps: &[String]) {}
}

#[cfg(test)]
mod tests {
  use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
  };

  use super::*;

  #[test]
  fn the_choice_reads_back_and_defaults_to_lower() {
    for choice in WhileDictating::OFFERED {
      assert_eq!(WhileDictating::parse(Some(choice.stored())), *choice);
      assert_eq!(
        serde_json::to_value(choice).unwrap(),
        serde_json::json!(choice.stored())
      );
    }
    assert_eq!(WhileDictating::parse(None), WhileDictating::Lower);
    assert_eq!(WhileDictating::parse(Some("mute")), WhileDictating::Nothing);
    assert_eq!(
      WhileDictating::parse(Some("pause")),
      if cfg!(any(target_os = "macos", target_os = "windows")) {
        WhileDictating::Pause
      } else {
        WhileDictating::Nothing
      }
    );
  }

  #[test]
  fn only_the_volume_dictation_set_is_put_back() {
    assert!(should_restore_volume(0.1, 0.1, true));
    assert!(should_restore_volume(0.102, 0.1, true));
    assert!(!should_restore_volume(0.11, 0.1, true));
    // The speaker turned it up or down meanwhile.
    assert!(!should_restore_volume(0.5, 0.1, true));
    assert!(!should_restore_volume(0.0, 0.1, true));
  }

  fn unplugged(device: &str, previous: f32) -> Unplugged {
    Unplugged {
      device: device.to_string(),
      previous,
      lowered: previous * LOWERED_SHARE,
      read_back: true,
    }
  }

  #[test]
  fn an_unplugged_output_waits_with_the_volume_it_had_first() {
    assert!(!unplugged("stella-no-such-audio-device", 0.5).put_back(&Outputs));
    let waiting = with_unplugged(vec![unplugged("dock", 0.5)], unplugged("dock", 0.1));
    assert_eq!(waiting, vec![unplugged("dock", 0.5)]);
    let waiting = with_unplugged(waiting, unplugged("desk", 0.7));
    assert_eq!(
      waiting,
      vec![unplugged("dock", 0.5), unplugged("desk", 0.7)]
    );
    let stored = serde_json::to_string(&waiting).unwrap();
    assert_eq!(
      serde_json::from_str::<Vec<Unplugged>>(&stored).unwrap(),
      waiting
    );
  }

  /// One output. Each set takes the next answer: whether the volume
  /// changes and whether the call reports success; then all succeed.
  struct FakeOutput {
    volume: Cell<Option<f32>>,
    answers: RefCell<VecDeque<(bool, bool)>>,
    unplugs_on_set: bool,
    /// How many steps its volume has; none rounds nothing.
    steps: Option<f32>,
  }

  impl FakeOutput {
    fn new(volume: f32, answers: &[(bool, bool)]) -> Self {
      Self {
        volume: Cell::new(Some(volume)),
        answers: RefCell::new(answers.iter().copied().collect()),
        unplugs_on_set: false,
        steps: None,
      }
    }
  }

  impl Volumes for FakeOutput {
    fn read(&self, device: &str) -> Option<f32> {
      self.volume.get().filter(|_| device == "desk")
    }

    fn set(&self, device: &str, volume: f32) -> bool {
      assert_eq!(device, "desk");
      if self.unplugs_on_set {
        self.volume.set(None);
        return false;
      }
      let (changes, succeeds) = self
        .answers
        .borrow_mut()
        .pop_front()
        .unwrap_or((true, true));
      if changes {
        let volume = self
          .steps
          .map_or(volume, |steps| (volume * steps).round() / steps);
        self.volume.set(Some(volume));
      }
      succeeds
    }
  }

  /// Lowers `output`; what is held and what the record says afterwards.
  fn lowered_and_recorded(output: &FakeOutput) -> (Option<Held>, Option<Held>) {
    let record = RefCell::new(None);
    let held = lower_output(output, &[], "desk".to_string(), |held| {
      record.replace(held.cloned());
    });
    (held, record.into_inner())
  }

  fn to_put_back(held: Option<Held>) -> Unplugged {
    let Some(Held::Lowered {
      device,
      previous,
      lowered,
      read_back,
    }) = held
    else {
      panic!("nothing is held");
    };
    Unplugged {
      device,
      previous,
      lowered,
      read_back,
    }
  }

  #[test]
  fn a_refused_change_holds_and_records_nothing() {
    let output = FakeOutput::new(0.5, &[(false, false)]);
    assert_eq!(lowered_and_recorded(&output), (None, None));
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn a_change_that_took_but_reports_an_error_is_put_back() {
    let output = FakeOutput::new(0.5, &[(true, false)]);
    let (held, recorded) = lowered_and_recorded(&output);
    assert!(recorded.is_some());
    assert!(to_put_back(held).put_back(&output));
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn an_output_unplugged_while_it_is_lowered_is_put_back_later() {
    let mut output = FakeOutput::new(0.5, &[]);
    output.unplugs_on_set = true;
    let (held, recorded) = lowered_and_recorded(&output);
    assert!(recorded.is_some());
    let waiting = to_put_back(held);
    assert!(!waiting.put_back(&output));
    output.unplugs_on_set = false;
    output.volume.set(Some(waiting.lowered));
    assert!(waiting.put_back(&output));
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn an_output_that_refuses_to_be_put_back_is_tried_again() {
    let output = FakeOutput::new(0.5, &[(true, true), (false, false)]);
    let waiting = to_put_back(lowered_and_recorded(&output).0);
    assert!(!waiting.put_back(&output));
    assert!(waiting.put_back(&output));
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn an_output_refused_twice_is_not_lowered_again_and_gets_its_volume_back() {
    let refused = (false, false);
    let output = FakeOutput::new(0.5, &[(true, true), refused, refused]);
    let first = to_put_back(lowered_and_recorded(&output).0);
    assert!(!first.put_back(&output));
    let waiting = with_unplugged(Vec::new(), first);
    // The next dictation begins, and is refused again.
    let waiting = still_waiting(&output, &waiting);
    let again = lower_output(&output, &waiting, "desk".to_string(), |_| {
      panic!("nothing new is recorded");
    });
    assert_eq!(again, None);
    // It ends.
    assert_eq!(still_waiting(&output, &waiting), []);
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn a_lowered_volume_never_read_back_may_have_been_rounded() {
    let mut output = FakeOutput::new(0.5, &[]);
    output.steps = Some(16.0);
    let record = RefCell::new(None);
    // A crash leaves the first record, made before the change.
    lower_output(&output, &[], "desk".to_string(), |held| {
      record.replace(held.cloned());
    });
    assert_eq!(output.volume.get(), Some(0.125));
    assert!(to_put_back(record.into_inner()).put_back(&output));
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn a_whole_key_step_from_a_volume_never_read_back_is_the_speakers() {
    for theirs in [0.0625, 0.1875] {
      assert!(!should_restore_volume(theirs, 0.1, false));
    }
  }

  #[test]
  fn a_note_of_an_earlier_version_reads_back() {
    let note = r#"[{"device":"desk","previous":0.5,"lowered":0.1}]"#;
    let waiting = serde_json::from_str::<Vec<Unplugged>>(note).unwrap();
    assert!(!waiting[0].read_back);
  }

  #[test]
  fn a_volume_changed_meanwhile_is_left_alone() {
    let output = FakeOutput::new(0.5, &[]);
    let waiting = to_put_back(lowered_and_recorded(&output).0);
    output.volume.set(Some(0.8));
    assert!(waiting.put_back(&output));
    assert_eq!(output.volume.get(), Some(0.8));
  }

  /// The output refused to be put back; its note as a later launch reads it.
  fn note_after_a_restart(output: &FakeOutput) -> Vec<Unplugged> {
    let waiting = vec![to_put_back(lowered_and_recorded(output).0)];
    let waiting = still_waiting(output, &waiting);
    assert_eq!(waiting.len(), 1);
    serde_json::from_str(&serde_json::to_string(&waiting).unwrap()).unwrap()
  }

  #[test]
  fn after_a_restart_an_untouched_volume_is_put_back_once() {
    let output = FakeOutput::new(0.5, &[(true, true), (false, false)]);
    let waiting = note_after_a_restart(&output);
    assert_eq!(still_waiting(&output, &waiting), []);
    assert_eq!(output.volume.get(), Some(0.5));
  }

  #[test]
  fn after_a_restart_a_volume_the_speaker_changed_stays_and_the_note_goes() {
    // The last one is the finest step of a Mac's volume keys.
    for theirs in [0.0, 0.3, 0.5, 0.8, 0.1 + 1.0 / 64.0] {
      let output = FakeOutput::new(0.5, &[(true, true), (false, false)]);
      let waiting = note_after_a_restart(&output);
      output.volume.set(Some(theirs));
      assert_eq!(still_waiting(&output, &waiting), []);
      assert_eq!(output.volume.get(), Some(theirs));
    }
  }

  #[test]
  fn after_a_restart_another_output_is_never_touched() {
    let output = FakeOutput::new(0.1, &[]);
    let waiting = vec![unplugged("dock", 0.5)];
    assert_eq!(still_waiting(&output, &waiting), waiting);
    assert_eq!(output.volume.get(), Some(0.1));
  }

  /// Asks this computer, sound device or not, and changes nothing on it.
  #[test]
  fn this_computers_outputs_answer_without_a_panic() {
    let _ = platform::plays_on_headphones();
    let _ = platform::default_output_device_id();
    let missing = "stella-no-such-audio-device";
    assert_eq!(Outputs.read(missing), None);
    assert!(!Outputs.set(missing, 0.5));
    platform::resume_sessions(&["stella-no-such-app".to_string()]);
  }

  #[test]
  fn the_oldest_unplugged_output_is_forgotten_first() {
    let waiting = (0..=MAX_UNPLUGGED).fold(Vec::new(), |waiting, index| {
      with_unplugged(waiting, unplugged(&format!("output {index}"), 0.5))
    });
    assert_eq!(waiting.len(), MAX_UNPLUGGED);
    assert_eq!(waiting[0].device, "output 1");
  }

  #[test]
  fn a_dictation_that_ends_at_once_does_not_wait_out_the_delay() {
    let ended = Arc::new(AtomicBool::new(false));
    let ended_before = Arc::clone(&ended);
    let waiting = thread::spawn(move || {
      wait_unless_ended(Duration::from_secs(600), &ended_before);
    });
    ended.store(true, Ordering::SeqCst);
    waiting.thread().unpark();
    waiting.join().unwrap();
  }

  #[test]
  fn quitting_waits_for_a_change_puts_it_back_and_allows_no_other() {
    let changes = Changes::new();
    let order = Mutex::new(Vec::new());
    changes.change(|| {
      // Held for the whole change, so a quit that takes it has waited.
      assert!(changes.quitting.try_lock().is_err());
      order.lock().unwrap().push("lowered");
    });
    changes.quit(|| {
      // Set only under the lock: the quit took it before it restores.
      assert!(*changes.quitting.try_lock().unwrap());
      order.lock().unwrap().push("put back");
    });
    changes.change(|| order.lock().unwrap().push("lowered after quitting"));
    assert_eq!(order.into_inner().unwrap(), ["lowered", "put back"]);
  }

  #[test]
  fn a_stored_choice_that_cannot_be_read_changes_nothing() {
    assert_eq!(
      WhileDictating::from_stored(Err("locked".to_string())),
      WhileDictating::Nothing
    );
    assert_eq!(WhileDictating::from_stored(Ok(None)), WhileDictating::Lower);
    assert_eq!(
      WhileDictating::from_stored(Ok(Some("nothing".to_string()))),
      WhileDictating::Nothing
    );
  }

  #[test]
  fn the_record_of_a_change_reads_back() {
    let lowered = Held::Lowered {
      device: "BuiltInSpeakerDevice".to_string(),
      previous: 0.5,
      lowered: 0.1,
      read_back: true,
    };
    let paused = Held::Paused {
      players: vec![Player::Spotify],
    };
    let sessions = Held::PausedSessions {
      apps: vec!["Spotify.exe".to_string(), String::new()],
    };
    for held in [lowered, paused, sessions] {
      let stored = serde_json::to_string(&held).unwrap();
      assert_eq!(serde_json::from_str::<Held>(&stored).unwrap(), held);
    }
  }

  fn apps(apps: &[&str]) -> Vec<String> {
    apps.iter().map(ToString::to_string).collect()
  }

  fn paused_now(apps: &[Option<&str>]) -> Vec<Option<String>> {
    apps
      .iter()
      .map(|app| app.map(ToString::to_string))
      .collect()
  }

  #[test]
  fn after_a_crash_only_sessions_dictation_paused_are_resumed() {
    // The player dictation paused is paused still; another app's paused
    // session was paused by the speaker.
    assert_eq!(
      sessions_to_resume(
        &apps(&["Spotify.exe"]),
        &paused_now(&[Some("Chrome"), Some("Spotify.exe")])
      ),
      vec![1]
    );
    // Two sessions of one app held, both paused still.
    assert_eq!(
      sessions_to_resume(
        &apps(&["Chrome", "Chrome"]),
        &paused_now(&[Some("Chrome"), Some("Chrome")])
      ),
      vec![0, 1]
    );
    // One was resumed by the speaker meanwhile: the other is played.
    assert_eq!(
      sessions_to_resume(&apps(&["Chrome", "Chrome"]), &paused_now(&[Some("Chrome")])),
      vec![0]
    );
  }

  #[test]
  fn a_session_that_cannot_be_told_apart_is_left_alone() {
    // One Chrome session held, two paused now: one of them the speaker
    // paused, and which cannot be told.
    assert!(
      sessions_to_resume(
        &apps(&["Chrome"]),
        &paused_now(&[Some("Chrome"), Some("Chrome")])
      )
      .is_empty()
    );
    // A session that does not name its app matches nothing held.
    assert!(sessions_to_resume(&apps(&[""]), &paused_now(&[None])).is_empty());
    assert!(sessions_to_resume(&[], &paused_now(&[Some("Chrome")])).is_empty());
  }

  #[test]
  fn doing_nothing_starts_nothing() {
    assert!(begin(WhileDictating::Nothing, true, Duration::ZERO).is_none());
  }
}
