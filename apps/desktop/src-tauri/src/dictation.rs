//! Hold-to-talk dictation into any app. Speech is transcribed on this
//! computer: audio never leaves it and is never stored. The finished text is
//! kept only in stella's own clipboard history on this computer, labelled as
//! a dictation, while that history is on (and, while it holds the last one,
//! in memory to insert it again: `dictation_retype`). Insertion
//! normally borrows the clipboard until the text is read. An unread paste
//! stays available for manual paste. With AI cleanup on, the transcribed text,
//! never the audio, goes through stella to the organization's AI provider
//! before it is typed, with the kind of app it goes to and, when the user
//! shares them, the window title and the text before the cursor; stella
//! stores none of it.
//! Only when the user chooses stella AI for transcription does the audio
//! leave this computer.
//!
//! This module owns the preferences, the speech model file and the key it
//! listens for (`dictation_hold_key` holds the rules for that key).
//! `dictation_engine` owns capture, transcription and insertion on one thread;
//! `dictation_live` transcribes each stretch of speech while the key is down.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine drive these")
)]

use std::{
  path::PathBuf,
  sync::{Mutex, mpsc::Sender},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, EventId, Listener, Manager, State};
use tauri_plugin_global_shortcut::{
  Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

pub(crate) use crate::dictation_hold_key::Control;
use crate::{
  clipboard_shortcut::ShortcutKeys,
  device_preference::DevicePreference,
  dictation_app_settings::{self, AppSetting, RecentApp},
  dictation_citations::CitationForm,
  dictation_cleanup::{
    self, CleanupForm, CleanupModels, CleanupPreferences, CleanupStyle,
  },
  dictation_cleanup_skip::{SkipKeyReport, Skipped},
  dictation_cloud::{self, CloudModels, Destination, ModelClass},
  dictation_context::{self, Sharing},
  dictation_edits::{self, LearnFromEdits, LearnFromEditsState},
  dictation_fix,
  dictation_focus::{self, FocusTarget},
  dictation_format::Segment,
  dictation_gesture::{self, Claimer, DictationId, GestureDriver, GestureInputs},
  dictation_hold_key::{
    self, Action, Gesture, GlobeKey, HoldChoice, KeyMode, LockGestures, MenuCommand,
  },
  dictation_language::{self, Choice, LanguageSnapshot},
  dictation_local_cleanup::{self, CleanupPlace, End, LocalMiss, LocalSkip, Side},
  dictation_media::{self, WhileDictating},
  dictation_model_download::{self, ModelSource},
  dictation_retype::{self, LastDictation, LastSource, Request},
  dictation_voice_commands::{Phrases, PhrasesSnapshot, VoiceCommand},
  dictation_words,
  feature_gate::{DesktopFeature, FeatureAccess, FeatureGates, OffReason},
  http_client::{DesktopHttpClient, HttpClientOptions},
};

const PREFERENCE_FILE_NAME: &str = "dictation-enabled";
/// On unless the user turned it off.
const CLEANUP_PREFERENCE_FILE_NAME: &str = "dictation-cleanup";
/// The cleanup style; absent or unknown: polished.
const CLEANUP_STYLE_PREFERENCE_FILE_NAME: &str = "dictation-cleanup-style";
/// How dictated legal citations are written; absent or unknown: in
/// citation form.
const CITATIONS_PREFERENCE_FILE_NAME: &str = "dictation-citations";
/// A language the cleanup contract lists to write the text in, or `off`
/// (and absent): the spoken language.
const TRANSLATE_TO_PREFERENCE_FILE_NAME: &str = "dictation-translate-to";
/// What the speaker wrote for cleanup to follow; absent: nothing. Several
/// lines may be stored.
const CLEANUP_INSTRUCTIONS_PREFERENCE_FILE_NAME: &str =
  "dictation-cleanup-instructions";
/// The model the speaker chose for cleanup, as the chat model picker names
/// it; absent: automatic.
const CLEANUP_MODEL_PREFERENCE_FILE_NAME: &str = "dictation-cleanup-model";
/// Where cleanup runs; absent or unknown: automatic.
const CLEANUP_PLACE_PREFERENCE_FILE_NAME: &str = "dictation-cleanup-place";
/// `auto` or a language code the speech model lists.
const LANGUAGE_PREFERENCE_FILE_NAME: &str = "dictation-language";
/// `local` (this computer, the default) or `cloud` (stella AI).
const DESTINATION_PREFERENCE_FILE_NAME: &str = "dictation-destination";
/// The stella AI transcription model the user picked; absent: the default.
/// A recording transcribed with stella AI uses it too.
const CLOUD_MODEL_PREFERENCE_FILE_NAME: &str = "dictation-cloud-model";
/// Who runs the stored model, on which side of the region and whether its
/// provider keeps the audio, as the list said when it was stored, with the
/// id it was stored for; empty where the list named no provider.
const CLOUD_MODEL_CLASS_PREFERENCE_FILE_NAME: &str = "dictation-cloud-model-class";

/// A model's class as kept, with the model it belongs to: a class written
/// beside an id that was not (a write cut short) belongs to no model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredClass {
  model_id: String,
  class: ModelClass,
}
/// Off unless the user turned it on: cleanup also gets the window title.
const SHARE_WINDOW_TITLE_PREFERENCE_FILE_NAME: &str = "dictation-share-window-title";
/// Off unless the user turned it on: cleanup also gets the text before the
/// cursor.
const SHARE_TEXT_BEFORE_CURSOR_PREFERENCE_FILE_NAME: &str =
  "dictation-share-text-before-cursor";
/// On unless the user turned it off: a short sound when dictation starts
/// and stops listening.
const SOUNDS_PREFERENCE_FILE_NAME: &str = "dictation-sounds";
const BAR_PLACEMENT_FILE_NAME: &str = "dictation-bar-placement";
const INSERT_TEXT_FILE_NAME: &str = "dictation-insert-text";
/// On unless the user turned it off: a shortcut types the last dictation
/// again.
const RETYPE_SHORTCUT_PREFERENCE_FILE_NAME: &str = "dictation-retype-shortcut";
/// On unless the user turned it off: a shortcut opens the panel that fixes
/// the words of a dictation.
const FIX_SHORTCUT_PREFERENCE_FILE_NAME: &str = "dictation-fix-shortcut";
/// The key dictation listens for; absent: this computer's default.
const HOLD_KEY_PREFERENCE_FILE_NAME: &str = "dictation-hold-key";
/// How the key starts and ends a dictation; absent: hold, or lock.
const KEY_MODE_PREFERENCE_FILE_NAME: &str = "dictation-key-mode";
/// The phrases that finish a hands-free dictation; absent: the built-in
/// ones for the speaker's languages.
const STOP_PHRASES_PREFERENCE_FILE_NAME: &str = "dictation-stop-phrases";
/// The phrases that turn the rest of a dictation into an instruction for
/// AI cleanup; absent: the built-in ones for the speaker's languages.
const INSTRUCTION_PHRASES_PREFERENCE_FILE_NAME: &str = "dictation-instruction-phrases";
const MAX_MODEL_ID_BYTES: usize = 128;
const ENABLED_VALUE: &str = "on";
const DISABLED_VALUE: &str = "off";
/// Payload-free: windows read the new state through the snapshot command.
const CHANGED_EVENT: &str = "dictation-changed";

/// Set by the build script for targets the speech engine supports.
const SUPPORTED: bool = cfg!(dictation);

/// Parakeet Ultra by Moondream (CC BY 4.0), quantized by handy-computer.
const MODEL_FILE_NAME: &str = "parakeet-ultra-Q8_0.gguf";
const MODEL_URL: &str = "https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/a1539be1b849ea7463b88343e5277b373d0c4ea9/parakeet-ultra-Q8_0.gguf";
const MODEL_BYTES: u64 = 740_363_168;
const MODEL_SHA256: &str =
  "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59";
/// The speech model's name in the local log: its file name without the
/// extension.
pub fn local_model_id() -> &'static str {
  MODEL_FILE_NAME
    .strip_suffix(".gguf")
    .unwrap_or(MODEL_FILE_NAME)
}

/// Enough progress events to look alive, few enough to stay cheap.
const PROGRESS_STEP_BYTES: u64 = MODEL_BYTES / 100;

pub(crate) fn shortcut() -> Shortcut {
  Shortcut::new(Some(Modifiers::CONTROL.union(Modifiers::ALT)), Code::Space)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
  SwitchMicrophone(DictationId, Option<String>),
  /// What the key did to dictation `id`.
  Key(DictationId, Action, Option<crate::dictation_ai::Binding>),
  /// Stop any recording and discard it: the key's listener was replaced.
  Discard,
  /// Type the last dictation again into the app focused when it was asked
  /// for; ignored while one is recording. When `generation` is `Some`, only
  /// that temporary dictation generation may be typed.
  Retype {
    focus: Option<FocusTarget>,
    generation: Option<u64>,
  },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ModelState {
  Missing,
  Downloading { received: u64, total: u64 },
  Failed,
  Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
  Idle,
  Recording,
  Transcribing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
  Accessibility,
  Microphone,
  /// An open microphone with access delivered only zeros.
  MicrophoneSilent,
  ModelMissing,
  Transcription,
  /// Another app had focus by the time the text was ready; nothing was typed.
  FocusChanged,
  /// Focus could not be read again before typing, so nothing was typed.
  FocusUnconfirmed,
  /// Shortcut keys were still held down when the text was ready; typing
  /// would have combined them with the text, so nothing was typed.
  ShortcutHeld,
  /// No clipboard read yet. The user can still paste the text.
  PasteUnread,
  /// The app uses Shift+Insert to paste.
  #[cfg_attr(
    all(target_os = "macos", not(test)),
    expect(
      dead_code,
      reason = "Only Windows sends Shift+Insert. Both targets test the shared failure and notice mapping."
    )
  )]
  PasteUnreadInsert,
  /// Another copy interrupted the paste. Pasting would insert that copy.
  PasteReplaced,
  /// stella AI could not transcribe, and this computer has no speech model to
  /// fall back to.
  CloudTranscription,
  ServerUpdate,
  AiNotPermitted,
  /// A password field had focus at the press or before typing: the
  /// dictation was neither kept nor typed.
  PasswordField,
  /// The microphone delivered sound but no speech came of it: nothing
  /// loud enough, or a model that heard no words.
  NothingHeard,
  /// The Mac's lid is closed, cutting off its built-in microphone.
  LidClosed,
}

/// A dictation that went wrong, and whether its text is in stella's
/// clipboard history all the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failed {
  pub failure: Failure,
  pub kept_in_history: bool,
}

impl From<Failure> for Failed {
  fn from(failure: Failure) -> Self {
    Self {
      failure,
      kept_in_history: false,
    }
  }
}

struct ReportedFailure {
  failed: Failed,
  input_device: Option<String>,
}

/// Whether dictation, or stella AI transcription within it, can be used
/// here and, when it cannot, whether the organization turned it off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DictationAccess {
  Available,
  /// Managed policy turned it off: the windows say so, whatever the user
  /// chose and the server allows.
  Managed,
  /// This build or account does not have it: the windows do not offer it.
  Unavailable,
}

impl DictationAccess {
  /// Dictation's access in a build that can or cannot run the model.
  pub(crate) const fn of(supported: bool, gate: FeatureAccess) -> Self {
    if !supported {
      return Self::Unavailable;
    }
    match gate {
      FeatureAccess::Enabled => Self::Available,
      FeatureAccess::Off(OffReason::BlockedByPolicy) => Self::Managed,
      FeatureAccess::Off(
        OffReason::Undecided
        | OffReason::SignedOut
        | OffReason::ReconnectNeeded
        | OffReason::NotAvailable,
      ) => Self::Unavailable,
    }
  }

  /// stella AI transcription goes no further than dictation itself.
  pub(crate) const fn within(self, cloud: FeatureAccess) -> Self {
    match self {
      Self::Available => Self::of(true, cloud),
      Self::Managed | Self::Unavailable => self,
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationSnapshot {
  access: DictationAccess,
  enabled: bool,
  cleanup: bool,
  /// How cleanup writes the text.
  cleanup_style: CleanupStyle,
  /// The language cleanup writes the text in; `None` for the spoken one.
  translate_to: Option<&'static str>,
  /// What the speaker wrote for cleanup to follow; `None` for nothing.
  cleanup_instructions: Option<String>,
  /// The phrases after which the rest of a dictation is an instruction for
  /// cleanup, with the built-in ones for the speaker's languages.
  instruction_phrases: PhrasesSnapshot,
  /// How dictated legal citations are written.
  citation_form: CitationForm,
  /// The model the speaker chose for cleanup; `None` for automatic.
  cleanup_model: Option<String>,
  /// Where the speaker wants cleanup to run, why this computer could not do it
  /// now, and why the last cleanup was written in the cloud although the
  /// speaker chose this computer.
  cleanup_place: CleanupPlace,
  cleanup_computer_miss: Option<LocalMiss>,
  cleanup_fallback: Option<LocalMiss>,
  /// Whether a short sound marks the start and the end of listening.
  sounds: bool,
  bar_placement: BarPlacement,
  insert_text: InsertText,
  /// What happens to other sound while recording, what this computer
  /// offers, and whether only while it plays through speakers.
  while_dictating: WhileDictating,
  while_dictating_offered: &'static [WhileDictating],
  speakers_only: bool,
  /// Whether cleanup also gets the focused window's title.
  share_window_title: bool,
  /// Whether cleanup also gets the text before the cursor.
  share_text_before_cursor: bool,
  /// Whether this computer can read the text before the cursor; without it
  /// the window does not offer the switch.
  text_before_cursor_available: bool,
  /// Whether the field a dictation went into is read again to learn from
  /// the speaker's edits, and for how long after a dictation at most.
  learn_from_edits: LearnFromEditsState,
  learn_from_edits_seconds: u64,
  /// Whether a dictation's text goes to clipboard history: not while the
  /// user paused it or the organization turned it off.
  keeps_in_history: bool,
  language: LanguageSnapshot,
  /// The speaker's custom words and the forms each is misheard as, kept on
  /// this computer for the dictation account.
  custom_words: Vec<dictation_words::CustomWord>,
  /// Settings for one app or kind of app over the global ones, and the
  /// apps dictated into since stella started, offered for a new entry.
  app_settings: Vec<AppSetting>,
  recent_apps: Vec<RecentApp>,
  /// Whether stella AI transcription can be chosen; otherwise the window
  /// offers no choice of destination and says when the organization keeps
  /// transcription on this computer.
  cloud_access: DictationAccess,
  /// The destination dictation uses: this computer whenever stella AI is
  /// not available, whatever the stored preference says.
  destination: Destination,
  /// The user picked the destination; until then setup suggests one.
  destination_chosen: bool,
  cloud_model: Option<String>,
  /// A model was stored but cannot be read: the window shows none chosen,
  /// so the speaker picks one, never the region's default as if chosen.
  cloud_model_unreadable: bool,
  model: ModelState,
  model_bytes: u64,
  /// Where this computer runs the speech model, on Windows; `None` where
  /// there is no choice.
  speech_backend: Option<crate::dictation_gpu::Backend>,
  phase: Phase,
  failure: Option<Failure>,
  failure_input_device: Option<String>,
  /// Whether the failed dictation's text is in clipboard history.
  failure_kept_in_history: bool,
  /// The combination of Control, Option (Alt) and Space, one of the choices.
  keys: ShortcutKeys,
  shortcut_taken: bool,
  /// The key dictation listens for, and what this computer offers.
  hold_key: HoldChoice,
  hold_keys: &'static [HoldChoice],
  /// The hold key cannot be heard yet: on a Mac, until stella has
  /// Accessibility access.
  hold_key_waiting: bool,
  /// The system acts on the hold key as well, as macOS does on fn until its
  /// Keyboard settings say otherwise.
  system_responds_to_hold_key: bool,
  /// How the key starts and ends a dictation, what is offered, and how the
  /// chosen key locks a dictation.
  key_mode: KeyMode,
  key_modes: &'static [KeyMode],
  lock_gestures: LockGestures,
  /// The phrases that finish a hands-free dictation, with the built-in ones
  /// for the speaker's languages.
  stop_phrases: PhrasesSnapshot,
  /// Whether a shortcut types the last dictation again, its keys, and
  /// whether another app holds them.
  retype_shortcut: bool,
  retype_keys: ShortcutKeys,
  retype_shortcut_taken: bool,
  /// The same for the shortcut that fixes a dictation's words.
  fix_shortcut: bool,
  fix_keys: ShortcutKeys,
  fix_shortcut_taken: bool,
}

/// Whether one of dictation's own shortcuts is registered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShortcutListening {
  None,
  Registered,
  /// The OS refused it: another app holds the combination.
  Taken,
}

/// What listens for the key while dictation runs.
enum Listening {
  None,
  Combination,
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  Hold(
    #[allow(dead_code, reason = "held only so that dropping it stops the listener")]
    stella_desktop_macos::HoldKeyListener,
  ),
}

struct Inner {
  enabled: bool,
  cleanup: bool,
  cleanup_style: CleanupStyle,
  translate_to: Option<&'static str>,
  cleanup_preferences: CleanupPreferences,
  cleanup_place: CleanupPlace,
  /// Only in memory.
  cleanup_fallback: Option<LocalMiss>,
  citation_form: CitationForm,
  app_settings: Vec<AppSetting>,
  /// Only in memory.
  recent_apps: Vec<RecentApp>,
  sounds: bool,
  bar_placement: BarPlacement,
  insert_text: InsertText,
  while_dictating: WhileDictating,
  speakers_only: bool,
  share_window_title: bool,
  share_text_before_cursor: bool,
  learn_from_edits: LearnFromEdits,
  language: Choice,
  destination: Destination,
  /// The user picked the destination; until then setup suggests one.
  destination_chosen: bool,
  cloud_model: Option<String>,
  /// A model was stored but could not be read: nothing goes to stella AI
  /// until the speaker picks one, never the region's default in its place.
  cloud_model_unreadable: bool,
  cloud_model_class: Option<StoredClass>,
  model: ModelState,
  phase: Phase,
  failure: Option<ReportedFailure>,
  shortcut_taken: bool,
  hold_key: HoldChoice,
  hold_key_waiting: bool,
  key_mode: KeyMode,
  stop_phrases: Phrases,
  instruction_phrases: Phrases,
  listening: Listening,
  started: bool,
  /// Where the key's listener and the engine report to the gesture.
  gesture: Option<GestureDriver>,
  retype_shortcut: bool,
  retype_listening: ShortcutListening,
  fix_shortcut: bool,
  fix_listening: ShortcutListening,
  /// Only in memory, and only while clipboard history holds it.
  last: Option<LastDictation>,
  /// Cancellation flag of the currently recording, transcribing, or cleaning-up
  /// dictation, so off, sign-out, or quit interrupts immediately.
  active_cancelled: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
  /// Bumped whenever temporary in-memory retention is invalidated (sign-out,
  /// lock, quit, or next dictation start), so an in-flight delivery cannot
  /// store text from an earlier account or session.
  temporary_epoch: u64,
  /// Forgets the last dictation once clipboard history no longer holds it.
  history_listener: Option<EventId>,
  /// Counts listeners started, so a stopped one cannot report its state.
  listener_generation: u64,
  commands: Option<Sender<Command>>,
}

impl Inner {
  /// Whether the note changed. A cleanup that began under another choice says
  /// nothing about this one, which cleared the note when it was made.
  fn note_cleanup(
    &mut self,
    place: CleanupPlace,
    answered: Option<Side>,
    computer: &End<LocalSkip>,
  ) -> bool {
    if self.cleanup_place != place {
      return false;
    }
    let fallback = dictation_local_cleanup::fallback(place, answered, computer);
    let changed = self.cleanup_fallback != fallback;
    self.cleanup_fallback = fallback;
    changed
  }

  fn heard_key(&self) -> Option<HoldChoice> {
    heard_key(self.hold_key, &self.listening, self.hold_key_waiting)
  }

  fn local_cleanup(&self) -> dictation_local_cleanup::Settings {
    dictation_local_cleanup::Settings {
      running: self.commands.is_some(),
      cleanup: self.cleanup,
      apps: self.app_settings.clone(),
      place: self.cleanup_place,
      model_chosen: self.cleanup_preferences.model.is_some(),
    }
  }
}

pub struct DictationState(Mutex<Inner>);

impl DictationState {
  pub fn load() -> Self {
    let preference = DevicePreference::in_app_data(PREFERENCE_FILE_NAME);
    let enabled = SUPPORTED && preference.read().as_deref() == Some(ENABLED_VALUE);
    let cleanup = DevicePreference::in_app_data(CLEANUP_PREFERENCE_FILE_NAME)
      .read()
      .as_deref()
      != Some(DISABLED_VALUE);
    let cleanup_style = CleanupStyle::parse(
      DevicePreference::in_app_data(CLEANUP_STYLE_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let translate_to = DevicePreference::in_app_data(TRANSLATE_TO_PREFERENCE_FILE_NAME)
      .read()
      .and_then(|stored| dictation_cleanup::translation_language(&stored));
    let cleanup_preferences = stored_cleanup_preferences(
      &DevicePreference::in_app_data(CLEANUP_INSTRUCTIONS_PREFERENCE_FILE_NAME),
      &DevicePreference::in_app_data(CLEANUP_MODEL_PREFERENCE_FILE_NAME),
    );
    let cleanup_place =
      DevicePreference::in_app_data(CLEANUP_PLACE_PREFERENCE_FILE_NAME)
        .read()
        .and_then(|stored| CleanupPlace::parse(&stored))
        .unwrap_or_default();
    let citation_form = CitationForm::parse(
      DevicePreference::in_app_data(CITATIONS_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let sounds = DevicePreference::in_app_data(SOUNDS_PREFERENCE_FILE_NAME)
      .read()
      .as_deref()
      != Some(DISABLED_VALUE);
    let retype_shortcut =
      DevicePreference::in_app_data(RETYPE_SHORTCUT_PREFERENCE_FILE_NAME)
        .read()
        .as_deref()
        != Some(DISABLED_VALUE);
    let while_dictating = WhileDictating::from_stored(
      DevicePreference::in_app_data(dictation_media::PREFERENCE_FILE_NAME)
        .read_stored(),
    );
    let speakers_only = DevicePreference::in_app_data(
      dictation_media::SPEAKERS_ONLY_PREFERENCE_FILE_NAME,
    )
    .read()
    .as_deref()
      != Some(DISABLED_VALUE);
    let fix_shortcut = DevicePreference::in_app_data(FIX_SHORTCUT_PREFERENCE_FILE_NAME)
      .read()
      .as_deref()
      != Some(DISABLED_VALUE);
    let shared = |file_name: &str| {
      DevicePreference::in_app_data(file_name).read().as_deref() == Some(ENABLED_VALUE)
    };
    let share_window_title = shared(SHARE_WINDOW_TITLE_PREFERENCE_FILE_NAME);
    let share_text_before_cursor =
      shared(SHARE_TEXT_BEFORE_CURSOR_PREFERENCE_FILE_NAME);
    let learn_from_edits = LearnFromEdits::parse(
      DevicePreference::in_app_data(dictation_edits::PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let app_settings = dictation_app_settings::parse(
      DevicePreference::in_app_data(dictation_app_settings::PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let language = Choice::parse(
      DevicePreference::in_app_data(LANGUAGE_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let stored_destination =
      DevicePreference::in_app_data(DESTINATION_PREFERENCE_FILE_NAME).read();
    let destination = Destination::parse(stored_destination.as_deref());
    let (cloud_model, cloud_model_unreadable) = stored_cloud_model(
      &DevicePreference::in_app_data(CLOUD_MODEL_PREFERENCE_FILE_NAME),
    );
    let cloud_model_class =
      DevicePreference::in_app_data(CLOUD_MODEL_CLASS_PREFERENCE_FILE_NAME)
        .read()
        .and_then(|stored| serde_json::from_str(&stored).ok());
    let hold_key = HoldChoice::parse(
      DevicePreference::in_app_data(HOLD_KEY_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let key_mode = KeyMode::parse(
      DevicePreference::in_app_data(KEY_MODE_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let stop_phrases = Phrases::parse(
      DevicePreference::in_app_data(STOP_PHRASES_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    let instruction_phrases = Phrases::parse(
      DevicePreference::in_app_data(INSTRUCTION_PHRASES_PREFERENCE_FILE_NAME)
        .read()
        .as_deref(),
    );
    Self(Mutex::new(Inner {
      enabled,
      cleanup,
      cleanup_style,
      translate_to,
      cleanup_preferences,
      cleanup_place,
      cleanup_fallback: None,
      citation_form,
      app_settings,
      recent_apps: Vec::new(),
      sounds,
      bar_placement: BarPlacement::load(&DevicePreference::in_app_data(
        BAR_PLACEMENT_FILE_NAME,
      )),
      insert_text: InsertText::load(&DevicePreference::in_app_data(
        INSERT_TEXT_FILE_NAME,
      )),
      while_dictating,
      speakers_only,
      share_window_title,
      share_text_before_cursor,
      learn_from_edits,
      language,
      destination,
      destination_chosen: stored_destination.is_some(),
      cloud_model,
      cloud_model_unreadable,
      cloud_model_class,
      model: if installed_model().is_some() {
        ModelState::Ready
      } else {
        ModelState::Missing
      },
      phase: Phase::Idle,
      failure: None,
      shortcut_taken: false,
      hold_key,
      hold_key_waiting: false,
      key_mode,
      stop_phrases,
      instruction_phrases,
      listening: Listening::None,
      started: false,
      gesture: None,
      retype_shortcut,
      retype_listening: ShortcutListening::None,
      fix_shortcut,
      fix_listening: ShortcutListening::None,
      last: None,
      active_cancelled: None,
      temporary_epoch: 0,
      history_listener: None,
      listener_generation: 0,
      commands: None,
    }))
  }

  pub(crate) fn register_active_cancelled(
    &self,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
  ) {
    self.update(|inner| inner.active_cancelled = Some(cancelled));
  }

  pub(crate) fn remember_last_state(&self, last: LastDictation) -> bool {
    self.update(|inner| inner.last.replace(last).is_none())
  }

  #[cfg(test)]
  pub(crate) fn last_for_test(&self) -> Option<LastDictation> {
    self.update(|inner| inner.last.clone())
  }

  pub(crate) fn clear_active_cancelled(
    &self,
    cancelled: &std::sync::Arc<std::sync::atomic::AtomicBool>,
  ) {
    self.update(|inner| {
      if inner
        .active_cancelled
        .as_ref()
        .is_some_and(|active| std::sync::Arc::ptr_eq(active, cancelled))
      {
        inner.active_cancelled = None;
      }
    });
  }

  #[cfg(test)]
  pub(crate) fn set_commands_for_test(&self, tx: std::sync::mpsc::Sender<Command>) {
    self.update(|inner| inner.commands = Some(tx));
  }

  /// Sets the active dictation's cancellation flag and queues `Command::Discard`
  /// so a dictation still recording closes its microphone and bar at once, while
  /// one in `Phase::Transcribing` or AI cleanup stops without delivering text.
  pub(crate) fn cancel_active(&self) {
    self.update(|inner| {
      if let Some(active) = &inner.active_cancelled {
        active.store(true, std::sync::atomic::Ordering::SeqCst);
      }
      if let Some(sender) = &inner.commands
        && sender.send(Command::Discard).is_err()
      {
        tracing::warn!("dictation engine stopped");
      }
    });
  }

  pub(crate) fn temporary_epoch(&self) -> u64 {
    self.update(|inner| inner.temporary_epoch)
  }

  pub(crate) fn store_temporary_last(
    &self,
    expected_epoch: u64,
    generation: u64,
    screen_locked: bool,
    transcript: String,
    cleaned: Option<Vec<Segment>>,
  ) -> Option<(bool, std::time::Instant)> {
    // Do not store if the screen is already locked; a lock and unlock
    // completing within this check-to-store moment is accepted.
    if screen_locked {
      return None;
    }
    let expires_at = std::time::Instant::now() + dictation_retype::TEMPORARY_RETENTION;
    self.update(|inner| {
      if inner.temporary_epoch != expected_epoch {
        return None;
      }
      let first = inner
        .last
        .replace(LastDictation {
          source: LastSource::Temporary {
            generation,
            expires_at,
          },
          transcript,
          cleaned,
        })
        .is_none();
      Some((first, expires_at))
    })
  }

  pub(crate) fn stop_state(&self) -> Option<EventId> {
    self.update(|inner| {
      // Cancel the running dictation first, then clear held text and raise its epoch.
      if let Some(active) = &inner.active_cancelled {
        active.store(true, std::sync::atomic::Ordering::SeqCst);
      }
      inner.commands = None;
      inner.failure = None;
      inner.last = None;
      inner.temporary_epoch = inner.temporary_epoch.wrapping_add(1);
      inner.history_listener.take()
    })
  }

  pub(crate) fn invalidate_temporary_last(&self) -> bool {
    self.update(|inner| {
      inner.temporary_epoch = inner.temporary_epoch.wrapping_add(1);
      if matches!(
        inner.last,
        Some(LastDictation {
          source: LastSource::Temporary { .. },
          ..
        })
      ) {
        inner.last = None;
        true
      } else {
        false
      }
    })
  }

  fn snapshot(
    &self,
    access: DictationAccess,
    cloud_access: DictationAccess,
    inferred: Vec<&'static str>,
    keeps_in_history: bool,
  ) -> DictationSnapshot {
    let inner = self.0.lock().unwrap_or_else(|error| error.into_inner());
    let cloud_available = cloud_access == DictationAccess::Available;
    let speaker = dictation_language::speaker_languages(&inner.language, &inferred);
    // Paste advice belongs only to the immediate notice. The clipboard
    // may already hold something else by the time Settings opens.
    let failure = inner.failure.as_ref().filter(|report| {
      !crate::dictation_notice::NoticeKind::of(report.failed.failure)
        .is_some_and(crate::dictation_notice::NoticeKind::is_paste)
    });
    DictationSnapshot {
      access,
      enabled: inner.enabled,
      cleanup: inner.cleanup,
      cleanup_style: inner.cleanup_style,
      translate_to: inner.translate_to,
      cleanup_instructions: inner.cleanup_preferences.custom_instructions.clone(),
      instruction_phrases: inner
        .instruction_phrases
        .snapshot(VoiceCommand::Instruction, &speaker),
      cleanup_model: inner.cleanup_preferences.model.clone(),
      cleanup_place: inner.cleanup_place,
      cleanup_computer_miss: None,
      cleanup_fallback: inner.cleanup_fallback,
      citation_form: inner.citation_form,
      sounds: inner.sounds,
      bar_placement: inner.bar_placement,
      insert_text: inner.insert_text,
      while_dictating: inner.while_dictating,
      while_dictating_offered: WhileDictating::OFFERED,
      speakers_only: inner.speakers_only,
      share_window_title: inner.share_window_title,
      share_text_before_cursor: inner.share_text_before_cursor
        && dictation_context::TEXT_BEFORE_CURSOR_SUPPORTED,
      text_before_cursor_available: dictation_context::TEXT_BEFORE_CURSOR_SUPPORTED,
      learn_from_edits: learn_from_edits_state(inner.learn_from_edits),
      learn_from_edits_seconds: dictation_edits::WATCH_SECONDS,
      keeps_in_history,
      language: LanguageSnapshot::new(&inner.language, inferred),
      custom_words: Vec::new(),
      app_settings: inner.app_settings.clone(),
      recent_apps: inner.recent_apps.clone(),
      cloud_access,
      destination: inner.destination.effective(cloud_available),
      destination_chosen: inner.destination_chosen,
      cloud_model: inner.cloud_model.clone(),
      cloud_model_unreadable: inner.cloud_model_unreadable,
      model: inner.model,
      model_bytes: MODEL_BYTES,
      speech_backend: crate::dictation_gpu::shown_backend(),
      phase: inner.phase,
      failure: failure.map(|report| report.failed.failure),
      failure_input_device: failure.and_then(|report| report.input_device.clone()),
      failure_kept_in_history: failure
        .is_some_and(|report| report.failed.kept_in_history),
      keys: ShortcutKeys::of(&shortcut()),
      shortcut_taken: inner.shortcut_taken,
      hold_key: inner.hold_key,
      hold_keys: HoldChoice::OFFERED,
      hold_key_waiting: inner.hold_key_waiting,
      system_responds_to_hold_key: false,
      key_mode: inner.key_mode,
      key_modes: KeyMode::OFFERED,
      lock_gestures: inner.hold_key.lock_gestures(),
      stop_phrases: inner.stop_phrases.snapshot(VoiceCommand::Stop, &speaker),
      retype_shortcut: inner.retype_shortcut,
      retype_keys: ShortcutKeys::of(&dictation_retype::shortcut()),
      retype_shortcut_taken: inner.retype_listening == ShortcutListening::Taken,
      fix_shortcut: inner.fix_shortcut,
      fix_keys: ShortcutKeys::of(&dictation_fix::shortcut()),
      fix_shortcut_taken: inner.fix_listening == ShortcutListening::Taken,
    }
  }

  fn update<T>(&self, apply: impl FnOnce(&mut Inner) -> T) -> T {
    let mut inner = self.0.lock().unwrap_or_else(|error| error.into_inner());
    apply(&mut inner)
  }

  /// Writes `value` to `preference` and only then applies `apply`, under one
  /// lock: the state never holds a preference that is not stored, so a
  /// failed write changes nothing and a retry writes again.
  fn store<T>(
    &self,
    preference: &DevicePreference,
    value: &str,
    apply: impl FnOnce(&mut Inner) -> T,
  ) -> Result<T, String> {
    let mut inner = self.0.lock().unwrap_or_else(|error| error.into_inner());
    preference.write(value)?;
    Ok(apply(&mut inner))
  }
}

pub(crate) fn publish(app: &AppHandle) {
  if let Err(error) = app.emit(CHANGED_EVENT, ()) {
    tracing::warn!(%error, "dictation change event failed");
  }
}

/// Whether the hidden preview window should be created ahead of the first press.
const fn should_warm_preview(
  started: bool,
  listening: bool,
  hold_key_waiting: bool,
  access: DictationAccess,
  enabled: bool,
  floating: bool,
) -> bool {
  started
    && listening
    && !hold_key_waiting
    && matches!(access, DictationAccess::Available)
    && enabled
    && floating
}

/// What a change came to, and whether it moved a setting that a Claude Code
/// waiting for the next dictation depends on.
struct Changed<T> {
  value: T,
  /// The key presses arrive from, when that changed.
  heard_key: Option<Option<HoldChoice>>,
  local_cleanup: bool,
  started: bool,
  listening: bool,
  hold_key_waiting: bool,
  enabled: bool,
  floating: bool,
}

impl<T> Changed<T> {
  fn by(inner: &mut Inner, apply: impl FnOnce(&mut Inner) -> T) -> Self {
    let before = inner.local_cleanup();
    let heard_before = inner.heard_key();
    let value = apply(inner);
    let heard_key = inner.heard_key();
    Self {
      value,
      heard_key: (heard_key != heard_before).then_some(heard_key),
      local_cleanup: inner.local_cleanup() != before,
      started: inner.started,
      listening: !matches!(inner.listening, Listening::None),
      hold_key_waiting: inner.hold_key_waiting,
      enabled: inner.enabled,
      floating: inner.bar_placement == BarPlacement::Floating,
    }
  }

  /// The one place that ends the waiting Claude Code for a setting, so no
  /// command that changes one has to.
  fn announce(self, app: &AppHandle) -> T {
    if self.local_cleanup {
      dictation_local_cleanup::cool(app);
    }
    if should_warm_preview(
      self.started,
      self.listening,
      self.hold_key_waiting,
      access(app),
      self.enabled,
      self.floating,
    ) {
      crate::dictation_preview::warm_window(app);
    }
    if let Some(key) = self.heard_key {
      crate::dictation_preview::finish_key(app, key.map(HoldChoice::named));
    }
    publish(app);
    self.value
  }
}

fn change<T>(app: &AppHandle, apply: impl FnOnce(&mut Inner) -> T) -> T {
  app
    .state::<DictationState>()
    .update(|inner| Changed::by(inner, apply))
    .announce(app)
}

/// A preference change: stored first, then applied and published.
fn change_preference<T>(
  app: &AppHandle,
  file_name: &str,
  value: &str,
  apply: impl FnOnce(&mut Inner) -> T,
) -> Result<T, String> {
  let changed = app.state::<DictationState>().store(
    &DevicePreference::in_app_data(file_name),
    value,
    |inner| Changed::by(inner, apply),
  )?;
  Ok(changed.announce(app))
}

const fn stored_switch(enabled: bool) -> &'static str {
  if enabled {
    ENABLED_VALUE
  } else {
    DISABLED_VALUE
  }
}

/// The microphone the speaker chose; `None` for the system default.
pub fn microphone_choice() -> Option<crate::dictation_microphone::Choice> {
  crate::dictation_microphone::Choice::parse(
    DevicePreference::in_app_data(crate::dictation_microphone::PREFERENCE_FILE_NAME)
      .read()
      .as_deref(),
  )
}

/// The chosen microphone was not connected at the press; `using` records.
pub fn report_missing_microphone(
  app: &AppHandle,
  missing: &str,
  using: Option<String>,
) {
  tracing::info!(
    "dictation chose the system default: the chosen microphone is not connected"
  );
  crate::dictation_notice::on_missing_microphone(app, missing, using);
}

#[tauri::command]
pub async fn dictation_get_microphones(
  app: AppHandle,
) -> Result<crate::dictation_microphone::MicrophonesSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  tauri::async_runtime::spawn_blocking(crate::dictation_microphone::list)
    .await
    .map_err(crate::logging::with_cause_logged(
      "microphones could not be listed",
    ))
}

/// Records from `id` from the next press; `None` for the system default.
#[tauri::command]
pub async fn dictation_set_microphone(
  app: AppHandle,
  id: Option<String>,
) -> Result<crate::dictation_microphone::MicrophonesSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  tauri::async_runtime::spawn_blocking(move || {
    crate::dictation_microphone::choose(id.as_deref())
  })
  .await
  .map_err(crate::logging::with_cause_logged(
    "the microphone could not be chosen",
  ))?
}

/// Whether a dictation is recording now: the microphone test waits.
pub fn recording(app: &AppHandle) -> bool {
  app
    .state::<DictationState>()
    .update(|inner| inner.phase == Phase::Recording)
}

/// What the tray shows for dictation: `None` wherever the Settings window
/// shows no Dictation page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DictationInTray {
  /// Turned off by the organization: the tray says so and offers nothing.
  Managed,
  Offered(TrayDictation),
}

/// What the tray offers for dictation the organization has not turned off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayDictation {
  pub enabled: bool,
  pub hold_key: HoldChoice,
  /// The dictation language choice and this computer's languages, for the
  /// quick switch.
  pub language: Choice,
  pub inferred: Vec<&'static str>,
  /// Whether there is a last dictation to type again.
  pub can_retype: bool,
  /// Whether a dictation records now, for the start or stop item.
  pub phase: Phase,
}

pub fn tray_state(app: &AppHandle) -> Option<DictationInTray> {
  match access(app) {
    DictationAccess::Unavailable => None,
    DictationAccess::Managed => Some(DictationInTray::Managed),
    DictationAccess::Available => {
      let inferred = dictation_language::inferred(app);
      Some(DictationInTray::Offered(
        app.state::<DictationState>().update(|inner| TrayDictation {
          enabled: inner.enabled,
          hold_key: inner.hold_key,
          language: inner.language.clone(),
          inferred,
          can_retype: inner.last.is_some(),
          phase: inner.phase,
        }),
      ))
    }
  }
}

/// A build that can run the model, for an account the server enabled and
/// an organization that did not turn dictation off.
pub(crate) fn access(app: &AppHandle) -> DictationAccess {
  DictationAccess::of(
    SUPPORTED,
    app
      .state::<FeatureGates>()
      .access(DesktopFeature::Dictation),
  )
}

pub(crate) fn available(app: &AppHandle) -> bool {
  access(app) == DictationAccess::Available
}

fn model_path() -> Option<PathBuf> {
  crate::app_data::path(crate::app_data::AppDataRoot::Dictation)
    .map(|dir| dir.join(MODEL_FILE_NAME))
}

/// The model file, once a complete download sits at its path. Its digest was
/// checked before the rename that put it there.
pub fn installed_model() -> Option<PathBuf> {
  model_path().filter(|path| {
    std::fs::symlink_metadata(path)
      .is_ok_and(|meta| meta.is_file() && meta.len() == MODEL_BYTES)
  })
}

/// The language hint for the model and the languages the speaker uses.
pub struct SpeakerLanguage {
  pub hint: Option<&'static str>,
  pub speaker: Vec<&'static str>,
  /// Every language of this computer and stella's interface language, for
  /// Automatic cloud dictation; empty when a language was chosen or when one
  /// of them is written in a script stella does not know.
  pub automatic_languages: Vec<&'static str>,
}

/// What the current language choice means on this computer right now.
pub fn language(app: &AppHandle) -> SpeakerLanguage {
  let choice = app
    .state::<DictationState>()
    .update(|inner| inner.language.clone());
  speaker_language(app, choice)
}

fn speaker_language(app: &AppHandle, choice: Choice) -> SpeakerLanguage {
  let tags = match choice {
    Choice::Automatic => dictation_language::device_tags(app),
    Choice::Language(_) => Vec::new(),
  };
  let automatic_languages = dictation_language::automatic_speaker_languages(
    &choice,
    &tags,
    crate::i18n::active_locale(),
  );
  let inferred = dictation_language::infer(tags);
  SpeakerLanguage {
    hint: dictation_language::hint(&choice, &inferred),
    speaker: dictation_language::speaker_languages(&choice, &inferred),
    automatic_languages,
  }
}

/// The stored stella AI model, and whether one was stored but cannot be
/// read: a file that fails to read or holds no valid model id. Nothing
/// stored is no model and readable: the region's default is then the
/// speaker's choice.
fn stored_cloud_model(preference: &DevicePreference) -> (Option<String>, bool) {
  match preference.read_stored() {
    Ok(None) => (None, false),
    Ok(Some(model_id)) if valid_model_id(&model_id) => (Some(model_id), false),
    Ok(Some(_)) | Err(_) => (None, true),
  }
}

/// Whether a stored model could not be read; until the speaker picks one,
/// no dictation goes to stella AI.
pub fn cloud_model_unreadable(app: &AppHandle) -> bool {
  app
    .state::<DictationState>()
    .update(|inner| inner.cloud_model_unreadable)
}

fn valid_model_id(model_id: &str) -> bool {
  !model_id.is_empty()
    && model_id.len() <= MAX_MODEL_ID_BYTES
    && !model_id.chars().any(char::is_control)
}

/// Whether the server enables stella AI transcription alongside dictation
/// and the organization lets audio leave this computer.
pub(crate) fn cloud_access(app: &AppHandle) -> DictationAccess {
  access(app).within(
    app
      .state::<FeatureGates>()
      .access(DesktopFeature::DictationCloud),
  )
}

pub(crate) fn cloud_available(app: &AppHandle) -> bool {
  cloud_access(app) == DictationAccess::Available
}

/// Where a dictation is transcribed, and the stella AI model it uses there.
/// A stored `cloud` without the server's decision is this computer.
pub fn destination(app: &AppHandle) -> (Destination, Option<String>) {
  let cloud_available = cloud_available(app);
  app.state::<DictationState>().update(|inner| {
    (
      inner.destination.effective(cloud_available),
      inner.cloud_model.clone(),
    )
  })
}

/// The stored model's class, as the list gave it when the model was stored.
pub fn cloud_model_class(app: &AppHandle) -> Option<ModelClass> {
  app.state::<DictationState>().update(|inner| {
    inner
      .cloud_model_class
      .clone()
      .filter(|kept| inner.cloud_model.as_deref() == Some(kept.model_id.as_str()))
      .map(|kept| kept.class)
  })
}

/// Read before every chunk sent to stella AI: dictation is still on and
/// still set to stella AI, and the server still enables both.
pub fn cloud_chosen(app: &AppHandle) -> bool {
  let cloud_available = cloud_available(app);
  app.state::<DictationState>().update(|inner| {
    inner.enabled && inner.destination.effective(cloud_available) == Destination::Cloud
  })
}

/// Stores the model dictation now uses with its class, so the window shows
/// and keeps what is used and a withdrawn model can later give way only to
/// one of its class; nothing is written when both are already stored.
pub fn adopt_cloud_model(
  app: &AppHandle,
  model_id: &str,
  class: Option<ModelClass>,
) -> Result<(), String> {
  if !valid_model_id(model_id) {
    return Err("this transcription model is not offered".to_string());
  }
  let stored_class = class.map(|class| StoredClass {
    model_id: model_id.to_string(),
    class,
  });
  let (stored, kept_class) = app
    .state::<DictationState>()
    .update(|inner| (inner.cloud_model.clone(), inner.cloud_model_class.clone()));
  if stored.as_deref() == Some(model_id) && kept_class == stored_class {
    return Ok(());
  }
  // The class names its model, so a write cut short between the two files
  // never gives one model another's class.
  let encoded = stored_class
    .as_ref()
    .and_then(|class| serde_json::to_string(class).ok())
    .unwrap_or_default();
  change_preference(
    app,
    CLOUD_MODEL_CLASS_PREFERENCE_FILE_NAME,
    &encoded,
    |inner| {
      inner.cloud_model_class = stored_class;
    },
  )?;
  change_preference(app, CLOUD_MODEL_PREFERENCE_FILE_NAME, model_id, |inner| {
    inner.cloud_model = Some(model_id.to_string());
    inner.cloud_model_unreadable = false;
  })
}

/// The server's stella AI decision changed: windows read the new snapshot.
pub fn apply_cloud_gate(app: &AppHandle) {
  change(app, |_inner| ());
}

/// A short Option tap never opens the microphone, so it cannot rely on
/// the recording's startup checks to rule out unavailable dictation.
pub(crate) fn tap_hint_key(app: &AppHandle) -> Option<HoldChoice> {
  use crate::permissions::{self, DesktopSurface, PermissionStatus};

  if !available(app)
    || !permissions::required_permissions(DesktopSurface::Dictation)
      .iter()
      .all(|&permission| {
        matches!(
          permissions::status(app, permission),
          PermissionStatus::Granted | PermissionStatus::NotApplicable
        )
      })
  {
    return None;
  }
  let cloud = cloud_available(app);
  app.state::<DictationState>().update(|inner| {
    (inner.enabled
      && inner.gesture.is_some()
      && inner.commands.is_some()
      && !inner.hold_key_waiting
      && !inner.shortcut_taken
      && inner.key_mode == KeyMode::HoldOrLock
      && inner.phase == Phase::Idle
      && (inner.model == ModelState::Ready
        || inner.destination.effective(cloud) == Destination::Cloud))
      .then_some(inner.hold_key)
  })
}

/// The key dictation listens for.
pub fn hold_key(app: &AppHandle) -> HoldChoice {
  app.state::<DictationState>().update(|inner| inner.hold_key)
}

/// The chosen key while presses of it arrive: its listener was started and
/// is not waiting for the system to let it listen.
fn heard_key(
  hold_key: HoldChoice,
  listening: &Listening,
  hold_key_waiting: bool,
) -> Option<HoldChoice> {
  (!matches!(listening, Listening::None) && !hold_key_waiting).then_some(hold_key)
}

/// The key that finishes a locked dictation; `None` while no press of it
/// arrives.
pub fn finish_key(app: &AppHandle) -> Option<String> {
  app
    .state::<DictationState>()
    .update(|inner| inner.heard_key())
    .map(HoldChoice::named)
}

/// What a dictation into the app focused at the press runs with.
pub struct ForApp {
  pub cleanup: bool,
  pub language: SpeakerLanguage,
  /// What cleanup may read besides the kind of app: nothing without it.
  pub sharing: Sharing,
}

/// The settings for the app focused at the press, over the global ones;
/// the app joins the recent ones offered for an entry of its own.
pub fn for_app(app: &AppHandle, focus: Option<&FocusTarget>) -> ForApp {
  let identifier = focus.and_then(|target| target.identifier.as_deref());
  let (applied, sharing, noted) = app.state::<DictationState>().update(|inner| {
    let noted = identifier.zip(focus).is_some_and(|(identifier, target)| {
      dictation_app_settings::note_recent(
        &mut inner.recent_apps,
        identifier,
        &target.name,
      )
    });
    let applied = dictation_app_settings::apply(
      &inner.app_settings,
      identifier,
      inner.cleanup,
      &inner.language,
    );
    let sharing = sharing_with(inner, applied.cleanup);
    (applied, sharing, noted)
  });
  // Settings offers the app the moment it is dictated into.
  if noted {
    publish(app);
  }
  ForApp {
    cleanup: applied.cleanup,
    language: speaker_language(app, applied.language),
    sharing,
  }
}

/// Whether a finished dictation goes through AI cleanup before it is typed.
pub fn cleanup_enabled(app: &AppHandle) -> bool {
  app.state::<DictationState>().update(|inner| inner.cleanup)
}

/// How cleanup is asked to write a dictation.
pub fn cleanup_form(app: &AppHandle) -> CleanupForm {
  app.state::<DictationState>().update(|inner| CleanupForm {
    style: inner.cleanup_style,
    translate_to: inner.translate_to,
  })
}

/// How dictated legal citations are written.
pub fn citation_form(app: &AppHandle) -> CitationForm {
  app
    .state::<DictationState>()
    .update(|inner| inner.citation_form)
}

/// What the speaker wrote for cleanup to follow and the model they chose.
pub fn cleanup_preferences(app: &AppHandle) -> CleanupPreferences {
  app
    .state::<DictationState>()
    .update(|inner| inner.cleanup_preferences.clone())
}

/// What cleanup on this computer goes by, as it is set now.
pub fn local_cleanup_settings(app: &AppHandle) -> dictation_local_cleanup::Settings {
  app
    .state::<DictationState>()
    .update(|inner| inner.local_cleanup())
}

/// Keeps, for Settings, why the cloud wrote the last cleanup although the
/// speaker chose this computer. `place` is the choice the cleanup began with.
pub fn note_cleanup(
  app: &AppHandle,
  place: CleanupPlace,
  answered: Option<Side>,
  computer: &End<LocalSkip>,
) {
  let changed = app
    .state::<DictationState>()
    .update(|inner| inner.note_cleanup(place, answered, computer));
  if changed {
    publish(app);
  }
}

/// The stored instructions and model, each held to the contract again: a
/// file edited by hand, or written under an older bound, reads as none.
fn stored_cleanup_preferences(
  instructions: &DevicePreference,
  model: &DevicePreference,
) -> CleanupPreferences {
  CleanupPreferences {
    custom_instructions: instructions.read().and_then(|stored| {
      dictation_cleanup::custom_instructions(&stored)
        .ok()
        .flatten()
    }),
    model: model
      .read()
      .and_then(|stored| dictation_cleanup::cleanup_model(&stored).ok().flatten()),
  }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BarPlacement {
  Floating,
  UnderIcon,
}

impl BarPlacement {
  fn load(preference: &DevicePreference) -> Self {
    match preference.read_stored().and_then(|value| {
      value
        .map(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
        .transpose()
    }) {
      Ok(placement) => placement.unwrap_or(Self::Floating),
      Err(error) => {
        tracing::warn!(%error, "could not read dictation bar placement");
        Self::Floating
      }
    }
  }
}

pub(crate) fn floating(app: &AppHandle) -> bool {
  app
    .state::<DictationState>()
    .update(|inner| inner.bar_placement == BarPlacement::Floating)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InsertText {
  #[default]
  Paste,
  Type,
}

impl InsertText {
  fn load(preference: &DevicePreference) -> Self {
    match preference.read_stored().and_then(|value| {
      value
        .map(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
        .transpose()
    }) {
      Ok(mode) => mode.unwrap_or(Self::Paste),
      Err(error) => {
        tracing::warn!(%error, "could not read dictation insert text preference");
        Self::Paste
      }
    }
  }
}

pub(crate) fn insert_text(app: &AppHandle) -> InsertText {
  app
    .state::<DictationState>()
    .update(|inner| inner.insert_text)
}

/// Whether a short sound marks the start and the end of listening.
pub fn sounds_enabled(app: &AppHandle) -> bool {
  app.state::<DictationState>().update(|inner| inner.sounds)
}

fn learn_from_edits_state(choice: LearnFromEdits) -> LearnFromEditsState {
  LearnFromEditsState::of(
    choice,
    crate::managed_policy::current().dictation_learn_from_edits_disabled,
  )
}

/// Whether the field a dictation went into is read to learn from the
/// speaker's edits, now.
pub fn learn_from_edits(app: &AppHandle) -> LearnFromEditsState {
  learn_from_edits_state(
    app
      .state::<DictationState>()
      .update(|inner| inner.learn_from_edits),
  )
}

/// Remembers a dictation clipboard history just kept, for typing it again;
/// the tray offers that once there is one.
pub fn remember_last(app: &AppHandle, last: LastDictation) {
  let first = app.state::<DictationState>().remember_last_state(last);
  if first {
    crate::activity::refresh_tray(app);
  }
}

/// Current temporary-retention epoch, captured when a dictation starts and
/// checked inside `store_temporary_last` so a sign-out, lock, quit, or newer
/// dictation invalidates any pending temporary store.
pub fn temporary_epoch(app: &AppHandle) -> u64 {
  app.state::<DictationState>().temporary_epoch()
}

/// Whether the screen is locked. Where that cannot be read it counts as
/// locked, so nothing is kept in memory there.
fn is_screen_locked() -> bool {
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  {
    stella_desktop_macos::screen_state() == stella_desktop_macos::ScreenState::Locked
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    true
  }
}

/// Remembers the whole dictation in memory ONLY when clipboard history was
/// off, another copy replaced the board mid-dictation, and a non-password
/// guard refused typing. Dropped at the next dictation start, quit, screen
/// lock, account change, or after `TEMPORARY_RETENTION` (10 minutes).
/// Returns the stored generation if `expected_epoch` is still current and
/// the screen is not locked.
pub fn remember_temporary_last(
  app: &AppHandle,
  expected_epoch: u64,
  transcript: String,
  cleaned: Option<Vec<Segment>>,
) -> Option<u64> {
  use std::sync::atomic::{AtomicU64, Ordering};
  static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
  // Called from the dictation-engine worker thread (never the main thread).
  let screen_locked = is_screen_locked();
  let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
  let (first, expires_at) = app.state::<DictationState>().store_temporary_last(
    expected_epoch,
    generation,
    screen_locked,
    transcript,
    cleaned,
  )?;
  if first {
    crate::activity::refresh_tray(app);
  }
  let watch_app = app.clone();
  tauri::async_runtime::spawn(async move {
    loop {
      tokio::time::sleep(std::time::Duration::from_secs(1)).await;
      let still_held = watch_app.state::<DictationState>().update(|inner| {
        matches!(
          inner.last,
          Some(LastDictation {
            source: LastSource::Temporary {
              generation: active,
              ..
            },
            ..
          }) if active == generation
        )
      });
      if !still_held {
        break;
      }
      let locked = tokio::task::spawn_blocking(is_screen_locked)
        .await
        .unwrap_or(false);
      if locked || std::time::Instant::now() >= expires_at {
        drop_temporary_generation(&watch_app, generation);
        break;
      }
    }
  });
  Some(generation)
}

fn drop_temporary_generation(app: &AppHandle, generation: u64) {
  let dropped = app.state::<DictationState>().update(|inner| {
    let matches = matches!(
      inner.last,
      Some(LastDictation {
        source: LastSource::Temporary {
          generation: active,
          ..
        },
        ..
      }) if active == generation
    );
    if matches {
      inner.last = None;
      true
    } else {
      false
    }
  });
  if dropped {
    crate::activity::refresh_tray(app);
    crate::dictation_notice::refresh_panel(app);
  }
}

/// Drops any temporary in-memory `LastDictation` and invalidates any in-flight
/// temporary store from an earlier account/session (sign-out, lock, quit, or
/// next dictation start).
pub fn drop_temporary_last(app: &AppHandle) {
  let dropped = app.state::<DictationState>().invalidate_temporary_last();
  if dropped {
    crate::activity::refresh_tray(app);
    crate::dictation_notice::refresh_panel(app);
  }
}

/// The active temporary in-memory `LastDictation` generation, if still held
/// and not expired or locked.
pub fn temporary_last_generation(app: &AppHandle) -> Option<u64> {
  let source = app
    .state::<DictationState>()
    .update(|inner| inner.last.as_ref().map(|last| last.source.clone()))?;
  let LastSource::Temporary { generation, .. } = source else {
    return None;
  };
  let locked = is_screen_locked();
  if dictation_retype::should_drop_temporary(&source, std::time::Instant::now(), locked)
  {
    drop_temporary_generation(app, generation);
    return None;
  }
  Some(generation)
}

/// Whether `generation` is still the active temporary `LastDictation`.
pub fn is_temporary_generation_held(app: &AppHandle, generation: u64) -> bool {
  temporary_last_generation(app) == Some(generation)
}

/// Runs the retype path carrying `generation` all the way to the engine, so
/// even if another dictation arrives during the settle time nothing of it is
/// typed.
pub fn retype_temporary_generation(app: &AppHandle, generation: u64) {
  if is_temporary_generation_held(app, generation) {
    request_retype(app, Request::Tray, Some(generation));
  }
}

/// The last dictation, while clipboard history still holds it (or while a
/// temporary in-memory copy is still within its lifetime and unlocked).
pub fn last_dictation(app: &AppHandle) -> Option<LastDictation> {
  let last = app
    .state::<DictationState>()
    .update(|inner| inner.last.clone())?;
  match &last.source {
    LastSource::History(id) => {
      if crate::clipboard::holds_dictation(app, id) {
        return Some(last);
      }
      forget_last_history_id(app, id);
      None
    }
    LastSource::Temporary { generation, .. } => {
      let locked = is_screen_locked();
      if dictation_retype::should_drop_temporary(
        &last.source,
        std::time::Instant::now(),
        locked,
      ) {
        drop_temporary_generation(app, *generation);
        return None;
      }
      Some(last)
    }
  }
}

/// Forgets the last dictation once clipboard history no longer holds it:
/// deleted, history cleared or paused, or turned off. Checked off the thread
/// that announced the change, which may still hold history's lock.
fn forget_last_unless_held(app: &AppHandle) {
  let Some(id) = app
    .state::<DictationState>()
    .update(|inner| match &inner.last {
      Some(LastDictation {
        source: LastSource::History(id),
        ..
      }) => Some(id.clone()),
      _ => None,
    })
  else {
    return;
  };
  let app = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    if !crate::clipboard::holds_dictation(&app, &id) {
      forget_last_history_id(&app, &id);
    }
  });
}

fn forget_last_history_id(app: &AppHandle, id: &str) {
  let forgot = app.state::<DictationState>().update(|inner| {
    let matches = matches!(
      &inner.last,
      Some(LastDictation {
        source: LastSource::History(active),
        ..
      }) if active == id
    );
    if matches {
      inner.last = None;
      true
    } else {
      false
    }
  });
  if forgot {
    crate::activity::refresh_tray(app);
  }
}

/// The tray's "type the last dictation again".
pub fn retype_from_tray(app: &AppHandle) {
  request_retype(app, Request::Tray, None);
}

/// What the tray's start, stop or cancel came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FromTray {
  /// Handed to the key's gesture, which takes it as it takes the key.
  Sent,
  /// Nothing listens for dictation: it is off, turned off by the
  /// organization, or its key could not be watched. Settings says which.
  NotListening,
}

/// The tray's start, stop or cancel goes through the key's gesture, so a
/// dictation the tray starts is hands-free and ends every way a locked one
/// does: the key pressed again, Escape, a stop phrase, or the tray. A start
/// waits for the menu to close and focus to settle on the app under it,
/// then reaches the engine as a key press does: that app is where the text
/// goes, and the same checks (a password field, the speech model,
/// Accessibility, the microphone) stop it with the same notice.
pub fn from_tray(app: &AppHandle, command: MenuCommand) -> FromTray {
  let inputs = if available(app) {
    gesture_inputs(app)
  } else {
    None
  };
  let Some(inputs) = inputs else {
    return FromTray::NotListening;
  };
  let send = inputs.menu_action(command);
  match command {
    MenuCommand::Stop | MenuCommand::Cancel => send(),
    MenuCommand::Start => {
      let spawned = std::thread::Builder::new()
        .name("dictation-tray-start".to_string())
        .spawn(move || {
          std::thread::sleep(dictation_retype::TRAY_SETTLE);
          send();
        });
      if let Err(error) = spawned {
        tracing::warn!(%error, "dictation from the tray could not start");
      }
    }
  }
  FromTray::Sent
}

/// Reads the focus as the request arrives, off the thread that delivered
/// it (the focus lookup waits for the main thread), and only then queues
/// it: a request that waits behind a dictation types only into the app
/// that was focused when it was made.
fn request_retype(app: &AppHandle, request: Request, generation: Option<u64>) {
  let app = app.clone();
  let spawned = std::thread::Builder::new()
    .name("dictation-retype".to_string())
    .spawn(move || {
      if request == Request::Tray {
        std::thread::sleep(dictation_retype::TRAY_SETTLE);
      }
      let focus = dictation_focus::current(&app);
      send_command(&app, Command::Retype { focus, generation });
    });
  if let Err(error) = spawned {
    tracing::warn!(%error, "dictation retype could not start");
  }
}

/// What happens to other sound while recording, and whether only while it
/// plays through speakers.
pub fn while_dictating(app: &AppHandle) -> (WhileDictating, bool) {
  app
    .state::<DictationState>()
    .update(|inner| (inner.while_dictating, inner.speakers_only))
}

/// Starts a dictation: marks it recording and reads the speech model under
/// the lock the model's removal takes, so a removal either sees the dictation
/// and refuses, or has already marked the model missing and none is used.
pub fn start_recording(app: &AppHandle) -> Option<PathBuf> {
  let (model, flipped) = change(app, |inner| {
    let flipped = enter_phase(inner, Phase::Recording);
    let model = if inner.model == ModelState::Missing {
      None
    } else {
      installed_model()
    };
    (model, flipped)
  });
  show_phase_in_tray(app, Phase::Recording, flipped);
  model
}

pub fn set_phase(app: &AppHandle, phase: Phase) {
  let flipped = change(app, |inner| enter_phase(inner, phase));
  show_phase_in_tray(app, phase, flipped);
}

/// Moves to `phase`; whether recording started or stopped with it, which
/// swaps the tray's start and stop items.
fn enter_phase(inner: &mut Inner, phase: Phase) -> bool {
  let flipped = (inner.phase == Phase::Recording) != (phase == Phase::Recording);
  inner.phase = phase;
  flipped
}

/// What cleanup may read about where the text goes besides the kind of app:
/// nothing while cleanup is off, otherwise what the speaker shares.
const fn sharing_with(inner: &Inner, cleanup: bool) -> Sharing {
  Sharing {
    window_title: cleanup && inner.share_window_title,
    text_before_cursor: cleanup
      && inner.share_text_before_cursor
      && dictation_context::TEXT_BEFORE_CURSOR_SUPPORTED,
  }
}

/// Records the failure for Settings → Dictation and, where the speaker would
/// otherwise see nothing, tells them at once.
pub fn report_failure(app: &AppHandle, failed: impl Into<Failed>) {
  report_input_failure(app, failed, None);
}

/// `report_failure`, naming the input device the dictation listened to.
pub fn report_input_failure(
  app: &AppHandle,
  failed: impl Into<Failed>,
  input_device: Option<String>,
) {
  report_input_failure_with_retype(app, failed, input_device, None);
}

/// `report_input_failure`, carrying the exact temporary recovery generation
/// stored for this delivery (never whatever happens to be held later).
pub fn report_input_failure_with_retype(
  app: &AppHandle,
  failed: impl Into<Failed>,
  input_device: Option<String>,
  retype_generation: Option<u64>,
) {
  let failed = failed.into();
  change(app, |inner| {
    inner.failure = Some(ReportedFailure {
      failed,
      input_device: input_device.clone(),
    });
  });
  crate::dictation_notice::on_failure_with_retype(
    app,
    failed.failure,
    input_device,
    retype_generation,
  );
}

pub fn clear_failure(app: &AppHandle) {
  change(app, |inner| inner.failure = None);
}

/// The only sign of recording away from the settings window, and the
/// tray's start or stop item once recording started or stopped.
fn show_phase_in_tray(app: &AppHandle, phase: Phase, flipped: bool) {
  let mark = match phase {
    Phase::Idle => None,
    Phase::Recording => Some("●"),
    Phase::Transcribing => Some("…"),
  };
  crate::tray::set_status_mark(app, mark);
  if flipped && crate::tray::DICTATION_FROM_MENU == crate::tray::FromMenu::Offered {
    crate::activity::refresh_tray(app);
  }
}

pub(crate) fn send_command(app: &AppHandle, command: Command) {
  let sender = app
    .state::<DictationState>()
    .update(|inner| inner.commands.clone());
  if let Some(sender) = sender
    && sender.send(command).is_err()
  {
    tracing::warn!("dictation engine stopped");
  }
}

impl DictationState {
  /// Sends `command` from the hold key listener started as `generation`,
  /// under the lock `unlisten` advances the generation under: a stopped
  /// listener's command is dropped, so it can never follow the `Cancel` that
  /// replaced the listener. The channel is unbounded, so sending under the
  /// lock never blocks.
  fn send_from_listener(&self, generation: u64, command: Command) {
    let delivered = self.update(|inner| {
      if inner.listener_generation != generation {
        return true;
      }
      inner
        .commands
        .as_ref()
        .is_none_or(|sender| sender.send(command).is_ok())
    });
    if !delivered {
      tracing::warn!("dictation engine stopped");
    }
  }
}

fn on_shortcut(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
  let input = match event.state {
    ShortcutState::Pressed => dictation_hold_key::Input::Down { others_held: false },
    ShortcutState::Released => dictation_hold_key::Input::Up,
  };
  if let Some(inputs) = gesture_inputs(app) {
    inputs.key(input);
  }
}

/// Where the running listener's gesture takes reports.
fn gesture_inputs(app: &AppHandle) -> Option<GestureInputs> {
  app
    .state::<DictationState>()
    .update(|inner| inner.gesture.as_ref().map(GestureDriver::inputs))
}

pub(crate) fn control(app: &AppHandle, id: DictationId, action: Control) {
  if let Some(inputs) = gesture_inputs(app) {
    inputs.control(id, action);
  }
}

/// The engine ended dictation `id` without the key: its gesture forgets it,
/// so the next press starts a new one.
pub fn ended_without_key(app: &AppHandle, id: DictationId) {
  if let Some(inputs) = gesture_inputs(app) {
    inputs.ended(id);
  }
}

/// Takes Escape for the cleanup that starts now, where the dictation key's
/// listener takes it; `report` hears whether it is. Without a listener,
/// dictation having been turned off since the key was let go, nothing is taken
/// and nothing skips. A listener that is replaced meanwhile gives Escape up,
/// and the new one does not take it for a cleanup that already runs.
pub fn claim_escape_for_cleanup(
  app: &AppHandle,
  report: SkipKeyReport,
) -> Option<(dictation_gesture::CleanupClaim, Skipped)> {
  gesture_inputs(app).map(|inputs| inputs.claim_for_cleanup(report))
}

/// Starts the gesture for the chosen key and mode, reporting to the engine
/// as listener `generation`.
fn start_gesture(
  app: &AppHandle,
  pending: dictation_gesture::PendingGesture,
  generation: u64,
  claimer: Claimer,
) {
  let (choice, mode) = app
    .state::<DictationState>()
    .update(|inner| (inner.hold_key, inner.key_mode));
  let commands_app = app.clone();
  let send = move |id, action, account| {
    commands_app
      .state::<DictationState>()
      .send_from_listener(generation, Command::Key(id, action, account));
  };
  let driver = pending.start(app.clone(), Gesture::new(mode, choice), send, claimer);
  app
    .state::<DictationState>()
    .update(|inner| inner.gesture = driver);
}

fn prepare_gesture(app: &AppHandle) -> dictation_gesture::PendingGesture {
  let listener = app.clone();
  // A busy settings lock must never stall the keyboard hook for a hint.
  let idle = move || {
    let state = listener.state::<DictationState>();
    state
      .0
      .try_lock()
      .is_ok_and(|inner| inner.phase == Phase::Idle)
  };
  let app = app.clone();
  dictation_gesture::prepare(idle, move || {
    app
      .state::<FeatureGates>()
      .account_binding(DesktopFeature::Dictation)
  })
}

/// Starts listening for the chosen key. A listener that cannot start leaves
/// the reason in the snapshot.
fn listen(app: &AppHandle) {
  let (choice, generation) = app.state::<DictationState>().update(|inner| {
    inner.listener_generation += 1;
    (inner.hold_key, inner.listener_generation)
  });
  // The shortcut's handler reports to this gesture; a hold key's listener
  // starts its own.
  if choice == HoldChoice::Combination {
    let claimer = Claimer::shortcuts(app.clone(), choice);
    start_gesture(app, prepare_gesture(app), generation, claimer);
  }
  let listening = match choice {
    HoldChoice::Combination => {
      match app.global_shortcut().on_shortcut(shortcut(), on_shortcut) {
        Ok(()) => Listening::Combination,
        Err(error) => {
          tracing::warn!(%error, "dictation shortcut could not be registered");
          change(app, |inner| inner.shortcut_taken = true);
          Listening::None
        }
      }
    }
    _ => listen_for_hold_key(app, choice, generation),
  };
  change(app, |inner| inner.listening = listening);
}

/// What a listener's report is to the gesture.
#[cfg(any(target_os = "macos", target_os = "windows"))]
const fn gesture_input(
  edge: stella_desktop_macos::HoldEdge,
) -> dictation_hold_key::Input {
  use dictation_hold_key::Input;
  use stella_desktop_macos::{HoldEdge, OtherKey};

  match edge {
    HoldEdge::Down { others_held } => Input::Down { others_held },
    HoldEdge::Up => Input::Up,
    HoldEdge::OtherKey(OtherKey::Modifier) => {
      Input::OtherKey(dictation_hold_key::OtherKey::Modifier)
    }
    HoldEdge::OtherKey(OtherKey::NonModifier) => {
      Input::OtherKey(dictation_hold_key::OtherKey::NonModifier)
    }
    HoldEdge::Escape => Input::Escape,
  }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn listen_for_hold_key(
  app: &AppHandle,
  choice: HoldChoice,
  generation: u64,
) -> Listening {
  use stella_desktop_macos::{HoldEdge, HoldKey};

  let key = match choice {
    HoldChoice::Fn => HoldKey::Fn,
    HoldChoice::RightOption => HoldKey::RightOption,
    HoldChoice::RightCommand => HoldKey::RightCommand,
    HoldChoice::RightControl => HoldKey::RightControl,
    HoldChoice::ControlWindows | HoldChoice::Combination => HoldKey::ControlWindows,
  };
  // Edges reported before the gesture starts wait for it.
  let pending = prepare_gesture(app);
  let inputs = pending.inputs();
  #[cfg(target_os = "windows")]
  let hook_inputs = inputs.clone();
  let on_edge = move |edge: HoldEdge| inputs.key(gesture_input(edge));
  let state_app = app.clone();
  let on_listening = move |listening: bool| {
    #[cfg(target_os = "windows")]
    hook_inputs.listening(listening);
    change(&state_app, |inner| {
      if inner.listener_generation == generation {
        inner.hold_key_waiting = !listening;
      }
    });
  };
  match stella_desktop_macos::listen_for_hold_key(key, on_edge, on_listening) {
    Ok(listener) => {
      start_gesture(
        app,
        pending,
        generation,
        hold_key_claimer(app, choice, &listener),
      );
      Listening::Hold(listener)
    }
    Err(_unsupported) => {
      tracing::warn!("dictation hold key could not be watched");
      change(app, |inner| inner.hold_key_waiting = true);
      Listening::None
    }
  }
}

/// The Windows hook sees Escape itself.
#[cfg(target_os = "windows")]
fn hold_key_claimer(
  _app: &AppHandle,
  _choice: HoldChoice,
  listener: &stella_desktop_macos::HoldKeyListener,
) -> Claimer {
  Claimer::hook(listener.escape_claim())
}

/// The Mac listener sees modifier changes only: Escape and Space are
/// shortcuts while claimed, and their presses are not keys typed on the
/// hold key.
#[cfg(target_os = "macos")]
fn hold_key_claimer(
  app: &AppHandle,
  choice: HoldChoice,
  listener: &stella_desktop_macos::HoldKeyListener,
) -> Claimer {
  let presses = listener.claimed_presses();
  Claimer::counted_shortcuts(
    app.clone(),
    choice,
    std::sync::Arc::new(move || presses.count()),
  )
}

/// No other platform offers a hold key.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn listen_for_hold_key(
  _app: &AppHandle,
  _choice: HoldChoice,
  _generation: u64,
) -> Listening {
  Listening::None
}

/// The tray's "fix last dictation".
pub fn fix_from_tray(app: &AppHandle) {
  dictation_fix::request(app, Request::Tray);
}

fn on_fix_shortcut(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
  if event.state == ShortcutState::Pressed {
    dictation_fix::request(app, Request::Shortcut);
  }
}

/// Registers the shortcut that fixes a dictation's words, while the speaker
/// wants it.
fn listen_for_fix(app: &AppHandle) {
  if !app
    .state::<DictationState>()
    .update(|inner| inner.fix_shortcut)
  {
    return;
  }
  let listening = match app
    .global_shortcut()
    .on_shortcut(dictation_fix::shortcut(), on_fix_shortcut)
  {
    Ok(()) => ShortcutListening::Registered,
    Err(error) => {
      tracing::warn!(%error, "dictation fix shortcut could not be registered");
      ShortcutListening::Taken
    }
  };
  // The speaker may have turned the shortcut off while it was registered
  // here: then nothing records it, and it is released at once.
  let wanted = change(app, |inner| {
    if inner.fix_shortcut {
      inner.fix_listening = listening;
    }
    inner.fix_shortcut
  });
  if !wanted
    && listening == ShortcutListening::Registered
    && let Err(error) = app.global_shortcut().unregister(dictation_fix::shortcut())
  {
    tracing::warn!(%error, "dictation fix shortcut could not be released");
  }
}

fn unlisten_fix(app: &AppHandle) {
  let listening = change(app, |inner| {
    std::mem::replace(&mut inner.fix_listening, ShortcutListening::None)
  });
  if listening == ShortcutListening::Registered
    && let Err(error) = app.global_shortcut().unregister(dictation_fix::shortcut())
  {
    tracing::warn!(%error, "dictation fix shortcut could not be released");
  }
}

fn on_retype_shortcut(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
  if event.state == ShortcutState::Pressed {
    request_retype(app, Request::Shortcut, None);
  }
}

/// Registers the shortcut that types the last dictation again, while the
/// speaker wants it.
fn listen_for_retype(app: &AppHandle) {
  if !app
    .state::<DictationState>()
    .update(|inner| inner.retype_shortcut)
  {
    return;
  }
  let listening = match app
    .global_shortcut()
    .on_shortcut(dictation_retype::shortcut(), on_retype_shortcut)
  {
    Ok(()) => ShortcutListening::Registered,
    Err(error) => {
      tracing::warn!(%error, "dictation retype shortcut could not be registered");
      ShortcutListening::Taken
    }
  };
  change(app, |inner| inner.retype_listening = listening);
}

fn unlisten_retype(app: &AppHandle) {
  let listening = change(app, |inner| {
    std::mem::replace(&mut inner.retype_listening, ShortcutListening::None)
  });
  if listening == ShortcutListening::Registered
    && let Err(error) = app
      .global_shortcut()
      .unregister(dictation_retype::shortcut())
  {
    tracing::warn!(%error, "dictation retype shortcut could not be released");
  }
}

/// Stops listening; a recording in progress is left to its release or to
/// the engine stopping.
fn unlisten(app: &AppHandle) {
  let (listening, gesture) = change(app, |inner| {
    inner.listener_generation += 1;
    inner.shortcut_taken = false;
    inner.hold_key_waiting = false;
    (
      std::mem::replace(&mut inner.listening, Listening::None),
      inner.gesture.take(),
    )
  });
  if matches!(listening, Listening::Combination)
    && let Err(error) = app.global_shortcut().unregister(shortcut())
  {
    tracing::warn!(%error, "dictation shortcut could not be released");
  }
  // Dropping a hold key listener stops it; dropping the gesture then gives
  // up the keys it claimed.
  drop(listening);
  drop(gesture);
  crate::dictation_preview::dismiss_hint(app);
}

fn start(app: &AppHandle) {
  #[cfg(dictation)]
  {
    crate::dictation_input::request_access();
    let sender = crate::dictation_engine::spawn(app.clone());
    change(app, |inner| inner.commands = sender);
  }
  listen(app);
  listen_for_retype(app);
  listen_for_fix(app);
  // Learned fixes made on the speaker's other devices, and any made here
  // while offline.
  crate::dictation_learned::sync_soon(app);
  let history_app = app.clone();
  let history_listener = app.listen(crate::clipboard::HISTORY_EVENT, move |_event| {
    forget_last_unless_held(&history_app);
  });
  change(app, |inner| inner.history_listener = Some(history_listener));
}

/// Registers the active dictation's cancellation flag so off/sign-out/quit
/// can interrupt recording, a blocked final upload wait, or AI cleanup.
pub fn register_active_cancelled(
  app: &AppHandle,
  cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
  app
    .state::<DictationState>()
    .register_active_cancelled(cancelled);
}

/// Clears the active dictation's cancellation flag if it still matches.
pub fn clear_active_cancelled(
  app: &AppHandle,
  cancelled: &std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
  app
    .state::<DictationState>()
    .clear_active_cancelled(cancelled);
}

/// Cancels any active dictation immediately (closing microphone + bar if
/// recording, interrupting final upload wait, or stopping before insertion
/// during AI cleanup).
pub fn cancel_active(app: &AppHandle) {
  app.state::<DictationState>().cancel_active();
}

fn stop(app: &AppHandle) {
  unlisten(app);
  unlisten_retype(app);
  unlisten_fix(app);
  // Dropping the sender ends the engine thread and with it the worker;
  // cancelling active dictation first and raising temporary_epoch in the same
  // update prevents an in-flight delivery from storing or finishing after stop.
  let history_listener = app.state::<DictationState>().stop_state();
  change(app, |_inner| ());
  if let Some(history_listener) = history_listener {
    app.unlisten(history_listener);
  }
  // An open notice offers held text again only while it is held.
  crate::dictation_notice::refresh_panel(app);
}

/// Called once the desktop app has finished starting up so preview warm-up
/// never runs during startup.
pub fn started(app: &AppHandle) {
  change(app, |inner| inner.started = true);
}

/// The server's decision, applied whenever it arrives or changes. Nothing
/// listens for the shortcut until it says this account may dictate.
pub fn apply_feature_gate(app: &AppHandle, enabled: bool) {
  let (wanted, running) = app
    .state::<DictationState>()
    .update(|inner| (inner.enabled, inner.commands.is_some()));
  if enabled && wanted && !running {
    start(app);
  } else if !enabled && running {
    stop(app);
  }
  change(app, |_inner| ());
  // The tray's Dictation entry follows the same decision.
  crate::activity::refresh_tray(app);
}

/// The snapshot a window reads, with the languages inferred right now.
fn read_snapshot(app: &AppHandle, state: &DictationState) -> DictationSnapshot {
  let access = access(app);
  let available = access == DictationAccess::Available;
  let inferred = if available {
    dictation_language::inferred(app)
  } else {
    Vec::new()
  };
  let mut snapshot = state.snapshot(
    access,
    cloud_access(app),
    inferred,
    crate::clipboard::keeps_dictations(app),
  );
  if available {
    snapshot.custom_words = dictation_words::custom_words(app);
  }
  snapshot.cleanup_computer_miss = dictation_local_cleanup::miss(app);
  snapshot.system_responds_to_hold_key =
    snapshot.hold_key.system_responds(GlobeKey::read());
  snapshot
}

#[tauri::command]
pub fn dictation_get_snapshot(
  app: AppHandle,
  state: State<'_, DictationState>,
) -> DictationSnapshot {
  read_snapshot(&app, &state)
}

#[tauri::command]
pub fn dictation_set_enabled(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let unchanged = change_preference(
    &app,
    PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| {
      let unchanged = inner.enabled == enabled;
      inner.enabled = enabled;
      unchanged
    },
  )?;
  if !unchanged {
    if enabled {
      start(&app);
    } else {
      stop(&app);
    }
    crate::activity::refresh_tray(&app);
  }
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_set_cleanup(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    CLEANUP_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| inner.cleanup = enabled,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// How cleanup writes the text: one of the contract's styles.
#[tauri::command]
pub fn dictation_set_cleanup_style(
  app: AppHandle,
  state: State<'_, DictationState>,
  style: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let chosen = CleanupStyle::parse(Some(&style));
  if chosen.stored() != style {
    return Err("this cleanup style is not available".to_string());
  }
  change_preference(
    &app,
    CLEANUP_STYLE_PREFERENCE_FILE_NAME,
    chosen.stored(),
    |inner| inner.cleanup_style = chosen,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The language cleanup writes the text in, or `None` for the spoken one.
#[tauri::command]
pub fn dictation_set_translate_to(
  app: AppHandle,
  state: State<'_, DictationState>,
  language: Option<String>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let translate_to = match language.as_deref() {
    None => None,
    Some(tag) => Some(
      dictation_cleanup::translation_language(tag)
        .ok_or_else(|| "cleanup cannot write in this language".to_string())?,
    ),
  };
  change_preference(
    &app,
    TRANSLATE_TO_PREFERENCE_FILE_NAME,
    translate_to.unwrap_or(DISABLED_VALUE),
    |inner| inner.translate_to = translate_to,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// What the speaker wants cleanup to follow, such as "use British
/// spelling"; blank or `None` clears it. Refused whole beyond the contract's
/// bound, never cut.
#[tauri::command]
pub fn dictation_set_cleanup_instructions(
  app: AppHandle,
  state: State<'_, DictationState>,
  instructions: Option<String>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let stored =
    dictation_cleanup::custom_instructions(instructions.as_deref().unwrap_or(""))
      .map_err(str::to_string)?;
  change_preference(
    &app,
    CLEANUP_INSTRUCTIONS_PREFERENCE_FILE_NAME,
    stored.as_deref().unwrap_or(""),
    |inner| {
      inner
        .cleanup_preferences
        .custom_instructions
        .clone_from(&stored)
    },
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The model cleanup runs on, as the list names it; `None` for automatic.
/// The server checks it against the organization's models on every cleanup
/// and runs automatically on one it no longer offers.
#[tauri::command]
pub fn dictation_set_cleanup_model(
  app: AppHandle,
  state: State<'_, DictationState>,
  model: Option<String>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let stored = dictation_cleanup::cleanup_model(model.as_deref().unwrap_or(""))
    .map_err(str::to_string)?;
  change_preference(
    &app,
    CLEANUP_MODEL_PREFERENCE_FILE_NAME,
    stored.as_deref().unwrap_or(""),
    |inner| inner.cleanup_preferences.model.clone_from(&stored),
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Where cleanup runs: automatic, this computer or the cloud.
#[tauri::command]
pub fn dictation_set_cleanup_place(
  app: AppHandle,
  state: State<'_, DictationState>,
  place: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let chosen = CleanupPlace::parse(&place)
    .ok_or_else(|| "cleanup cannot run there".to_string())?;
  change_preference(
    &app,
    CLEANUP_PLACE_PREFERENCE_FILE_NAME,
    chosen.stored(),
    |inner| {
      inner.cleanup_place = chosen;
      inner.cleanup_fallback = None;
    },
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The models the dictation account's organization offers for cleanup
/// besides automatic.
#[tauri::command]
pub async fn dictation_get_cleanup_models(
  app: AppHandle,
) -> Result<CleanupModels, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  dictation_cleanup::models(&app).await
}

/// How dictated legal citations are written: one of the forms the shared
/// rules list.
#[tauri::command]
pub fn dictation_set_citation_form(
  app: AppHandle,
  state: State<'_, DictationState>,
  form: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let chosen = CitationForm::parse(Some(&form));
  if chosen.stored() != form {
    return Err("this citation form is not available".to_string());
  }
  change_preference(
    &app,
    CITATIONS_PREFERENCE_FILE_NAME,
    chosen.stored(),
    |inner| inner.citation_form = chosen,
  )?;
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_set_bar_placement(
  app: AppHandle,
  state: State<'_, DictationState>,
  placement: BarPlacement,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    BAR_PLACEMENT_FILE_NAME,
    &serde_json::to_string(&placement).map_err(|error| error.to_string())?,
    |inner| inner.bar_placement = placement,
  )?;
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_set_insert_text(
  app: AppHandle,
  state: State<'_, DictationState>,
  mode: InsertText,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    INSERT_TEXT_FILE_NAME,
    &serde_json::to_string(&mode).map_err(|error| error.to_string())?,
    |inner| inner.insert_text = mode,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether a short sound marks the start and the end of listening.
#[tauri::command]
pub fn dictation_set_sounds(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    SOUNDS_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| inner.sounds = enabled,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether a shortcut opens the panel that fixes a dictation's words.
/// Applies at once while dictation runs.
#[tauri::command]
pub fn dictation_set_fix_shortcut(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let changed = change_preference(
    &app,
    FIX_SHORTCUT_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| std::mem::replace(&mut inner.fix_shortcut, enabled) != enabled,
  )?;
  if changed && state.update(|inner| inner.commands.is_some()) {
    if enabled {
      listen_for_fix(&app);
    } else {
      unlisten_fix(&app);
    }
  }
  Ok(read_snapshot(&app, &state))
}

/// Whether a shortcut types the last dictation again. Applies at once while
/// dictation runs.
#[tauri::command]
pub fn dictation_set_retype_shortcut(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let changed = change_preference(
    &app,
    RETYPE_SHORTCUT_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| std::mem::replace(&mut inner.retype_shortcut, enabled) != enabled,
  )?;
  if changed && state.update(|inner| inner.commands.is_some()) {
    if enabled {
      listen_for_retype(&app);
    } else {
      unlisten_retype(&app);
    }
  }
  Ok(read_snapshot(&app, &state))
}

/// What happens to other sound while recording, from the next one.
#[tauri::command]
pub fn dictation_set_while_dictating(
  app: AppHandle,
  state: State<'_, DictationState>,
  choice: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let parsed = WhileDictating::parse(Some(&choice));
  if parsed.stored() != choice {
    return Err("this is not offered on this computer".to_string());
  }
  change_preference(
    &app,
    dictation_media::PREFERENCE_FILE_NAME,
    parsed.stored(),
    |inner| inner.while_dictating = parsed,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether other sound is changed only while it plays through speakers.
#[tauri::command]
pub fn dictation_set_speakers_only(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    dictation_media::SPEAKERS_ONLY_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| inner.speakers_only = enabled,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether cleanup also gets the focused window's title.
#[tauri::command]
pub fn dictation_set_share_window_title(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  change_preference(
    &app,
    SHARE_WINDOW_TITLE_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| inner.share_window_title = enabled,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether cleanup also gets the text before the cursor, where this
/// computer can read it.
#[tauri::command]
pub fn dictation_set_share_text_before_cursor(
  app: AppHandle,
  state: State<'_, DictationState>,
  enabled: bool,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  if enabled && !dictation_context::TEXT_BEFORE_CURSOR_SUPPORTED {
    return Err(
      "the text before the cursor cannot be read on this computer".to_string(),
    );
  }
  change_preference(
    &app,
    SHARE_TEXT_BEFORE_CURSOR_PREFERENCE_FILE_NAME,
    stored_switch(enabled),
    |inner| inner.share_text_before_cursor = enabled,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// Whether the field a dictation went into is read again, for a short while,
/// to learn from how the speaker corrects the dictated words. Turning it off
/// ends a watch under way.
#[tauri::command]
pub fn dictation_set_learn_from_edits(
  app: AppHandle,
  state: State<'_, DictationState>,
  choice: LearnFromEdits,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  if choice == LearnFromEdits::On && !dictation_edits::SUPPORTED {
    return Err("this computer cannot learn from edits".to_string());
  }
  if choice == LearnFromEdits::On
    && crate::managed_policy::current().dictation_learn_from_edits_disabled
  {
    return Err("the organization turned off learning from edits".to_string());
  }
  change_preference(
    &app,
    dictation_edits::PREFERENCE_FILE_NAME,
    choice.stored(),
    |inner| inner.learn_from_edits = choice,
  )?;
  if choice == LearnFromEdits::Off {
    dictation_edits::stop();
  }
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_set_language(
  app: AppHandle,
  state: State<'_, DictationState>,
  language: String,
) -> Result<DictationSnapshot, String> {
  store_language(&app, &language)?;
  Ok(read_snapshot(&app, &state))
}

/// Stores the dictation language, `auto` or a model language, from Settings
/// or the tray's quick switch, and redraws that switch, also when nothing
/// was stored: a clicked item keeps its native check until the menu is
/// rebuilt from the stored choice.
pub fn store_language(app: &AppHandle, language: &str) -> Result<(), String> {
  let stored = if available(app) {
    let choice = Choice::parse(Some(language));
    if choice.stored() == language {
      change_preference(
        app,
        LANGUAGE_PREFERENCE_FILE_NAME,
        choice.stored(),
        |inner| inner.language = choice,
      )
    } else {
      Err("this language is not available for dictation".to_string())
    }
  } else {
    Err("dictation is not available on this computer".to_string())
  };
  crate::activity::refresh_tray(app);
  stored
}

/// Settings for apps and kinds of app over the global ones, replacing the
/// list stored before; refused whole when an entry could never apply.
#[tauri::command]
pub fn dictation_set_app_settings(
  app: AppHandle,
  state: State<'_, DictationState>,
  settings: Vec<AppSetting>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let settings = dictation_app_settings::validated(settings)?;
  let stored = serde_json::to_string(&settings).map_err(
    crate::logging::with_cause_logged("dictation app settings could not be stored"),
  )?;
  change_preference(
    &app,
    dictation_app_settings::PREFERENCE_FILE_NAME,
    &stored,
    |inner| inner.app_settings = settings,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The speaker's custom words for the dictation account, with the forms
/// each is misheard as, replacing the list stored before; refused whole
/// when a word or the list is beyond what stella AI accepts, or a word has
/// more forms than it may.
#[tauri::command]
pub fn dictation_set_custom_words(
  app: AppHandle,
  state: State<'_, DictationState>,
  words: Vec<dictation_words::CustomWord>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  dictation_words::store(&app, &words)?;
  publish(&app);
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_set_destination(
  app: AppHandle,
  state: State<'_, DictationState>,
  destination: Destination,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  if destination == Destination::Cloud && !cloud_available(&app) {
    return Err("stella AI transcription is not available".to_string());
  }
  let stored =
    state.update(|inner| inner.destination_chosen && inner.destination == destination);
  if !stored {
    change_preference(
      &app,
      DESTINATION_PREFERENCE_FILE_NAME,
      destination.stored(),
      |inner| {
        inner.destination = destination;
        inner.destination_chosen = true;
      },
    )?;
  }
  Ok(read_snapshot(&app, &state))
}

/// The key dictation listens for, from what this computer offers. Applies
/// from the next press.
#[tauri::command]
pub fn dictation_set_hold_key(
  app: AppHandle,
  state: State<'_, DictationState>,
  hold_key: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let Some(choice) = HoldChoice::offered(&hold_key) else {
    return Err("this key is not offered for dictation".to_string());
  };
  if state.update(|inner| inner.hold_key) != choice {
    change_preference(
      &app,
      HOLD_KEY_PREFERENCE_FILE_NAME,
      choice.stored(),
      |inner| {
        inner.hold_key = choice;
      },
    )?;
    relisten(&app, &state);
    // The tray names the key to hold.
    crate::activity::refresh_tray(&app);
  }
  Ok(read_snapshot(&app, &state))
}

/// The Keyboard pane, and the same pane by its older name for releases that
/// do not know the newer one.
#[cfg(target_os = "macos")]
const KEYBOARD_SETTINGS_URLS: [&str; 2] = [
  "x-apple.systempreferences:com.apple.Keyboard-Settings.extension",
  "x-apple.systempreferences:com.apple.preference.keyboard",
];

/// The Keyboard settings, where a Mac's speaker keeps the system from acting
/// on fn.
#[tauri::command]
pub async fn dictation_open_keyboard_settings() -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    crate::permissions::open_first_page(&KEYBOARD_SETTINGS_URLS)
  }
  #[cfg(not(target_os = "macos"))]
  {
    Err("only a Mac offers fn for dictation".to_string())
  }
}

/// How the key starts and ends a dictation. Applies from the next press.
#[tauri::command]
pub fn dictation_set_key_mode(
  app: AppHandle,
  state: State<'_, DictationState>,
  key_mode: String,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let Some(mode) = KeyMode::offered(&key_mode) else {
    return Err("this key mode is not offered for dictation".to_string());
  };
  if state.update(|inner| inner.key_mode) != mode {
    change_preference(
      &app,
      KEY_MODE_PREFERENCE_FILE_NAME,
      mode.stored(),
      |inner| {
        inner.key_mode = mode;
      },
    )?;
    relisten(&app, &state);
  }
  Ok(read_snapshot(&app, &state))
}

/// The phrases that finish a hands-free dictation: the built-in ones for
/// the speaker's languages, the speaker's own, or none. Applies from the
/// next press.
#[tauri::command]
pub fn dictation_set_stop_phrases(
  app: AppHandle,
  state: State<'_, DictationState>,
  choice: Phrases,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let choice = choice
    .checked()
    .map_err(|problem| problem.message().to_string())?;
  change_preference(
    &app,
    STOP_PHRASES_PREFERENCE_FILE_NAME,
    &choice.stored(),
    |inner| inner.stop_phrases = choice,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The phrases a dictation in `languages` (language tags) listens for once
/// it is hands-free.
pub fn stop_phrases(app: &AppHandle, languages: &[&str]) -> Vec<String> {
  app
    .state::<DictationState>()
    .update(|inner| inner.stop_phrases.listened(VoiceCommand::Stop, languages))
}

/// The phrases after which the rest of a dictation is an instruction for
/// AI cleanup, never typed. Applies from the next dictation.
#[tauri::command]
pub fn dictation_set_instruction_phrases(
  app: AppHandle,
  state: State<'_, DictationState>,
  choice: Phrases,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let choice = choice
    .checked()
    .map_err(|problem| problem.message().to_string())?;
  change_preference(
    &app,
    INSTRUCTION_PHRASES_PREFERENCE_FILE_NAME,
    &choice.stored(),
    |inner| inner.instruction_phrases = choice,
  )?;
  Ok(read_snapshot(&app, &state))
}

/// The phrases a dictation in `languages` (language tags) splits an
/// instruction for AI cleanup off at.
pub fn instruction_phrases(app: &AppHandle, languages: &[&str]) -> Vec<String> {
  app.state::<DictationState>().update(|inner| {
    inner
      .instruction_phrases
      .listened(VoiceCommand::Instruction, languages)
  })
}

/// Replaces the key's listener and gesture after a change to either.
fn relisten(app: &AppHandle, state: &DictationState) {
  if state.update(|inner| inner.commands.is_some()) {
    unlisten(app);
    // The old listener's release will never be heard: a recording it
    // started is discarded.
    send_command(app, Command::Discard);
    listen(app);
  }
}

/// The models stella AI offers this organization; the window picks from it.
/// A stored model the region no longer offers is replaced by the one
/// dictation would use, so the window shows what is used.
#[tauri::command]
pub async fn dictation_get_cloud_models(app: AppHandle) -> Result<CloudModels, String> {
  if !cloud_available(&app) {
    return Err("stella AI transcription is not available".to_string());
  }
  let offered = dictation_cloud::models(&app).await?;
  // An unreadable stored model is never replaced by the default here: the
  // speaker picks one.
  if cloud_model_unreadable(&app) {
    return Ok(offered);
  }
  let stored = app
    .state::<DictationState>()
    .update(|inner| inner.cloud_model.clone());
  let stored_class = cloud_model_class(&app);
  // A withdrawn model with no same-class successor stays stored, and the
  // window shows it as no longer offered until another is picked. A model
  // still offered gets its class kept, as one stored before classes were.
  if let Ok(choice) =
    dictation_cloud::choose_model(stored.as_deref(), stored_class.as_ref(), &offered)
    && (choice.replaces_stored || stored_class.is_none())
  {
    adopt_cloud_model(&app, &choice.model_id, offered.class_of(&choice.model_id))?;
  }
  Ok(offered)
}

#[tauri::command]
pub async fn dictation_set_cloud_model(
  app: AppHandle,
  model_id: String,
) -> Result<DictationSnapshot, String> {
  if !cloud_available(&app) {
    return Err("stella AI transcription is not available".to_string());
  }
  // Only a model the organization is offered right now can be chosen.
  let offered = dictation_cloud::models(&app).await?;
  if !valid_model_id(&model_id) || !offered.offers(&model_id) {
    return Err("this transcription model is not offered".to_string());
  }
  adopt_cloud_model(&app, &model_id, offered.class_of(&model_id))?;
  let state = app.state::<DictationState>();
  Ok(read_snapshot(&app, &state))
}

#[tauri::command]
pub fn dictation_download_model(
  app: AppHandle,
  state: State<'_, DictationState>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let begin = change(&app, |inner| {
    let begin = !matches!(
      inner.model,
      ModelState::Downloading { .. } | ModelState::Ready
    );
    if begin {
      inner.model = ModelState::Downloading {
        received: 0,
        total: MODEL_BYTES,
      };
    }
    begin
  });
  if begin {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
      let model = match download_model(&handle).await {
        Ok(()) => ModelState::Ready,
        Err(error) => {
          tracing::warn!(%error, "speech model download failed");
          ModelState::Failed
        }
      };
      change(&handle, |inner| inner.model = model);
    });
  }
  Ok(read_snapshot(&app, &state))
}

/// Deletes the speech model from this computer, for someone who transcribes
/// with stella AI or wants the disk space back. Refused while a dictation runs
/// or the model downloads. A warm worker lets go of the model once it idles.
#[tauri::command]
pub fn dictation_remove_model(
  app: AppHandle,
  state: State<'_, DictationState>,
) -> Result<DictationSnapshot, String> {
  if !available(&app) {
    return Err("dictation is not available on this computer".to_string());
  }
  let path = model_path().ok_or("app data directory is unavailable")?;
  // Checked and marked missing under one lock, so no download or dictation
  // starts on a model about to go.
  let busy = change(&app, |inner| {
    let busy = inner.phase != Phase::Idle
      || matches!(inner.model, ModelState::Downloading { .. });
    if !busy {
      inner.model = ModelState::Missing;
    }
    busy
  });
  if busy {
    return Err("the speech model is in use".to_string());
  }
  match std::fs::remove_file(&path) {
    Ok(()) => {}
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
    Err(error) => {
      // Still on disk, for example while Windows has it open.
      let model = if installed_model().is_some() {
        ModelState::Ready
      } else {
        ModelState::Missing
      };
      change(&app, |inner| inner.model = model);
      return Err(format!("speech model removal failed: {error}"));
    }
  }
  Ok(read_snapshot(&app, &state))
}

/// Downloads beside the target, resuming a part an earlier attempt left,
/// and renames only a verified file into place, so the model path never
/// holds a partial or altered download.
async fn download_model(app: &AppHandle) -> Result<(), String> {
  let target = model_path().ok_or("app data directory is unavailable")?;
  let parent = target.parent().ok_or("model path is invalid")?;
  crate::local_store::create_private_dir(parent)
    .map_err(|error| format!("model directory failed: {error}"))?;
  let source = ModelSource {
    url: MODEL_URL,
    bytes: MODEL_BYTES,
    sha256: MODEL_SHA256,
  };
  let partial = dictation_model_download::part_path(&target, &source);
  dictation_model_download::remove_other_parts(&partial);
  // No total timeout: the transfer takes as long as the link needs, and a
  // stall fails it instead.
  let client = DesktopHttpClient::new(HttpClientOptions {
    timeout: None,
    redirect: reqwest::redirect::Policy::limited(5),
  })
  .map_err(|error| format!("http client failed: {error}"))?;
  let mut reported: Option<u64> = None;
  dictation_model_download::fetch(
    &client,
    &source,
    &partial,
    dictation_model_download::POLICY,
    |received| {
      let due = reported
        .is_none_or(|last| received < last || received - last >= PROGRESS_STEP_BYTES);
      if due {
        reported = Some(received);
        change(app, |inner| {
          inner.model = ModelState::Downloading {
            received,
            total: MODEL_BYTES,
          };
        });
      }
    },
  )
  .await
  .map_err(|error| error.to_string())?;
  // Off the async workers: on Windows the rename may wait out a scan of the
  // file that was just written.
  tauri::async_runtime::spawn_blocking(move || {
    crate::local_store::rename_private(&partial, &target)
  })
  .await
  .map_err(|error| format!("model rename failed: {error}"))?
  .map_err(|error| format!("model rename failed: {error}"))
}

#[cfg(test)]
pub(crate) mod tests {
  use super::*;

  /// Key events on the Windows hook, through the real matcher and the
  /// mapping, into a gesture: the actions each event leads to.
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  fn windows_hold(events: &[(u16, bool, u64)]) -> Vec<Action> {
    use std::time::Duration;

    use stella_desktop_macos::{Escape, HoldKey, WindowsMatcher};

    let mut matcher =
      WindowsMatcher::new(HoldKey::RightControl).unwrap_or_else(|| unreachable!());
    let mut gesture = Gesture::new(KeyMode::HoldOrLock, HoldChoice::RightControl);
    let mut actions = Vec::new();
    for &(code, down, at) in events {
      let now = Duration::from_millis(at);
      actions.extend(gesture.elapse(now));
      if let Some(edge) = matcher.feed(code, down, Escape::PassOn).edge {
        actions.extend(gesture.handle(gesture_input(edge), now));
      }
    }
    actions
  }

  /// Caps Lock is a lock key, not a chord: a hold it changes during ends as
  /// the same hold without it, past the minimum and under it, as on a Mac.
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  #[test]
  fn caps_lock_during_a_windows_hold_changes_nothing() {
    const RIGHT_CONTROL: u16 = 0xA3;
    const CAPS_LOCK: u16 = 0x14;
    const SHIFT: u16 = 0xA0;
    const LETTER: u16 = 0x44;
    let with = |other: u16, up_at: u64| {
      windows_hold(&[
        (RIGHT_CONTROL, true, 0),
        (other, true, up_at / 2),
        (other, false, up_at / 2 + 10),
        (RIGHT_CONTROL, false, up_at),
        // Long after a short tap's wait for a second press.
        (RIGHT_CONTROL, true, up_at + 1_000),
      ])
    };
    let alone = |up_at: u64| {
      windows_hold(&[
        (RIGHT_CONTROL, true, 0),
        (RIGHT_CONTROL, false, up_at),
        (RIGHT_CONTROL, true, up_at + 1_000),
      ])
    };

    let held = [
      Action::Start,
      Action::Confirm,
      Action::Finish,
      Action::Start,
    ];
    assert_eq!(alone(5_000), held);
    assert_eq!(with(CAPS_LOCK, 5_000), held);
    assert_eq!(with(SHIFT, 5_000), held);
    assert_eq!(
      with(LETTER, 5_000),
      [
        Action::Start,
        Action::Confirm,
        Action::Discard,
        Action::Start
      ]
    );

    let tap = [Action::Start, Action::SingleTap, Action::Start];
    assert_eq!(alone(200), tap);
    assert_eq!(with(CAPS_LOCK, 200), tap);
  }

  #[test]
  fn the_pinned_model_is_a_full_digest_of_the_named_file() {
    assert_eq!(MODEL_SHA256.len(), 64);
    assert!(MODEL_URL.ends_with(MODEL_FILE_NAME));
  }

  #[test]
  fn failures_reach_the_window_by_their_string_names() {
    for (failure, name) in [
      (Failure::FocusChanged, "focusChanged"),
      (Failure::FocusUnconfirmed, "focusUnconfirmed"),
      (Failure::ShortcutHeld, "shortcutHeld"),
      (Failure::PasswordField, "passwordField"),
      (Failure::ServerUpdate, "serverUpdate"),
      (Failure::AiNotPermitted, "aiNotPermitted"),
      (Failure::CloudTranscription, "cloudTranscription"),
      (Failure::NothingHeard, "nothingHeard"),
      (Failure::MicrophoneSilent, "microphoneSilent"),
      (Failure::LidClosed, "lidClosed"),
    ] {
      assert_eq!(
        serde_json::to_value(failure).unwrap(),
        serde_json::json!(name)
      );
    }
  }

  const GATES: [FeatureAccess; 6] = [
    FeatureAccess::Enabled,
    FeatureAccess::Off(OffReason::Undecided),
    FeatureAccess::Off(OffReason::BlockedByPolicy),
    FeatureAccess::Off(OffReason::SignedOut),
    FeatureAccess::Off(OffReason::ReconnectNeeded),
    FeatureAccess::Off(OffReason::NotAvailable),
  ];

  #[test]
  fn stella_ai_transcription_goes_no_further_than_dictation() {
    for supported in [true, false] {
      for dictation in GATES {
        for cloud in GATES {
          let access = DictationAccess::of(supported, dictation);
          let cloud_access = access.within(cloud);
          let case = format!("{supported} {dictation:?} {cloud:?}");
          assert_eq!(
            access == DictationAccess::Managed,
            supported && dictation == FeatureAccess::Off(OffReason::BlockedByPolicy),
            "{case}"
          );
          assert_eq!(
            cloud_access == DictationAccess::Available,
            access == DictationAccess::Available && cloud == FeatureAccess::Enabled,
            "{case}"
          );
          if access != DictationAccess::Available {
            assert_eq!(cloud_access, access, "{case}");
          }
          // Neither the choice nor the fallback reaches stella AI unless it
          // is available.
          let destination =
            Destination::Cloud.effective(cloud_access == DictationAccess::Available);
          for installed in [true, false] {
            assert_eq!(
              dictation_cloud::attempts(destination, installed)
                .contains(&dictation_cloud::Attempt::Cloud),
              cloud_access == DictationAccess::Available,
              "{case} {installed}"
            );
          }
        }
      }
    }
  }

  // The windows read these names from the same list.
  #[test]
  fn access_names_follow_the_windows_contract() {
    const fn every(access: DictationAccess) -> DictationAccess {
      match access {
        DictationAccess::Available
        | DictationAccess::Managed
        | DictationAccess::Unavailable => access,
      }
    }
    let contract: Vec<String> =
      serde_json::from_str(include_str!("../../fixtures/dictation-access.json"))
        .unwrap();
    let names: Vec<String> = [
      DictationAccess::Available,
      DictationAccess::Managed,
      DictationAccess::Unavailable,
    ]
    .map(|access| serde_json::to_value(every(access)).unwrap())
    .iter()
    .map(|name| name.as_str().unwrap().to_string())
    .collect();
    assert_eq!(names, contract);
  }

  #[test]
  fn the_snapshot_says_when_the_organization_turned_dictation_off() {
    let state = state(true);
    // A stored stella AI choice gives way to this computer.
    state.update(|inner| inner.destination = Destination::Cloud);
    let snapshot = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Managed,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(snapshot["access"], "available");
    assert_eq!(snapshot["cloudAccess"], "managed");
    assert_eq!(snapshot["destination"], "local");
    let snapshot = serde_json::to_value(state.snapshot(
      DictationAccess::Managed,
      DictationAccess::Managed,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(snapshot["access"], "managed");
  }

  pub(crate) fn state(cleanup: bool) -> DictationState {
    DictationState(Mutex::new(Inner {
      enabled: true,
      cleanup,
      cleanup_style: CleanupStyle::Polished,
      translate_to: None,
      cleanup_preferences: CleanupPreferences::default(),
      cleanup_place: CleanupPlace::default(),
      cleanup_fallback: None,
      citation_form: CitationForm::Written,
      app_settings: Vec::new(),
      recent_apps: Vec::new(),
      sounds: true,
      bar_placement: BarPlacement::Floating,
      insert_text: InsertText::Paste,
      while_dictating: WhileDictating::Lower,
      speakers_only: true,
      share_window_title: false,
      share_text_before_cursor: false,
      learn_from_edits: LearnFromEdits::Off,
      language: Choice::Automatic,
      destination: Destination::parse(None),
      destination_chosen: false,
      cloud_model: None,
      cloud_model_unreadable: false,
      cloud_model_class: None,
      model: ModelState::Missing,
      phase: Phase::Idle,
      failure: None,
      shortcut_taken: false,
      hold_key: HoldChoice::parse(None),
      hold_key_waiting: false,
      key_mode: KeyMode::parse(None),
      stop_phrases: Phrases::BuiltIn,
      instruction_phrases: Phrases::BuiltIn,
      listening: Listening::None,
      started: false,
      gesture: None,
      retype_shortcut: true,
      retype_listening: ShortcutListening::None,
      fix_shortcut: true,
      fix_listening: ShortcutListening::None,
      last: None,
      active_cancelled: None,
      temporary_epoch: 0,
      history_listener: None,
      listener_generation: 0,
      commands: None,
    }))
  }

  #[test]
  fn cancel_active_sets_flag_and_queues_discard_for_recording() {
    let state = state(true);
    let (tx, rx) = std::sync::mpsc::channel();
    state.update(|inner| inner.commands = Some(tx));
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    state.register_active_cancelled(std::sync::Arc::clone(&flag));

    state.cancel_active();
    assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    assert!(matches!(rx.try_recv(), Ok(Command::Discard)));

    state.clear_active_cancelled(&flag);
    assert!(state.update(|inner| inner.active_cancelled.is_none()));
  }

  #[test]
  fn temporary_last_is_not_stored_after_sign_out_or_lock_invalidation() {
    // Sign-out between refusal and store leaves last empty.
    let state = state(true);
    let started_epoch = state.temporary_epoch();
    state.invalidate_temporary_last();
    let stored = state.store_temporary_last(
      started_epoch,
      1,
      false,
      "previous account secret".to_string(),
      None,
    );
    assert!(stored.is_none());
    assert!(state.update(|inner| inner.last.is_none()));

    // Screen lock at store time refuses to store even when epoch matches.
    let locked_epoch = state.temporary_epoch();
    let stored_while_locked = state.store_temporary_last(
      locked_epoch,
      2,
      true,
      "screen locked dictation".to_string(),
      None,
    );
    assert!(stored_while_locked.is_none());
    assert!(state.update(|inner| inner.last.is_none()));

    // Screen lock event between refusal and store also leaves last empty.
    state.invalidate_temporary_last();
    let stored_after_lock = state.store_temporary_last(
      locked_epoch,
      3,
      false,
      "pre-lock dictation".to_string(),
      None,
    );
    assert!(stored_after_lock.is_none());
    assert!(state.update(|inner| inner.last.is_none()));

    // stop_state cancels active, clears last, and raises temporary_epoch.
    let current_epoch = state.temporary_epoch();
    let stored_ok = state.store_temporary_last(
      current_epoch,
      4,
      false,
      "current dictation".to_string(),
      None,
    );
    assert!(matches!(stored_ok, Some((true, _))));
    let active_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    state.register_active_cancelled(std::sync::Arc::clone(&active_flag));
    let _ = state.stop_state();
    assert!(active_flag.load(std::sync::atomic::Ordering::SeqCst));
    assert!(state.update(|inner| inner.last.is_none()));
    assert_ne!(state.temporary_epoch(), current_epoch);
    assert!(
      state
        .store_temporary_last(current_epoch, 5, false, "stale after stop".into(), None)
        .is_none()
    );
  }

  #[test]
  fn the_retype_shortcut_is_on_and_names_its_keys() {
    let state = state(true);
    let snapshot = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(snapshot["retypeShortcut"], true);
    assert_eq!(snapshot["retypeShortcutTaken"], false);
    assert_eq!(
      snapshot["retypeKeys"],
      serde_json::to_value(ShortcutKeys::of(&dictation_retype::shortcut())).unwrap()
    );
    state.update(|inner| inner.retype_listening = ShortcutListening::Taken);
    let taken = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(taken["retypeShortcutTaken"], true);
  }

  #[test]
  fn the_fix_shortcut_is_on_and_names_its_keys() {
    let state = state(true);
    let snapshot = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(snapshot["fixShortcut"], true);
    assert_eq!(snapshot["fixShortcutTaken"], false);
    assert_eq!(
      snapshot["fixKeys"],
      serde_json::to_value(ShortcutKeys::of(&dictation_fix::shortcut())).unwrap()
    );
    state.update(|inner| inner.fix_listening = ShortcutListening::Taken);
    let taken = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(taken["fixShortcutTaken"], true);
  }

  #[test]
  fn the_snapshot_names_the_hold_key_and_what_is_offered() {
    let snapshot = serde_json::to_value(state(true).snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      false,
    ))
    .unwrap();

    assert_eq!(
      snapshot["holdKey"],
      serde_json::json!(HoldChoice::OFFERED[0].stored())
    );
    assert_eq!(
      snapshot["holdKeys"].as_array().map(Vec::len),
      Some(HoldChoice::OFFERED.len())
    );
    assert_eq!(snapshot["holdKeyWaiting"], serde_json::json!(false));
    assert_eq!(snapshot["keyMode"], serde_json::json!("holdOrLock"));
    assert_eq!(
      snapshot["keyModes"],
      serde_json::json!(["holdOrLock", "hold"])
    );
    assert_eq!(
      snapshot["lockGestures"],
      serde_json::to_value(HoldChoice::OFFERED[0].lock_gestures()).unwrap()
    );
  }

  #[test]
  fn the_snapshot_names_the_cleanup_style_and_the_language_to_write_in() {
    let state = state(true);
    let polished = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      false,
    ))
    .unwrap();
    assert_eq!(polished["cleanupStyle"], serde_json::json!("polished"));
    assert_eq!(polished["translateTo"], serde_json::Value::Null);
    state.update(|inner| {
      inner.cleanup_style = CleanupStyle::Notes;
      inner.translate_to = Some("en");
    });
    let notes = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      false,
    ))
    .unwrap();
    assert_eq!(notes["cleanupStyle"], serde_json::json!("notes"));
    assert_eq!(notes["translateTo"], serde_json::json!("en"));
  }

  #[test]
  fn cleanup_instructions_and_model_are_stored_and_read_back_with_the_snapshot() {
    let dir =
      std::env::temp_dir().join(format!("stella-dictation-{}", uuid::Uuid::new_v4()));
    let instructions =
      DevicePreference::at(dir.join(CLEANUP_INSTRUCTIONS_PREFERENCE_FILE_NAME));
    let model = DevicePreference::at(dir.join(CLEANUP_MODEL_PREFERENCE_FILE_NAME));
    let state = state(true);
    let unset = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      false,
    ))
    .unwrap();
    assert_eq!(unset["cleanupInstructions"], serde_json::Value::Null);
    assert_eq!(unset["cleanupModel"], serde_json::Value::Null);

    let written = dictation_cleanup::custom_instructions(
      "Use British spelling.\r\nNever use emoji.",
    )
    .unwrap();
    state
      .store(&instructions, written.as_deref().unwrap_or(""), |inner| {
        inner.cleanup_preferences.custom_instructions = written.clone();
      })
      .unwrap();
    let chosen =
      dictation_cleanup::cleanup_model("anthropic::claude-sonnet-4-5").unwrap();
    state
      .store(&model, chosen.as_deref().unwrap_or(""), |inner| {
        inner.cleanup_preferences.model = chosen.clone();
      })
      .unwrap();
    let set = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      false,
    ))
    .unwrap();
    assert_eq!(
      set["cleanupInstructions"],
      "Use British spelling.\nNever use emoji."
    );
    assert_eq!(set["cleanupModel"], "anthropic::claude-sonnet-4-5");
    // What a restart reads is what was set, and reaches the cleanup request body.
    let reloaded = stored_cleanup_preferences(&instructions, &model);
    assert_eq!(
      reloaded,
      state.update(|inner| inner.cleanup_preferences.clone())
    );
    let context = crate::dictation_context::CleanupContext {
      app_kind: crate::dictation_context::AppKind::Email,
      window_title: None,
      text_before_cursor: None,
    };
    let body_for = |prefs: &CleanupPreferences| {
      let asked = dictation_cleanup::Asked::from_preferences(
        None,
        &[],
        &[],
        &context,
        CleanupForm::default(),
        prefs,
      );
      dictation_cleanup::request_json("send the draft", &asked).unwrap()
    };
    assert_eq!(body_for(&reloaded)["model"], "anthropic::claude-sonnet-4-5");

    // Cleared, both files read as nothing: automatic, no instructions, no model field.
    state
      .store(&instructions, "", |inner| {
        inner.cleanup_preferences.custom_instructions = None;
      })
      .unwrap();
    state
      .store(&model, "", |inner| inner.cleanup_preferences.model = None)
      .unwrap();
    let cleared = stored_cleanup_preferences(&instructions, &model);
    assert_eq!(cleared, CleanupPreferences::default());
    assert!(body_for(&cleared).get("model").is_none());

    // A file beyond the contract's bound reads as none, never cut.
    let too_long = "x".repeat(5000);
    assert!(dictation_cleanup::custom_instructions(&too_long).is_err());
    instructions.write(&too_long).unwrap();
    assert_eq!(
      stored_cleanup_preferences(&instructions, &model).custom_instructions,
      None
    );
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn stored_cleanup_place_and_model_reach_local_cleanup_choice() {
    let dir =
      std::env::temp_dir().join(format!("stella-dictation-{}", uuid::Uuid::new_v4()));
    let place_pref = DevicePreference::at(dir.join(CLEANUP_PLACE_PREFERENCE_FILE_NAME));
    let state = state(true);
    for (stored, chosen_model, expected) in [
      ("cloud", None, Err(LocalSkip::NotChosen)),
      ("computer", None, Ok(())),
      ("automatic", None, Ok(())),
      (
        "automatic",
        Some("anthropic::claude-sonnet-4-5"),
        Err(LocalSkip::NotChosen),
      ),
    ] {
      place_pref.write(stored).unwrap();
      let parsed = CleanupPlace::parse(place_pref.read().as_deref().unwrap()).unwrap();
      let settings = state.update(|inner| {
        inner.cleanup_place = parsed;
        inner.cleanup_preferences.model = chosen_model.map(str::to_owned);
        inner.local_cleanup()
      });
      assert_eq!(
        dictation_local_cleanup::choose(&settings, Ok(())),
        expected,
        "place={stored} model={chosen_model:?}"
      );
    }
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn only_a_cleanup_that_began_under_the_choice_explains_its_fallback() {
    let state = state(true);
    let not_ready = End::Failed(LocalSkip::Missed(
      dictation_local_cleanup::Missed::cold(LocalMiss::NotReady),
    ));
    state.update(|inner| {
      inner.cleanup_place = CleanupPlace::Computer;
      let cloud = Some(Side::Cloud);
      assert!(!inner.note_cleanup(CleanupPlace::Automatic, cloud, &not_ready));
      assert_eq!(inner.cleanup_fallback, None);
      assert!(inner.note_cleanup(CleanupPlace::Computer, cloud, &not_ready));
      assert_eq!(inner.cleanup_fallback, Some(LocalMiss::NotReady));
    });
  }

  #[test]
  fn every_setting_the_waiting_claude_code_depends_on_ends_it_when_it_changes() {
    type Setting<'a> = (&'a str, &'a dyn Fn(&mut Inner));
    let state = state(true);
    let moves = |apply: &dyn Fn(&mut Inner)| {
      state
        .update(|inner| Changed::by(inner, apply))
        .local_cleanup
    };
    let mail_off = dictation_app_settings::parse(Some(
      r#"[{"target":{"type":"app","identifier":"com.apple.mail","name":"Mail"},"cleanup":"off","language":null}]"#,
    ));
    assert_eq!(mail_off.len(), 1);

    let settings: [Setting<'_>; 5] = [
      ("dictation runs", &|inner| {
        inner.commands = Some(std::sync::mpsc::channel().0);
      }),
      ("cleanup", &|inner| inner.cleanup = false),
      ("one app", &|inner| inner.app_settings.clone_from(&mail_off)),
      ("place", &|inner| inner.cleanup_place = CleanupPlace::Cloud),
      ("model", &|inner| {
        inner.cleanup_preferences.model = Some("example-model".to_owned());
      }),
    ];
    for (name, apply) in settings {
      assert!(moves(apply), "{name}");
      assert!(!moves(apply), "{name}, set to what it was");
    }
    assert!(!moves(&|inner| {
      inner.sounds = false;
      inner.phase = Phase::Recording;
    }));
  }

  #[test]
  fn a_stopped_listener_sends_no_command() {
    let state = state(true);
    let (sender, receiver) = std::sync::mpsc::channel();
    state.update(|inner| {
      inner.commands = Some(sender);
      inner.listener_generation = 2;
    });

    let stale = Command::Key(DictationId::for_tests(1), Action::Start, None);
    let current = Command::Key(DictationId::for_tests(2), Action::Finish, None);
    state.send_from_listener(1, stale);
    state.send_from_listener(2, current.clone());

    assert_eq!(receiver.try_iter().collect::<Vec<_>>(), [current]);
  }

  fn temp_preference() -> (DevicePreference, PathBuf) {
    let dir =
      std::env::temp_dir().join(format!("stella-dictation-{}", uuid::Uuid::new_v4()));
    (DevicePreference::at(dir.join("dictation-cleanup")), dir)
  }

  #[test]
  fn dictation_bar_floats_until_a_different_placement_is_saved() {
    let (_, dir) = temp_preference();
    let preference = DevicePreference::at(dir.join(BAR_PLACEMENT_FILE_NAME));
    assert_eq!(BarPlacement::load(&preference), BarPlacement::Floating);
    for placement in [BarPlacement::UnderIcon, BarPlacement::Floating] {
      preference
        .write(&serde_json::to_string(&placement).unwrap())
        .unwrap();
      assert_eq!(BarPlacement::load(&preference), placement);
    }
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn dictation_inserts_by_pasting_until_typing_is_saved() {
    let (_, dir) = temp_preference();
    let preference = DevicePreference::at(dir.join(INSERT_TEXT_FILE_NAME));
    assert_eq!(InsertText::load(&preference), InsertText::Paste);
    for mode in [InsertText::Type, InsertText::Paste] {
      preference
        .write(&serde_json::to_string(&mode).unwrap())
        .unwrap();
      assert_eq!(InsertText::load(&preference), mode);
    }
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn nothing_stored_is_no_model_and_readable() {
    let (_, dir) = temp_preference();
    let preference = DevicePreference::at(dir.join(CLOUD_MODEL_PREFERENCE_FILE_NAME));
    assert_eq!(stored_cloud_model(&preference), (None, false));
  }

  #[test]
  fn a_stored_model_reads_back() {
    let (_, dir) = temp_preference();
    crate::local_store::create_private_dir(&dir).unwrap();
    let path = dir.join(CLOUD_MODEL_PREFERENCE_FILE_NAME);
    DevicePreference::at(path.clone())
      .write("elevenlabs/scribe-v3")
      .unwrap();
    assert_eq!(
      stored_cloud_model(&DevicePreference::at(path)),
      (Some("elevenlabs/scribe-v3".to_string()), false)
    );
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn a_stored_model_that_cannot_be_read_is_unreadable_never_the_default() {
    let (_, dir) = temp_preference();
    // A directory where the file belongs cannot be read as a model.
    let blocked = dir.join(CLOUD_MODEL_PREFERENCE_FILE_NAME);
    crate::local_store::create_private_dir(&blocked).unwrap();
    assert_eq!(
      stored_cloud_model(&DevicePreference::at(blocked)),
      (None, true)
    );
    // A stored value that is no model id is unreadable too.
    let invalid = dir.join("invalid-model");
    DevicePreference::at(invalid.clone())
      .write("bad\u{7}model")
      .unwrap();
    assert_eq!(
      stored_cloud_model(&DevicePreference::at(invalid)),
      (None, true)
    );
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn a_preference_that_cannot_be_stored_leaves_the_state_unchanged() {
    let (_, dir) = temp_preference();
    // A directory where the file belongs refuses the write.
    let blocked = dir.join("dictation-cleanup");
    crate::local_store::create_private_dir(&blocked).unwrap();
    let state = state(true);
    let mut applied = false;
    assert!(
      state
        .store(&DevicePreference::at(blocked), DISABLED_VALUE, |inner| {
          applied = true;
          inner.cleanup = false;
        })
        .is_err()
    );
    assert!(!applied);
    assert!(state.update(|inner| inner.cleanup));
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn a_stored_preference_is_applied_and_reads_back() {
    let (preference, dir) = temp_preference();
    let state = state(true);
    state
      .store(&preference, DISABLED_VALUE, |inner| inner.cleanup = false)
      .unwrap();
    assert!(!state.update(|inner| inner.cleanup));
    assert_eq!(preference.read().as_deref(), Some(DISABLED_VALUE));
    std::fs::remove_dir_all(dir).unwrap();
  }

  #[test]
  fn a_failure_says_whether_the_text_is_in_clipboard_history() {
    let state = state(true);
    let snapshot = |state: &DictationState| {
      serde_json::to_value(state.snapshot(
        DictationAccess::Available,
        DictationAccess::Unavailable,
        Vec::new(),
        true,
      ))
      .unwrap()
    };
    assert_eq!(snapshot(&state)["failureKeptInHistory"], false);
    state.update(|inner| {
      inner.failure = Some(ReportedFailure {
        failed: Failed {
          failure: Failure::FocusChanged,
          kept_in_history: true,
        },
        input_device: None,
      });
    });
    let kept = snapshot(&state);
    assert_eq!(kept["failure"], "focusChanged");
    assert_eq!(kept["failureKeptInHistory"], true);
    state.update(|inner| {
      inner.failure = Some(ReportedFailure {
        failed: Failure::MicrophoneSilent.into(),
        input_device: Some("AirPods Pro 3".to_string()),
      });
    });
    let lost = snapshot(&state);
    assert_eq!(lost["failure"], "microphoneSilent");
    assert_eq!(lost["failureInputDevice"], "AirPods Pro 3");
    assert_eq!(lost["failureKeptInHistory"], false);
    state.update(|inner| inner.failure = None);
    assert_eq!(
      snapshot(&state)["failureInputDevice"],
      serde_json::Value::Null
    );
    for failure in [
      Failure::PasteUnread,
      Failure::PasteUnreadInsert,
      Failure::PasteReplaced,
    ] {
      state.update(|inner| {
        inner.failure = Some(ReportedFailure {
          failed: Failed {
            failure,
            kept_in_history: true,
          },
          input_device: None,
        });
      });
      let later = snapshot(&state);
      assert!(later["failure"].is_null());
      assert_eq!(later["failureKeptInHistory"], false);
    }
  }

  #[test]
  fn context_sharing_starts_off_and_the_snapshot_reports_it() {
    let state = state(true);
    let snapshot = serde_json::to_value(state.snapshot(
      DictationAccess::Available,
      DictationAccess::Unavailable,
      Vec::new(),
      true,
    ))
    .unwrap();
    assert_eq!(snapshot["shareWindowTitle"], false);
    assert_eq!(snapshot["shareTextBeforeCursor"], false);
    assert_eq!(snapshot["sounds"], true);
    assert_eq!(snapshot["whileDictating"], "lower");
    assert_eq!(snapshot["speakersOnly"], true);
    assert_eq!(
      snapshot["textBeforeCursorAvailable"],
      dictation_context::TEXT_BEFORE_CURSOR_SUPPORTED
    );
  }

  #[test]
  fn the_snapshot_tags_download_progress() {
    let model = ModelState::Downloading {
      received: 1,
      total: 2,
    };

    assert_eq!(
      serde_json::to_value(model).unwrap(),
      serde_json::json!({ "status": "downloading", "received": 1, "total": 2 })
    );
  }

  #[test]
  fn preview_warm_up_requires_started_listening_available_enabled_and_floating() {
    let accesses = [
      DictationAccess::Available,
      DictationAccess::Managed,
      DictationAccess::Unavailable,
    ];
    for started in [false, true] {
      for listening in [false, true] {
        for hold_key_waiting in [false, true] {
          for access in accesses {
            for enabled in [false, true] {
              for floating in [false, true] {
                let want = started
                  && listening
                  && !hold_key_waiting
                  && access == DictationAccess::Available
                  && enabled
                  && floating;
                assert_eq!(
                  should_warm_preview(
                    started,
                    listening,
                    hold_key_waiting,
                    access,
                    enabled,
                    floating,
                  ),
                  want,
                  "started={started} listening={listening} hold_key_waiting={hold_key_waiting} access={access:?} enabled={enabled} floating={floating}"
                );
              }
            }
          }
        }
      }
    }
    assert!(!should_warm_preview(
      true,
      true,
      false,
      DictationAccess::Available,
      true,
      BarPlacement::UnderIcon == BarPlacement::Floating,
    ));
  }

  #[test]
  fn a_key_finishes_a_dictation_only_while_its_listener_runs() {
    let key = HoldChoice::Combination;
    assert_eq!(heard_key(key, &Listening::Combination, false), Some(key));
    // The listener waits for the system to let it listen.
    assert_eq!(heard_key(key, &Listening::Combination, true), None);
    // It could not start: another app holds the shortcut, or the key cannot
    // be watched.
    assert_eq!(heard_key(key, &Listening::None, false), None);
    assert_eq!(heard_key(key, &Listening::None, true), None);
  }

  #[test]
  fn a_change_reports_the_heard_key_only_when_it_moves() {
    let state = state(true);
    state.update(|inner| {
      inner.listening = Listening::None;
      let key = inner.hold_key;
      let started =
        Changed::by(inner, |inner| inner.listening = Listening::Combination);
      assert_eq!(started.heard_key, Some(Some(key)));
      assert_eq!(Changed::by(inner, |_| ()).heard_key, None);
      let waits = Changed::by(inner, |inner| inner.hold_key_waiting = true);
      assert_eq!(waits.heard_key, Some(None));
    });
  }
}
