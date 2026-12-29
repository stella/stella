use crate::logging::best_effort;
use ammonia::Builder as HtmlSanitizer;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, Duration, Utc};
use clipboard_rs::common::RustImage;
use clipboard_rs::{
  Clipboard, ClipboardContent, ClipboardContext, ClipboardHandler, ClipboardWatcher,
  ClipboardWatcherContext, ContentFormat, RustImageData,
};
use image::{
  ExtendedColorType, ImageEncoder, ImageReader, Limits as ImageLimits,
  codecs::png::PngEncoder,
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
  borrow::Cow,
  collections::{BTreeSet, HashMap, HashSet},
  io::{Cursor, Write},
  path::Path,
  sync::{Arc, Mutex},
  time::Instant,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
  clipboard_screen_capture::{
    ClipboardScreenCapture, ClipboardScreenCapturePreference,
  },
  clipboard_store::{
    ClipboardImagePersistStatus, ClipboardImageValidation,
    ClipboardImageValidationError, ClipboardStore,
  },
  clipboard_welcome::{ClipboardWelcome, ClipboardWelcomeStatus},
  desktop_telemetry::{
    DesktopErrorReport, DesktopTelemetry, DesktopTelemetryErrorCode,
    DesktopTelemetryOperation, DesktopTelemetryReason, DesktopTelemetrySpan,
    DesktopTelemetryWindow, DesktopTimingReport,
  },
  foreground_app::{AppExclusion, normalize_exclusions, normalized_identifier},
  foreground_app_visual::{
    ClipboardSourceAppVisual, MAX_SOURCE_APP_VISUALS, foreground_app_visual,
  },
  keychain,
  local_store::StoreKey,
  local_window::{ClipboardCaller, ClipboardSettingsCaller},
};

#[cfg(target_os = "macos")]
use crate::clipboard_image_export::{ExportReconcileError, stable_clipboard_file};
#[cfg(target_os = "windows")]
use image::{DynamicImage, ImageDecoder, codecs::bmp::BmpDecoder};
#[cfg(target_os = "macos")]
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use stella_desktop_macos::pasteboard;
#[cfg(target_os = "windows")]
use stella_desktop_macos::{
  ClipboardTurn, ClipboardTurns, windows_pasteboard as pasteboard,
};

pub const HISTORY_EVENT: &str = "clipboard-history-changed";
const HISTORY_LOADING_ERROR: &str = "clipboard history is still loading";
const INTERNAL_CLIPBOARD_FORMAT: &str = "legal.stella.desktop.clipboard";
#[cfg(target_os = "windows")]
const WINDOWS_CLIPBOARD_HISTORY_CONTROL_FORMAT: &str = pasteboard::HISTORY_CONTROL;
#[cfg(target_os = "windows")]
const WINDOWS_CLOUD_CLIPBOARD_CONTROL_FORMAT: &str = pasteboard::CLOUD_CONTROL;
#[cfg(not(target_os = "windows"))]
const CONCEALED_PASTEBOARD_FORMAT: &str = "org.nspasteboard.ConcealedType";
#[cfg(target_os = "windows")]
const WINDOWS_MONITOR_PROCESSING_EXCLUSION_FORMAT: &str = pasteboard::MONITOR_EXCLUSION;
#[cfg(not(target_os = "windows"))]
const WINDOWS_MONITOR_PROCESSING_EXCLUSION_FORMAT: &str =
  "ExcludeClipboardContentFromMonitorProcessing";
const MAX_HISTORY_ITEMS: usize = 500;
const MAX_ITEM_TEXT_BYTES: usize = 64 * 1024;
/// Text past `MAX_ITEM_TEXT_BYTES` is a long clip: kept whole, as plain text,
/// so a long log or report pastes back complete. The windows get its first
/// `MAX_ITEM_TEXT_BYTES` as a preview, it cannot be edited, and unless the
/// user keeps it, history drops it after `LARGE_TEXT_RETENTION_HOURS`.
const MAX_LARGE_ITEM_TEXT_BYTES: usize = 8 * 1024 * 1024;
const LARGE_TEXT_RETENTION_HOURS: i64 = 24;
/// Long clips in plain history; the oldest leave first. They sit outside
/// `MAX_HISTORY_ITEMS`, each counts only its preview toward `MAX_HISTORY_BYTES`,
/// and at that cap long clips leave before short ones, so long clips never
/// push short clips out.
const MAX_HISTORY_LARGE_TEXT_BYTES: usize = 16 * 1024 * 1024;
const MAX_ORGANISED_LARGE_TEXT_BYTES: usize = 16 * 1024 * 1024;
const ORGANISED_LARGE_TEXT_QUOTA_ERROR: &str =
  "kept long clipboard clips exceed the storage limit";
const LARGE_TEXT_EDIT_ERROR: &str = "a long clipboard clip cannot be edited as text";
const MAX_ITEM_HTML_BYTES: usize = 128 * 1024;
const MAX_ITEM_RTF_BYTES: usize = 256 * 1024;
const MAX_ITEM_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_ITEM_IMAGE_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_ITEM_IMAGE_PIXELS: u64 = 40_000_000;
const MAX_ITEM_IMAGE_DIMENSION: u32 = 32_768;
const MAX_ITEM_IMAGE_DECODE_BYTES: u64 = 192 * 1024 * 1024;
const MAX_ITEM_IMAGE_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_ITEM_IMAGE_PREVIEW_EDGE: u32 = 512;
/// Downscaling an oversized capture stops here: below this edge the clip has
/// lost enough detail that keeping it would be worse than dropping it.
const MIN_ITEM_IMAGE_STORED_EDGE: u32 = 512;
/// Extensions a copied file must carry to be captured as an image; the
/// decoder still decides whether the bytes are one.
const CLIPBOARD_IMAGE_FILE_EXTENSIONS: [&str; 8] =
  ["bmp", "gif", "jpeg", "jpg", "png", "tif", "tiff", "webp"];
const MAX_HISTORY_IMAGE_BYTES: usize = 256 * 1024 * 1024;
/// Separate quota for user-organised images (grouped, kept, or manually named)
/// so organised clips never starve plain image capture and never grow unbounded.
const MAX_ORGANISED_IMAGE_BYTES: usize = 512 * 1024 * 1024;
const ORGANISED_IMAGE_QUOTA_ERROR: &str =
  "organised clipboard images exceed the storage limit";
/// The most words kept per picture: a dense page is a few kilobytes.
const MAX_IMAGE_TEXT_BYTES: usize = 16 * 1024;
const MAX_ITEM_NAME_CHARACTERS: usize = 80;
const MAX_HISTORY_BYTES: usize = 16 * 1024 * 1024;
const RETENTION_SWEEP_INTERVAL: std::time::Duration =
  std::time::Duration::from_secs(60 * 60);
const MAX_GROUPS: usize = 24;
const MAX_GROUP_NAME_CHARACTERS: usize = 64;
const MAX_CAPTURE_EXCLUSIONS: usize = 128;
const MAX_SOURCE_PAGE_URL_BYTES: usize = 2048;
/// Chromium browsers put the copying page's URL on the macOS pasteboard under
/// this type (`ui::kUTTypeChromiumSourceUrl`).
#[cfg(target_os = "macos")]
const CHROMIUM_SOURCE_URL_FORMAT: &str = "org.chromium.source-url";
/// CF_HTML carries the copying page's URL in its `SourceURL:` header line.
#[cfg(target_os = "windows")]
const WINDOWS_HTML_FORMAT: &str = "HTML Format";
#[cfg(target_os = "linux")]
const CLIPBOARD_IMAGE_FORMATS: &[&str] = &["image/png"];
#[cfg(target_os = "macos")]
const MACOS_PNG_FORMAT: &str = "public.png";
#[cfg(target_os = "macos")]
const MACOS_FILE_URL_FORMAT: &str = "public.file-url";
#[cfg(target_os = "macos")]
const MAX_CLIPBOARD_FILE_URL_BYTES: usize = 16 * 1024;
#[cfg(target_os = "macos")]
const CLIPBOARD_IMAGE_FORMATS: &[&str] = &[MACOS_PNG_FORMAT, "public.tiff"];
#[cfg(target_os = "windows")]
const CLIPBOARD_IMAGE_FORMATS: &[&str] = &["PNG"];
const DEBUG_PERSISTENCE_ENV: &str = "STELLA_ENABLE_DEBUG_CLIPBOARD_PERSISTENCE";

const IGNORED_FORMATS: &[&str] = &[
  "org.nspasteboard.transienttype",
  "org.nspasteboard.concealedtype",
  "org.nspasteboard.autogeneratedtype",
  "pasteboard generator type",
  "com.agilebits.onepassword",
  "com.typeit4me.clipping",
  "de.petermaurer.transientpasteboardtype",
  "net.antelle.keeweb",
  "x-kde-passwordmanagerhint",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardCaptureStatus {
  Active,
  Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardCopyFormat {
  Original,
  PlainText,
}

macro_rules! define_clipboard_retention {
  ($($(#[$attr:meta])* $variant:ident => $days:literal),+ $(,)?) => {
    /// How long copied items stay in history before the hourly sweep drops them.
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum ClipboardRetention {
      $($(#[$attr])* $variant),+
    }

    impl ClipboardRetention {
      #[cfg(test)]
      const ALL: &'static [Self] = &[$(Self::$variant),+];

      fn days(self) -> i64 {
        match self {
          $(Self::$variant => $days),+
        }
      }
    }
  };
}

define_clipboard_retention! {
  Week => 7,
  #[default]
  Month => 30,
  Year => 365,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSourceApp {
  pub identifier: Option<String>,
  pub name: String,
  /// The web page a browser copied from, when the browser advertised it.
  #[serde(default)]
  pub page: Option<ClipboardSourcePage>,
  /// Key of the visual the webview should render for this source, resolved
  /// by the manager when the item is prepared for the webview (see
  /// `ClipboardManager::webview_item`). Persisted items carry `None`.
  #[serde(default)]
  pub visual_key: Option<String>,
}

impl ClipboardSourceApp {
  /// Keys of this source's entries in the visual map, most specific first:
  /// a previously stored page icon, then the locally captured app icon.
  fn visual_keys(&self) -> impl Iterator<Item = &str> {
    self
      .page
      .as_ref()
      .map(|page| page.origin.as_str())
      .into_iter()
      .chain(std::iter::once(
        self.identifier.as_deref().unwrap_or(&self.name),
      ))
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSourcePage {
  /// Display name; `origin` also identifies page icons stored by older installs.
  pub host: String,
  pub origin: String,
  pub url: String,
}

pub type ClipboardSourceAppExclusion = AppExclusion;

fn exclusion_from_source(source: &ClipboardSourceApp) -> Option<AppExclusion> {
  AppExclusion::new(source.identifier.as_deref()?, &source.name)
}

fn exclusion_matches(exclusion: &AppExclusion, source: &ClipboardSourceApp) -> bool {
  source
    .identifier
    .as_deref()
    .is_some_and(|identifier| exclusion.matches_identifier(identifier))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ClipboardItemRetentionClass {
  #[default]
  History,
  Kept,
}

impl ClipboardItemRetentionClass {
  fn is_history(&self) -> bool {
    *self == Self::History
  }
}

/// What put a text clip in history: a copy, or a dictation stella kept
/// itself. Only a dictation is written out, so older history reads as copied.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardItemOrigin {
  #[default]
  Copied,
  Dictation,
}

impl ClipboardItemOrigin {
  fn is_copied(&self) -> bool {
    *self == Self::Copied
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum ClipboardEditorNameUpdate {
  Preserve,
  Set { value: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClipboardItem {
  Text {
    #[serde(rename = "copiedAt", alias = "copied_at")]
    copied_at: DateTime<Utc>,
    /// Set only on the webview copy of a long clip, whose `plain_text` there
    /// is a preview: the length of the whole text in bytes.
    #[serde(
      default,
      rename = "fullByteSize",
      skip_deserializing,
      skip_serializing_if = "Option::is_none"
    )]
    full_byte_size: Option<usize>,
    #[serde(rename = "groupId", alias = "group_id")]
    group_id: Option<String>,
    /// When the clip joined its group. Groups list clips in this order, so
    /// copying a clip again never reshuffles a group.
    #[serde(default, rename = "groupedAt", alias = "grouped_at")]
    grouped_at: Option<DateTime<Utc>>,
    id: String,
    #[serde(default)]
    name: Option<String>,
    /// A dictation is labelled as one in the history window.
    #[serde(default, skip_serializing_if = "ClipboardItemOrigin::is_copied")]
    origin: ClipboardItemOrigin,
    #[serde(rename = "plainText", alias = "plain_text")]
    plain_text: String,
    #[serde(
      default,
      rename = "retentionClass",
      alias = "retention_class",
      skip_serializing_if = "ClipboardItemRetentionClass::is_history"
    )]
    retention_class: ClipboardItemRetentionClass,
    #[serde(default, rename = "sourceApp", alias = "source_app")]
    source_app: Option<ClipboardSourceApp>,
  },
  FormattedText {
    #[serde(rename = "copiedAt", alias = "copied_at")]
    copied_at: DateTime<Utc>,
    #[serde(rename = "groupId", alias = "group_id")]
    group_id: Option<String>,
    /// When the clip joined its group. Groups list clips in this order, so
    /// copying a clip again never reshuffles a group.
    #[serde(default, rename = "groupedAt", alias = "grouped_at")]
    grouped_at: Option<DateTime<Utc>>,
    html: String,
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "plainText", alias = "plain_text")]
    plain_text: String,
    #[serde(
      default,
      rename = "retentionClass",
      alias = "retention_class",
      skip_serializing_if = "ClipboardItemRetentionClass::is_history"
    )]
    retention_class: ClipboardItemRetentionClass,
    /// The source app's RTF, written back verbatim on paste so RTF-first
    /// targets receive the original formatting. Never crosses IPC (see
    /// `for_webview`) and is dropped once the clip is edited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rtf: Option<String>,
    #[serde(default, rename = "sourceApp", alias = "source_app")]
    source_app: Option<ClipboardSourceApp>,
  },
  Image {
    #[serde(rename = "blobId", skip_serializing_if = "String::is_empty")]
    blob_id: String,
    #[serde(rename = "byteSize")]
    byte_size: usize,
    #[serde(skip_serializing_if = "String::is_empty")]
    checksum: String,
    #[serde(rename = "copiedAt", alias = "copied_at")]
    copied_at: DateTime<Utc>,
    #[serde(rename = "groupId", alias = "group_id")]
    group_id: Option<String>,
    /// When the clip joined its group. Groups list clips in this order, so
    /// copying a clip again never reshuffles a group.
    #[serde(default, rename = "groupedAt", alias = "grouped_at")]
    grouped_at: Option<DateTime<Utc>>,
    height: u32,
    id: String,
    #[serde(skip)]
    image: Option<Arc<[u8]>>,
    /// The words in the picture, for search only: `None` until it was read,
    /// empty when it holds none. Left out of `byte_len`, so reading a picture
    /// never costs history another clip; `MAX_IMAGE_TEXT_BYTES` bounds it.
    #[serde(default, rename = "imageText", skip_serializing_if = "Option::is_none")]
    image_text: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(skip)]
    preview: Option<Arc<[u8]>>,
    #[serde(
      default,
      rename = "retentionClass",
      alias = "retention_class",
      skip_serializing_if = "ClipboardItemRetentionClass::is_history"
    )]
    retention_class: ClipboardItemRetentionClass,
    #[serde(default, rename = "sourceApp", alias = "source_app")]
    source_app: Option<ClipboardSourceApp>,
    /// Display-only filename stem captured when an image file is copied.
    /// Kept separate from user-authored `name` so file copies stay plain history.
    #[serde(
      default,
      rename = "sourceFileName",
      skip_serializing_if = "Option::is_none"
    )]
    source_file_name: Option<String>,
    width: u32,
  },
}

impl ClipboardItem {
  /// Bytes the clip counts toward `MAX_HISTORY_BYTES`: what crosses IPC. A
  /// long clip counts its preview; `large_text_byte_len` bounds the rest.
  fn byte_len(&self) -> usize {
    let content_bytes = match self {
      Self::Text { plain_text, .. } => plain_text.len().min(MAX_ITEM_TEXT_BYTES),
      Self::FormattedText {
        html,
        plain_text,
        rtf,
        ..
      } => plain_text.len() + html.len() + rtf.as_ref().map_or(0, String::len),
      Self::Image {
        blob_id, checksum, ..
      } => blob_id.len() + checksum.len() + std::mem::size_of::<u64>() * 3,
    };
    content_bytes
      + self.name().map_or(0, str::len)
      + self.source_file_name().map_or(0, str::len)
      + self.source_app().map_or(0, |source_app| {
        source_app.name.len() + source_app.identifier.as_ref().map_or(0, String::len)
      })
  }

  pub(crate) fn copied_at(&self) -> DateTime<Utc> {
    match self {
      Self::Text { copied_at, .. }
      | Self::FormattedText { copied_at, .. }
      | Self::Image { copied_at, .. } => *copied_at,
    }
  }

  pub(crate) fn id(&self) -> &str {
    match self {
      Self::Text { id, .. }
      | Self::FormattedText { id, .. }
      | Self::Image { id, .. } => id,
    }
  }

  fn plain_text(&self) -> Option<&str> {
    match self {
      Self::Text { plain_text, .. } | Self::FormattedText { plain_text, .. } => {
        Some(plain_text)
      }
      Self::Image { .. } => None,
    }
  }

  /// A long clip: text past the editable maximum, kept whole but shown as a
  /// preview and never edited.
  fn is_large_text(&self) -> bool {
    self.large_text_byte_len() > 0
  }

  /// The whole text's length for a long clip, else 0.
  fn large_text_byte_len(&self) -> usize {
    match self.plain_text().map_or(0, str::len) {
      len if len > MAX_ITEM_TEXT_BYTES => len,
      _ => 0,
    }
  }

  fn name(&self) -> Option<&str> {
    match self {
      Self::Text { name, .. }
      | Self::FormattedText { name, .. }
      | Self::Image { name, .. } => name.as_deref(),
    }
  }

  fn source_file_name(&self) -> Option<&str> {
    match self {
      Self::Image {
        source_file_name, ..
      } => source_file_name.as_deref(),
      Self::Text { .. } | Self::FormattedText { .. } => None,
    }
  }

  fn html(&self) -> Option<&str> {
    match self {
      Self::Text { .. } | Self::Image { .. } => None,
      Self::FormattedText { html, .. } => Some(html),
    }
  }

  fn rtf(&self) -> Option<&str> {
    match self {
      Self::Text { .. } | Self::Image { .. } => None,
      Self::FormattedText { rtf, .. } => rtf.as_deref(),
    }
  }

  /// The item as the webview sees it: the paste-back payload stays native-side.
  pub fn for_webview(&self) -> Self {
    match self {
      Self::Text {
        copied_at,
        group_id,
        grouped_at,
        id,
        name,
        origin,
        plain_text,
        source_app,
        ..
      } => {
        let preview = text_preview(plain_text);
        Self::Text {
          copied_at: *copied_at,
          full_byte_size: (preview.len() < plain_text.len())
            .then_some(plain_text.len()),
          group_id: group_id.clone(),
          grouped_at: *grouped_at,
          id: id.clone(),
          name: name.clone(),
          origin: *origin,
          plain_text: preview.to_string(),
          retention_class: ClipboardItemRetentionClass::History,
          source_app: source_app.clone(),
        }
      }
      Self::FormattedText {
        copied_at,
        group_id,
        grouped_at,
        html,
        id,
        name,
        plain_text,
        source_app,
        ..
      } => Self::FormattedText {
        copied_at: *copied_at,
        group_id: group_id.clone(),
        grouped_at: *grouped_at,
        html: html.clone(),
        id: id.clone(),
        name: name.clone(),
        plain_text: plain_text.clone(),
        retention_class: ClipboardItemRetentionClass::History,
        rtf: None,
        source_app: source_app.clone(),
      },
      Self::Image {
        byte_size,
        copied_at,
        group_id,
        grouped_at,
        height,
        id,
        image_text,
        name,
        source_app,
        source_file_name,
        width,
        ..
      } => Self::Image {
        blob_id: String::new(),
        byte_size: *byte_size,
        checksum: String::new(),
        copied_at: *copied_at,
        group_id: group_id.clone(),
        grouped_at: *grouped_at,
        height: *height,
        id: id.clone(),
        image: None,
        image_text: image_text.clone(),
        name: name.clone().or_else(|| source_file_name.clone()),
        preview: None,
        retention_class: ClipboardItemRetentionClass::History,
        source_app: source_app.clone(),
        source_file_name: None,
        width: *width,
      },
    }
  }

  fn group_id(&self) -> Option<&str> {
    match self {
      Self::Text { group_id, .. }
      | Self::FormattedText { group_id, .. }
      | Self::Image { group_id, .. } => group_id.as_deref(),
    }
  }

  fn grouped_at(&self) -> Option<DateTime<Utc>> {
    match self {
      Self::Text { grouped_at, .. }
      | Self::FormattedText { grouped_at, .. }
      | Self::Image { grouped_at, .. } => *grouped_at,
    }
  }

  fn retention_class(&self) -> ClipboardItemRetentionClass {
    match self {
      Self::Text {
        retention_class, ..
      }
      | Self::FormattedText {
        retention_class, ..
      }
      | Self::Image {
        retention_class, ..
      } => *retention_class,
    }
  }

  /// Deliberately kept by the user: retained after deleting a group, named,
  /// or filed into a group. Such items are exempt from retention and count pruning.
  fn is_organised(&self) -> bool {
    self.retention_class() == ClipboardItemRetentionClass::Kept
      || self.group_id().is_some()
      || self.name().is_some()
  }

  fn source_app(&self) -> Option<&ClipboardSourceApp> {
    match self {
      Self::Text { source_app, .. }
      | Self::FormattedText { source_app, .. }
      | Self::Image { source_app, .. } => source_app.as_ref(),
    }
  }

  fn source_app_mut(&mut self) -> Option<&mut ClipboardSourceApp> {
    match self {
      Self::Text { source_app, .. }
      | Self::FormattedText { source_app, .. }
      | Self::Image { source_app, .. } => source_app.as_mut(),
    }
  }

  /// Keys of the item's entries in the source visual map; see
  /// `ClipboardSourceApp::visual_keys`.
  fn source_visual_keys(&self) -> impl Iterator<Item = &str> {
    self
      .source_app()
      .into_iter()
      .flat_map(ClipboardSourceApp::visual_keys)
  }

  fn set_group_id(&mut self, new_group_id: Option<String>, now: DateTime<Utc>) {
    match self {
      Self::Text {
        group_id,
        grouped_at,
        retention_class,
        ..
      }
      | Self::FormattedText {
        group_id,
        grouped_at,
        retention_class,
        ..
      }
      | Self::Image {
        group_id,
        grouped_at,
        retention_class,
        ..
      } => {
        *grouped_at = new_group_id.is_some().then_some(now);
        *group_id = new_group_id;
        *retention_class = ClipboardItemRetentionClass::History;
      }
    }
  }

  fn set_retention_class(&mut self, new_class: ClipboardItemRetentionClass) {
    match self {
      Self::Text {
        retention_class, ..
      }
      | Self::FormattedText {
        retention_class, ..
      }
      | Self::Image {
        retention_class, ..
      } => *retention_class = new_class,
    }
  }

  fn set_name(&mut self, new_name: Option<String>) {
    match self {
      Self::Text { name, .. } | Self::FormattedText { name, .. } => {
        *name = new_name;
      }
      Self::Image {
        name,
        source_file_name,
        ..
      } => {
        if new_name.is_none() {
          *source_file_name = None;
        }
        *name = new_name;
      }
    }
  }

  fn set_copied_at(&mut self, new_copied_at: DateTime<Utc>) {
    match self {
      Self::Text { copied_at, .. }
      | Self::FormattedText { copied_at, .. }
      | Self::Image { copied_at, .. } => {
        *copied_at = new_copied_at;
      }
    }
  }

  /// A dictation stays labelled as one while it stays plain text.
  fn origin(&self) -> ClipboardItemOrigin {
    match self {
      Self::Text { origin, .. } => *origin,
      Self::FormattedText { .. } | Self::Image { .. } => ClipboardItemOrigin::Copied,
    }
  }

  fn replace_content(&mut self, new_plain_text: String, new_html: Option<String>) {
    let origin = self.origin();
    let (copied_at, group_id, grouped_at, id, name, retention_class, source_app) =
      match self {
        Self::Text {
          copied_at,
          group_id,
          grouped_at,
          id,
          name,
          retention_class,
          source_app,
          ..
        }
        | Self::FormattedText {
          copied_at,
          group_id,
          grouped_at,
          id,
          name,
          retention_class,
          source_app,
          ..
        } => (
          *copied_at,
          group_id.clone(),
          *grouped_at,
          id.clone(),
          name.clone(),
          *retention_class,
          source_app.clone(),
        ),
        Self::Image { .. } => return,
      };
    *self = match new_html {
      Some(html) => Self::FormattedText {
        copied_at,
        group_id,
        grouped_at,
        html,
        id,
        name,
        plain_text: new_plain_text,
        retention_class,
        rtf: None,
        source_app,
      },
      None => Self::Text {
        copied_at,
        full_byte_size: None,
        group_id,
        grouped_at,
        id,
        name,
        origin,
        plain_text: new_plain_text,
        retention_class,
        source_app,
      },
    };
  }

  fn same_text_content(&self, plain_text: &str, html: Option<&str>) -> bool {
    self.plain_text() == Some(plain_text) && self.html() == html
  }

  fn duplicate_at(&self, copied_at: DateTime<Utc>) -> Self {
    let id = uuid::Uuid::new_v4().to_string();
    match self {
      Self::Text {
        group_id,
        name,
        origin,
        plain_text,
        retention_class,
        source_app,
        ..
      } => Self::Text {
        copied_at,
        full_byte_size: None,
        group_id: group_id.clone(),
        grouped_at: group_id.as_ref().map(|_| copied_at),
        id,
        name: name.clone(),
        origin: *origin,
        plain_text: plain_text.clone(),
        retention_class: *retention_class,
        source_app: source_app.clone(),
      },
      Self::FormattedText {
        group_id,
        html,
        name,
        plain_text,
        retention_class,
        rtf,
        source_app,
        ..
      } => Self::FormattedText {
        copied_at,
        group_id: group_id.clone(),
        grouped_at: group_id.as_ref().map(|_| copied_at),
        html: html.clone(),
        id,
        name: name.clone(),
        plain_text: plain_text.clone(),
        retention_class: *retention_class,
        rtf: rtf.clone(),
        source_app: source_app.clone(),
      },
      Self::Image {
        blob_id,
        byte_size,
        checksum,
        group_id,
        height,
        image,
        image_text,
        name,
        preview,
        retention_class,
        source_app,
        source_file_name,
        width,
        ..
      } => Self::Image {
        blob_id: blob_id.clone(),
        byte_size: *byte_size,
        checksum: checksum.clone(),
        copied_at,
        group_id: group_id.clone(),
        grouped_at: group_id.as_ref().map(|_| copied_at),
        height: *height,
        id,
        image: image.clone(),
        image_text: image_text.clone(),
        name: name.clone(),
        preview: preview.clone(),
        retention_class: *retention_class,
        source_app: source_app.clone(),
        source_file_name: source_file_name.clone(),
        width: *width,
      },
    }
  }

  fn image_blob_id(&self) -> Option<&str> {
    match self {
      Self::Image { blob_id, .. } => Some(blob_id),
      Self::Text { .. } | Self::FormattedText { .. } => None,
    }
  }

  fn image_checksum(&self) -> Option<&str> {
    match self {
      Self::Image { checksum, .. } => Some(checksum),
      Self::Text { .. } | Self::FormattedText { .. } => None,
    }
  }

  fn image_byte_size(&self) -> usize {
    match self {
      Self::Image { byte_size, .. } => *byte_size,
      Self::Text { .. } | Self::FormattedText { .. } => 0,
    }
  }

  fn image_payload(&self) -> Option<crate::clipboard_store::ClipboardImagePayload<'_>> {
    match self {
      Self::Image {
        image: Some(image),
        preview: Some(preview),
        ..
      } => Some(crate::clipboard_store::ClipboardImagePayload {
        image: image.as_ref(),
        preview: preview.as_ref(),
      }),
      Self::Image { .. } | Self::Text { .. } | Self::FormattedText { .. } => None,
    }
  }

  pub(crate) fn clear_image_payload(&mut self) {
    if let Self::Image { image, preview, .. } = self {
      *image = None;
      *preview = None;
    }
  }
}

/// A group accent as lowercase `#rrggbb`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardGroupColor(String);

const DEFAULT_GROUP_COLOR: &str = "#a3a3a3";
const GROUP_COLOR_ERROR: &str = "clipboard group color must be #rrggbb";

impl ClipboardGroupColor {
  pub fn parse(raw: &str) -> Result<Self, String> {
    let value = raw.trim();
    let Some(digits) = value.strip_prefix('#') else {
      return Err(GROUP_COLOR_ERROR.to_string());
    };
    if digits.len() != 6 || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
      return Err(GROUP_COLOR_ERROR.to_string());
    }
    Ok(Self(value.to_ascii_lowercase()))
  }

  pub fn as_str(&self) -> &str {
    &self.0
  }
}

impl Default for ClipboardGroupColor {
  fn default() -> Self {
    Self(DEFAULT_GROUP_COLOR.to_string())
  }
}

impl Serialize for ClipboardGroupColor {
  fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(self.as_str())
  }
}

impl<'de> Deserialize<'de> for ClipboardGroupColor {
  fn deserialize<D: serde::Deserializer<'de>>(
    deserializer: D,
  ) -> Result<Self, D::Error> {
    let raw = String::deserialize(deserializer)?;
    // Named colors only ever reach us from encrypted stores written before
    // group accents became hex; drop this branch once no such store matters.
    let legacy = match raw.as_str() {
      "gray" => Some(DEFAULT_GROUP_COLOR),
      "blue" => Some("#60a5fa"),
      "emerald" => Some("#34d399"),
      "amber" => Some("#fbbf24"),
      "rose" => Some("#fb7185"),
      "violet" => Some("#a78bfa"),
      _ => None,
    };
    if let Some(hex) = legacy {
      return Ok(Self(hex.to_string()));
    }
    Self::parse(&raw).map_err(serde::de::Error::custom)
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardGroup {
  #[serde(default)]
  pub color: ClipboardGroupColor,
  pub id: String,
  pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardGroupDeletionMode {
  DeleteClips,
  KeepClips,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ClipboardPersistenceStatus {
  Initializing,
  Encrypted {
    #[serde(rename = "imageCleanup")]
    image_cleanup: ClipboardImageCleanupStatus,
  },
  MemoryOnly,
  DeletionOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardImageCleanupStatus {
  Idle,
  PendingRetry,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSnapshot {
  pub revision: u32,
  pub capture_status: ClipboardCaptureStatus,
  pub group_limit: usize,
  pub groups: Vec<ClipboardGroup>,
  pub items: Vec<ClipboardItem>,
  pub persistence: ClipboardPersistenceStatus,
  pub retention: ClipboardRetention,
  pub screen_capture: ClipboardScreenCapture,
  pub source_app_exclusion_limit: usize,
  pub source_app_exclusions: Vec<ClipboardSourceAppExclusion>,
  pub source_app_visuals: Vec<ClipboardSourceAppVisual>,
  pub welcome_status: ClipboardWelcomeStatus,
}

/// What the clipboard settings read returns: how history is kept and how its
/// groups are named and ordered, never a clip. The Settings window renders it
/// beside the Clips windows, which read the full [`ClipboardSnapshot`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSettingsSnapshot {
  pub encrypted_history: bool,
  pub revision: u32,
  pub capture_status: ClipboardCaptureStatus,
  pub group_limit: usize,
  pub groups: Vec<ClipboardGroup>,
  pub retention: ClipboardRetention,
  pub screen_capture: ClipboardScreenCapture,
  pub source_app_exclusion_limit: usize,
  pub source_app_exclusions: Vec<ClipboardSourceAppExclusion>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardCaptureUpdate {
  revision: u32,
  item: ClipboardItem,
  removed_item_ids: Vec<String>,
  source_app_visuals: Vec<ClipboardSourceAppVisual>,
}

/// Events are visible to catch-all webview listeners. Only a revision crosses
/// that boundary; content is fetched through a verified clipboard caller.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardCaptureRevision {
  revision: u32,
}

impl ClipboardSnapshot {
  /// Content bytes crossing IPC for the items, before JSON framing.
  pub fn history_bytes(&self) -> usize {
    self.items.iter().map(ClipboardItem::byte_len).sum()
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedClipboardState {
  pub capture_status: ClipboardCaptureStatus,
  #[serde(default)]
  pub groups: Vec<ClipboardGroup>,
  /// One-time migration marker: demotes legacy ungrouped `History` image
  /// `name` fields to display-only `source_file_name` so old file-copied
  /// images return to normal retention and byte-cap pruning.
  #[serde(
    default,
    rename = "imageSourceNameMigrated",
    skip_serializing_if = "std::ops::Not::not"
  )]
  pub image_source_name_migrated: bool,
  pub items: Vec<ClipboardItem>,
  /// Blobs no longer referenced by items. Persisting this journal before
  /// deletion makes cleanup replayable after I/O failures or a crash.
  #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
  pub pending_image_blob_ids: BTreeSet<String>,
  #[serde(default)]
  pub retention: ClipboardRetention,
  #[serde(default)]
  pub source_app_exclusions: Vec<ClipboardSourceAppExclusion>,
  #[serde(default)]
  pub source_app_visuals: Vec<ClipboardSourceAppVisual>,
}

// A watcher can still be reading plain text after releasing the manager
// lock. Keep its turn until the entire capture finishes, or it could read
// the lazy dictation item using formats from the preceding user copy.
#[cfg(any(target_os = "macos", target_os = "windows"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum PasteboardTurn {
  Unseen,
  Reading(isize),
  Stopped,
  Observed(isize),
  Dictation(isize),
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl PasteboardTurn {
  fn begin_read(&mut self, count: isize) -> bool {
    match *self {
      Self::Reading(_) => return false,
      // Windows can return zero when the sequence is unavailable. Never
      // probe a possible lazy publication to find out whose it is.
      Self::Dictation(own) if count == 0 || count == own => return false,
      // An immediate retry can get ahead of the queued notification.
      Self::Observed(seen) if count != 0 && count == seen => return false,
      _ => {}
    }
    *self = Self::Reading(count);
    true
  }

  fn still_current(self, count: Option<isize>) -> bool {
    matches!(self, Self::Reading(expected) if count == Some(expected))
  }

  #[cfg(any(dictation, test))]
  fn can_write(self, expected: isize, history_active: bool) -> bool {
    match self {
      Self::Reading(_) => false,
      Self::Stopped => true,
      Self::Unseen => !history_active,
      Self::Observed(count) | Self::Dictation(count) => {
        !history_active || count == expected
      }
    }
  }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct PasteboardRead<'a> {
  state: &'a ClipboardAppState,
  next: PasteboardTurn,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl Drop for PasteboardRead<'_> {
  fn drop(&mut self) {
    // The watcher runs on its own thread. An unwind can end it without
    // poisoning the manager, leaving no reader to finish the turn.
    let mut manager = self
      .state
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner);
    if matches!(manager.pasteboard_turn, PasteboardTurn::Reading(_)) {
      manager.pasteboard_turn = self.next;
    }
  }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn watcher_count() -> Option<isize> {
  // ClipboardTurns processes each Windows notification when no sequence
  // is available. Such a clipboard is ineligible for borrowing.
  pasteboard::change_count().or(cfg!(target_os = "windows").then_some(0))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn observe_clipboard(
  state: &ClipboardAppState,
  count: impl Fn() -> Option<isize>,
  mut read: impl FnMut(),
) -> Result<(), DesktopTelemetryErrorCode> {
  // A copy during owner readiness or capture can consume the only
  // notification for its replacement. Catch up here, but yield to the
  // watcher's next notification under continuous writes.
  const MAX_ATTEMPTS: usize = 3;
  for _ in 0..MAX_ATTEMPTS {
    let generation = {
      let mut manager = state
        .lock()
        .map_err(|_poisoned| DesktopTelemetryErrorCode::LockPoisoned)?;
      let current = count().ok_or(DesktopTelemetryErrorCode::ClipboardUnavailable)?;
      if !manager.pasteboard_turn.begin_read(current) {
        return Ok(());
      }
      drop(manager);
      current
    };
    let mut turn = PasteboardRead {
      state,
      next: PasteboardTurn::Stopped,
    };
    read();
    let stable = count() == Some(generation);
    turn.next = if stable && generation != 0 {
      PasteboardTurn::Observed(generation)
    } else {
      PasteboardTurn::Unseen
    };
    if stable {
      return Ok(());
    }
  }
  Ok(())
}

/// Try from the main thread, never wait on a watcher that may need the main
/// run loop. Before covering a fresh copy, give history its usual chance to
/// record it. Both publication and restoration return their own changeCount
/// under the same lock used by image exports and the watcher.
#[cfg(dictation)]
pub(crate) fn with_dictation_write<R>(
  app: &AppHandle,
  expected: isize,
  write: impl FnOnce() -> (R, Option<isize>),
) -> Option<R> {
  let state = app.state::<ClipboardAppState>();
  let mut manager = match state.try_lock() {
    Ok(manager) => manager,
    Err(std::sync::TryLockError::WouldBlock) => return None,
    // A poisoned watcher no longer captures. Still allow a pending paste
    // to put the original clipboard back without touching history.
    Err(std::sync::TryLockError::Poisoned(_)) => return Some(write().0),
  };
  let active = !crate::managed_policy::current().clipboard_disabled
    && manager.capture_status == ClipboardCaptureStatus::Active;
  if !manager.pasteboard_turn.can_write(expected, active)
    && pasteboard::change_count().is_none_or(|current| current == expected)
  {
    return None;
  }
  // The native write rechecks expected and refuses a replacement.
  let (result, written) = write();
  if let Some(count) = written {
    manager.pasteboard_turn = PasteboardTurn::Dictation(count);
  }
  drop(manager);
  Some(result)
}

pub struct ClipboardManager {
  revision: u32,
  latest_capture_update: Option<ClipboardCaptureUpdate>,
  capture_status: ClipboardCaptureStatus,
  pub(crate) preview_cache: Arc<Mutex<ClipboardPreviewCache>>,
  #[cfg(target_os = "macos")]
  image_exports: crate::clipboard_image_export::ClipboardImageExports,
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  pasteboard_turn: PasteboardTurn,
  groups: Vec<ClipboardGroup>,
  image_discovery_status: ClipboardImageCleanupStatus,
  image_source_name_migrated: bool,
  items: Vec<ClipboardItem>,
  pending_image_blob_ids: BTreeSet<String>,
  persistence: ClipboardPersistence,
  /// The clip deleted last, pictures included, for its Undo. In memory only,
  /// until the clips window closes; never part of the persisted state.
  recently_deleted: Option<DeletedClipboardItem>,
  retention: ClipboardRetention,
  /// Kept out of the persisted state and the checkpoint: the marker file
  /// behind it holds even when history cannot be persisted.
  screen_capture: ClipboardScreenCapturePreference,
  source_app_exclusions: Vec<ClipboardSourceAppExclusion>,
  source_app_visuals: HashMap<String, ClipboardSourceAppVisual>,
  suppressed_content: Option<ClipboardSuppression>,
  welcome: ClipboardWelcome,
}

struct DeletedClipboardItem {
  item: ClipboardItem,
  deleted_at: Instant,
  source_app_visuals: Vec<ClipboardSourceAppVisual>,
}

// The cache belongs to the local manager, never the persisted history or IPC
// snapshot. Its byte budget bounds decrypted data retained between mounts.
#[derive(Default)]
pub(crate) struct ClipboardPreviewCache {
  values: HashMap<String, String>,
  bytes: usize,
}

impl ClipboardPreviewCache {
  pub(crate) fn load_preview(
    &mut self,
    id: &str,
    preview: ClipboardImageRead,
  ) -> Result<String, String> {
    self.get_or_load(id, || {
      Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(preview.load()?)
      ))
    })
  }

  fn get_or_load(
    &mut self,
    id: &str,
    load: impl FnOnce() -> Result<String, String>,
  ) -> Result<String, String> {
    if let Some(value) = self.values.get(id) {
      return Ok(value.clone());
    }
    let value = load()?;
    const MAX_PREVIEW_CACHE_BYTES: usize = 8 * 1024 * 1024;
    while self.bytes + value.len() > MAX_PREVIEW_CACHE_BYTES {
      let Some(key) = self.values.keys().next().cloned() else {
        break;
      };
      if let Some(evicted) = self.values.remove(&key) {
        self.bytes -= evicted.len();
      }
    }
    if value.len() <= MAX_PREVIEW_CACHE_BYTES {
      self.bytes += value.len();
      self.values.insert(id.to_string(), value.clone());
    }
    Ok(value)
  }

  fn retain(&mut self, ids: &HashSet<&str>) {
    self.values.retain(|id, _| ids.contains(id.as_str()));
    self.bytes = self.values.values().map(String::len).sum();
  }
}

enum ClipboardPersistence {
  Initializing,
  Encrypted(ClipboardStore),
  MemoryOnly,
  DeletionOnly(std::path::PathBuf),
}

pub(crate) enum ClipboardImageRead {
  Cached(Arc<[u8]>),
  EncryptedImage {
    blob_id: String,
    store: ClipboardStore,
  },
  EncryptedPreview {
    blob_id: String,
    store: ClipboardStore,
  },
}

impl ClipboardImageRead {
  pub(crate) fn load(self) -> Result<Vec<u8>, String> {
    match self {
      Self::Cached(bytes) => Ok(bytes.to_vec()),
      Self::EncryptedImage { blob_id, store } => {
        store.load_image(&blob_id, MAX_ITEM_IMAGE_BYTES)
      }
      Self::EncryptedPreview { blob_id, store } => {
        store.load_image_preview(&blob_id, MAX_ITEM_IMAGE_PREVIEW_BYTES)
      }
    }
  }
}

impl ClipboardPersistence {
  fn status_with_image_cleanup(
    &self,
    image_cleanup: ClipboardImageCleanupStatus,
  ) -> ClipboardPersistenceStatus {
    match self {
      Self::Initializing => ClipboardPersistenceStatus::Initializing,
      Self::Encrypted(_) => ClipboardPersistenceStatus::Encrypted { image_cleanup },
      Self::MemoryOnly => ClipboardPersistenceStatus::MemoryOnly,
      Self::DeletionOnly(_) => ClipboardPersistenceStatus::DeletionOnly,
    }
  }
}

struct ClipboardManagerCheckpoint {
  capture_status: ClipboardCaptureStatus,
  groups: Vec<ClipboardGroup>,
  image_discovery_status: ClipboardImageCleanupStatus,
  image_source_name_migrated: bool,
  items: Vec<ClipboardItem>,
  pending_image_blob_ids: BTreeSet<String>,
  retention: ClipboardRetention,
  source_app_exclusions: Vec<ClipboardSourceAppExclusion>,
  source_app_visuals: HashMap<String, ClipboardSourceAppVisual>,
  suppressed_content: Option<ClipboardSuppression>,
}

pub type ClipboardAppState = Arc<Mutex<ClipboardManager>>;

/// Durations of the blocking steps inside `load_persisted`; `None` when a step
/// did not run.
#[derive(Debug, Default, Clone, Copy)]
pub struct ClipboardInitTimings {
  pub keychain_read: Option<std::time::Duration>,
  pub store_load: Option<std::time::Duration>,
  pub loaded_items: Option<usize>,
}

/// Persistence resolved without holding the manager mutex.
pub enum ClipboardLoad {
  MemoryOnly,
  DeletionOnly(std::path::PathBuf),
  Encrypted {
    image_discovery_status: ClipboardImageCleanupStatus,
    store: ClipboardStore,
    state: Option<PersistedClipboardState>,
  },
}

/// Blocking keychain and encrypted-file work. Runs on the watcher thread
/// before the manager is locked, so snapshot reads never queue behind it.
pub fn load_persisted() -> (ClipboardLoad, ClipboardInitTimings) {
  let mut timings = ClipboardInitTimings::default();
  if crate::local_store::debug_build_is_memory_only(DEBUG_PERSISTENCE_ENV) {
    return (ClipboardLoad::MemoryOnly, timings);
  }

  let Some(store_path) =
    crate::app_data::path(crate::app_data::AppDataRoot::ClipboardHistory)
  else {
    tracing::warn!(
      "clipboard history is memory-only because no data directory is available"
    );
    return (ClipboardLoad::MemoryOnly, timings);
  };
  let keychain_started = Instant::now();
  let key = crate::local_store::resolve_key(
    keychain::LocalDataKey::ClipboardHistory,
    store_path.is_file(),
  );
  timings.keychain_read = Some(keychain_started.elapsed());
  let key = match key {
    StoreKey::Key(key) => key,
    StoreKey::DeletionOnly => {
      return (ClipboardLoad::DeletionOnly(store_path), timings);
    }
    StoreKey::MemoryOnly => return (ClipboardLoad::MemoryOnly, timings),
  };
  let store = ClipboardStore::new(key, store_path.clone());
  let load_started = Instant::now();
  let loaded = store.load();
  timings.store_load = Some(load_started.elapsed());
  match loaded {
    Ok(Some(mut state)) => {
      timings.loaded_items = Some(state.items.len());
      let previous_live_blob_ids = image_blob_ids(&state.items);
      let previous_pending_image_blob_ids = state.pending_image_blob_ids.clone();
      state
        .pending_image_blob_ids
        .retain(|blob_id| uuid::Uuid::parse_str(blob_id).is_ok());
      let migrated = migrate_legacy_image_source_names(&mut state);
      let invalid_images_changed = retain_valid_images(&mut state.items, &store);
      let changed = prune_items(&mut state.items, state.retention, Utc::now());
      let images_changed = prune_image_history(&mut state.items);
      let exclusions_changed =
        normalize_exclusions(&mut state.source_app_exclusions, MAX_CAPTURE_EXCLUSIONS);
      let live_blob_ids = image_blob_ids(&state.items);
      state
        .pending_image_blob_ids
        .retain(|blob_id| !live_blob_ids.contains(blob_id));
      state.pending_image_blob_ids.extend(
        previous_live_blob_ids
          .difference(&live_blob_ids)
          .filter(|blob_id| uuid::Uuid::parse_str(blob_id).is_ok())
          .cloned(),
      );
      let image_discovery_status = if let Err(error) =
        queue_discovered_orphaned_image_blobs(
          &mut state.pending_image_blob_ids,
          &store,
          &live_blob_ids,
        ) {
        tracing::warn!(error = %error, "clipboard image orphans could not be discovered");
        ClipboardImageCleanupStatus::PendingRetry
      } else {
        ClipboardImageCleanupStatus::Idle
      };
      let pending_changed =
        state.pending_image_blob_ids != previous_pending_image_blob_ids;
      if (migrated
        || changed
        || images_changed
        || invalid_images_changed
        || exclusions_changed
        || pending_changed)
        && let Err(error) = store.persist(&state)
      {
        tracing::warn!(error = %error, "recovered clipboard history could not be persisted");
        return (
          ClipboardLoad::Encrypted {
            image_discovery_status,
            store,
            state: Some(state),
          },
          timings,
        );
      }
      if !state.pending_image_blob_ids.is_empty() {
        let pending_image_blob_ids = state.pending_image_blob_ids.clone();
        let remaining =
          remove_pending_image_blobs(&store, &state.pending_image_blob_ids);
        state.pending_image_blob_ids = remaining;
        if state.pending_image_blob_ids != pending_image_blob_ids
          && let Err(error) = store.persist(&state)
        {
          state.pending_image_blob_ids = pending_image_blob_ids;
          tracing::warn!(
            error = %error,
            "completed clipboard image cleanup could not be checkpointed"
          );
        }
      }
      (
        ClipboardLoad::Encrypted {
          image_discovery_status,
          store,
          state: Some(state),
        },
        timings,
      )
    }
    Ok(None) => {
      let mut pending_image_blob_ids = BTreeSet::new();
      let image_discovery_status = if let Err(error) =
        queue_discovered_orphaned_image_blobs(
          &mut pending_image_blob_ids,
          &store,
          &HashSet::new(),
        ) {
        tracing::warn!(error = %error, "clipboard image orphans could not be discovered");
        ClipboardImageCleanupStatus::PendingRetry
      } else {
        ClipboardImageCleanupStatus::Idle
      };
      if pending_image_blob_ids.is_empty() {
        return (
          ClipboardLoad::Encrypted {
            image_discovery_status,
            store,
            state: None,
          },
          timings,
        );
      }
      let mut state = PersistedClipboardState {
        capture_status: ClipboardCaptureStatus::Active,
        groups: Vec::new(),
        image_source_name_migrated: true,
        items: Vec::new(),
        pending_image_blob_ids,
        retention: ClipboardRetention::default(),
        source_app_exclusions: Vec::new(),
        source_app_visuals: Vec::new(),
      };
      if let Err(error) = store.persist(&state) {
        tracing::warn!(error = %error, "orphaned clipboard images could not be journaled");
        return (
          ClipboardLoad::Encrypted {
            image_discovery_status,
            store,
            state: Some(state),
          },
          timings,
        );
      }
      if !state.pending_image_blob_ids.is_empty() {
        let pending_image_blob_ids = state.pending_image_blob_ids.clone();
        let remaining =
          remove_pending_image_blobs(&store, &state.pending_image_blob_ids);
        state.pending_image_blob_ids = remaining;
        if state.pending_image_blob_ids != pending_image_blob_ids
          && let Err(error) = store.persist(&state)
        {
          state.pending_image_blob_ids = pending_image_blob_ids;
          tracing::warn!(
            error = %error,
            "completed clipboard image cleanup could not be checkpointed"
          );
        }
      }
      (
        ClipboardLoad::Encrypted {
          image_discovery_status,
          store,
          state: Some(state),
        },
        timings,
      )
    }
    Err(error) => {
      tracing::warn!(error = %error, "encrypted clipboard history is unavailable");
      (ClipboardLoad::DeletionOnly(store_path), timings)
    }
  }
}

#[derive(Clone)]
enum ClipboardSuppression {
  Image {
    checksum: String,
  },
  Text {
    html: Option<String>,
    plain_text: String,
  },
}

enum ClipboardCapture {
  Image(ClipboardImageCapture),
  Text(ClipboardTextCapture),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ClipboardCaptureOutcome {
  Captured,
  Ignored,
  Rejected,
}

struct ClipboardImageCapture {
  checksum: String,
  copied_at: DateTime<Utc>,
  height: u32,
  image: Vec<u8>,
  preview: Vec<u8>,
  source_app: Option<ClipboardSourceApp>,
  source_app_visual: Option<ClipboardSourceAppVisual>,
  /// Set when the copy names the image, as a copied file does.
  source_file_name: Option<String>,
  width: u32,
}

/// What a text clip keeps when the same text enters history again.
struct TextIdentity {
  id: String,
  group_id: Option<String>,
  grouped_at: Option<DateTime<Utc>>,
  name: Option<String>,
  retention_class: ClipboardItemRetentionClass,
}

struct ClipboardTextCapture {
  copied_at: DateTime<Utc>,
  html: Option<String>,
  plain_text: String,
  rtf: Option<String>,
  source_app: Option<ClipboardSourceApp>,
  source_app_visual: Option<ClipboardSourceAppVisual>,
}

fn text_clipboard_contents(
  item: &ClipboardItem,
  format: ClipboardCopyFormat,
) -> Option<Vec<ClipboardContent>> {
  let plain_text = item.plain_text()?;
  let mut contents = vec![ClipboardContent::Text(plain_text.to_string())];
  if format == ClipboardCopyFormat::Original {
    if let Some(html) = item.html() {
      contents.push(ClipboardContent::Html(html.to_string()));
    }
    if let Some(rtf) = item.rtf() {
      contents.push(ClipboardContent::Rtf(rtf.to_string()));
    }
  }
  Some(contents)
}

/// Builds one local pasteboard item; source clip identities and history stay intact.
pub(crate) fn compose_clipboard_items(
  items: &[ClipboardItem],
  format: ClipboardCopyFormat,
) -> Result<ClipboardItem, String> {
  let first = items.first().ok_or("no clipboard items selected")?;
  let mut ids = HashSet::new();
  let mut text_items = Vec::with_capacity(items.len());
  for item in items {
    let plain_text = item
      .plain_text()
      .ok_or("clipboard images cannot be combined with other clips")?;
    if !ids.insert(item.id()) {
      return Err("clipboard selection contains duplicate items".to_string());
    }
    text_items.push((plain_text, item.html()));
  }
  if items.len() == 1 {
    return Ok(first.clone());
  }
  let plain_text = text_items
    .iter()
    .map(|(plain_text, _)| *plain_text)
    .collect::<Vec<_>>()
    .join("\n");
  if format == ClipboardCopyFormat::Original
    && text_items.iter().any(|(_, html)| html.is_some())
  {
    let html = text_items
      .iter()
      .map(|(plain_text, html)| {
        html.map(str::to_string).unwrap_or_else(|| {
          // Text becomes markup only at this boundary; escape before adding breaks.
          plain_text
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;")
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\n', "<br>")
        })
      })
      .collect::<Vec<_>>()
      .join("<br>");
    return Ok(ClipboardItem::FormattedText {
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      html,
      id: String::new(),
      name: None,
      plain_text,
      retention_class: ClipboardItemRetentionClass::History,
      // RTF documents cannot be concatenated; HTML carries combined formatting.
      rtf: None,
      source_app: None,
    });
  }
  Ok(ClipboardItem::Text {
    copied_at: Utc::now(),
    full_byte_size: None,
    group_id: None,
    grouped_at: None,
    id: String::new(),
    name: None,
    origin: ClipboardItemOrigin::Copied,
    plain_text,
    retention_class: ClipboardItemRetentionClass::History,
    source_app: None,
  })
}

impl ClipboardManager {
  pub fn new() -> Self {
    Self {
      revision: 0,
      latest_capture_update: None,
      capture_status: ClipboardCaptureStatus::Active,
      preview_cache: Arc::default(),
      #[cfg(target_os = "macos")]
      image_exports: crate::clipboard_image_export::ClipboardImageExports::new(),
      #[cfg(any(target_os = "macos", target_os = "windows"))]
      pasteboard_turn: PasteboardTurn::Unseen,
      groups: Vec::new(),
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      image_source_name_migrated: true,
      items: Vec::new(),
      pending_image_blob_ids: BTreeSet::new(),
      persistence: ClipboardPersistence::Initializing,
      recently_deleted: None,
      retention: ClipboardRetention::default(),
      screen_capture: ClipboardScreenCapturePreference::new(),
      source_app_exclusions: Vec::new(),
      source_app_visuals: HashMap::new(),
      suppressed_content: None,
      welcome: ClipboardWelcome::new(),
    }
  }

  /// Applies a load resolved off the mutex. Mutations are rejected while the
  /// manager is `Initializing`, so nothing in memory can be overwritten here.
  pub fn install(&mut self, load: ClipboardLoad) {
    self.persistence = match load {
      ClipboardLoad::MemoryOnly => {
        self.image_discovery_status = ClipboardImageCleanupStatus::Idle;
        self.pending_image_blob_ids.clear();
        ClipboardPersistence::MemoryOnly
      }
      ClipboardLoad::DeletionOnly(path) => {
        self.image_discovery_status = ClipboardImageCleanupStatus::Idle;
        self.pending_image_blob_ids.clear();
        ClipboardPersistence::DeletionOnly(path)
      }
      ClipboardLoad::Encrypted {
        image_discovery_status,
        store,
        state,
      } => {
        self.image_discovery_status = image_discovery_status;
        if let Some(state) = state {
          self.capture_status = state.capture_status;
          self.groups = state.groups;
          self.image_source_name_migrated = state.image_source_name_migrated;
          self.retention = state.retention;
          self.source_app_exclusions = state.source_app_exclusions;
          // Retention pruning during load can leave the persisted visuals
          // stale; only those still backing an item may occupy the capped
          // map, or they would block icons for new source apps.
          let referenced_keys: HashSet<&str> = state
            .items
            .iter()
            .flat_map(ClipboardItem::source_visual_keys)
            .collect();
          self.source_app_visuals = state
            .source_app_visuals
            .into_iter()
            .filter(|visual| referenced_keys.contains(visual.key.as_str()))
            .map(|visual| (visual.key.clone(), visual))
            .collect();
          self.items = state.items;
          self.pending_image_blob_ids = state.pending_image_blob_ids;
        } else {
          self.pending_image_blob_ids.clear();
        }
        ClipboardPersistence::Encrypted(store)
      }
    };
  }

  pub fn snapshot(&self, _caller: &ClipboardCaller) -> ClipboardSnapshot {
    let mut source_app_visuals = self
      .source_app_visuals
      .values()
      .cloned()
      .collect::<Vec<_>>();
    source_app_visuals.sort_by(|left, right| left.key.cmp(&right.key));
    ClipboardSnapshot {
      revision: self.revision,
      capture_status: self.capture_status,
      group_limit: MAX_GROUPS,
      groups: self.groups.clone(),
      items: self
        .items
        .iter()
        .map(|item| self.webview_item(item))
        .collect(),
      persistence: self.persistence.status_with_image_cleanup(
        if self.pending_image_blob_ids.is_empty()
          && self.image_discovery_status == ClipboardImageCleanupStatus::Idle
        {
          ClipboardImageCleanupStatus::Idle
        } else {
          ClipboardImageCleanupStatus::PendingRetry
        },
      ),
      retention: self.retention,
      screen_capture: self.screen_capture.capture(),
      source_app_exclusion_limit: MAX_CAPTURE_EXCLUSIONS,
      source_app_exclusions: self.source_app_exclusions.clone(),
      source_app_visuals,
      welcome_status: self.welcome.status(crate::onboarding::window_state()),
    }
  }

  pub(crate) fn pin_group_names(
    &self,
    _caller: &ClipboardCaller,
    ids: &[String],
    revision: u32,
  ) -> Option<Vec<String>> {
    if revision != self.revision
      || ids.is_empty()
      || ids.len() > MAX_GROUPS
      || ids.iter().collect::<HashSet<_>>().len() != ids.len()
    {
      return None;
    }
    ids
      .iter()
      .map(|id| {
        let group = self.groups.iter().find(|group| &group.id == id)?;
        Some(group.name.clone())
      })
      .collect()
  }

  /// Build a separate wire type. The history snapshot contains unrelated
  /// matches, source metadata, images and previews which never belong here.
  pub(crate) fn pin_bytes(
    &self,
    caller: &ClipboardCaller,
    ids: &[String],
    revision: u32,
  ) -> Option<zeroize::Zeroizing<Vec<u8>>> {
    #[derive(Serialize)]
    struct Group<'a> {
      name: String,
      pins: Vec<&'a str>,
    }
    let names = self.pin_group_names(caller, ids, revision)?;
    let mut groups = Vec::new();
    let mut remaining = MAX_ITEM_TEXT_BYTES;
    for (id, name) in ids.iter().zip(names) {
      let mut pins = Vec::new();
      for item in &self.items {
        if let ClipboardItem::Text {
          group_id: Some(group),
          plain_text,
          full_byte_size: None,
          origin: ClipboardItemOrigin::Copied,
          ..
        } = item
          && group == id
          && !item.is_large_text()
          && !plain_text.trim().is_empty()
        {
          remaining = remaining.checked_sub(plain_text.len())?;
          pins.push(plain_text.as_str());
        }
      }
      if pins.is_empty() {
        return None;
      }
      groups.push(Group { name, pins });
    }
    if groups.is_empty() {
      return None;
    }
    serde_json::to_vec(&groups)
      .ok()
      .map(zeroize::Zeroizing::new)
  }

  pub fn settings_snapshot(
    &self,
    _caller: &ClipboardSettingsCaller,
  ) -> ClipboardSettingsSnapshot {
    ClipboardSettingsSnapshot {
      encrypted_history: matches!(self.persistence, ClipboardPersistence::Encrypted(_)),
      revision: self.revision,
      capture_status: self.capture_status,
      group_limit: MAX_GROUPS,
      groups: self.groups.clone(),
      retention: self.retention,
      screen_capture: self.screen_capture.capture(),
      source_app_exclusion_limit: MAX_CAPTURE_EXCLUSIONS,
      source_app_exclusions: self.source_app_exclusions.clone(),
    }
  }

  pub fn capture_update_for_revision(
    &self,
    _caller: &ClipboardCaller,
    revision: u32,
  ) -> Option<ClipboardCaptureUpdate> {
    self
      .latest_capture_update
      .as_ref()
      .filter(|update| update.revision == revision && revision == self.revision)
      .cloned()
  }

  fn cache_capture_update(
    &mut self,
    previous_ids: &[String],
  ) -> Option<ClipboardCaptureRevision> {
    let item = self.items.first()?;
    let current_ids: HashSet<_> = self.items.iter().map(ClipboardItem::id).collect();
    self.latest_capture_update = Some(ClipboardCaptureUpdate {
      revision: self.revision,
      item: self.webview_item(item),
      removed_item_ids: previous_ids
        .iter()
        .filter(|id| !current_ids.contains(id.as_str()))
        .cloned()
        .collect(),
      source_app_visuals: item
        .source_visual_keys()
        .filter_map(|key| self.source_app_visuals.get(key).cloned())
        .collect(),
    });
    Some(ClipboardCaptureRevision {
      revision: self.revision,
    })
  }

  pub fn screen_capture(&self) -> ClipboardScreenCapture {
    self.screen_capture.capture()
  }

  pub fn set_screen_capture(
    &mut self,
    capture: ClipboardScreenCapture,
  ) -> Result<(), String> {
    self.screen_capture.set(capture)
  }

  pub fn complete_welcome(&mut self) -> Result<(), String> {
    self.welcome.complete()
  }

  pub fn set_capture_status(
    &mut self,
    status: ClipboardCaptureStatus,
  ) -> Result<(), String> {
    let checkpoint = self.checkpoint();
    self.capture_status = status;
    self.persist_or_restore(checkpoint)
  }

  pub fn exclude_source_app(&mut self, item_id: &str) -> Result<bool, String> {
    let exclusion = self
      .items
      .iter()
      .find(|item| item.id() == item_id)
      .and_then(ClipboardItem::source_app)
      .and_then(exclusion_from_source)
      .ok_or_else(|| {
        "clipboard item has no identifiable source application".to_string()
      })?;
    if self
      .source_app_exclusions
      .iter()
      .any(|existing| existing.matches_identifier(&exclusion.identifier))
    {
      return Ok(false);
    }
    if self.source_app_exclusions.len() >= MAX_CAPTURE_EXCLUSIONS {
      return Err("clipboard source application exclusion limit reached".to_string());
    }
    let checkpoint = self.checkpoint();
    self.source_app_exclusions.push(exclusion);
    self
      .source_app_exclusions
      .sort_by(|left, right| left.identifier.cmp(&right.identifier));
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  pub fn remove_source_app_exclusion(
    &mut self,
    identifier: &str,
  ) -> Result<bool, String> {
    let identifier =
      normalized_identifier(identifier).map_err(crate::logging::with_cause_logged(
        "clipboard source application identifier is invalid",
      ))?;
    let checkpoint = self.checkpoint();
    let original_len = self.source_app_exclusions.len();
    self
      .source_app_exclusions
      .retain(|exclusion| !exclusion.matches_identifier(&identifier));
    if self.source_app_exclusions.len() == original_len {
      return Ok(false);
    }
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  pub fn is_source_app_excluded(&self, source: Option<&ClipboardSourceApp>) -> bool {
    source.is_some_and(|source| {
      self
        .source_app_exclusions
        .iter()
        .any(|exclusion| exclusion_matches(exclusion, source))
    })
  }

  pub fn set_retention(&mut self, retention: ClipboardRetention) -> Result<(), String> {
    if matches!(&self.persistence, ClipboardPersistence::DeletionOnly(_)) {
      return Err("clipboard history is unavailable".to_string());
    }
    let checkpoint = self.checkpoint();
    self.retention = retention;
    prune_items(&mut self.items, retention, Utc::now());
    self.persist_or_restore(checkpoint)
  }

  pub fn delete_item(&mut self, id: &str) -> Result<bool, String> {
    let Some(index) = self.items.iter().position(|item| item.id() == id) else {
      return Ok(false);
    };
    let deleted = self.with_loaded_image(&self.items[index]);
    let checkpoint = self.checkpoint();
    self.items.remove(index);
    self.persist_or_restore(checkpoint)?;
    self.recently_deleted = deleted;
    Ok(true)
  }

  /// `item` with everything its return needs, since deleting it also removes
  /// its stored picture. `None` when that picture cannot be read.
  fn with_loaded_image(&self, item: &ClipboardItem) -> Option<DeletedClipboardItem> {
    let mut item = item.clone();
    let source_app_visuals = item
      .source_visual_keys()
      .filter_map(|key| self.source_app_visuals.get(key).cloned())
      .collect();
    if let ClipboardItem::Image {
      blob_id,
      image,
      preview,
      ..
    } = &mut item
      && (image.is_none() || preview.is_none())
    {
      let ClipboardPersistence::Encrypted(store) = &self.persistence else {
        return None;
      };
      let loaded = store
        .load_image(blob_id, MAX_ITEM_IMAGE_BYTES)
        .and_then(|image| {
          let preview =
            store.load_image_preview(blob_id, MAX_ITEM_IMAGE_PREVIEW_BYTES)?;
          Ok((image, preview))
        });
      match loaded {
        Ok((loaded_image, loaded_preview)) => {
          *image = Some(loaded_image.into());
          *preview = Some(loaded_preview.into());
        }
        Err(error) => {
          tracing::warn!(error = %error, "a deleted picture cannot be kept for undo");
          return None;
        }
      }
    }
    Some(DeletedClipboardItem {
      item,
      source_app_visuals,
      deleted_at: Instant::now(),
    })
  }

  /// Puts the clip deleted last back where it was, in its group while that
  /// group exists. `false` when there is none to put back.
  pub fn restore_deleted_item(&mut self) -> Result<bool, String> {
    let Some(DeletedClipboardItem {
      item: deleted,
      source_app_visuals,
      ..
    }) = &self.recently_deleted
    else {
      return Ok(false);
    };
    let mut item = deleted.clone();
    let source_app_visuals = source_app_visuals.clone();
    let now = Utc::now();
    if item
      .group_id()
      .is_some_and(|group_id| !self.groups.iter().any(|group| group.id == group_id))
    {
      item.set_group_id(None, now);
    }
    let id = item.id().to_string();
    let checkpoint = self.checkpoint();
    let index = self
      .items
      .partition_point(|other| other.copied_at() > item.copied_at());
    self.items.insert(index, item);
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    for visual in source_app_visuals {
      self
        .source_app_visuals
        .entry(visual.key.clone())
        .or_insert(visual);
    }
    prune_items_preserving(&mut self.items, self.retention, now, &[&id]);
    prune_image_history_preserving(&mut self.items, &[&id]);
    self.persist_or_restore(checkpoint)?;
    self.recently_deleted = None;
    Ok(true)
  }

  /// Whether the clip deleted last can be put back.
  pub fn can_restore_deleted_item(&self) -> bool {
    self.recently_deleted.is_some()
  }

  /// Ends the Undo of the clip deleted last, unless it was deleted after
  /// `ended`, in the next window session.
  pub fn forget_deleted_item(&mut self, ended: Instant) {
    self
      .recently_deleted
      .take_if(|deleted| deleted.deleted_at <= ended);
  }

  pub fn duplicate_item(&mut self, id: &str) -> Result<bool, String> {
    self.duplicate_item_at(id, Utc::now())
  }

  fn duplicate_item_at(
    &mut self,
    id: &str,
    copied_at: DateTime<Utc>,
  ) -> Result<bool, String> {
    let Some(item) = self.items.iter().find(|item| item.id() == id).cloned() else {
      return Ok(false);
    };
    let checkpoint = self.checkpoint();
    let duplicate = item.duplicate_at(copied_at);
    self.items.insert(0, duplicate);
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    prune_items(&mut self.items, self.retention, copied_at);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// A clip copied back from history becomes the newest one: the system
  /// clipboard now holds it, and the capture that would have moved it to the
  /// front is suppressed to keep the item's identity and metadata.
  pub fn touch_item(
    &mut self,
    id: &str,
    copied_at: DateTime<Utc>,
  ) -> Result<bool, String> {
    let Some(index) = self.items.iter().position(|item| item.id() == id) else {
      return Ok(false);
    };
    let checkpoint = self.checkpoint();
    self.move_to_front(index, copied_at);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// History runs newest first by `copied_at`, the last time a clip was
  /// copied or edited; a clip used again takes the front with that time.
  fn move_to_front(&mut self, index: usize, at: DateTime<Utc>) {
    let mut item = self.items.remove(index);
    item.set_copied_at(at);
    self.items.insert(0, item);
  }

  pub fn clear(&mut self) -> Result<(), String> {
    let checkpoint = self.checkpoint();
    self.items.clear();
    self.source_app_visuals.clear();
    if let ClipboardPersistence::DeletionOnly(path) = &self.persistence {
      if let Err(error) = ClipboardStore::remove(path) {
        self.restore(checkpoint);
        return Err(error);
      }
      self.persistence = ClipboardPersistence::MemoryOnly;
    } else {
      self.persist_or_restore(checkpoint)?;
    }
    self.recently_deleted = None;
    Ok(())
  }

  pub fn create_group(
    &mut self,
    name: &str,
    color: ClipboardGroupColor,
    item_id: Option<&str>,
  ) -> Result<String, String> {
    let item_index = if let Some(item_id) = item_id {
      Some(
        self
          .items
          .iter()
          .position(|item| item.id() == item_id)
          .ok_or_else(|| "clipboard item no longer exists".to_string())?,
      )
    } else {
      None
    };
    if self.groups.len() >= MAX_GROUPS {
      return Err("clipboard group limit reached".to_string());
    }
    let name = self.valid_group_name(name, None)?;
    let id = uuid::Uuid::new_v4().to_string();
    let checkpoint = self.checkpoint();
    self.groups.push(ClipboardGroup {
      color,
      id: id.clone(),
      name,
    });
    if let Some(item_index) = item_index {
      self.items[item_index].set_group_id(Some(id.clone()), Utc::now());
    }
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    self.persist_or_restore(checkpoint)?;
    Ok(id)
  }

  pub fn update_group(
    &mut self,
    id: &str,
    name: &str,
    color: ClipboardGroupColor,
  ) -> Result<bool, String> {
    if !self.groups.iter().any(|group| group.id == id) {
      return Ok(false);
    }
    let name = self.valid_group_name(name, Some(id))?;
    let checkpoint = self.checkpoint();
    let Some(group) = self.groups.iter_mut().find(|group| group.id == id) else {
      return Ok(false);
    };
    group.color = color;
    group.name = name;
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// Moves a group to `index` in the rail order, clamped to the last slot.
  pub fn move_group(&mut self, id: &str, index: usize) -> Result<bool, String> {
    let Some(from) = self.groups.iter().position(|group| group.id == id) else {
      return Ok(false);
    };
    let to = index.min(self.groups.len() - 1);
    if from == to {
      return Ok(true);
    }
    let checkpoint = self.checkpoint();
    let group = self.groups.remove(from);
    self.groups.insert(to, group);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  fn valid_group_name(
    &self,
    name: &str,
    excluded_group_id: Option<&str>,
  ) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_GROUP_NAME_CHARACTERS {
      return Err("clipboard group name is invalid".to_string());
    }
    let normalized_name = name.to_lowercase();
    if self.groups.iter().any(|group| {
      Some(group.id.as_str()) != excluded_group_id
        && group.name.to_lowercase() == normalized_name
    }) {
      return Err("clipboard group name already exists".to_string());
    }
    Ok(name.to_string())
  }

  pub fn delete_group(
    &mut self,
    id: &str,
    mode: ClipboardGroupDeletionMode,
  ) -> Result<bool, String> {
    let original_len = self.groups.len();
    let checkpoint = self.checkpoint();
    self.groups.retain(|group| group.id != id);
    if original_len == self.groups.len() {
      return Ok(false);
    }

    match mode {
      ClipboardGroupDeletionMode::DeleteClips => {
        self.items.retain(|item| item.group_id() != Some(id));
      }
      ClipboardGroupDeletionMode::KeepClips => {
        for item in &mut self.items {
          if item.group_id() == Some(id) {
            item.set_group_id(None, Utc::now());
            item.set_retention_class(ClipboardItemRetentionClass::Kept);
          }
        }
      }
    }
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  pub fn update_item(
    &mut self,
    id: &str,
    plain_text: &str,
    html: Option<&str>,
    group_id: Option<String>,
  ) -> Result<bool, String> {
    if plain_text.trim().is_empty() || plain_text.len() > MAX_ITEM_TEXT_BYTES {
      return Err("clipboard item text is invalid".to_string());
    }
    if let Some(group_id) = &group_id
      && !self.groups.iter().any(|group| group.id == *group_id)
    {
      return Err("clipboard group does not exist".to_string());
    }
    if html.is_some_and(|html| html.len() > MAX_ITEM_HTML_BYTES) {
      return Err("clipboard item formatting is invalid".to_string());
    }
    let html = html.and_then(sanitized_html);
    let checkpoint = self.checkpoint();
    let Some(item) = self.items.iter_mut().find(|item| item.id() == id) else {
      return Ok(false);
    };
    if matches!(&*item, ClipboardItem::Image { .. }) {
      return Err("clipboard image cannot be edited as text".to_string());
    }
    if item.is_large_text() {
      return Err(LARGE_TEXT_EDIT_ERROR.to_string());
    }
    if !item.same_text_content(plain_text, html.as_deref()) {
      item.replace_content(plain_text.to_string(), html);
    }
    if item.group_id() != group_id.as_deref() {
      item.set_group_id(group_id, Utc::now());
    }
    prune_items_preserving(&mut self.items, self.retention, Utc::now(), &[id]);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  pub fn set_item_group(
    &mut self,
    id: &str,
    group_id: Option<String>,
  ) -> Result<bool, String> {
    if let Some(group_id) = &group_id
      && !self.groups.iter().any(|group| group.id == *group_id)
    {
      return Err("clipboard group does not exist".to_string());
    }
    let Some(item_index) = self.items.iter().position(|item| item.id() == id) else {
      return Ok(false);
    };
    if self.items[item_index].group_id() == group_id.as_deref() {
      return Ok(true);
    }
    let checkpoint = self.checkpoint();
    self.items[item_index].set_group_id(group_id, Utc::now());
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    // Ungrouping puts the clip back under the history rules.
    prune_items(&mut self.items, self.retention, Utc::now());
    prune_image_history_preserving(&mut self.items, &[id]);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  pub fn set_item_name(&mut self, id: &str, name: &str) -> Result<bool, String> {
    let name = valid_item_name(name)?;
    let checkpoint = self.checkpoint();
    let Some(item) = self.items.iter_mut().find(|item| item.id() == id) else {
      return Ok(false);
    };
    if item.name().is_none() && item.source_file_name() == name.as_deref() {
      return Ok(true);
    }
    item.set_name(name);
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    prune_items_preserving(&mut self.items, self.retention, Utc::now(), &[id]);
    prune_image_history_preserving(&mut self.items, &[id]);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// The editor's Save: name, group and, for a text clip, its content land
  /// together or not at all. `text` is required for text clips and refused
  /// for images. A changed name or text is an edit and moves the clip to the
  /// front as of now; a group-only save files it and keeps its place.
  pub fn save_editor_item(
    &mut self,
    id: &str,
    name: ClipboardEditorNameUpdate,
    group_id: Option<String>,
    text: Option<(&str, Option<&str>)>,
  ) -> Result<bool, String> {
    let name = match name {
      ClipboardEditorNameUpdate::Preserve => None,
      ClipboardEditorNameUpdate::Set { value } => Some(valid_item_name(&value)?),
    };
    if let Some(group_id) = &group_id
      && !self.groups.iter().any(|group| group.id == *group_id)
    {
      return Err("clipboard group does not exist".to_string());
    }
    let text = text
      .map(|(plain_text, html)| {
        if plain_text.trim().is_empty() || plain_text.len() > MAX_ITEM_TEXT_BYTES {
          return Err("clipboard item text is invalid".to_string());
        }
        if html.is_some_and(|html| html.len() > MAX_ITEM_HTML_BYTES) {
          return Err("clipboard item formatting is invalid".to_string());
        }
        Ok((plain_text, html.and_then(sanitized_html)))
      })
      .transpose()?;
    let checkpoint = self.checkpoint();
    let Some(index) = self.items.iter().position(|item| item.id() == id) else {
      return Ok(false);
    };
    let now = Utc::now();
    let item = &mut self.items[index];
    let mut edited = false;
    // A long clip opens as a read-only preview, so like an image it saves
    // its name and group alone.
    let text_editable =
      !matches!(&*item, ClipboardItem::Image { .. }) && !item.is_large_text();
    match (text_editable, text) {
      (false, Some(_)) if item.is_large_text() => {
        return Err(LARGE_TEXT_EDIT_ERROR.to_string());
      }
      (false, Some(_)) => {
        return Err("clipboard image cannot be edited as text".to_string());
      }
      (true, None) => {
        return Err("clipboard item text is invalid".to_string());
      }
      (false, None) => {}
      (true, Some((plain_text, html))) => {
        if !item.same_text_content(plain_text, html.as_deref()) {
          item.replace_content(plain_text.to_string(), html);
          edited = true;
        }
      }
    }
    if let Some(name) = name
      && item.name().or_else(|| item.source_file_name()) != name.as_deref()
    {
      item.set_name(name);
      edited = true;
    }
    if item.group_id() != group_id.as_deref() {
      item.set_group_id(group_id, now);
    }
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    if edited {
      self.move_to_front(index, now);
    }
    prune_items_preserving(&mut self.items, self.retention, now, &[id]);
    prune_image_history_preserving(&mut self.items, &[id]);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// Saves a marked-up copy of the image clip `source_id` as a clip of its
  /// own at the front of history; the picture it was drawn on is untouched.
  fn save_marked_up_image(
    &mut self,
    source_id: &str,
    name: ClipboardEditorNameUpdate,
    group_id: Option<String>,
    capture: ClipboardImageCapture,
  ) -> Result<bool, String> {
    let new_name = match name {
      ClipboardEditorNameUpdate::Preserve => None,
      ClipboardEditorNameUpdate::Set { value } => Some(valid_item_name(&value)?),
    };
    if let Some(group_id) = &group_id
      && !self.groups.iter().any(|group| group.id == *group_id)
    {
      return Err("clipboard group does not exist".to_string());
    }
    let Some(source) = self.items.iter().find(|item| item.id() == source_id) else {
      return Ok(false);
    };
    let ClipboardItem::Image {
      name,
      source_app,
      source_file_name,
      ..
    } = source
    else {
      return Err("clipboard item is not an image".to_string());
    };
    let id = uuid::Uuid::new_v4().to_string();
    let copied_at = capture.copied_at;
    let marked_up = ClipboardItem::Image {
      blob_id: uuid::Uuid::new_v4().to_string(),
      byte_size: capture.image.len(),
      checksum: capture.checksum,
      copied_at,
      grouped_at: group_id.as_ref().map(|_| copied_at),
      group_id,
      height: capture.height,
      id: id.clone(),
      image: Some(capture.image.into()),
      // Read on its own: the source's words may be redacted here.
      image_text: None,
      name: new_name.unwrap_or_else(|| name.clone()),
      preview: Some(capture.preview.into()),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: source_app.clone(),
      source_file_name: source_file_name.clone(),
      width: capture.width,
    };
    let checkpoint = self.checkpoint();
    self.items.insert(0, marked_up);
    if let Err(error) = check_organised_quotas(&checkpoint.items, &self.items) {
      self.restore(checkpoint);
      return Err(error);
    }
    // Room for the copy never comes from the picture it was drawn on.
    let preserved = [id.as_str(), source_id];
    prune_items_preserving(&mut self.items, self.retention, copied_at, &preserved);
    prune_image_history_preserving(&mut self.items, &preserved);
    self.persist_or_restore(checkpoint)?;
    wake_image_text_reader();
    Ok(true)
  }

  pub fn compose_items(
    &self,
    ids: &[String],
    format: ClipboardCopyFormat,
  ) -> Result<ClipboardItem, String> {
    if ids.len() > self.items.len() {
      return Err("clipboard selection is invalid".to_string());
    }
    let items = ids
      .iter()
      .map(|id| {
        self
          .item(id)
          .ok_or_else(|| "clipboard item no longer exists".to_string())
      })
      .collect::<Result<Vec<_>, _>>()?;
    compose_clipboard_items(&items, format)
  }

  pub fn item(&self, id: &str) -> Option<ClipboardItem> {
    self.items.iter().find(|item| item.id() == id).cloned()
  }

  /// One clip for a window that shows it alone, without the words only search
  /// needs.
  pub fn item_for_webview(
    &self,
    id: &str,
    _caller: &ClipboardCaller,
  ) -> Option<ClipboardItem> {
    let item = self.items.iter().find(|item| item.id() == id)?;
    let mut webview = self.webview_item(item);
    if let ClipboardItem::Image { image_text, .. } = &mut webview {
      *image_text = None;
    }
    Some(webview)
  }

  /// The webview copy of an item, with the visual it should render resolved
  /// here so the webview never re-derives the key order.
  fn webview_item(&self, item: &ClipboardItem) -> ClipboardItem {
    let visual_key = item
      .source_visual_keys()
      .find(|key| self.source_app_visuals.contains_key(*key))
      .map(str::to_string);
    let mut webview = item.for_webview();
    if let Some(source_app) = webview.source_app_mut() {
      source_app.visual_key = visual_key;
    }
    webview
  }

  pub fn groups(&self) -> &[ClipboardGroup] {
    &self.groups
  }

  /// How many groups may exist, the same ceiling `create_group` enforces.
  pub const fn group_limit() -> usize {
    MAX_GROUPS
  }

  pub fn source_app_visual(
    &self,
    item: &ClipboardItem,
  ) -> Option<ClipboardSourceAppVisual> {
    item
      .source_visual_keys()
      .find_map(|key| self.source_app_visuals.get(key))
      .cloned()
  }

  fn remember_source_app_visual(
    &mut self,
    visual: Option<ClipboardSourceAppVisual>,
  ) -> bool {
    let Some(visual) = visual else {
      return false;
    };
    if !self.source_app_visuals.contains_key(&visual.key)
      && self.source_app_visuals.len() >= MAX_SOURCE_APP_VISUALS
    {
      return false;
    }
    self.source_app_visuals.insert(visual.key.clone(), visual);
    true
  }

  pub(crate) fn image(&self, id: &str) -> Result<ClipboardImageRead, String> {
    let item = self
      .items
      .iter()
      .find(|item| item.id() == id)
      .ok_or_else(|| "clipboard item no longer exists".to_string())?;
    let ClipboardItem::Image { blob_id, image, .. } = item else {
      return Err("clipboard item is not an image".to_string());
    };
    if let Some(image) = image {
      return Ok(ClipboardImageRead::Cached(Arc::clone(image)));
    }
    let ClipboardPersistence::Encrypted(store) = &self.persistence else {
      return Err("clipboard image is unavailable".to_string());
    };
    Ok(ClipboardImageRead::EncryptedImage {
      blob_id: blob_id.clone(),
      store: store.clone(),
    })
  }

  pub(crate) fn image_preview(
    &self,
    id: &str,
    _caller: &ClipboardCaller,
  ) -> Result<ClipboardImageRead, String> {
    let item = self
      .items
      .iter()
      .find(|item| item.id() == id)
      .ok_or_else(|| "clipboard item no longer exists".to_string())?;
    let ClipboardItem::Image {
      blob_id, preview, ..
    } = item
    else {
      return Err("clipboard item is not an image".to_string());
    };
    if let Some(preview) = preview {
      return Ok(ClipboardImageRead::Cached(Arc::clone(preview)));
    }
    let ClipboardPersistence::Encrypted(store) = &self.persistence else {
      return Err("clipboard image preview is unavailable".to_string());
    };
    Ok(ClipboardImageRead::EncryptedPreview {
      blob_id: blob_id.clone(),
      store: store.clone(),
    })
  }

  pub fn suppress_next(&mut self, item: &ClipboardItem, format: ClipboardCopyFormat) {
    self.suppressed_content = match item {
      ClipboardItem::Text { plain_text, .. }
      | ClipboardItem::FormattedText { plain_text, .. } => {
        Some(ClipboardSuppression::Text {
          html: match format {
            ClipboardCopyFormat::Original => item.html().map(str::to_string),
            ClipboardCopyFormat::PlainText => None,
          },
          plain_text: plain_text.clone(),
        })
      }
      ClipboardItem::Image { checksum, .. } => Some(ClipboardSuppression::Image {
        checksum: checksum.clone(),
      }),
    };
  }

  pub fn clear_suppression(&mut self) {
    self.suppressed_content = None;
  }

  fn capture(
    &mut self,
    capture: ClipboardCapture,
  ) -> Result<ClipboardCaptureOutcome, String> {
    if self.capture_status == ClipboardCaptureStatus::Paused {
      return Ok(ClipboardCaptureOutcome::Ignored);
    }
    let source_app = match &capture {
      ClipboardCapture::Image(capture) => capture.source_app.as_ref(),
      ClipboardCapture::Text(capture) => capture.source_app.as_ref(),
    };
    if self.is_source_app_excluded(source_app) {
      return Ok(ClipboardCaptureOutcome::Ignored);
    }
    match capture {
      ClipboardCapture::Image(capture) => self.capture_image(capture),
      ClipboardCapture::Text(capture) => self.capture_text(capture).map(|captured| {
        if captured {
          ClipboardCaptureOutcome::Captured
        } else {
          ClipboardCaptureOutcome::Ignored
        }
      }),
    }
  }

  fn capture_text(&mut self, capture: ClipboardTextCapture) -> Result<bool, String> {
    let ClipboardTextCapture {
      copied_at,
      mut html,
      plain_text,
      mut rtf,
      source_app,
      source_app_visual,
    } = capture;
    if plain_text.trim().is_empty() || plain_text.len() > MAX_LARGE_ITEM_TEXT_BYTES {
      return Ok(false);
    }
    // A long clip is kept as plain text: its formatting would be shown in
    // neither the preview nor the editor.
    if plain_text.len() > MAX_ITEM_TEXT_BYTES {
      html = None;
      rtf = None;
    }
    if matches!(
      &self.suppressed_content,
      Some(ClipboardSuppression::Text {
        html: suppressed_html,
        plain_text: suppressed_text,
      }) if suppressed_text == &plain_text && suppressed_html == &html
    ) {
      self.suppressed_content = None;
      return Ok(false);
    }
    let checkpoint = self.checkpoint();
    self.suppressed_content = None;

    self.remember_source_app_visual(source_app_visual);

    let TextIdentity {
      id,
      group_id,
      grouped_at,
      name,
      retention_class,
    } = self.take_text_identity(&plain_text, html.as_deref());
    let item = match html {
      Some(html) => ClipboardItem::FormattedText {
        copied_at,
        group_id,
        grouped_at,
        html,
        id,
        name,
        plain_text,
        retention_class,
        rtf,
        source_app,
      },
      None => ClipboardItem::Text {
        copied_at,
        full_byte_size: None,
        group_id,
        grouped_at,
        id,
        name,
        origin: ClipboardItemOrigin::Copied,
        plain_text,
        retention_class,
        source_app,
      },
    };
    self.items.insert(0, item);
    prune_items(&mut self.items, self.retention, copied_at);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// Removes the clip that holds this text, if any, and returns what the
  /// text keeps at the front: copying a clip's content again moves that clip
  /// there under its own id, since an open editor, a selection or a pending
  /// command still names it. New text gets a new identity.
  fn take_text_identity(
    &mut self,
    plain_text: &str,
    html: Option<&str>,
  ) -> TextIdentity {
    let preserved = self
      .items
      .iter()
      .find(|item| item.same_text_content(plain_text, html))
      .map(|item| TextIdentity {
        id: item.id().to_string(),
        group_id: item.group_id().map(str::to_string),
        grouped_at: item.grouped_at(),
        name: item.name().map(str::to_string),
        retention_class: item.retention_class(),
      });
    self
      .items
      .retain(|item| !item.same_text_content(plain_text, html));
    preserved.unwrap_or_else(|| TextIdentity {
      id: uuid::Uuid::new_v4().to_string(),
      group_id: None,
      grouped_at: None,
      name: None,
      retention_class: ClipboardItemRetentionClass::History,
    })
  }

  /// Keeps a finished dictation at the front of history as a text clip
  /// labelled as a dictation, persisted like every other clip. Nothing is
  /// kept, and `Ok(false)` says so, while capture is paused, for text the
  /// history would not hold, or for a dictation into an app the user left
  /// out of history. The same text already in history moves to the front
  /// under its own id, as a copy of it would.
  #[cfg_attr(
    not(dictation),
    allow(dead_code, reason = "only builds with the speech engine dictate")
  )]
  pub fn keep_dictation(
    &mut self,
    text: &str,
    app_identifier: Option<&str>,
    at: DateTime<Utc>,
  ) -> Result<bool, String> {
    let plain_text = text.trim();
    let excluded = app_identifier.is_some_and(|identifier| {
      self
        .source_app_exclusions
        .iter()
        .any(|exclusion| exclusion.matches_identifier(identifier))
    });
    if self.capture_status == ClipboardCaptureStatus::Paused
      || excluded
      || plain_text.is_empty()
      || plain_text.len() > MAX_ITEM_TEXT_BYTES
    {
      return Ok(false);
    }
    let checkpoint = self.checkpoint();
    let TextIdentity {
      id,
      group_id,
      grouped_at,
      name,
      retention_class,
    } = self.take_text_identity(plain_text, None);
    self.items.insert(
      0,
      ClipboardItem::Text {
        copied_at: at,
        full_byte_size: None,
        group_id,
        grouped_at,
        id,
        name,
        origin: ClipboardItemOrigin::Dictation,
        plain_text: plain_text.to_string(),
        retention_class,
        source_app: None,
      },
    );
    prune_items(&mut self.items, self.retention, at);
    self.persist_or_restore(checkpoint)?;
    Ok(true)
  }

  /// Whether history, still keeping dictations, holds the dictation kept as
  /// `id`.
  fn holds_dictation(&self, id: &str) -> bool {
    self.capture_status == ClipboardCaptureStatus::Active
      && self.items.iter().any(|item| {
        matches!(
          item,
          ClipboardItem::Text {
            id: item_id,
            origin: ClipboardItemOrigin::Dictation,
            ..
          } if item_id == id
        )
      })
  }

  fn capture_image(
    &mut self,
    capture: ClipboardImageCapture,
  ) -> Result<ClipboardCaptureOutcome, String> {
    let ClipboardImageCapture {
      checksum,
      copied_at,
      height,
      image,
      preview,
      source_app,
      source_app_visual,
      source_file_name: captured_source_file_name,
      width,
    } = capture;
    if matches!(
      &self.suppressed_content,
      Some(ClipboardSuppression::Image { checksum: suppressed }) if suppressed == &checksum
    ) {
      self.suppressed_content = None;
      return Ok(ClipboardCaptureOutcome::Ignored);
    }
    let checkpoint = self.checkpoint();
    self.suppressed_content = None;

    self.remember_source_app_visual(source_app_visual);

    let existing = self
      .items
      .iter()
      .find(|item| item.image_checksum() == Some(checksum.as_str()))
      .map(|item| match item {
        ClipboardItem::Image {
          blob_id,
          byte_size,
          group_id,
          grouped_at,
          id,
          image_text,
          name,
          retention_class,
          source_file_name,
          ..
        } => (
          id.clone(),
          blob_id.clone(),
          *byte_size,
          group_id.clone(),
          *grouped_at,
          image_text.clone(),
          name.clone(),
          *retention_class,
          source_file_name.clone(),
        ),
        ClipboardItem::Text { .. } | ClipboardItem::FormattedText { .. } => {
          unreachable!("only image items have image checksums")
        }
      });
    self
      .items
      .retain(|item| item.image_checksum() != Some(checksum.as_str()));
    // As with text, the same image keeps its clip's id when it returns.
    let (
      id,
      blob_id,
      byte_size,
      group_id,
      grouped_at,
      image_text,
      name,
      retention_class,
      source_file_name,
    ) = match existing {
      Some(existing) => existing,
      None => (
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
        image.len(),
        None,
        None,
        None,
        None,
        ClipboardItemRetentionClass::History,
        None,
      ),
    };
    self.items.insert(
      0,
      ClipboardItem::Image {
        blob_id,
        byte_size,
        checksum,
        copied_at,
        group_id,
        grouped_at,
        height,
        id: id.clone(),
        image: Some(image.into()),
        image_text,
        name,
        preview: Some(preview.into()),
        retention_class,
        source_app,
        source_file_name: source_file_name.or(captured_source_file_name),
        width,
      },
    );
    prune_items(&mut self.items, self.retention, copied_at);
    prune_image_history(&mut self.items);
    if !self.items.iter().any(|item| item.id() == id) {
      self.restore(checkpoint);
      return Ok(ClipboardCaptureOutcome::Rejected);
    }
    self.persist_or_restore(checkpoint)?;
    wake_image_text_reader();
    Ok(ClipboardCaptureOutcome::Captured)
  }

  /// The newest picture whose words were never read, by checksum. Pictures in
  /// `skipped` could not be read since the app started.
  fn next_unread_image(
    &self,
    skipped: &HashSet<String>,
  ) -> Option<(String, Result<ClipboardImageRead, String>)> {
    self.items.iter().find_map(|item| match item {
      ClipboardItem::Image {
        checksum,
        id,
        image_text: None,
        ..
      } if !skipped.contains(checksum) => Some((checksum.clone(), self.image(id))),
      _ => None,
    })
  }

  /// Keeps the words read in the pictures with `checksum`; false when they left
  /// history meanwhile. Only the changed records are written, and the revision
  /// stays: no clip, group or pin changed, so nothing open has to start over.
  fn set_image_text(&mut self, checksum: &str, text: &str) -> Result<bool, String> {
    let mut changed = Vec::new();
    for (index, item) in self.items.iter_mut().enumerate() {
      if let ClipboardItem::Image {
        checksum: item_checksum,
        image_text: image_text @ None,
        ..
      } = item
        && item_checksum == checksum
      {
        *image_text = Some(bounded_image_text(text).to_string());
        changed.push(index);
      }
    }
    if !changed.is_empty()
      && let ClipboardPersistence::Encrypted(store) = &self.persistence
      && let Err(error) = store.persist(&self.persisted_state())
    {
      for index in changed {
        if let ClipboardItem::Image { image_text, .. } = &mut self.items[index] {
          *image_text = None;
        }
      }
      return Err(error);
    }
    // The cached capture may be this picture, still without its words.
    self.latest_capture_update = None;
    Ok(!changed.is_empty())
  }

  pub fn prune_expired(&mut self, now: DateTime<Utc>) -> Result<bool, String> {
    let checkpoint = self.checkpoint();
    let items_changed = prune_items(&mut self.items, self.retention, now);
    let images_changed = prune_image_history(&mut self.items);
    let items_changed = items_changed || images_changed;
    let cleanup_was_pending = !self.pending_image_blob_ids.is_empty()
      || self.image_discovery_status == ClipboardImageCleanupStatus::PendingRetry;
    if !items_changed && !cleanup_was_pending {
      return Ok(false);
    }
    self.persist_or_restore(checkpoint)?;
    let cleanup_is_pending = !self.pending_image_blob_ids.is_empty()
      || self.image_discovery_status == ClipboardImageCleanupStatus::PendingRetry;
    Ok(items_changed || cleanup_was_pending != cleanup_is_pending)
  }

  fn checkpoint(&self) -> ClipboardManagerCheckpoint {
    ClipboardManagerCheckpoint {
      capture_status: self.capture_status,
      groups: self.groups.clone(),
      image_discovery_status: self.image_discovery_status,
      image_source_name_migrated: self.image_source_name_migrated,
      items: self.items.clone(),
      pending_image_blob_ids: self.pending_image_blob_ids.clone(),
      retention: self.retention,
      source_app_exclusions: self.source_app_exclusions.clone(),
      source_app_visuals: self.source_app_visuals.clone(),
      suppressed_content: self.suppressed_content.clone(),
    }
  }

  fn restore(&mut self, checkpoint: ClipboardManagerCheckpoint) {
    self.capture_status = checkpoint.capture_status;
    self.groups = checkpoint.groups;
    self.image_discovery_status = checkpoint.image_discovery_status;
    self.image_source_name_migrated = checkpoint.image_source_name_migrated;
    self.items = checkpoint.items;
    self.pending_image_blob_ids = checkpoint.pending_image_blob_ids;
    self.retention = checkpoint.retention;
    self.source_app_exclusions = checkpoint.source_app_exclusions;
    self.source_app_visuals = checkpoint.source_app_visuals;
    self.suppressed_content = checkpoint.suppressed_content;
  }

  fn persist_or_restore(
    &mut self,
    checkpoint: ClipboardManagerCheckpoint,
  ) -> Result<(), String> {
    if matches!(self.persistence, ClipboardPersistence::Encrypted(_)) {
      let previous_live_blob_ids = image_blob_ids(&checkpoint.items);
      let live_blob_ids = image_blob_ids(&self.items);
      // A shared blob enters the journal only after its final item reference is
      // gone; the journal is committed atomically with the new item metadata.
      self
        .pending_image_blob_ids
        .retain(|blob_id| !live_blob_ids.contains(blob_id));
      self.pending_image_blob_ids.extend(
        previous_live_blob_ids
          .difference(&live_blob_ids)
          .filter(|blob_id| uuid::Uuid::parse_str(blob_id).is_ok())
          .cloned(),
      );
    } else {
      self.pending_image_blob_ids.clear();
    }
    if let Err(error) = self.persist() {
      let pending_after_failure = self.pending_image_blob_ids.clone();
      let discovery_after_failure = self.image_discovery_status;
      self.restore(checkpoint);
      if matches!(self.persistence, ClipboardPersistence::Encrypted(_)) {
        let live_blob_ids = image_blob_ids(&self.items);
        self.pending_image_blob_ids.extend(
          pending_after_failure
            .into_iter()
            .filter(|blob_id| !live_blob_ids.contains(blob_id)),
        );
      }
      if discovery_after_failure == ClipboardImageCleanupStatus::PendingRetry {
        self.image_discovery_status = ClipboardImageCleanupStatus::PendingRetry;
      }
      return Err(error);
    }
    self.latest_capture_update = None;
    self.revision = self
      .revision
      .checked_add(1)
      .expect("clipboard history revision exhausted");
    Ok(())
  }

  fn persisted_state(&self) -> PersistedClipboardState {
    let mut source_app_visuals: Vec<ClipboardSourceAppVisual> =
      self.source_app_visuals.values().cloned().collect();
    source_app_visuals.sort_by(|left, right| left.key.cmp(&right.key));
    PersistedClipboardState {
      capture_status: self.capture_status,
      groups: self.groups.clone(),
      image_source_name_migrated: self.image_source_name_migrated,
      items: self.items.clone(),
      pending_image_blob_ids: self.pending_image_blob_ids.clone(),
      retention: self.retention,
      source_app_exclusions: self.source_app_exclusions.clone(),
      source_app_visuals,
    }
  }

  fn persist(&mut self) -> Result<(), String> {
    let ids = self.items.iter().map(ClipboardItem::id).collect();
    self
      .preview_cache
      .lock()
      .map_err(crate::logging::with_cause_logged(
        "clipboard preview cache lock is poisoned",
      ))?
      .retain(&ids);

    // Rejecting the write makes `persist_or_restore` roll the mutation
    // back, so `install` can never overwrite a change made before the
    // persisted history arrived.
    if matches!(self.persistence, ClipboardPersistence::Initializing) {
      return Err(HISTORY_LOADING_ERROR.to_string());
    }
    // Visuals whose source app no longer backs any item leave the capped map
    // on every persisted mutation; stale entries would otherwise block icons
    // for new source apps once the cap fills. A failed store write restores
    // them through the caller's checkpoint.
    let referenced_keys: HashSet<&str> = self
      .items
      .iter()
      .flat_map(ClipboardItem::source_visual_keys)
      .collect();
    self
      .source_app_visuals
      .retain(|key, _| referenced_keys.contains(key.as_str()));
    let ClipboardPersistence::Encrypted(store) = &self.persistence else {
      // MemoryOnly and DeletionOnly keep nothing on disk.
      self.image_discovery_status = ClipboardImageCleanupStatus::Idle;
      self.pending_image_blob_ids.clear();
      return Ok(());
    };
    let mut created_blob_ids = Vec::new();
    for item in &self.items {
      let Some(blob_id) = item.image_blob_id() else {
        continue;
      };
      let Some(payload) = item.image_payload() else {
        continue;
      };
      match store.persist_image(blob_id, payload) {
        Ok(ClipboardImagePersistStatus::Created) => {
          created_blob_ids.push(blob_id.to_string());
        }
        Ok(ClipboardImagePersistStatus::Existing) => {}
        Err(error) => {
          // A failed blob write may have left an interrupted-write artifact;
          // keep scheduled discovery active even when immediate cleanup fails.
          self.image_discovery_status = ClipboardImageCleanupStatus::PendingRetry;
          let cleanup_errors = remove_created_image_blobs(
            store,
            &created_blob_ids,
            &mut self.pending_image_blob_ids,
          );
          if !cleanup_errors.is_empty() {
            return Err(format!("{error}; {}", cleanup_errors.join("; ")));
          }
          return Err(error);
        }
      }
    }
    let live_blob_ids = image_blob_ids(&self.items);
    if let Err(error) = queue_discovered_orphaned_image_blobs(
      &mut self.pending_image_blob_ids,
      store,
      &live_blob_ids,
    ) {
      self.image_discovery_status = ClipboardImageCleanupStatus::PendingRetry;
      let cleanup_errors = remove_created_image_blobs(
        store,
        &created_blob_ids,
        &mut self.pending_image_blob_ids,
      );
      if cleanup_errors.is_empty() {
        return Err(error);
      }
      return Err(format!("{error}; {}", cleanup_errors.join("; ")));
    }
    self.image_discovery_status = ClipboardImageCleanupStatus::Idle;
    let state = self.persisted_state();
    if let Err(error) = store.persist(&state) {
      let cleanup_errors = remove_created_image_blobs(
        store,
        &created_blob_ids,
        &mut self.pending_image_blob_ids,
      );
      tracing::warn!(error = %error, "clipboard history persistence failed");
      if !cleanup_errors.is_empty() {
        return Err(format!("{error}; {}", cleanup_errors.join("; ")));
      }
      return Err(error);
    }
    if !self.pending_image_blob_ids.is_empty() {
      let pending_image_blob_ids = self.pending_image_blob_ids.clone();
      let remaining = remove_pending_image_blobs(store, &self.pending_image_blob_ids);
      self.pending_image_blob_ids = remaining;
      let mut completed_state = state.clone();
      completed_state.pending_image_blob_ids = self.pending_image_blob_ids.clone();
      if self.pending_image_blob_ids != pending_image_blob_ids
        && let Err(error) = store.persist(&completed_state)
      {
        self.pending_image_blob_ids = pending_image_blob_ids;
        tracing::warn!(
          error = %error,
          "completed clipboard image cleanup could not be checkpointed"
        );
      }
    }
    for item in &mut self.items {
      item.clear_image_payload();
    }
    Ok(())
  }
}

fn prune_items(
  items: &mut Vec<ClipboardItem>,
  retention: ClipboardRetention,
  now: DateTime<Utc>,
) -> bool {
  prune_items_preserving(items, retention, now, &[])
}

/// The start of a long clip the windows show: at most `MAX_ITEM_TEXT_BYTES`,
/// cut at a character boundary. Shorter text is returned whole.
fn text_preview(text: &str) -> &str {
  let mut end = text.len().min(MAX_ITEM_TEXT_BYTES);
  while !text.is_char_boundary(end) {
    end -= 1;
  }
  &text[..end]
}

fn image_blob_ids(items: &[ClipboardItem]) -> HashSet<String> {
  items
    .iter()
    .filter_map(ClipboardItem::image_blob_id)
    .map(str::to_string)
    .collect()
}

fn remove_created_image_blobs(
  store: &ClipboardStore,
  created_blob_ids: &[String],
  pending_image_blob_ids: &mut BTreeSet<String>,
) -> Vec<String> {
  let mut cleanup_errors = Vec::new();
  for created_blob_id in created_blob_ids {
    if let Err(error) = store.remove_image(created_blob_id) {
      pending_image_blob_ids.insert(created_blob_id.clone());
      cleanup_errors.push(error);
    }
  }
  cleanup_errors
}

fn remove_pending_image_blobs(
  store: &ClipboardStore,
  pending_blob_ids: &BTreeSet<String>,
) -> BTreeSet<String> {
  let mut remaining = BTreeSet::new();
  for blob_id in pending_blob_ids {
    if let Err(error) = store.remove_image(blob_id) {
      remaining.insert(blob_id.clone());
      tracing::warn!(
        error = %error,
        blob_id,
        "pending clipboard image cleanup will be retried"
      );
    }
  }
  remaining
}

fn queue_discovered_orphaned_image_blobs(
  pending_blob_ids: &mut BTreeSet<String>,
  store: &ClipboardStore,
  live_blob_ids: &HashSet<String>,
) -> Result<(), String> {
  pending_blob_ids.extend(store.discover_orphaned_image_blob_ids(live_blob_ids)?);
  Ok(())
}

fn image_blob_validation(
  item: &ClipboardItem,
) -> Result<Option<(&str, ClipboardImageValidation)>, String> {
  let ClipboardItem::Image {
    blob_id,
    byte_size,
    checksum,
    height,
    width,
    ..
  } = item
  else {
    return Ok(None);
  };
  let pixels = u64::from(*width) * u64::from(*height);
  if *byte_size == 0
    || *byte_size > MAX_ITEM_IMAGE_BYTES
    || checksum.len() != 64
    || !checksum.bytes().all(|byte| byte.is_ascii_hexdigit())
    || *width == 0
    || *height == 0
    || *width > MAX_ITEM_IMAGE_DIMENSION
    || *height > MAX_ITEM_IMAGE_DIMENSION
    || pixels > MAX_ITEM_IMAGE_PIXELS
  {
    return Err("clipboard image metadata is invalid".to_string());
  }
  Ok(Some((
    blob_id,
    ClipboardImageValidation {
      byte_size: *byte_size,
      checksum: checksum.clone(),
    },
  )))
}

fn retain_valid_images(items: &mut Vec<ClipboardItem>, store: &ClipboardStore) -> bool {
  #[derive(Clone, Copy)]
  enum ValidationDisposition {
    Invalid,
    Unavailable,
    Valid,
  }

  let original_len = items.len();
  let mut validations = HashMap::new();
  items.retain(|item| {
    let (blob_id, validation) = match image_blob_validation(item) {
      Ok(Some(validation)) => validation,
      Ok(None) => return true,
      Err(error) => {
        tracing::warn!(error = %error, "invalid clipboard image metadata was removed");
        return false;
      }
    };
    let cache_key = (blob_id.to_string(), validation.clone());
    match *validations.entry(cache_key).or_insert_with(|| {
      match store.validate_image(blob_id, &validation, MAX_ITEM_IMAGE_PREVIEW_BYTES) {
        Ok(()) => ValidationDisposition::Valid,
        Err(ClipboardImageValidationError::Invalid(error)) => {
          tracing::warn!(error = %error, "invalid clipboard image payload was removed");
          ValidationDisposition::Invalid
        }
        Err(ClipboardImageValidationError::Unavailable(error)) => {
          tracing::warn!(
            error = %error,
            "clipboard image validation is temporarily unavailable"
          );
          ValidationDisposition::Unavailable
        }
      }
    }) {
      ValidationDisposition::Invalid => false,
      ValidationDisposition::Unavailable | ValidationDisposition::Valid => true,
    }
  });
  items.len() != original_len
}

/// One-time migration for persisted stores written before `source_file_name`
/// existed: moves `name` to `source_file_name` on ungrouped `History` image
/// clips so old copied image files return to normal retention and byte-cap
/// pruning while keeping their visible label. Grouped and `Kept` images stay
/// untouched, and any future manual rename sets `name` after the flag is saved.
fn migrate_legacy_image_source_names(state: &mut PersistedClipboardState) -> bool {
  if state.image_source_name_migrated {
    return false;
  }
  for item in &mut state.items {
    if let ClipboardItem::Image {
      group_id: None,
      name,
      retention_class: ClipboardItemRetentionClass::History,
      source_file_name,
      ..
    } = item
      && let Some(legacy_name) = name.take()
      && source_file_name.is_none()
    {
      *source_file_name = Some(legacy_name);
    }
  }
  state.image_source_name_migrated = true;
  true
}

fn check_organised_quotas(
  before: &[ClipboardItem],
  after: &[ClipboardItem],
) -> Result<(), String> {
  let after_bytes = organised_image_history_bytes(after);
  if after_bytes > MAX_ORGANISED_IMAGE_BYTES
    && after_bytes > organised_image_history_bytes(before)
  {
    return Err(ORGANISED_IMAGE_QUOTA_ERROR.to_string());
  }
  let after_bytes = organised_large_text_bytes(after);
  if after_bytes > MAX_ORGANISED_LARGE_TEXT_BYTES
    && after_bytes > organised_large_text_bytes(before)
  {
    return Err(ORGANISED_LARGE_TEXT_QUOTA_ERROR.to_string());
  }
  Ok(())
}

fn organised_large_text_bytes(items: &[ClipboardItem]) -> usize {
  items
    .iter()
    .filter(|item| item.is_organised())
    .map(ClipboardItem::large_text_byte_len)
    .sum()
}

fn prune_image_history(items: &mut Vec<ClipboardItem>) -> bool {
  prune_image_history_preserving(items, &[])
}

fn prune_image_history_preserving(
  items: &mut Vec<ClipboardItem>,
  preserved_ids: &[&str],
) -> bool {
  let original_len = items.len();
  while plain_image_history_bytes(items) > MAX_HISTORY_IMAGE_BYTES {
    let Some(index) = items.iter().rposition(|item| {
      !preserved_ids.contains(&item.id())
        && item.image_byte_size() > 0
        && !item.is_organised()
    }) else {
      break;
    };
    items.remove(index);
  }
  items.len() != original_len
}

fn plain_image_history_bytes(items: &[ClipboardItem]) -> usize {
  image_history_bytes_matching(items, |item| !item.is_organised())
}

fn organised_image_history_bytes(items: &[ClipboardItem]) -> usize {
  image_history_bytes_matching(items, ClipboardItem::is_organised)
}

#[cfg(test)]
fn image_history_bytes(items: &[ClipboardItem]) -> usize {
  image_history_bytes_matching(items, |_| true)
}

fn image_history_bytes_matching(
  items: &[ClipboardItem],
  predicate: impl Fn(&ClipboardItem) -> bool,
) -> usize {
  let mut seen = HashSet::new();
  items
    .iter()
    .filter(|item| predicate(item))
    .filter_map(|item| {
      let blob_id = item.image_blob_id()?;
      // Preview size is deliberately not persisted as metadata. Charging its
      // enforced maximum keeps the total blob-store budget bounded.
      seen.insert(blob_id).then(|| {
        item
          .image_byte_size()
          .saturating_add(MAX_ITEM_IMAGE_PREVIEW_BYTES)
      })
    })
    .fold(0, usize::saturating_add)
}

fn prune_items_preserving(
  items: &mut Vec<ClipboardItem>,
  retention: ClipboardRetention,
  now: DateTime<Utc>,
  preserved_ids: &[&str],
) -> bool {
  let original_len = items.len();
  let oldest = now - Duration::days(retention.days());
  let oldest_large_text = now - Duration::hours(LARGE_TEXT_RETENTION_HOURS);
  items.retain(|item| {
    preserved_ids.contains(&item.id())
      || item.is_organised()
      || (item.copied_at() >= oldest
        && (!item.is_large_text() || item.copied_at() >= oldest_large_text))
  });

  // Items are newest first, so `rposition` picks the oldest candidate.
  let is_plain =
    |item: &ClipboardItem| !preserved_ids.contains(&item.id()) && !item.is_organised();

  // Long clips have their own budget in plain history, so a burst of them
  // drops older long clips rather than short ones. The preserved item counts
  // toward it (it may have just lost its name) but is never the one dropped.
  let mut large_text_bytes = items
    .iter()
    .filter(|item| !item.is_organised())
    .map(ClipboardItem::large_text_byte_len)
    .sum::<usize>();
  while large_text_bytes > MAX_HISTORY_LARGE_TEXT_BYTES {
    let Some(index) = items
      .iter()
      .rposition(|item| is_plain(item) && item.is_large_text())
    else {
      break;
    };
    large_text_bytes -= items.remove(index).large_text_byte_len();
  }

  // The count cap bounds plain history; organised items sit outside it, and
  // so do long clips, which their own budget above already bounds.
  let is_counted = |item: &ClipboardItem| is_plain(item) && !item.is_large_text();
  let mut plain_count = items.iter().filter(|item| is_counted(item)).count();
  while plain_count > MAX_HISTORY_ITEMS {
    let Some(index) = items.iter().rposition(is_counted) else {
      break;
    };
    items.remove(index);
    plain_count -= 1;
  }

  // The byte cap is the one hard limit: it removes plain long clips first,
  // then the rest of plain history, and touches organised items only once
  // none is left. Long clips go first so that many of them, each counting
  // its preview, never push short clips out.
  let mut total_bytes = items.iter().map(ClipboardItem::byte_len).sum::<usize>();
  while total_bytes > MAX_HISTORY_BYTES {
    let Some(index) = items
      .iter()
      .rposition(|item| is_plain(item) && item.is_large_text())
      .or_else(|| items.iter().rposition(is_plain))
      .or_else(|| {
        items
          .iter()
          .rposition(|item| !preserved_ids.contains(&item.id()))
      })
    else {
      break;
    };
    total_bytes -= items.remove(index).byte_len();
  }
  items.len() != original_len
}

/// Largest `colspan`/`rowspan` kept; anything wider is layout abuse, not a clip.
const MAX_TABLE_SPAN: u32 = 20;
/// Rules thicker than this are decoration, not a signature line.
const MAX_RULE_WIDTH_PT: f32 = 6.0;
const MAX_CELL_WIDTH_PT: f32 = 800.0;
const HIGHLIGHT_BACKGROUND: &str = "var(--highlight, #fef08a)";

fn sanitized_html(raw_html: &str) -> Option<String> {
  if raw_html.len() > MAX_ITEM_HTML_BYTES {
    return None;
  }
  let allowed_tags = HashSet::from([
    "b",
    "blockquote",
    "br",
    "code",
    "div",
    "em",
    "i",
    "li",
    "ol",
    "p",
    "pre",
    "s",
    "span",
    "strike",
    "strong",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
  ]);
  let tag_attributes = HashMap::from([
    (
      "td",
      HashSet::from(["align", "colspan", "rowspan", "valign"]),
    ),
    (
      "th",
      HashSet::from(["align", "colspan", "rowspan", "valign"]),
    ),
    ("tr", HashSet::from(["align", "valign"])),
    ("p", HashSet::from(["align"])),
    ("div", HashSet::from(["align"])),
  ]);
  let html = HtmlSanitizer::new()
    .tags(allowed_tags)
    .tag_attributes(tag_attributes)
    .generic_attributes(HashSet::from(["style"]))
    .attribute_filter(sanitized_attribute)
    .clean(&without_word_list_spacers(raw_html))
    .to_string();
  let html = without_table_gaps(&collapse_html_whitespace(&html));
  let has_formatting = [
    "b",
    "blockquote",
    "code",
    "em",
    "i",
    "li",
    "ol",
    "pre",
    "s",
    "strong",
    "table",
    "u",
    "ul",
  ]
  .iter()
  .any(|tag| find_opening_tag(&html, tag).is_some())
    || html.contains(" style=\"")
    || html.contains(" align=\"");
  if has_formatting { Some(html) } else { None }
}

/// Source whitespace between table structure tags is never rendered; dropping
/// it keeps the stored markup canonical.
fn without_table_gaps(html: &str) -> String {
  const TABLE_TAGS: [&str; 12] = [
    "<table", "</table>", "<tbody", "</tbody>", "<thead", "</thead>", "<tfoot",
    "</tfoot>", "<tr", "</tr>", "<td", "</td>",
  ];
  let mut output = String::with_capacity(html.len());
  let mut rest = html;
  while let Some(space) = rest.find(" <") {
    let after_space = &rest[space + 1..];
    let is_table_tag = TABLE_TAGS.iter().any(|tag| {
      after_space.strip_prefix(tag).is_some_and(|following| {
        tag.ends_with('>') || following.starts_with(['>', ' '])
      })
    }) || after_space.starts_with("<th")
      && !after_space.starts_with("<thead")
      || after_space.starts_with("</th>");
    output.push_str(&rest[..space]);
    if !is_table_tag {
      output.push(' ');
    }
    rest = after_space;
  }
  output.push_str(rest);
  output
}

/// Attribute values are re-emitted from parsed tokens, never passed through, so
/// the webview only ever sees the vocabulary below.
fn sanitized_attribute<'value>(
  element: &str,
  attribute: &str,
  value: &'value str,
) -> Option<Cow<'value, str>> {
  let value = value.trim();
  match attribute {
    "style" => sanitized_style(element, value).map(Cow::Owned),
    "colspan" | "rowspan" => value
      .parse::<u32>()
      .ok()
      .filter(|span| (2..=MAX_TABLE_SPAN).contains(span))
      .map(|span| Cow::Owned(span.to_string())),
    "align" => {
      let value = value.to_ascii_lowercase();
      matches!(value.as_str(), "left" | "right" | "center" | "justify")
        .then_some(Cow::Owned(value))
    }
    "valign" => {
      let value = value.to_ascii_lowercase();
      matches!(value.as_str(), "top" | "middle" | "bottom").then_some(Cow::Owned(value))
    }
    _ => None,
  }
}

/// Keeps the layout a copied block needs to stay legible (alignment, cell
/// widths, rules, highlight) and drops typography, spacing and everything
/// application-specific, so cards keep the app's type and theme. Colours are
/// replaced by theme tokens rather than copied.
fn sanitized_style(element: &str, style: &str) -> Option<String> {
  let mut declarations = Vec::new();
  for declaration in style.split(';') {
    let Some((property, value)) = declaration.split_once(':') else {
      continue;
    };
    let property = property.trim().to_ascii_lowercase();
    let value = value.trim().to_ascii_lowercase();
    let kept = match property.as_str() {
      // Inline elements ignore text-align; browsers still copy it onto the
      // span wrapping a selection.
      "text-align" if is_block_element(element) => matches!(
        value.as_str(),
        "left" | "right" | "center" | "justify" | "start" | "end"
      )
      .then(|| format!("text-align: {value}")),
      "vertical-align" => {
        matches!(value.as_str(), "top" | "middle" | "bottom" | "baseline")
          .then(|| format!("vertical-align: {value}"))
      }
      "border-top" | "border-bottom" => {
        sanitized_rule(&value).map(|(width, line_style)| {
          format!("{property}: {width}pt {line_style} currentColor")
        })
      }
      // Only cells keep a width: a table width would override the full-width
      // layout and clip columns in the card.
      "width" if matches!(element, "td" | "th") => {
        sanitized_width(&value).map(|width| format!("width: {width}"))
      }
      // The theme token styles cards; the fallback keeps the highlight when
      // the HTML is pasted into another application.
      "background" | "background-color" => is_highlight_color(&value)
        .then(|| format!("background: {HIGHLIGHT_BACKGROUND}")),
      _ => None,
    };
    if let Some(kept) = kept {
      declarations.push(kept);
    }
  }
  (!declarations.is_empty()).then(|| declarations.join("; "))
}

fn is_block_element(element: &str) -> bool {
  matches!(
    element,
    "blockquote" | "div" | "li" | "p" | "pre" | "td" | "th" | "tr"
  )
}

/// A visible rule: its width in points (capped) and its line style.
fn sanitized_rule(value: &str) -> Option<(String, &'static str)> {
  let mut width = None;
  let mut line_style = None;
  for token in value.split_whitespace() {
    match token {
      "solid" => line_style = Some("solid"),
      "double" => line_style = Some("double"),
      "dotted" => line_style = Some("dotted"),
      "dashed" => line_style = Some("dashed"),
      _ => {
        if let Some(points) = length_in_points(token) {
          width = Some(points.min(MAX_RULE_WIDTH_PT));
        }
      }
    }
  }
  let width = width.filter(|width| *width > 0.0)?;
  Some((format_points(width), line_style?))
}

fn sanitized_width(value: &str) -> Option<String> {
  if let Some(percent) = value.strip_suffix('%') {
    let percent: f32 = percent.trim().parse().ok()?;
    return (0.0..=100.0)
      .contains(&percent)
      .then(|| format!("{}%", format_points(percent)));
  }
  let points = length_in_points(value)?;
  (points > 0.0).then(|| format!("{}pt", format_points(points.min(MAX_CELL_WIDTH_PT))))
}

/// CSS lengths as points. Negative lengths are Word's sub-point nudges and
/// count as nothing.
fn length_in_points(token: &str) -> Option<f32> {
  let (number, factor) = if let Some(number) = token.strip_suffix("pt") {
    (number, 1.0)
  } else if let Some(number) = token.strip_suffix("px") {
    (number, 0.75)
  } else if let Some(number) = token.strip_suffix("cm") {
    (number, 72.0 / 2.54)
  } else if let Some(number) = token.strip_suffix("mm") {
    (number, 7.2 / 2.54)
  } else if let Some(number) = token.strip_suffix("in") {
    (number, 72.0)
  } else if let Some(number) = token.strip_suffix("em") {
    (number, 12.0)
  } else if token == "0" {
    ("0", 1.0)
  } else {
    return None;
  };
  let number: f32 = number.trim().parse().ok()?;
  number.is_finite().then(|| (number * factor).max(0.0))
}

fn format_points(value: f32) -> String {
  let text = format!("{value:.2}");
  text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Marker highlights are saturated; page canvases are near-grey. Browsers copy
/// the page background onto every selection (GitHub dark `#0d1117` has chroma
/// 0.04), while the palest marker colour in common use (Google Docs' light
/// yellow, `#fff2cc`) has chroma 0.2.
const MIN_HIGHLIGHT_CHROMA: f32 = 0.125;

/// Ignore page backgrounds regardless of their CSS spelling. The exact
/// generated token remains valid when stored HTML is sanitized again.
fn is_highlight_color(value: &str) -> bool {
  if value == HIGHLIGHT_BACKGROUND {
    return true;
  }
  csscolorparser::parse(value).is_ok_and(|color| {
    let [red, green, blue, alpha] = color.clamp().to_array();
    let chroma = red.max(green).max(blue) - red.min(green).min(blue);
    alpha > 0.0 && chroma >= MIN_HIGHLIGHT_CHROMA
  })
}

/// Word separates an auto-numbered list label from its paragraph with a span in
/// this font holding a run of `&nbsp;`; the run is layout, not text.
const WORD_LIST_SPACER_FONTS: [&str; 2] = [
  "font:7.0pt \"Times New Roman\"",
  "font:7.0pt &quot;Times New Roman&quot;",
];

fn without_word_list_spacers(raw_html: &str) -> String {
  let mut output = String::with_capacity(raw_html.len());
  let mut rest = raw_html;
  while let Some((start, end)) = next_word_list_spacer(rest) {
    output.push_str(&rest[..start]);
    output.push(' ');
    rest = &rest[end..];
  }
  output.push_str(rest);
  output
}

/// Byte range of the next spacer `<span>` whose content is only `&nbsp;` and
/// whitespace. Every index used to slice lands on ASCII, so the slices are valid.
fn next_word_list_spacer(html: &str) -> Option<(usize, usize)> {
  let mut search_from = 0;
  while let Some(offset) = WORD_LIST_SPACER_FONTS
    .iter()
    .filter_map(|font| html[search_from..].find(font))
    .min()
  {
    let font_index = search_from + offset;
    search_from = font_index + 1;
    let Some(span_start) = html[..font_index].rfind("<span") else {
      continue;
    };
    if html[span_start..font_index].contains('>') {
      continue;
    }
    let content_start = font_index + html[font_index..].find('>')? + 1;
    let content_len = html[content_start..].find("</span>")?;
    let content = &html[content_start..content_start + content_len];
    if content
      .split("&nbsp;")
      .all(|chunk| chunk.chars().all(char::is_whitespace))
    {
      return Some((span_start, content_start + content_len + "</span>".len()));
    }
  }
  None
}

/// Collapses source whitespace outside `<pre>` the way HTML renders it, so
/// previews and derived plain text never inherit the source line wrapping that
/// Word and browsers put in clipboard HTML.
fn collapse_html_whitespace(html: &str) -> String {
  let mut output = String::with_capacity(html.len());
  let mut rest = html;
  while let Some(pre_start) = find_opening_tag(rest, "pre") {
    let pre_end = rest[pre_start..]
      .find("</pre>")
      .map_or(rest.len(), |index| pre_start + index + "</pre>".len());
    push_collapsed_whitespace(&mut output, &rest[..pre_start]);
    output.push_str(&rest[pre_start..pre_end]);
    rest = &rest[pre_end..];
  }
  push_collapsed_whitespace(&mut output, rest);
  output.trim().to_string()
}

fn push_collapsed_whitespace(output: &mut String, html: &str) {
  let mut pending_space = false;
  for character in html.chars() {
    if character.is_ascii_whitespace() {
      pending_space = true;
      continue;
    }
    if pending_space {
      output.push(' ');
      pending_space = false;
    }
    output.push(character);
  }
  if pending_space {
    output.push(' ');
  }
}

fn find_opening_tag(html: &str, tag: &str) -> Option<usize> {
  let prefix = format!("<{tag}");
  html.match_indices(&prefix).find_map(|(index, _)| {
    html
      .as_bytes()
      .get(index + prefix.len())
      .is_some_and(|byte| *byte == b'>' || byte.is_ascii_whitespace())
      .then_some(index)
  })
}

/// An empty list is ignored too: the clipboard is empty, or it could not be
/// opened, and then nobody can tell whether its program excludes it.
fn should_ignore_formats(formats: &[String]) -> bool {
  if formats.is_empty() {
    return true;
  }
  formats.iter().any(|format| {
    let normalized = format.to_lowercase();
    format.eq_ignore_ascii_case(WINDOWS_MONITOR_PROCESSING_EXCLUSION_FORMAT)
      || IGNORED_FORMATS.iter().any(|ignored| normalized == *ignored)
  })
}

#[cfg(any(target_os = "windows", test))]
fn windows_history_control_allows_capture(value: &[u8]) -> bool {
  let [first, second, third, fourth, ..] = value else {
    return false;
  };
  u32::from_le_bytes([*first, *second, *third, *fourth]) != 0
}

#[cfg(target_os = "windows")]
fn windows_clipboard_history_allows_capture(
  clipboard: &ClipboardContext,
  formats: &[String],
) -> bool {
  if !formats
    .iter()
    .any(|format| format.eq_ignore_ascii_case(WINDOWS_CLIPBOARD_HISTORY_CONTROL_FORMAT))
  {
    return true;
  }
  clipboard
    .get_buffer(WINDOWS_CLIPBOARD_HISTORY_CONTROL_FORMAT)
    .is_ok_and(|value| windows_history_control_allows_capture(&value))
}

struct ClipboardSourceCapture {
  app: ClipboardSourceApp,
  visual: Option<ClipboardSourceAppVisual>,
}

/// The foreground app as a clipboard source, with its icon and accent.
fn frontmost_source_app(app: &AppHandle) -> Option<ClipboardSourceCapture> {
  let foreground = crate::foreground_app::current(app)?;
  let visual = foreground_app_visual(&foreground);
  Some(ClipboardSourceCapture {
    app: ClipboardSourceApp {
      identifier: foreground.identifier,
      name: foreground.name,
      page: None,
      visual_key: None,
    },
    visual,
  })
}

/// Normalises a browser-advertised page URL into the stored source page. Only
/// web origins qualify; credentials and fragments never reach the history.
fn source_page_from_url(raw: &str) -> Option<ClipboardSourcePage> {
  let mut url = Url::parse(raw.trim()).ok()?;
  if !matches!(url.scheme(), "http" | "https") {
    return None;
  }
  let host = url.host_str()?.to_string();
  let origin = url.origin();
  if !origin.is_tuple() {
    return None;
  }
  url.set_fragment(None);
  url.set_username("").ok()?;
  url.set_password(None).ok()?;
  let url = String::from(url);
  (url.len() <= MAX_SOURCE_PAGE_URL_BYTES).then_some(ClipboardSourcePage {
    host,
    origin: origin.ascii_serialization(),
    url,
  })
}

/// Extracts the `SourceURL:` header from a CF_HTML payload. Header lines
/// precede the markup, whose first line opens a tag.
#[cfg(any(target_os = "windows", test))]
fn cf_html_source_url(raw: &[u8]) -> Option<&str> {
  let text = std::str::from_utf8(raw).ok()?;
  text
    .lines()
    .take_while(|line| !line.starts_with('<'))
    .find_map(|line| line.strip_prefix("SourceURL:"))
    .map(str::trim)
}

#[cfg(target_os = "macos")]
fn clipboard_source_page(
  clipboard: &ClipboardContext,
  formats: &[String],
) -> Option<ClipboardSourcePage> {
  if !formats
    .iter()
    .any(|format| format == CHROMIUM_SOURCE_URL_FORMAT)
  {
    return None;
  }
  let bytes = clipboard.get_buffer(CHROMIUM_SOURCE_URL_FORMAT).ok()?;
  source_page_from_url(std::str::from_utf8(&bytes).ok()?)
}

#[cfg(target_os = "windows")]
fn clipboard_source_page(
  clipboard: &ClipboardContext,
  formats: &[String],
) -> Option<ClipboardSourcePage> {
  if !formats
    .iter()
    .any(|format| format.eq_ignore_ascii_case(WINDOWS_HTML_FORMAT))
  {
    return None;
  }
  let bytes = clipboard.get_buffer(WINDOWS_HTML_FORMAT).ok()?;
  source_page_from_url(cf_html_source_url(&bytes)?)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn clipboard_source_page(
  _clipboard: &ClipboardContext,
  _formats: &[String],
) -> Option<ClipboardSourcePage> {
  None
}

struct HistoryClipboardHandler {
  app: AppHandle,
  clipboard: ClipboardContext,
  manager: ClipboardAppState,
  telemetry: DesktopTelemetry,
  #[cfg(target_os = "windows")]
  turns: ClipboardTurns,
}

enum ClipboardImageCaptureAttempt {
  Capture(Box<ClipboardImageCapture>),
  ContinueWithText { error: String },
}

fn resolve_clipboard_image_capture(
  attempt: Result<ClipboardImageCapture, String>,
) -> ClipboardImageCaptureAttempt {
  match attempt {
    Ok(capture) => ClipboardImageCaptureAttempt::Capture(Box::new(capture)),
    Err(error) => ClipboardImageCaptureAttempt::ContinueWithText { error },
  }
}

impl ClipboardHandler for HistoryClipboardHandler {
  fn on_clipboard_change(&mut self) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if let Err(code) = observe_clipboard(&self.manager.clone(), watcher_count, || {
      self.read_clipboard();
    }) {
      self.telemetry.capture(DesktopErrorReport {
        window: DesktopTelemetryWindow::Clipboard,
        operation: DesktopTelemetryOperation::ClipboardWatcherRead,
        code,
      });
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    self.read_clipboard();
  }
}

impl HistoryClipboardHandler {
  #[cfg_attr(
    not(target_os = "windows"),
    expect(
      clippy::needless_pass_by_ref_mut,
      reason = "Windows advances ClipboardTurns and drains its missed clip count."
    )
  )]
  fn read_clipboard(&mut self) {
    // The app that copied may no longer be in front after the wait below.
    let source_capture = frontmost_source_app(&self.app);
    #[cfg(target_os = "windows")]
    let source_capture = {
      let turn = self.turns.wait();
      self.report_missed_clips();
      match turn {
        ClipboardTurn::Ready { replaced: false } => source_capture,
        // Ready records the latest Windows sequence before capture. If
        // the owner changed while waiting, our retry can see AlreadyRead
        // for an item still awaiting capture. begin_read filters actual
        // duplicate notifications by the generation that was observed.
        ClipboardTurn::Ready { replaced: true } | ClipboardTurn::AlreadyRead => {
          frontmost_source_app(&self.app)
        }
        ClipboardTurn::Unanswered => {
          // ClipboardTurns did not mark this sequence as read. Allow
          // a later notification to try the same owner again.
          if let Ok(mut manager) = self.manager.lock() {
            manager.pasteboard_turn = PasteboardTurn::Unseen;
          }
          return;
        }
      }
    };
    // Re-read formats while holding the publication lock: a stale watcher
    // observation must never remove an export just published by a copy.
    let Ok(mut manager) = self.manager.lock() else {
      self.telemetry.capture(DesktopErrorReport {
        window: DesktopTelemetryWindow::Clipboard,
        operation: DesktopTelemetryOperation::ClipboardWatcherRead,
        code: DesktopTelemetryErrorCode::LockPoisoned,
      });
      return;
    };
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if !manager.pasteboard_turn.still_current(watcher_count()) {
      return;
    }
    let formats = match self.clipboard.available_formats() {
      Ok(formats) => formats,
      Err(error) => {
        tracing::warn!(error = %error, "clipboard formats could not be read");
        self.telemetry.capture(DesktopErrorReport {
          window: DesktopTelemetryWindow::Clipboard,
          operation: DesktopTelemetryOperation::ClipboardWatcherRead,
          code: DesktopTelemetryErrorCode::FormatReadFailed,
        });
        return;
      }
    };
    #[cfg(target_os = "macos")]
    if let Err(error) = manager.reconcile_image_exports() {
      let Some(code) = error.watcher_code() else {
        // The formats above have already been replaced. The next tick owns them.
        return;
      };
      tracing::warn!(error = %error, "replaced clipboard image export cleanup will be retried");
      self.telemetry.capture_with_reason(
        DesktopErrorReport {
          window: DesktopTelemetryWindow::Clipboard,
          operation: DesktopTelemetryOperation::ClipboardWatcherRead,
          code,
        },
        DesktopTelemetryReason::ImageExportCleanup,
      );
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if !manager.pasteboard_turn.still_current(watcher_count()) {
      return;
    }
    if is_internal_clipboard_write(&formats) {
      manager.clear_suppression();
      return;
    }
    drop(manager);
    if should_ignore_formats(&formats) {
      return;
    }
    #[cfg(target_os = "windows")]
    if !windows_clipboard_history_allows_capture(&self.clipboard, &formats) {
      return;
    }
    if let Some(source) = &source_capture {
      let Ok(manager) = self.manager.lock() else {
        self.telemetry.capture(DesktopErrorReport {
          window: DesktopTelemetryWindow::Clipboard,
          operation: DesktopTelemetryOperation::ClipboardWatcherRead,
          code: DesktopTelemetryErrorCode::LockPoisoned,
        });
        return;
      };
      if manager.is_source_app_excluded(Some(&source.app)) {
        return;
      }
    }
    let source_page = clipboard_source_page(&self.clipboard, &formats);
    let (source_app, source_app_visual) = source_capture
      .map(|source| {
        let app = ClipboardSourceApp {
          page: source_page,
          ..source.app
        };
        (Some(app), source.visual)
      })
      .unwrap_or((None, None));
    if self.clipboard.has(ContentFormat::Files) {
      self.capture_copied_image_file(source_app, source_app_visual);
      return;
    }
    if self.clipboard.has(ContentFormat::Image) {
      match resolve_clipboard_image_capture(
        bounded_clipboard_image(&self.clipboard, &formats).and_then(|image| {
          normalized_image_capture(image, source_app.clone(), source_app_visual.clone())
        }),
      ) {
        ClipboardImageCaptureAttempt::Capture(capture) => {
          match self.capture(ClipboardCapture::Image(*capture)) {
            ClipboardCaptureOutcome::Captured | ClipboardCaptureOutcome::Ignored => {
              return;
            }
            ClipboardCaptureOutcome::Rejected => {
              tracing::warn!("clipboard image was not recorded; falling back to text");
            }
          }
        }
        ClipboardImageCaptureAttempt::ContinueWithText { error } => {
          tracing::warn!(error = %error, "clipboard image could not be captured");
        }
      }
    }
    let plain_text = match self.clipboard.get_text() {
      Ok(text)
        if !text.trim().is_empty() && text.len() <= MAX_LARGE_ITEM_TEXT_BYTES =>
      {
        text
      }
      Ok(_) => return,
      Err(error) => {
        tracing::debug!(error = %error, "clipboard change did not contain readable text");
        return;
      }
    };
    // A long clip keeps no formatting (see `capture_text`), so none is read.
    let long_clip = plain_text.len() > MAX_ITEM_TEXT_BYTES;
    let html = if !long_clip && self.clipboard.has(ContentFormat::Html) {
      self
        .clipboard
        .get_html()
        .ok()
        .and_then(|raw_html| sanitized_html(&raw_html))
    } else {
      None
    };
    let rtf = if html.is_some() && self.clipboard.has(ContentFormat::Rtf) {
      self
        .clipboard
        .get_rich_text()
        .ok()
        .filter(|rtf| rtf.len() <= MAX_ITEM_RTF_BYTES)
    } else {
      None
    };

    let capture = ClipboardCapture::Text(ClipboardTextCapture {
      copied_at: Utc::now(),
      html,
      plain_text,
      rtf,
      source_app,
      source_app_visual,
    });
    self.capture(capture);
  }

  /// Reports how many clips their programs never handed over, a number only.
  #[cfg(target_os = "windows")]
  fn report_missed_clips(&mut self) {
    let missed = self.turns.take_missed();
    if missed == 0 {
      return;
    }
    tracing::warn!(missed, "clips were not read: their program did not answer");
    self.telemetry.capture_with_reason(
      DesktopErrorReport {
        window: DesktopTelemetryWindow::Clipboard,
        operation: DesktopTelemetryOperation::ClipboardWatcherRead,
        code: DesktopTelemetryErrorCode::FormatReadFailed,
      },
      DesktopTelemetryReason::CopySourceUnanswered,
    );
  }

  /// Captures a copied image file as an image clip. Every other file
  /// selection is left alone: the history holds clips, not a file manager.
  fn capture_copied_image_file(
    &self,
    source_app: Option<ClipboardSourceApp>,
    source_app_visual: Option<ClipboardSourceAppVisual>,
  ) {
    let paths = match self.clipboard.get_files() {
      Ok(paths) => paths,
      Err(error) => {
        tracing::debug!(error = %error, "clipboard file list could not be read");
        return;
      }
    };
    let Some(path) = single_clipboard_image_file(&paths) else {
      tracing::debug!(
        count = paths.len(),
        "clipboard files are not a single image file"
      );
      return;
    };
    let capture = read_bounded_image_file(path)
      .and_then(decode_bounded_clipboard_image)
      .and_then(|image| normalized_image_capture(image, source_app, source_app_visual));
    match capture {
      Ok(capture) => {
        self.capture(ClipboardCapture::Image(ClipboardImageCapture {
          source_file_name: path
            .file_stem()
            .and_then(|stem| bounded_item_name(&stem.to_string_lossy())),
          ..capture
        }));
      }
      Err(error) => {
        tracing::warn!(error = %error, "copied image file could not be captured");
      }
    }
  }

  fn capture(&self, capture: ClipboardCapture) -> ClipboardCaptureOutcome {
    let (outcome, update) = match self.manager.lock() {
      Ok(mut manager) => {
        // A replacement may have different privacy marks or source-app
        // exclusions. Never save its bytes under the preceding formats.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if !manager.pasteboard_turn.still_current(watcher_count()) {
          return ClipboardCaptureOutcome::Ignored;
        }
        let previous_ids = manager
          .items
          .iter()
          .map(|item| item.id().to_string())
          .collect::<Vec<_>>();
        match manager.capture(capture) {
          Ok(outcome) => {
            let update = if outcome == ClipboardCaptureOutcome::Captured {
              manager.cache_capture_update(&previous_ids)
            } else {
              None
            };
            (outcome, update)
          }
          Err(error) => {
            tracing::error!(error = %error, "clipboard capture could not be persisted");
            self.telemetry.capture_with_reason(
              DesktopErrorReport {
                window: DesktopTelemetryWindow::Clipboard,
                operation: DesktopTelemetryOperation::ClipboardWatcherRead,
                code: DesktopTelemetryErrorCode::PersistenceFailed,
              },
              DesktopTelemetryReason::HistoryCapture,
            );
            return ClipboardCaptureOutcome::Rejected;
          }
        }
      }
      Err(_) => {
        tracing::error!("clipboard manager lock is poisoned");
        self.telemetry.capture(DesktopErrorReport {
          window: DesktopTelemetryWindow::Clipboard,
          operation: DesktopTelemetryOperation::ClipboardWatcherRead,
          code: DesktopTelemetryErrorCode::LockPoisoned,
        });
        return ClipboardCaptureOutcome::Ignored;
      }
    };
    if let Some(update) = update {
      best_effort(
        self.app.emit(HISTORY_EVENT, update),
        "clipboard history change was not announced",
      );
    }
    outcome
  }
}

fn bounded_clipboard_image(
  clipboard: &ClipboardContext,
  formats: &[String],
) -> Result<RustImageData, String> {
  let registered = first_supported_clipboard_representation(
    formats,
    CLIPBOARD_IMAGE_FORMATS,
    |format| {
      bounded_registered_clipboard_image(clipboard, format)
        .and_then(decode_bounded_clipboard_image)
    },
  );
  #[cfg(target_os = "windows")]
  {
    registered.or_else(|registered_error| {
      bounded_windows_clipboard_image()
        .map_err(|native_error| format!("{registered_error}; {native_error}"))
    })
  }
  #[cfg(not(target_os = "windows"))]
  registered
}

fn first_supported_clipboard_representation<T>(
  advertised_formats: &[String],
  supported_formats: &[&str],
  mut read: impl FnMut(&str) -> Result<T, String>,
) -> Result<T, String> {
  first_successful_clipboard_representation(
    supported_formats
      .iter()
      .copied()
      .filter(|supported_format| {
        advertised_formats
          .iter()
          .any(|format| format.eq_ignore_ascii_case(supported_format))
      }),
    &mut read,
  )
}

fn first_successful_clipboard_representation<T, C>(
  candidates: impl IntoIterator<Item = C>,
  mut read: impl FnMut(C) -> Result<T, String>,
) -> Result<T, String> {
  let mut last_error = None;
  for candidate in candidates {
    match read(candidate) {
      Ok(value) => return Ok(value),
      Err(error) => last_error = Some(error),
    }
  }
  Err(last_error.unwrap_or_else(|| "clipboard image format is unsupported".to_string()))
}

#[cfg(target_os = "linux")]
fn bounded_registered_clipboard_image(
  _clipboard: &ClipboardContext,
  _format: &str,
) -> Result<Vec<u8>, String> {
  // clipboard-rs exposes only an already allocated Vec for Linux image data.
  // Reject it until the backend offers a bounded reader; text from the same
  // clipboard change still falls through to the normal text capture path.
  Err("clipboard image format has no bounded Linux reader".to_string())
}

#[cfg(target_os = "macos")]
fn bounded_registered_clipboard_image(
  _clipboard: &ClipboardContext,
  format: &str,
) -> Result<Vec<u8>, String> {
  use objc2_app_kit::NSPasteboard;
  use objc2_foundation::NSString;

  match format {
    "public.png" | "public.tiff" => {}
    _ => return Err("clipboard image format is unsupported".to_string()),
  }
  let pasteboard_type = NSString::from_str(format);
  let pasteboard = NSPasteboard::generalPasteboard();
  let data = pasteboard
    .dataForType(&pasteboard_type)
    .ok_or_else(|| "clipboard image data could not be read".to_string())?;
  validate_clipboard_image_source_size(data.length())?;
  Ok(data.to_vec())
}

#[cfg(target_os = "windows")]
fn bounded_registered_clipboard_image(
  _clipboard: &ClipboardContext,
  format: &str,
) -> Result<Vec<u8>, String> {
  let format = clipboard_win::register_format(format)
    .ok_or_else(|| "clipboard image format could not be registered".to_string())?;
  bounded_windows_clipboard_bytes(format.get())
}

fn decode_bounded_clipboard_image(encoded: Vec<u8>) -> Result<RustImageData, String> {
  validate_clipboard_image_source_size(encoded.len())?;

  let dimension_reader = ImageReader::new(Cursor::new(encoded.as_slice()))
    .with_guessed_format()
    .map_err(|error| format!("clipboard image format is invalid: {error}"))?;
  let image_format = dimension_reader
    .format()
    .ok_or_else(|| "clipboard image format is unsupported".to_string())?;
  let (width, height) = dimension_reader.into_dimensions().map_err(|error| {
    format!("clipboard image dimensions could not be read: {error}")
  })?;
  validate_image_dimensions(width, height)?;

  let mut reader = ImageReader::with_format(Cursor::new(encoded), image_format);
  let mut limits = ImageLimits::default();
  limits.max_image_width = Some(MAX_ITEM_IMAGE_DIMENSION);
  limits.max_image_height = Some(MAX_ITEM_IMAGE_DIMENSION);
  limits.max_alloc = Some(MAX_ITEM_IMAGE_DECODE_BYTES);
  reader.limits(limits);
  let image = reader
    .decode()
    .map_err(|error| format!("clipboard image decoding failed: {error}"))?;
  Ok(RustImageData::from_dynamic_image(image))
}

#[cfg(target_os = "windows")]
fn bounded_windows_clipboard_image() -> Result<RustImageData, String> {
  use clipboard_win::{formats, is_format_avail};

  first_successful_clipboard_representation(
    [formats::CF_DIBV5, formats::CF_DIB]
      .into_iter()
      .filter(|format| is_format_avail(*format)),
    bounded_windows_bitmap,
  )
}

#[cfg(target_os = "windows")]
fn bounded_windows_bitmap(format: u32) -> Result<RustImageData, String> {
  let encoded = bounded_windows_clipboard_bytes(format)?;
  let mut decoder = BmpDecoder::new_without_file_header(Cursor::new(encoded))
    .map_err(|error| format!("clipboard bitmap is invalid: {error}"))?;
  let (width, height) = decoder.dimensions();
  validate_image_dimensions(width, height)?;
  let mut limits = ImageLimits::default();
  limits.max_image_width = Some(MAX_ITEM_IMAGE_DIMENSION);
  limits.max_image_height = Some(MAX_ITEM_IMAGE_DIMENSION);
  limits.max_alloc = Some(MAX_ITEM_IMAGE_DECODE_BYTES);
  decoder.set_limits(limits).map_err(|error| {
    format!("clipboard bitmap limits could not be applied: {error}")
  })?;
  let image = DynamicImage::from_decoder(decoder)
    .map_err(|error| format!("clipboard bitmap decoding failed: {error}"))?;
  Ok(RustImageData::from_dynamic_image(image))
}

#[cfg(target_os = "windows")]
fn bounded_windows_clipboard_bytes(format: u32) -> Result<Vec<u8>, String> {
  let _clipboard = clipboard_win::Clipboard::new_attempts(10)
    .map_err(|error| format!("clipboard image data could not be opened: {error}"))?;
  let byte_size = clipboard_win::raw::size(format)
    .map(std::num::NonZeroUsize::get)
    .ok_or_else(|| "clipboard image data is empty".to_string())?;
  validate_clipboard_image_source_size(byte_size)?;
  let mut encoded = vec![0; byte_size];
  let copied = clipboard_win::raw::get(format, &mut encoded)
    .map_err(|error| format!("clipboard image data could not be read: {error}"))?;
  encoded.truncate(copied);
  validate_clipboard_image_source_size(encoded.len())?;
  Ok(encoded)
}

/// The one image file a copy selected, or None for anything else: a
/// multi-file selection, or a path whose extension is not an image's.
fn single_clipboard_image_file(paths: &[String]) -> Option<&Path> {
  let [path] = paths else {
    return None;
  };
  let path = Path::new(path);
  let extension = path.extension()?.to_str()?;
  CLIPBOARD_IMAGE_FILE_EXTENSIONS
    .iter()
    .any(|candidate| extension.eq_ignore_ascii_case(candidate))
    .then_some(path)
}

/// Reads a copied image file. The path comes from the user's own copy, but
/// the watcher still only reads that one regular file, and only up to the
/// source cap, so a directory or a huge file cannot pull the app under.
fn read_bounded_image_file(path: &Path) -> Result<Vec<u8>, String> {
  let metadata = std::fs::metadata(path)
    .map_err(|error| format!("clipboard image file could not be read: {error}"))?;
  if !metadata.is_file() {
    return Err("clipboard image file is not a regular file".to_string());
  }
  let byte_size = usize::try_from(metadata.len()).map_err(
    crate::logging::with_cause_logged("clipboard image source is too large"),
  )?;
  validate_clipboard_image_source_size(byte_size)?;
  // The file can grow between the metadata check and the read, so the read
  // itself stops one byte past the cap rather than trusting the length.
  let file = std::fs::File::open(path)
    .map_err(|error| format!("clipboard image file could not be read: {error}"))?;
  let mut bytes = Vec::with_capacity(byte_size);
  std::io::Read::read_to_end(
    &mut std::io::Read::take(file, MAX_ITEM_IMAGE_SOURCE_BYTES as u64 + 1),
    &mut bytes,
  )
  .map_err(|error| format!("clipboard image file could not be read: {error}"))?;
  validate_clipboard_image_source_size(bytes.len())?;
  Ok(bytes)
}

/// A name the user typed: trimmed, and empty meaning unnamed.
fn valid_item_name(name: &str) -> Result<Option<String>, String> {
  let name = name.trim();
  if name.chars().count() > MAX_ITEM_NAME_CHARACTERS {
    return Err("clipboard item name is invalid".to_string());
  }
  Ok((!name.is_empty()).then(|| name.to_string()))
}

/// A name the capture itself supplies, held to the cap `set_item_name` keeps.
fn bounded_item_name(value: &str) -> Option<String> {
  let name = value.trim();
  if name.is_empty() {
    return None;
  }
  Some(name.chars().take(MAX_ITEM_NAME_CHARACTERS).collect())
}

fn validate_clipboard_image_source_size(byte_size: usize) -> Result<(), String> {
  if byte_size == 0 || byte_size > MAX_ITEM_IMAGE_SOURCE_BYTES {
    return Err("clipboard image source is too large".to_string());
  }
  Ok(())
}

fn validate_image_dimensions(width: u32, height: u32) -> Result<(), String> {
  let pixels = u64::from(width) * u64::from(height);
  if width == 0
    || height == 0
    || width > MAX_ITEM_IMAGE_DIMENSION
    || height > MAX_ITEM_IMAGE_DIMENSION
    || pixels > MAX_ITEM_IMAGE_PIXELS
  {
    return Err("clipboard image dimensions are invalid".to_string());
  }
  Ok(())
}

fn normalized_image_capture(
  image: RustImageData,
  source_app: Option<ClipboardSourceApp>,
  source_app_visual: Option<ClipboardSourceAppVisual>,
) -> Result<ClipboardImageCapture, String> {
  let (width, height) = image.get_size();
  let pixels = u64::from(width) * u64::from(height);
  if width == 0 || height == 0 || pixels > MAX_ITEM_IMAGE_PIXELS {
    return Err("clipboard image dimensions are invalid".to_string());
  }
  // A large screenshot re-encodes past the item cap as RGBA PNG. Halving the
  // stored copy until it fits keeps the clip; the alternative is dropping it.
  let mut stored = image;
  let (image_bytes, width, height) = loop {
    let (width, height) = stored.get_size();
    match encode_png_bounded(&stored, MAX_ITEM_IMAGE_BYTES) {
      Ok(encoded) => break (encoded, width, height),
      Err(error) => {
        if width.max(height) / 2 < MIN_ITEM_IMAGE_STORED_EDGE {
          return Err(error);
        }
        stored = stored
          .thumbnail(width / 2, height / 2)
          .map_err(|error| format!("clipboard image downscale failed: {error}"))?;
      }
    }
  };
  let mut preview_edge = MAX_ITEM_IMAGE_PREVIEW_EDGE;
  let preview = loop {
    let thumbnail = stored
      .thumbnail(preview_edge, preview_edge)
      .map_err(|error| format!("clipboard image preview failed: {error}"))?;
    match encode_png_bounded(&thumbnail, MAX_ITEM_IMAGE_PREVIEW_BYTES) {
      Ok(encoded_preview) => break encoded_preview,
      Err(_) if preview_edge > 64 => preview_edge /= 2,
      Err(_) => return Err("clipboard image preview is too large".to_string()),
    }
  };
  Ok(ClipboardImageCapture {
    checksum: hex::encode(Sha256::digest(&image_bytes)),
    copied_at: Utc::now(),
    height,
    image: image_bytes,
    preview,
    source_app,
    source_app_visual,
    source_file_name: None,
    width,
  })
}

/// Decodes the marked-up PNG before taking the lock, so capture and the
/// clipboard window never wait for it.
pub(crate) fn save_marked_up_image(
  state: &ClipboardAppState,
  source_id: &str,
  name: ClipboardEditorNameUpdate,
  group_id: Option<String>,
  png: Vec<u8>,
) -> Result<bool, String> {
  let capture =
    normalized_image_capture(decode_bounded_clipboard_image(png)?, None, None)?;
  state
    .lock()
    .map_err(crate::clipboard_commands::lock_error)?
    .save_marked_up_image(source_id, name, group_id, capture)
}

struct BoundedImageWriter {
  bytes: Vec<u8>,
  limit: usize,
}

impl Write for BoundedImageWriter {
  fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
    let Some(next_len) = self.bytes.len().checked_add(bytes.len()) else {
      return Err(std::io::Error::other("clipboard image is too large"));
    };
    if next_len > self.limit {
      return Err(std::io::Error::other("clipboard image is too large"));
    }
    self.bytes.extend_from_slice(bytes);
    Ok(bytes.len())
  }

  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

fn encode_png_bounded(image: &RustImageData, limit: usize) -> Result<Vec<u8>, String> {
  let (width, height) = image.get_size();
  let rgba = image
    .to_rgba8()
    .map_err(|error| format!("clipboard image encoding failed: {error}"))?;
  let mut writer = BoundedImageWriter {
    bytes: Vec::new(),
    limit,
  };
  PngEncoder::new(&mut writer)
    .write_image(&rgba, width, height, ExtendedColorType::Rgba8)
    .map_err(|error| format!("clipboard image encoding failed: {error}"))?;
  if writer.bytes.is_empty() {
    return Err("clipboard image encoding produced no data".to_string());
  }
  Ok(writer.bytes)
}

fn report_init_timings(
  telemetry: &DesktopTelemetry,
  initialize: std::time::Duration,
  timings: ClipboardInitTimings,
) {
  let spans = [
    (DesktopTelemetrySpan::ClipboardInitialize, Some(initialize)),
    (
      DesktopTelemetrySpan::ClipboardKeychainRead,
      timings.keychain_read,
    ),
    (DesktopTelemetrySpan::ClipboardStoreLoad, timings.store_load),
  ];
  for (span, duration) in spans {
    let Some(duration) = duration else {
      continue;
    };
    telemetry.capture_timing(DesktopTimingReport {
      window: DesktopTelemetryWindow::Clipboard,
      span,
      duration,
      open_kind: None,
      item_count: timings.loaded_items,
      payload_bytes: None,
    });
  }
}

/// Whether a dictation goes to clipboard history right now: history is on
/// (neither turned off by the organization nor paused by the user) and has
/// loaded.
pub fn keeps_dictations(app: &AppHandle) -> bool {
  if crate::managed_policy::current().clipboard_disabled {
    return false;
  }
  app.try_state::<ClipboardAppState>().is_some_and(|state| {
    state.lock().is_ok_and(|manager| {
      manager.capture_status == ClipboardCaptureStatus::Active
        && !matches!(manager.persistence, ClipboardPersistence::Initializing)
    })
  })
}

/// Keeps a finished dictation in stella's own clipboard history, labelled
/// as a dictation and stored with the same local encryption as every clip.
/// This history operation is independent of paste delivery. Returns the item the
/// text is kept as: none while the organization turned history off, the
/// user paused it, or `app_identifier` is an app the user left out of it.
#[cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine dictate")
)]
pub fn keep_dictation(
  app: &AppHandle,
  text: &str,
  app_identifier: Option<&str>,
) -> Option<String> {
  if crate::managed_policy::current().clipboard_disabled {
    return None;
  }
  let state = app.try_state::<ClipboardAppState>()?;
  let (id, revision) = {
    let Ok(mut manager) = state.lock() else {
      tracing::error!("clipboard manager lock is poisoned");
      return None;
    };
    let previous_ids = manager
      .items
      .iter()
      .map(|item| item.id().to_string())
      .collect::<Vec<_>>();
    match manager.keep_dictation(text, app_identifier, Utc::now()) {
      // A kept dictation goes first.
      Ok(true) => (
        manager.items.first()?.id().to_string(),
        manager.cache_capture_update(&previous_ids),
      ),
      Ok(false) => return None,
      Err(error) => {
        tracing::warn!(error = %error, "dictation was not kept in clipboard history");
        return None;
      }
    }
  };
  if let Some(revision) = revision {
    best_effort(
      app.emit(HISTORY_EVENT, revision),
      "clipboard history change was not announced",
    );
  }
  Some(id)
}

/// Whether clipboard history still holds the dictation kept as `id`: not
/// once the speaker deleted it, cleared or paused history, or the
/// organization turned history off.
#[cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine dictate")
)]
pub fn holds_dictation(app: &AppHandle, id: &str) -> bool {
  !crate::managed_policy::current().clipboard_disabled
    && app.try_state::<ClipboardAppState>().is_some_and(|state| {
      state
        .lock()
        .is_ok_and(|manager| manager.holds_dictation(id))
    })
}

fn bounded_image_text(text: &str) -> &str {
  let text = text.trim();
  &text[..text.floor_char_boundary(MAX_IMAGE_TEXT_BYTES)]
}

/// Startup and the first copies come before reading older pictures.
const IMAGE_TEXT_START_DELAY: std::time::Duration = std::time::Duration::from_secs(20);
/// Between two pictures, so a long history is read without loading the computer.
const IMAGE_TEXT_PAUSE: std::time::Duration = std::time::Duration::from_secs(2);

static IMAGE_TEXT_READER: std::sync::OnceLock<std::thread::Thread> =
  std::sync::OnceLock::new();

/// Tells the reader that history has a new picture.
fn wake_image_text_reader() {
  if let Some(reader) = IMAGE_TEXT_READER.get() {
    reader.unpark();
  }
}

/// Reads the words in one picture, on this computer. An error leaves it unread,
/// so a failure is never kept as "no text".
fn read_image_text(image: ClipboardImageRead) -> Result<String, String> {
  use stella_desktop_image_text::{LanguageSupport, read_image_text};

  let read = read_image_text(&image.load()?, &crate::i18n::get_desktop_language())?;
  if read.language == LanguageSupport::PackMissing && read.text.trim().is_empty() {
    return Err("the language has no text recognition installed".to_string());
  }
  Ok(read.text)
}

/// Reads the words in every picture of history, newest first and one at a time,
/// so search finds pictures by them. Sleeps while there is nothing to read.
fn run_image_text_reader(manager: &ClipboardAppState, app: &AppHandle) {
  std::thread::sleep(IMAGE_TEXT_START_DELAY);
  let mut skipped = HashSet::new();
  loop {
    let next = if crate::managed_policy::current().clipboard_disabled {
      None
    } else {
      let Ok(manager) = manager.lock() else {
        tracing::error!("clipboard manager lock is poisoned");
        return;
      };
      manager.next_unread_image(&skipped)
    };
    let Some((checksum, image)) = next else {
      std::thread::park();
      continue;
    };
    let kept = image.and_then(read_image_text).and_then(|text| {
      manager
        .lock()
        .map_err(crate::clipboard_commands::lock_error)?
        .set_image_text(&checksum, &text)
    });
    match kept {
      Ok(true) => best_effort(
        app.emit(HISTORY_EVENT, ()),
        "clipboard history change was not announced",
      ),
      Ok(false) => {}
      Err(error) => {
        tracing::warn!(error = %error, "the words in a clipboard picture were not read");
        skipped.insert(checksum);
      }
    }
    std::thread::sleep(IMAGE_TEXT_PAUSE);
  }
}

fn start_image_text_reader(manager: ClipboardAppState, app: AppHandle) {
  if !cfg!(any(target_os = "macos", target_os = "windows")) {
    return;
  }
  match std::thread::Builder::new()
    .name("stella-clipboard-image-text".to_string())
    .spawn(move || run_image_text_reader(&manager, &app))
  {
    Ok(reader) => {
      IMAGE_TEXT_READER.get_or_init(|| reader.thread().clone());
    }
    Err(error) => {
      tracing::error!(error = %error, "clipboard picture reader could not start");
    }
  }
}

pub fn initialize_and_watch(
  manager: ClipboardAppState,
  app: AppHandle,
  telemetry: DesktopTelemetry,
) {
  let started = Instant::now();
  let (load, timings) = load_persisted();
  if let Ok(mut manager) = manager.lock() {
    manager.install(load);
    drop(manager);
    report_init_timings(&telemetry, started.elapsed(), timings);
  } else {
    tracing::error!("clipboard manager lock is poisoned during initialization");
    telemetry.capture(DesktopErrorReport {
      window: DesktopTelemetryWindow::Clipboard,
      operation: DesktopTelemetryOperation::ClipboardWatcherStart,
      code: DesktopTelemetryErrorCode::LockPoisoned,
    });
    return;
  }
  best_effort(
    app.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );

  start_image_text_reader(Arc::clone(&manager), app.clone());

  let retention_manager = Arc::clone(&manager);
  let retention_app = app.clone();
  let retention_telemetry = telemetry.clone();
  tauri::async_runtime::spawn(async move {
    let mut interval = tokio::time::interval(RETENTION_SWEEP_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval.tick().await;
    loop {
      interval.tick().await;
      let changed = match retention_manager.lock() {
        Ok(mut manager) => match manager.prune_expired(Utc::now()) {
          Ok(changed) => changed,
          Err(error) => {
            tracing::error!(error = %error, "expired clipboard history could not be removed");
            retention_telemetry.capture_with_reason(
              DesktopErrorReport {
                window: DesktopTelemetryWindow::Clipboard,
                operation: DesktopTelemetryOperation::ClipboardWatcherRead,
                code: DesktopTelemetryErrorCode::PersistenceFailed,
              },
              DesktopTelemetryReason::RetentionSweep,
            );
            false
          }
        },
        Err(_) => {
          tracing::error!("clipboard manager lock is poisoned during retention sweep");
          retention_telemetry.capture(DesktopErrorReport {
            window: DesktopTelemetryWindow::Clipboard,
            operation: DesktopTelemetryOperation::ClipboardWatcherRead,
            code: DesktopTelemetryErrorCode::LockPoisoned,
          });
          false
        }
      };
      if changed {
        best_effort(
          retention_app.emit(HISTORY_EVENT, ()),
          "clipboard history change was not announced",
        );
      }
    }
  });

  let clipboard = match ClipboardContext::new() {
    Ok(clipboard) => clipboard,
    Err(error) => {
      tracing::error!(error = %error, "clipboard reader could not start");
      telemetry.capture(DesktopErrorReport {
        window: DesktopTelemetryWindow::Clipboard,
        operation: DesktopTelemetryOperation::ClipboardWatcherStart,
        code: DesktopTelemetryErrorCode::ClipboardUnavailable,
      });
      return;
    }
  };
  let mut handler = HistoryClipboardHandler {
    app,
    clipboard,
    manager,
    telemetry: telemetry.clone(),
    #[cfg(target_os = "windows")]
    turns: ClipboardTurns::default(),
  };
  // Reconcile once before polling so a copy made while the desktop process was
  // starting or rebuilding is not lost behind the watcher's initial baseline.
  handler.on_clipboard_change();
  let mut watcher = match ClipboardWatcherContext::new() {
    Ok(watcher) => watcher,
    Err(error) => {
      tracing::error!(error = %error, "clipboard watcher could not start");
      telemetry.capture(DesktopErrorReport {
        window: DesktopTelemetryWindow::Clipboard,
        operation: DesktopTelemetryOperation::ClipboardWatcherStart,
        code: DesktopTelemetryErrorCode::WatcherUnavailable,
      });
      return;
    }
  };
  watcher.add_handler(handler);
  watcher.start_watch();
}

impl ClipboardManager {
  pub fn write_item(
    &mut self,
    item: &ClipboardItem,
    image_bytes: Option<&[u8]>,
    format: ClipboardCopyFormat,
  ) -> Result<(), String> {
    let clipboard = ClipboardContext::new()
      .map_err(|error| format!("clipboard is unavailable: {error}"))?;
    if matches!(item, ClipboardItem::Image { .. })
      && format == ClipboardCopyFormat::PlainText
    {
      return Err("clipboard image has no plain-text representation".to_string());
    }
    self.suppress_next(item, format);
    let Some(contents) = text_clipboard_contents(item, format) else {
      let image =
        image_bytes.ok_or_else(|| "clipboard image is unavailable".to_string())?;
      let image = RustImageData::from_bytes(image)
        .map_err(|error| format!("clipboard image is invalid: {error}"))?;
      #[cfg(target_os = "macos")]
      {
        self
          .reconcile_image_exports()
          .map_err(|error| error.to_string())?;
        let png = encode_png_bounded(&image, MAX_ITEM_IMAGE_BYTES)?;
        return self.image_exports.publish(&png, |url| {
          // Both representations belong to one pasteboard item. Publishing
          // Files separately would make some receivers paste two objects.
          set_clipboard_contents(
            &clipboard,
            vec![
              ClipboardContent::Other(MACOS_PNG_FORMAT.to_string(), png.clone()),
              ClipboardContent::Other(
                MACOS_FILE_URL_FORMAT.to_string(),
                url.as_str().as_bytes().to_vec(),
              ),
            ],
            ClipboardWriteOrigin::History,
          )
        });
      }
      #[cfg(not(target_os = "macos"))]
      return set_clipboard_contents(
        &clipboard,
        vec![ClipboardContent::Image(image)],
        ClipboardWriteOrigin::History,
      );
    };
    set_clipboard_contents(&clipboard, contents, ClipboardWriteOrigin::History)?;
    #[cfg(target_os = "macos")]
    if let Err(error) = self.reconcile_image_exports() {
      tracing::warn!(error = %error, "clipboard image export cleanup will be retried");
    }
    Ok(())
  }

  #[cfg(target_os = "macos")]
  pub(crate) fn reconcile_image_exports(&mut self) -> Result<(), ExportReconcileError> {
    self.reconcile_image_exports_at(
      pasteboard::change_count()
        .ok_or(ExportReconcileError::Read("clipboard is unavailable"))?,
      current_clipboard_export_file,
    )
  }

  #[cfg(target_os = "macos")]
  fn reconcile_image_exports_at(
    &mut self,
    count: isize,
    read: impl FnOnce() -> Result<Option<PathBuf>, ExportReconcileError>,
  ) -> Result<(), ExportReconcileError> {
    // A temporary item hides the exported URL. Retain its slot even on
    // explicit copy and exit, which reconcile independently of the watcher.
    if self.pasteboard_turn == PasteboardTurn::Dictation(count) {
      return Ok(());
    }
    self.image_exports.reconcile(read)
  }
}

#[cfg(target_os = "macos")]
fn current_clipboard_export_file() -> Result<Option<PathBuf>, ExportReconcileError> {
  use objc2_app_kit::NSPasteboard;
  use objc2_foundation::NSString;

  let pasteboard = NSPasteboard::generalPasteboard();
  stable_clipboard_file(
    || pasteboard.changeCount(),
    || {
      let file_url_type = NSString::from_str(MACOS_FILE_URL_FORMAT);
      let has_file_url = pasteboard
        .types()
        .is_some_and(|types| types.containsObject(&file_url_type));
      if !has_file_url {
        return Ok(None);
      }
      let data = pasteboard
        .dataForType(&file_url_type)
        .ok_or("clipboard file URL could not be read")?;
      if data.length() > MAX_CLIPBOARD_FILE_URL_BYTES {
        return Err("clipboard file URL exceeds the size limit");
      }
      String::from_utf8(data.to_vec())
        .ok()
        .and_then(|value| Url::parse(&value).ok())
        .and_then(|url| url.to_file_path().ok())
        .map(Some)
        .ok_or("clipboard file URL is invalid")
    },
  )
}

/// Whether a write carries the internal marker that makes the watcher skip it.
/// Only content history already holds, or a selection copied inside a Clips
/// window, may be marked; anything else would be copied without ever reaching
/// history.
///
/// `Concealed` text belongs in no history, stella's or another program's: it
/// carries the platform's own marks for that, which the watcher honors too.
enum ClipboardWriteOrigin {
  History,
  New,
  Concealed,
}

/// The marks clipboard histories honor on this platform.
fn concealed_clipboard_marks() -> Vec<ClipboardContent> {
  #[cfg(target_os = "windows")]
  let formats = [
    WINDOWS_MONITOR_PROCESSING_EXCLUSION_FORMAT,
    WINDOWS_CLIPBOARD_HISTORY_CONTROL_FORMAT,
    WINDOWS_CLOUD_CLIPBOARD_CONTROL_FORMAT,
  ];
  #[cfg(not(target_os = "windows"))]
  let formats = [CONCEALED_PASTEBOARD_FORMAT];
  // Windows reads the two control formats as a DWORD: zero means no.
  formats
    .into_iter()
    .map(|format| {
      ClipboardContent::Other(format.to_string(), 0_u32.to_le_bytes().to_vec())
    })
    .collect()
}

/// Publishes one pasteboard item holding both representations, so rich targets
/// keep the emphasis while plain-text targets receive the unmarked string.
pub(crate) fn write_plain_text(plain_text: String) -> Result<(), String> {
  let clipboard = ClipboardContext::new()
    .map_err(|error| format!("clipboard is unavailable: {error}"))?;
  publish_plain_text(plain_text, |contents| {
    set_clipboard_contents(&clipboard, contents, ClipboardWriteOrigin::New)
  })
}

/// Copies text that must not be kept, such as a configuration with a key in it.
pub(crate) fn write_concealed_text(plain_text: String) -> Result<(), String> {
  let clipboard = ClipboardContext::new()
    .map_err(|error| format!("clipboard is unavailable: {error}"))?;
  publish_plain_text(plain_text, |contents| {
    set_clipboard_contents(&clipboard, contents, ClipboardWriteOrigin::Concealed)
  })
}

fn publish_plain_text(
  plain_text: String,
  publish: impl FnOnce(Vec<ClipboardContent>) -> Result<(), String>,
) -> Result<(), String> {
  publish(vec![ClipboardContent::Text(plain_text)])
}

pub(crate) fn write_text_and_html(
  plain_text: String,
  html: String,
) -> Result<(), String> {
  let clipboard = ClipboardContext::new()
    .map_err(|error| format!("clipboard is unavailable: {error}"))?;
  set_clipboard_contents(
    &clipboard,
    vec![
      ClipboardContent::Text(plain_text),
      ClipboardContent::Html(html),
    ],
    ClipboardWriteOrigin::New,
  )
}

/// Upper bound for a selection copied inside a Clips window: every stored clip
/// selected at once, with room for the markup around them.
const MAX_SELECTION_COPY_BYTES: usize = 2 * MAX_HISTORY_BYTES;

/// The pasteboard item for a selection copied or cut inside a Clips window.
fn selection_clipboard_contents(
  plain_text: String,
  html: Option<String>,
) -> Result<Vec<ClipboardContent>, String> {
  if plain_text.is_empty() {
    return Err("the copied selection is empty".to_string());
  }
  if plain_text.len() > MAX_SELECTION_COPY_BYTES
    || html
      .as_ref()
      .is_some_and(|html| html.len() > MAX_SELECTION_COPY_BYTES)
  {
    return Err("the copied selection is too large".to_string());
  }
  let mut contents = vec![ClipboardContent::Text(plain_text)];
  if let Some(html) = html.filter(|html| !html.is_empty()) {
    contents.push(ClipboardContent::Html(html));
  }
  Ok(contents)
}

/// Changes with every write to the system clipboard, by any application.
pub(crate) fn system_clipboard_version() -> i64 {
  #[cfg(target_os = "macos")]
  return objc2_app_kit::NSPasteboard::generalPasteboard().changeCount() as i64;
  #[cfg(target_os = "windows")]
  return clipboard_win::raw::seq_num().map_or(0, |version| i64::from(version.get()));
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  return 0;
}

/// Writes a selection copied inside a Clips window. It carries the internal
/// marker: text copied out of a clip or the editor is never a new clip, and
/// recording it would feed the history its own contents.
pub(crate) fn write_clips_selection(
  plain_text: String,
  html: Option<String>,
) -> Result<(), String> {
  let contents = selection_clipboard_contents(plain_text, html)?;
  let clipboard = ClipboardContext::new()
    .map_err(|error| format!("clipboard is unavailable: {error}"))?;
  set_clipboard_contents(&clipboard, contents, ClipboardWriteOrigin::History)
}

fn marked_clipboard_contents(
  mut contents: Vec<ClipboardContent>,
  origin: &ClipboardWriteOrigin,
) -> Vec<ClipboardContent> {
  match origin {
    ClipboardWriteOrigin::History => contents.push(ClipboardContent::Other(
      INTERNAL_CLIPBOARD_FORMAT.to_string(),
      // Windows does not write a format without data.
      vec![1],
    )),
    ClipboardWriteOrigin::Concealed => contents.extend(concealed_clipboard_marks()),
    ClipboardWriteOrigin::New => {}
  }
  contents
}

/// Whether the watcher must skip a change: stella wrote it with the marker.
fn is_internal_clipboard_write(formats: &[String]) -> bool {
  formats
    .iter()
    .any(|format| format.eq_ignore_ascii_case(INTERNAL_CLIPBOARD_FORMAT))
}

fn set_clipboard_contents(
  clipboard: &ClipboardContext,
  contents: Vec<ClipboardContent>,
  origin: ClipboardWriteOrigin,
) -> Result<(), String> {
  clipboard
    .set(marked_clipboard_contents(contents, &origin))
    .map_err(|error| format!("clipboard write failed: {error}"))
}

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod tests {
  use super::*;

  #[cfg(any(target_os = "macos", target_os = "windows"))]
  #[test]
  fn dictation_paste_waits_for_an_unseen_copy_and_skips_only_its_own_writes() {
    let mut turn = PasteboardTurn::Unseen;
    assert!(!turn.can_write(7, true));
    assert!(turn.can_write(7, false)); // Managed policy disables the watcher.
    assert!(turn.begin_read(7));
    assert!(!turn.can_write(7, true));
    assert!(!turn.can_write(7, false)); // Pausing cannot interrupt a read.
    turn = PasteboardTurn::Observed(7);
    assert!(turn.can_write(7, true));
    assert!(!turn.can_write(8, true));
    assert!(turn.can_write(8, false));
    for count in [9, 12, 14] {
      // Temporary item, next run, restore.
      turn = PasteboardTurn::Dictation(count);
      assert!(!turn.begin_read(count));
      assert!(!turn.begin_read(count));
      assert!(turn.can_write(count, true));
      for external in [count - 1, count + 1, count + 4] {
        let mut watcher = turn;
        assert!(watcher.begin_read(external));
        assert!(!turn.can_write(external, true));
      }
    }
  }

  #[cfg(any(target_os = "macos", target_os = "windows"))]
  #[test]
  fn dictation_paste_releases_a_panicking_watcher_even_with_a_poisoned_lock() {
    for poison in [false, true] {
      let state = Arc::new(Mutex::new(ready_manager()));
      let result = std::panic::catch_unwind(|| {
        observe_clipboard(
          &state,
          || Some(7),
          || {
            let _guard = poison.then(|| state.lock().unwrap());
            panic!("capture stopped");
          },
        )
      });
      assert!(result.is_err());
      assert_eq!(state.is_poisoned(), poison);
      let mut manager = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
      assert!(manager.pasteboard_turn.can_write(8, true));
      assert!(manager.pasteboard_turn.begin_read(9));
      drop(manager);
    }
  }

  #[cfg(any(target_os = "macos", target_os = "windows"))]
  #[test]
  fn dictation_paste_rechecks_copies_during_owner_wait_and_capture() {
    use std::cell::Cell;

    let state = Arc::new(Mutex::new(ready_manager()));
    let generation = Cell::new(7);
    let mut captured = Vec::new();
    observe_clipboard(
      &state,
      || Some(generation.get()),
      || {
        let turn = state.lock().unwrap().pasteboard_turn;
        let current = generation.get();
        assert!(!turn.can_write(current, true));
        // The Windows owner wait follows a replacement. Then a copy
        // changes while we assemble its formats, before committing.
        if current == 7 {
          generation.set(8);
        }
        if !turn.still_current(Some(generation.get())) {
          return;
        }
        if current == 8 {
          generation.set(9);
        }
        if turn.still_current(Some(generation.get())) {
          captured.push(current);
        }
      },
    )
    .unwrap();
    assert_eq!(captured, [9]);
    let turn = state.lock().unwrap().pasteboard_turn;
    assert!(turn.can_write(9, true));
    assert!(!turn.can_write(8, true));
    observe_clipboard(&state, || Some(9), || panic!("duplicate")).unwrap();
    state.lock().unwrap().pasteboard_turn = PasteboardTurn::Dictation(10);
    observe_clipboard(&state, || Some(0), || panic!("read lazy text")).unwrap();
  }

  #[cfg(any(target_os = "macos", target_os = "windows"))]
  #[test]
  fn dictation_paste_yields_to_continuous_copies_and_never_credits_an_unknown_one() {
    use std::cell::Cell;

    let state = Arc::new(Mutex::new(ready_manager()));
    let count = Cell::new(1);
    observe_clipboard(
      &state,
      || Some(count.get()),
      || {
        assert!(count.get() < 10, "watcher must yield");
        count.set(count.get() + 1);
      },
    )
    .unwrap();
    assert!(count.get() > 2);
    assert!(
      !state
        .lock()
        .unwrap()
        .pasteboard_turn
        .can_write(count.get(), true)
    );
    let available = Cell::new(Some(11));
    assert_eq!(
      observe_clipboard(&state, || available.get(), || available.set(None)),
      Err(DesktopTelemetryErrorCode::ClipboardUnavailable)
    );
    assert!(!state.lock().unwrap().pasteboard_turn.can_write(11, true));
    observe_clipboard(&state, || Some(12), || {}).unwrap();
    assert!(state.lock().unwrap().pasteboard_turn.can_write(12, true));
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn dictation_paste_preserves_the_export_until_an_external_replacement() {
    let root = temp_test_path("paste");
    let mut manager = ready_manager();
    manager.image_exports =
      crate::clipboard_image_export::ClipboardImageExports::from_cache_dir(Some(
        root.clone(),
      ));
    let mut file = None;
    manager
      .image_exports
      .publish(b"image", |url| {
        file = Some(url.to_file_path().unwrap());
        Ok(())
      })
      .unwrap();
    let file = file.unwrap();

    for count in [20, 21, 22] {
      manager.pasteboard_turn = PasteboardTurn::Dictation(count);
      manager
        .reconcile_image_exports_at(count, || panic!("read our own write"))
        .unwrap();
      assert_eq!(std::fs::read(&file).unwrap(), b"image");
    }
    manager.reconcile_image_exports_at(23, || Ok(None)).unwrap();
    assert!(!file.exists());
    std::fs::remove_dir_all(root).unwrap();
  }

  fn content_formats(contents: &[ClipboardContent]) -> Vec<String> {
    contents
      .iter()
      .map(|content| match content {
        ClipboardContent::Text(_) => "text".to_string(),
        ClipboardContent::Html(_) => "html".to_string(),
        ClipboardContent::Other(format, _) => format.clone(),
        _ => "other".to_string(),
      })
      .collect()
  }

  #[test]
  fn a_selection_copied_inside_clips_is_marked_so_the_watcher_skips_it() {
    let contents = selection_clipboard_contents(
      "Clause 4".to_string(),
      Some("<b>Clause 4</b>".to_string()),
    )
    .unwrap();
    let formats = content_formats(&marked_clipboard_contents(
      contents,
      &ClipboardWriteOrigin::History,
    ));
    assert_eq!(formats, ["text", "html", INTERNAL_CLIPBOARD_FORMAT]);
    assert!(is_internal_clipboard_write(&formats));
  }

  #[test]
  fn new_content_written_by_stella_still_reaches_history() {
    let formats = content_formats(&marked_clipboard_contents(
      vec![ClipboardContent::Text("registry result".to_string())],
      &ClipboardWriteOrigin::New,
    ));
    assert!(!is_internal_clipboard_write(&formats));
  }

  #[test]
  fn every_mark_carries_data_so_windows_writes_it() {
    for origin in [
      ClipboardWriteOrigin::History,
      ClipboardWriteOrigin::Concealed,
    ] {
      let marks = marked_clipboard_contents(Vec::new(), &origin);
      assert!(!marks.is_empty());
      assert!(marks.iter().all(|mark| {
        matches!(mark, ClipboardContent::Other(_, data) if !data.is_empty())
      }));
    }
  }

  #[test]
  fn concealed_text_is_marked_so_the_watcher_skips_it() {
    let contents = marked_clipboard_contents(
      vec![ClipboardContent::Text("configuration".to_string())],
      &ClipboardWriteOrigin::Concealed,
    );
    assert!(matches!(
      contents.first(),
      Some(ClipboardContent::Text(text)) if text == "configuration"
    ));
    assert!(should_ignore_formats(&content_formats(&contents)));
  }

  #[test]
  fn a_plain_selection_has_no_html_and_empty_or_oversized_ones_are_refused() {
    let plain =
      selection_clipboard_contents("Clause 4".to_string(), Some(String::new()))
        .unwrap();
    assert_eq!(content_formats(&plain), ["text"]);
    assert!(selection_clipboard_contents(String::new(), None).is_err());
    assert!(
      selection_clipboard_contents("x".repeat(MAX_SELECTION_COPY_BYTES + 1), None)
        .is_err()
    );
    assert!(
      selection_clipboard_contents(
        "x".to_string(),
        Some("x".repeat(MAX_SELECTION_COPY_BYTES + 1))
      )
      .is_err()
    );
  }

  #[test]
  fn a_selection_of_the_whole_history_fits() {
    let contents = selection_clipboard_contents(
      "x".repeat(MAX_HISTORY_BYTES),
      Some("x".repeat(MAX_HISTORY_BYTES)),
    )
    .unwrap();
    assert_eq!(content_formats(&contents), ["text", "html"]);
  }

  #[test]
  fn clipboard_capture_update_excludes_unchanged_history() {
    let now = DateTime::parse_from_rfc3339("2026-10-21T12:00:00Z")
      .unwrap()
      .with_timezone(&Utc);
    let mut sizes = Vec::new();
    for count in [1, MAX_HISTORY_ITEMS] {
      let mut manager = ready_manager();
      manager.items = (0..count)
        .map(|index| {
          text_item(
            now - Duration::seconds(index as i64),
            &format!("{index:04}{}", "x".repeat(1020)),
          )
        })
        .collect();
      let previous_ids = manager
        .items
        .iter()
        .map(|item| item.id().to_string())
        .collect::<Vec<_>>();
      manager
        .capture(ClipboardCapture::Text(ClipboardTextCapture {
          copied_at: now + Duration::seconds(1),
          html: None,
          rtf: None,
          plain_text: "n".repeat(1024),
          source_app: None,
          source_app_visual: None,
        }))
        .unwrap();
      let before = serde_json::to_vec(&manager.snapshot(&ClipboardCaller::for_test()))
        .unwrap()
        .len();
      let notification = manager.cache_capture_update(&previous_ids).unwrap();
      assert_eq!(
        serde_json::to_value(notification).unwrap(),
        serde_json::json!({ "revision": 1 })
      );
      let caller = ClipboardCaller::for_test();
      assert!(manager.capture_update_for_revision(&caller, 0).is_none());
      let update = manager
        .capture_update_for_revision(&caller, notification.revision)
        .unwrap();
      let after = serde_json::to_vec(&update).unwrap().len();
      tracing::debug!(
        "clipboard capture IPC at {count} items: before={before} after={after} bytes"
      );
      assert!(
        after < 1600,
        "capture sent unchanged history: {after} bytes"
      );
      assert_eq!(update.item.plain_text(), Some("n".repeat(1024).as_str()));
      assert_eq!(update.revision, 1);
      assert_eq!(
        manager.snapshot(&ClipboardCaller::for_test()).revision,
        update.revision
      );
      manager.delete_item(update.item.id()).unwrap();
      assert_eq!(
        manager.snapshot(&ClipboardCaller::for_test()).revision,
        update.revision + 1
      );
      assert!(
        manager
          .capture_update_for_revision(&caller, update.revision)
          .is_none()
      );
      sizes.push(after);
    }
    assert!(
      sizes[1] <= sizes[0] + 40,
      "only the evicted ID may grow a capture update"
    );
  }

  #[test]
  fn clipboard_preview_remount_uses_cached_encoding_and_decryption() {
    let mut cache = ClipboardPreviewCache::default();
    let loads = std::cell::Cell::new(0);
    for _ in 0..5 {
      assert_eq!(
        cache
          .get_or_load("image", || {
            loads.set(loads.get() + 1);
            Ok("data:image/png;base64,cHJldmlldw==".to_string())
          })
          .unwrap(),
        "data:image/png;base64,cHJldmlldw=="
      );
    }
    assert_eq!(
      loads.get(),
      1,
      "remount decrypted or encoded a cached preview"
    );
    let path = unique_store_path();
    let store = ClipboardStore::new([7; 32], path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image: b"image",
          preview: b"preview",
        },
      )
      .unwrap();
    let first = cache
      .load_preview(
        "encrypted",
        ClipboardImageRead::EncryptedPreview {
          blob_id: blob_id.clone(),
          store: store.clone(),
        },
      )
      .unwrap();
    store.remove_image(&blob_id).unwrap();
    // The command-owned path must survive an unavailable encrypted file on a
    // remount: neither decryption nor encoding is needed for a cache hit.
    assert_eq!(
      cache
        .load_preview(
          "encrypted",
          ClipboardImageRead::EncryptedPreview { blob_id, store }
        )
        .unwrap(),
      first
    );
    assert_eq!(first, "data:image/png;base64,cHJldmlldw==");
    ClipboardStore::remove(&path).unwrap();
    cache.retain(&HashSet::new());
    assert_eq!(cache.bytes, 0);
    assert!(cache.values.is_empty());
  }

  #[test]
  fn pin_selection_is_bound_to_the_exact_groups_and_revision() {
    let caller = ClipboardCaller::for_test();
    let mut manager = ready_manager();
    let now = Utc::now();
    for id in ["first", "second", "third"] {
      manager.groups.push(ClipboardGroup {
        id: id.into(),
        name: id.into(),
        color: ClipboardGroupColor::default(),
      });
      let mut item = text_item(now, id);
      item.set_group_id(Some(id.into()), now);
      manager.items.push(item);
      let mut picture = image_item(id, "blob", "checksum", 4);
      picture.set_group_id(Some(id.into()), now);
      manager.items.push(picture);
    }
    let mut long = text_item(now, &"x".repeat(MAX_ITEM_TEXT_BYTES + 1));
    long.set_group_id(Some("first".into()), now);
    manager.items.push(long);
    manager.items.push(text_item(now, "ungrouped"));
    for mask in 1..8 {
      let ids: Vec<_> = manager
        .groups
        .iter()
        .enumerate()
        .filter(|(index, _)| mask & (1 << index) != 0)
        .map(|(_, group)| group.id.clone())
        .collect();
      let bytes = manager.pin_bytes(&caller, &ids, manager.revision).unwrap();
      let projected: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
      let expected: Vec<_> = ids
        .iter()
        .map(|id| serde_json::json!({"name":id, "pins":[id]}))
        .collect();
      assert_eq!(projected, serde_json::Value::Array(expected));
      assert!(
        manager
          .pin_bytes(&caller, &ids, manager.revision + 1)
          .is_none()
      );
    }
    manager
      .items
      .retain(|item| item.plain_text() != Some("first"));
    for ids in [
      vec!["first".into(), "second".into()],
      vec![],
      vec!["first".into(), "first".into()],
      vec!["unknown".into()],
    ] {
      assert!(manager.pin_bytes(&caller, &ids, manager.revision).is_none());
    }
  }

  /// A manager past initialization; a fresh `new()` rejects mutations.
  fn ready_manager() -> ClipboardManager {
    let mut manager = ClipboardManager::new();
    manager.install(ClipboardLoad::MemoryOnly);
    manager
  }

  /// A path in the system temp directory no other test can collide with.
  fn temp_test_path(name: &str) -> std::path::PathBuf {
    std::env::temp_dir()
      .join(format!("stella-clipboard-{}-{name}", uuid::Uuid::new_v4()))
  }

  fn text_item(copied_at: DateTime<Utc>, text: &str) -> ClipboardItem {
    ClipboardItem::Text {
      copied_at,
      full_byte_size: None,
      group_id: None,
      grouped_at: None,
      id: uuid::Uuid::new_v4().to_string(),
      name: None,
      origin: ClipboardItemOrigin::Copied,
      plain_text: text.to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: None,
    }
  }

  fn source_app(identifier: Option<&str>, name: &str) -> ClipboardSourceApp {
    ClipboardSourceApp {
      identifier: identifier.map(str::to_string),
      name: name.to_string(),
      page: None,
      visual_key: None,
    }
  }

  fn source_text_capture(
    identifier: Option<&str>,
    name: &str,
    plain_text: &str,
  ) -> ClipboardCapture {
    ClipboardCapture::Text(ClipboardTextCapture {
      copied_at: Utc::now(),
      html: None,
      plain_text: plain_text.to_string(),
      rtf: None,
      source_app: Some(source_app(identifier, name)),
      source_app_visual: None,
    })
  }

  fn image_item(
    id: &str,
    blob_id: &str,
    checksum: &str,
    byte_size: usize,
  ) -> ClipboardItem {
    ClipboardItem::Image {
      blob_id: blob_id.to_string(),
      byte_size,
      checksum: checksum.to_string(),
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      height: 2,
      id: id.to_string(),
      image: Some(vec![0x89, 0x50, 0x4e, 0x47].into()),
      image_text: None,
      name: None,
      preview: Some(vec![0x89, 0x50, 0x4e, 0x47].into()),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: None,
      source_file_name: None,
      width: 3,
    }
  }

  fn stored_image_item(
    id: &str,
    blob_id: &str,
    checksum: &str,
    byte_size: usize,
  ) -> ClipboardItem {
    let mut item = image_item(id, blob_id, checksum, byte_size);
    let ClipboardItem::Image { image, preview, .. } = &mut item else {
      panic!("image fixture must remain an image");
    };
    *image = None;
    *preview = None;
    item
  }

  fn unique_store_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
      "stella-clipboard-manager-{}.json.enc",
      uuid::Uuid::new_v4()
    ))
  }

  fn capture(
    manager: &mut ClipboardManager,
    plain_text: &str,
    html: Option<&str>,
    copied_at: DateTime<Utc>,
  ) -> bool {
    matches!(
      manager
        .capture(ClipboardCapture::Text(ClipboardTextCapture {
          copied_at,
          html: html.map(str::to_string),
          plain_text: plain_text.to_string(),
          rtf: None,
          source_app: None,
          source_app_visual: None,
        }))
        .unwrap(),
      ClipboardCaptureOutcome::Captured
    )
  }

  const WORD_RTF: &str = r"{\rtf1\ansi{\b Clause}}";

  fn capture_with_rtf(manager: &mut ClipboardManager, html: Option<&str>) -> bool {
    matches!(
      manager
        .capture(ClipboardCapture::Text(ClipboardTextCapture {
          copied_at: Utc::now(),
          html: html.map(str::to_string),
          plain_text: "Clause".to_string(),
          rtf: Some(WORD_RTF.to_string()),
          source_app: None,
          source_app_visual: None,
        }))
        .unwrap(),
      ClipboardCaptureOutcome::Captured
    )
  }

  #[test]
  fn sanitizer_keeps_simple_formatting_and_removes_active_content() {
    let html = sanitized_html(
      r#"<p style="color:red"><strong>Safe</strong><a href="https://example.com">link</a><script>alert(1)</script></p>"#,
    )
    .unwrap();

    assert!(html.contains("<strong>Safe</strong>"));
    assert!(html.contains("link"));
    assert!(!html.contains("href"));
    assert!(!html.contains("script"));
    assert!(!html.contains("style="));
  }

  #[test]
  fn sanitizer_does_not_treat_plain_layout_tags_as_formatting() {
    assert_eq!(sanitized_html("<span>plain</span>"), None);
    assert_eq!(sanitized_html("line<br>break"), None);
    assert!(sanitized_html("<strong>bold</strong>").is_some());
  }

  /// Shape of the HTML Word puts on the clipboard: document chrome before the
  /// fragment, source lines wrapped at ~72 columns, and an auto-numbered list
  /// label followed by a tiny-font `&nbsp;` spacer.
  const WORD_CLIPBOARD_HTML: &str = concat!(
    "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\"\n",
    "xmlns=\"http://www.w3.org/TR/REC-html40\">\n\n<head>\n",
    "<meta http-equiv=Content-Type content=\"text/html; charset=utf-8\">\n",
    "<meta name=Generator content=\"Microsoft Word 15\">\n",
    "<!--[if gte mso 9]><xml>\n <o:OfficeDocumentSettings>\n",
    " </o:OfficeDocumentSettings>\n</xml><![endif]-->\n",
    "<style>\n<!--\n@list l0:level1\n\t{mso-level-tab-stop:none;}\n-->\n</style>\n",
    "</head>\n\n<body lang=EN-US style='tab-interval:.5in'>\n",
    "<!--StartFragment-->\n\n",
    "<p class=MsoListParagraph style='margin-left:.5in;text-indent:-.25in;\n",
    "mso-list:l0 level1 lfo1'><![if !supportLists]><b><span\n",
    "style='mso-list:Ignore'>11.<span style='font:7.0pt \"Times New Roman\"'>",
    "&nbsp;&nbsp;&nbsp;&nbsp; </span></span></b><![endif]><b>General</b>. ",
    "Neither party has an obligation\nunder this MNDA to disclose ",
    "Confidential Information to the other or proceed with\nany proposed ",
    "transaction.</p>\n\n<!--EndFragment-->\n</body>\n\n</html>\n",
  );

  #[test]
  fn sanitizer_collapses_word_document_chrome_and_source_line_wrapping() {
    let html = sanitized_html(WORD_CLIPBOARD_HTML).unwrap();

    assert!(html.starts_with("<p>"), "{html}");
    assert!(!html.contains('\n'), "{html}");
    assert!(
      html.contains("Neither party has an obligation under this MNDA"),
      "{html}"
    );
    assert!(html.contains("<b>General</b>. Neither"), "{html}");
  }

  #[test]
  fn sanitizer_replaces_word_list_spacers_with_a_single_space() {
    let html = sanitized_html(WORD_CLIPBOARD_HTML).unwrap();

    assert!(!html.contains("&nbsp;"), "{html}");
    assert!(html.contains("11. </span></b><b>General</b>"), "{html}");
  }

  #[test]
  fn sanitizer_keeps_meaningful_non_breaking_spaces() {
    let html = sanitized_html(
      "<p><b>Section</b>&nbsp;5 <span style='font:7.0pt \"Times New Roman\"'>kept</span></p>",
    )
    .unwrap();

    assert_eq!(html, "<p><b>Section</b>&nbsp;5 <span>kept</span></p>");
  }

  #[test]
  fn sanitizer_preserves_preformatted_whitespace() {
    let html = sanitized_html("<p>a\n\n  b</p>\n<pre>a\n  b</pre>\n").unwrap();

    assert_eq!(html, "<p>a b</p> <pre>a\n  b</pre>");
  }

  /// A Word signature block as Word puts it on the clipboard: a borderless
  /// table, party headers spanning two cells with a highlight, a signature
  /// rule drawn as a paragraph border, right-aligned names and values.
  const WORD_SIGNATURE_TABLE_HTML: &str = concat!(
    "<table border=0 cellspacing=0 cellpadding=0 style='border-collapse:collapse;",
    "mso-table-layout-alt:fixed;mso-padding-alt:0cm 5.0pt 0cm 0cm'>\n",
    " <tr>\n <td colspan=2 style='width:50.0%;padding:0cm 5.0pt 0cm 0cm'>\n",
    " <p style='margin-bottom:30.0pt;text-align:justify;text-indent:-.05pt'>",
    "<b><i><span style='font-size:10.0pt;mso-ascii-font-family:Aptos;",
    "background:yellow;mso-highlight:yellow'>Strana A</span></i></b></p>\n",
    " </td>\n <td colspan=2 style='width:50.0%'>\n <p><b><i>Strana B</i></b></p>\n",
    " </td>\n </tr>\n <tr>\n <td colspan=2>\n",
    " <div style='mso-element:para-border-div;border:none;",
    "border-bottom:solid windowtext 1.5pt;padding:0cm 0cm 1.0pt 0cm'>\n",
    " <p style='border:none;mso-border-bottom-alt:solid windowtext 1.5pt'>",
    "<span style='font-size:10.0pt'>x</span></p>\n </div>\n",
    " <p align=right style='margin:.05pt;text-align:right'><b>",
    "<span style='background:yellow;mso-highlight:yellow'>Název strany A</span>",
    "</b></p>\n </td>\n <td colspan=2><p>x</p></td>\n </tr>\n <tr>\n",
    " <td width=94 valign=top style='width:15.0%'><p>Datum:</p></td>\n",
    " <td style='width:35.0%'><p align=right style='text-align:right'>",
    "05.09.2026</p></td>\n <td><p>Datum:</p></td><td><p>05.09.2026</p></td>\n",
    " </tr>\n</table>",
  );

  #[test]
  fn sanitizer_keeps_table_layout_rules_and_highlights_from_word() {
    let html = sanitized_html(WORD_SIGNATURE_TABLE_HTML).unwrap();

    assert!(
      html.starts_with(r#"<table><tbody><tr><td colspan="2" style="width: 50%">"#),
      "{html}"
    );
    assert!(html.contains("</td></tr><tr><td"), "{html}");
    assert!(
      html.contains(r#"<div style="border-bottom: 1.5pt solid currentColor">"#),
      "{html}"
    );
    assert!(
      html.contains(r#"<p align="right" style="text-align: right"><b><span style="background: var(--highlight, #fef08a)">Název strany A</span></b></p>"#),
      "{html}"
    );
    assert!(
      html.contains(r#"<td valign="top" style="width: 15%">"#),
      "{html}"
    );
    for dropped in [
      "mso-",
      "Aptos",
      "font-size",
      "padding",
      "margin",
      "windowtext",
      "yellow",
      "border-collapse",
      "cellspacing",
      "width=\"94\"",
    ] {
      assert!(!html.contains(dropped), "{dropped} survived: {html}");
    }
  }

  #[test]
  fn sanitizer_ignores_equivalent_white_backgrounds() {
    for color in [
      "white",
      "#fff",
      "#ffffff",
      "#ffff",
      "#ffffffff",
      "rgb(255, 255, 255)",
      "rgba(255, 255, 255, 1)",
      "rgb(100% 100% 100%)",
      "rgb(255 255 255 / 50%)",
      "hsl(120 0% 100%)",
    ] {
      for property in ["background", "background-color"] {
        let html = format!("<strong style='{property}: {color}'>text</strong>");
        assert_eq!(
          sanitized_html(&html).as_deref(),
          Some("<strong>text</strong>"),
          "{html}"
        );
      }
    }
  }

  #[test]
  fn sanitizer_ignores_every_achromatic_rgb_background() {
    for channel in 0..=255 {
      for color in [
        format!("rgb({channel}, {channel}, {channel})"),
        format!("rgb({channel} {channel} {channel} / 50%)"),
        format!("#{channel:02x}{channel:02x}{channel:02x}"),
      ] {
        let html = format!("<strong style='background: {color}'>text</strong>");
        assert_eq!(
          sanitized_html(&html).as_deref(),
          Some("<strong>text</strong>"),
          "{html}"
        );
      }
    }
  }

  #[test]
  fn sanitizer_ignores_zero_alpha_independently_of_rgb_channels() {
    for red in [0, 64, 128, 255] {
      for green in [0, 64, 128, 255] {
        for blue in [0, 64, 128, 255] {
          for color in [
            format!("rgba({red}, {green}, {blue}, 0)"),
            format!("rgb({red} {green} {blue} / 0%)"),
            format!("#{red:02x}{green:02x}{blue:02x}00"),
          ] {
            let html =
              format!("<strong style='background-color: {color}'>text</strong>");
            assert_eq!(
              sanitized_html(&html).as_deref(),
              Some("<strong>text</strong>"),
              "{html}"
            );
          }
        }
      }
    }
  }

  #[test]
  fn sanitizer_preserves_equivalent_highlights_on_repeated_import() {
    for color in [
      "yellow",
      "#ff0",
      "#ffff00",
      "rgb(255, 255, 0)",
      "rgb(100% 100% 0% / 50%)",
      "hsl(60 100% 50%)",
      "rgba(255, 0, 0, 0.001)",
      "#fff2cc",
      "#000080",
    ] {
      let html = format!("<strong style='background: {color}'>text</strong>");
      let sanitized = sanitized_html(&html).unwrap();
      assert_eq!(
        sanitized,
        format!("<strong style=\"background: {HIGHLIGHT_BACKGROUND}\">text</strong>"),
        "{html}"
      );
      assert_eq!(
        sanitized_html(&sanitized).as_deref(),
        Some(sanitized.as_str()),
        "{html}"
      );
    }
  }

  #[test]
  fn sanitizer_ignores_near_grey_page_canvas_backgrounds() {
    for color in [
      "rgb(10.1 10 10)",
      "#0d1117",
      "#22272e",
      "#f6f8fa",
      "rgb(13, 17, 23)",
      "rgb(246, 248, 250)",
      "#1f2328",
      "#fafbfc",
    ] {
      let html = format!("<strong style='background-color: {color}'>text</strong>");
      assert_eq!(
        sanitized_html(&html).as_deref(),
        Some("<strong>text</strong>"),
        "{html}"
      );
    }
  }

  /// Chrome wraps a copied selection in a span carrying the block's computed
  /// style, including the page background and alignment; none of it is
  /// formatting, so the clip stays plain text.
  #[test]
  fn sanitizer_does_not_highlight_a_browser_selection_wrapper() {
    let html = sanitized_html(
      r#"<span style="color: rgb(230, 237, 243); font-family: -apple-system, sans-serif; font-size: 14px; font-weight: 400; text-align: start; white-space: normal; background-color: rgb(13, 17, 23); display: inline !important; float: none;">3503</span>"#,
    );
    assert_eq!(html.as_deref(), None);
  }

  #[test]
  fn sanitizer_drops_invalid_and_context_dependent_backgrounds() {
    for color in [
      "currentcolor",
      "inherit",
      "notacolor",
      "rgb()",
      "rgb(1,2,3,4,5)",
      "red trailing",
      "var(--page-background)",
      "url(javascript:alert(1))",
      "linear-gradient(red, blue)",
    ] {
      let html = format!("<strong style='background: {color}'>text</strong>");
      assert_eq!(
        sanitized_html(&html).as_deref(),
        Some("<strong>text</strong>"),
        "{html}"
      );
    }
  }

  #[test]
  fn sanitizer_re_emits_styles_from_an_allow_list_only() {
    let html = sanitized_html(
      r#"<table style="width:800pt"><tr><td colspan="9999" rowspan="abc" style="background:url(javascript:alert(1));text-align:RIGHT;position:fixed;width:120%;border-bottom:solid red 40pt;white-space:nowrap">x</td></tr></table>"#,
    )
    .unwrap();

    assert_eq!(
      html,
      r#"<table><tbody><tr><td style="text-align: right; border-bottom: 6pt solid currentColor">x</td></tr></tbody></table>"#
    );
    assert_eq!(sanitized_style("span", "color:red;font-family:Aptos"), None);
    assert_eq!(
      sanitized_style("td", "width:98.3pt;background:#FFFF00").as_deref(),
      Some("width: 98.3pt; background: var(--highlight, #fef08a)")
    );
    assert_eq!(sanitized_style("p", "width:98.3pt"), None);
    assert_eq!(sanitized_style("td", "border-bottom:none;width:-5pt"), None);
    // Alignment alone is worth keeping as formatting.
    assert!(sanitized_html(r#"<p align="center">centred</p>"#).is_some());
    assert!(sanitized_html(r#"<p style="text-align:right">right</p>"#).is_some());
  }

  #[test]
  fn source_app_exclusions_match_identifiers_and_survive_history_clear() {
    let mut manager = ready_manager();
    let mut item = text_item(Utc::now(), "existing");
    let ClipboardItem::Text {
      source_app: item_source_app,
      ..
    } = &mut item
    else {
      panic!("text fixture must remain text");
    };
    *item_source_app = Some(source_app(Some("com.example.Editor"), "Example Editor"));
    let item_id = item.id().to_string();
    manager.items.push(item);

    assert!(manager.exclude_source_app(&item_id).unwrap());
    assert!(!manager.exclude_source_app(&item_id).unwrap());
    assert_eq!(
      manager
        .snapshot(&ClipboardCaller::for_test())
        .source_app_exclusions
        .len(),
      1
    );
    assert_eq!(
      manager
        .capture(source_text_capture(
          Some("COM.EXAMPLE.EDITOR"),
          "Renamed Editor",
          "blocked",
        ))
        .unwrap(),
      ClipboardCaptureOutcome::Ignored
    );
    assert_eq!(
      manager
        .capture(source_text_capture(
          Some("com.example.other"),
          "Example Editor",
          "allowed",
        ))
        .unwrap(),
      ClipboardCaptureOutcome::Captured
    );

    manager.clear().unwrap();
    assert_eq!(
      manager
        .snapshot(&ClipboardCaller::for_test())
        .source_app_exclusions
        .len(),
      1
    );
    assert!(
      manager
        .remove_source_app_exclusion("COM.EXAMPLE.EDITOR")
        .unwrap()
    );
    assert!(
      !manager
        .remove_source_app_exclusion("com.example.editor")
        .unwrap()
    );
  }

  #[test]
  fn source_app_exclusion_requires_a_stable_identifier() {
    let mut manager = ready_manager();
    let mut item = text_item(Utc::now(), "existing");
    let ClipboardItem::Text {
      source_app: item_source_app,
      ..
    } = &mut item
    else {
      panic!("text fixture must remain text");
    };
    *item_source_app = Some(source_app(None, "Unidentified app"));
    let item_id = item.id().to_string();
    manager.items.push(item);

    assert!(manager.exclude_source_app(&item_id).is_err());
    assert!(manager.source_app_exclusions.is_empty());
  }

  #[test]
  fn copy_format_controls_rich_text_suppression() {
    let item = ClipboardItem::FormattedText {
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      html: "<strong>Clause</strong>".to_string(),
      id: "formatted".to_string(),
      name: None,
      plain_text: "Clause".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      rtf: Some("{\\rtf1 Clause}".to_string()),
      source_app: None,
    };
    let mut manager = ready_manager();

    manager.suppress_next(&item, ClipboardCopyFormat::Original);
    assert!(matches!(
      manager.suppressed_content,
      Some(ClipboardSuppression::Text {
        html: Some(ref html),
        ref plain_text,
      }) if html == "<strong>Clause</strong>" && plain_text == "Clause"
    ));

    manager.suppress_next(&item, ClipboardCopyFormat::PlainText);
    assert!(matches!(
      manager.suppressed_content,
      Some(ClipboardSuppression::Text {
        html: None,
        ref plain_text,
      }) if plain_text == "Clause"
    ));

    let original =
      text_clipboard_contents(&item, ClipboardCopyFormat::Original).unwrap();
    assert_eq!(original.len(), 3);
    assert!(original
      .iter()
      .any(|content| matches!(content, ClipboardContent::Html(html) if html == "<strong>Clause</strong>")));
    assert!(original
      .iter()
      .any(|content| matches!(content, ClipboardContent::Rtf(rtf) if rtf == "{\\rtf1 Clause}")));
    let plain_text =
      text_clipboard_contents(&item, ClipboardCopyFormat::PlainText).unwrap();
    assert!(matches!(
      plain_text.as_slice(),
      [ClipboardContent::Text(text)] if text == "Clause"
    ));
  }

  #[test]
  fn multi_copy_preserves_selection_order_and_escapes_plain_text_in_html() {
    let plain = text_item(Utc::now(), "<A> & \"quoted\"\r\nnext");
    let rich = ClipboardItem::FormattedText {
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      html: "<strong>Clause</strong>".to_string(),
      id: "rich".to_string(),
      name: None,
      plain_text: "Clause".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      rtf: Some("{\\rtf1 Clause}".to_string()),
      source_app: None,
    };
    let items = vec![rich.clone(), plain, text_item(Utc::now(), "last")];
    let original =
      compose_clipboard_items(&items, ClipboardCopyFormat::Original).unwrap();
    assert_eq!(
      original.plain_text(),
      Some("Clause\n<A> & \"quoted\"\r\nnext\nlast")
    );
    assert_eq!(
      original.html(),
      Some(
        "<strong>Clause</strong><br>&lt;A&gt; &amp; &quot;quoted&quot;<br>next<br>last"
      )
    );
    assert_eq!(original.rtf(), None);
    let plain =
      compose_clipboard_items(&items, ClipboardCopyFormat::PlainText).unwrap();
    assert_eq!(plain.plain_text(), original.plain_text());
    assert_eq!(plain.html(), None);
    assert_eq!(plain.rtf(), None);
    assert_eq!(
      compose_clipboard_items(
        std::slice::from_ref(&rich),
        ClipboardCopyFormat::Original
      )
      .unwrap(),
      rich
    );
  }

  #[test]
  fn multi_copy_rejects_empty_duplicate_missing_and_image_selections() {
    let item = text_item(Utc::now(), "text");
    assert_eq!(
      compose_clipboard_items(&[], ClipboardCopyFormat::Original),
      Err("no clipboard items selected".to_string())
    );
    assert_eq!(
      compose_clipboard_items(
        &[item.clone(), item.clone()],
        ClipboardCopyFormat::Original
      ),
      Err("clipboard selection contains duplicate items".to_string())
    );
    let image = image_item("image", "blob", "checksum", 10);
    assert_eq!(
      compose_clipboard_items(&[item.clone(), image], ClipboardCopyFormat::Original),
      Err("clipboard images cannot be combined with other clips".to_string())
    );
    let mut manager = ready_manager();
    manager.items.push(item);
    assert_eq!(
      manager.compose_items(&["missing".to_string()], ClipboardCopyFormat::Original),
      Err("clipboard item no longer exists".to_string())
    );
  }

  #[test]
  fn multi_copy_plain_clips_keep_unicode_and_newlines_without_rich_formats() {
    let items = vec![
      text_item(Utc::now(), "Žluťoučký\n第一"),
      text_item(Utc::now(), ""),
      text_item(Utc::now(), "آخر"),
    ];
    for format in [
      ClipboardCopyFormat::Original,
      ClipboardCopyFormat::PlainText,
    ] {
      let combined = compose_clipboard_items(&items, format).unwrap();
      assert_eq!(combined.plain_text(), Some("Žluťoučký\n第一\n\nآخر"));
      assert_eq!(combined.html(), None);
      assert_eq!(combined.rtf(), None);
    }
  }

  #[test]
  fn source_page_keeps_web_origins_without_credentials_or_fragments() {
    let page = source_page_from_url(
      " https://user:secret@www.example.org:8443/path?q=1#section \n",
    )
    .unwrap();

    assert_eq!(page.host, "www.example.org");
    assert_eq!(page.origin, "https://www.example.org:8443");
    assert_eq!(page.url, "https://www.example.org:8443/path?q=1");
    assert_eq!(
      source_page_from_url("http://localhost:3000/a")
        .unwrap()
        .origin,
      "http://localhost:3000"
    );
    assert!(source_page_from_url("about:blank").is_none());
    assert!(source_page_from_url("file:///Users/me/notes.html").is_none());
    assert!(source_page_from_url("chrome://newtab").is_none());
    let long = format!(
      "https://example.org/{}",
      "a".repeat(MAX_SOURCE_PAGE_URL_BYTES)
    );
    assert!(source_page_from_url(&long).is_none());
  }

  #[test]
  fn cf_html_source_url_comes_from_the_header_not_the_markup() {
    let payload = b"Version:0.9\r\nStartHTML:0000000105\r\nEndHTML:0000000200\r\nStartFragment:0000000141\r\nEndFragment:0000000164\r\nSourceURL:https://example.org/a\r\n<html>\r\n<body>\r\n<!--StartFragment-->SourceURL:https://evil.test<!--EndFragment-->\r\n</body>\r\n</html>";

    assert_eq!(cf_html_source_url(payload), Some("https://example.org/a"));
    assert_eq!(cf_html_source_url(b"Version:0.9\r\n<html></html>"), None);
  }

  fn page_capture() -> ClipboardCapture {
    ClipboardCapture::Text(ClipboardTextCapture {
      copied_at: Utc::now(),
      html: None,
      plain_text: "clause".to_string(),
      rtf: None,
      source_app: Some(ClipboardSourceApp {
        identifier: Some("com.google.Chrome".to_string()),
        name: "Google Chrome".to_string(),
        page: Some(ClipboardSourcePage {
          host: "example.org".to_string(),
          origin: "https://example.org".to_string(),
          url: "https://example.org/terms".to_string(),
        }),
        visual_key: None,
      }),
      source_app_visual: Some(ClipboardSourceAppVisual {
        color: Some("#336699".to_string()),
        icon_data_url: Some("data:image/png;base64,QUJD".to_string()),
        key: "com.google.Chrome".to_string(),
      }),
    })
  }

  #[test]
  fn copied_pages_use_the_locally_captured_browser_icon() {
    let mut manager = ready_manager();
    assert_eq!(
      manager.capture(page_capture()).unwrap(),
      ClipboardCaptureOutcome::Captured
    );
    let item = manager.items[0].clone();
    assert_eq!(
      manager.source_app_visual(&item).unwrap().key,
      "com.google.Chrome"
    );
    let snapshot = manager.snapshot(&ClipboardCaller::for_test());
    assert_eq!(snapshot.source_app_visuals.len(), 1);
    assert_eq!(
      snapshot.items[0]
        .source_app()
        .unwrap()
        .visual_key
        .as_deref(),
      Some("com.google.Chrome")
    );
  }

  #[test]
  fn previously_stored_page_icons_remain_readable_and_expire_with_their_clip() {
    let mut manager = ready_manager();
    manager.capture(page_capture()).unwrap();
    // Represents an icon already persisted by an older installation.
    manager.remember_source_app_visual(Some(ClipboardSourceAppVisual {
      color: Some("#c82828".to_string()),
      icon_data_url: Some("data:image/png;base64,REVG".to_string()),
      key: "https://example.org".to_string(),
    }));
    let snapshot = manager.snapshot(&ClipboardCaller::for_test());
    assert_eq!(
      snapshot.items[0]
        .source_app()
        .unwrap()
        .visual_key
        .as_deref(),
      Some("https://example.org")
    );
    assert_eq!(snapshot.source_app_visuals.len(), 2);
    let id = manager.items[0].id().to_string();
    assert!(manager.delete_item(&id).unwrap());
    assert!(manager.source_app_visuals.is_empty());
  }

  #[test]
  fn a_deleted_clip_returns_to_its_place_once() {
    let mut manager = ready_manager();
    let now = Utc::now();
    for (age, text) in [(0, "newest"), (1, "middle"), (2, "oldest")] {
      manager
        .items
        .push(text_item(now - Duration::minutes(age), text));
    }
    let before = manager.items.clone();
    let id = before[1].id().to_string();

    assert!(manager.delete_item(&id).unwrap());
    assert_eq!(manager.items.len(), 2);
    assert!(manager.restore_deleted_item().unwrap());
    assert_eq!(manager.items, before);
    assert!(!manager.restore_deleted_item().unwrap());
  }

  #[test]
  fn a_deleted_clip_returns_without_a_group_deleted_since() {
    let mut manager = ready_manager();
    manager.items.push(text_item(Utc::now(), "clause"));
    let id = manager.items[0].id().to_string();
    let color = ClipboardGroupColor::parse(DEFAULT_GROUP_COLOR).unwrap();
    manager.create_group("Lease", color, Some(&id)).unwrap();
    assert!(manager.items[0].group_id().is_some());

    assert!(manager.delete_item(&id).unwrap());
    manager.groups.clear();
    assert!(manager.restore_deleted_item().unwrap());
    assert_eq!(manager.items[0].group_id(), None);
  }

  #[test]
  fn a_deleted_clip_is_forgotten_with_the_window_and_the_history() {
    let forgets: [fn(&mut ClipboardManager); 2] = [
      |manager| {
        let deleted_at = manager.recently_deleted.as_ref().unwrap().deleted_at;
        manager.forget_deleted_item(deleted_at);
      },
      |manager| manager.clear().unwrap(),
    ];
    for forget in forgets {
      let mut manager = ready_manager();
      manager.items.push(text_item(Utc::now(), "clause"));
      let id = manager.items[0].id().to_string();
      assert!(manager.delete_item(&id).unwrap());
      forget(&mut manager);
      assert!(!manager.restore_deleted_item().unwrap());
      assert!(manager.items.is_empty());
    }
  }

  #[test]
  fn a_returned_picture_keeps_the_history_within_its_image_budget() {
    let mut manager = ready_manager();
    // Two of these pictures fill the budget.
    let half = MAX_HISTORY_IMAGE_BYTES / 2 - MAX_ITEM_IMAGE_PREVIEW_BYTES;
    for id in ["deleted", "newer", "newest"] {
      manager
        .items
        .insert(0, image_item(id, &format!("{id}-blob"), id, half));
    }

    assert!(manager.delete_item("deleted").unwrap());
    assert!(manager.restore_deleted_item().unwrap());
    let ids = manager
      .items
      .iter()
      .map(ClipboardItem::id)
      .collect::<BTreeSet<_>>();
    assert_eq!(ids, BTreeSet::from(["deleted", "newest"]));
    assert!(plain_image_history_bytes(&manager.items) <= MAX_HISTORY_IMAGE_BYTES);
  }

  #[test]
  fn a_deleted_picture_returns_with_its_stored_bytes() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([37; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image = b"image payload";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image,
          preview: b"preview",
        },
      )
      .unwrap();
    let mut manager = ready_manager();
    manager.items.push(stored_image_item(
      "image",
      &blob_id,
      &hex::encode(Sha256::digest(image)),
      image.len(),
    ));
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.persist().unwrap();

    assert!(manager.delete_item("image").unwrap());
    assert!(store.load_image(&blob_id, MAX_ITEM_IMAGE_BYTES).is_err());
    assert!(manager.restore_deleted_item().unwrap());

    assert_eq!(
      store.load_image(&blob_id, MAX_ITEM_IMAGE_BYTES).unwrap(),
      image
    );
    let stored = store.load().unwrap().unwrap();
    assert_eq!(stored.items.len(), 1);
    assert!(stored.pending_image_blob_ids.is_empty());
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn image_capture_normalizes_full_and_preview_payloads_to_png() {
    let image = RustImageData::from_dynamic_image(image::DynamicImage::ImageRgba8(
      image::RgbaImage::from_pixel(800, 600, image::Rgba([30, 120, 220, 255])),
    ));

    let capture = normalized_image_capture(image, None, None).unwrap();

    assert_eq!((capture.width, capture.height), (800, 600));
    assert!(capture.image.starts_with(&[0x89, b'P', b'N', b'G']));
    assert!(capture.image.len() <= MAX_ITEM_IMAGE_BYTES);
    assert!(capture.preview.starts_with(&[0x89, b'P', b'N', b'G']));
    assert!(capture.preview.len() <= MAX_ITEM_IMAGE_PREVIEW_BYTES);
    assert_eq!(capture.checksum.len(), 64);
  }

  #[test]
  fn png_encoding_stops_at_the_output_limit() {
    let image = RustImageData::from_dynamic_image(image::DynamicImage::ImageRgba8(
      image::RgbaImage::from_pixel(32, 32, image::Rgba([30, 120, 220, 255])),
    ));

    assert!(encode_png_bounded(&image, 8).is_err());
    assert!(encode_png_bounded(&image, MAX_ITEM_IMAGE_BYTES).is_ok());
  }

  #[test]
  fn an_image_past_the_item_limit_is_stored_downscaled() {
    let (width, height) = (3000_u32, 2500_u32);
    // Noise so the encoding cannot compress under the cap.
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut pixels = Vec::with_capacity((width * height * 4) as usize);
    for _ in 0..width * height * 4 {
      seed = seed
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
      pixels.push((seed >> 33) as u8);
    }
    let image = RustImageData::from_dynamic_image(image::DynamicImage::ImageRgba8(
      image::RgbaImage::from_raw(width, height, pixels).unwrap(),
    ));

    let capture = normalized_image_capture(image, None, None).unwrap();

    assert!(capture.image.len() <= MAX_ITEM_IMAGE_BYTES);
    assert!(capture.width < width && capture.height < height);
    assert!(capture.width.max(capture.height) >= MIN_ITEM_IMAGE_STORED_EDGE);
    // The recorded size is the stored one, not the source's.
    let stored = ImageReader::new(Cursor::new(capture.image.as_slice()))
      .with_guessed_format()
      .unwrap()
      .into_dimensions()
      .unwrap();
    assert_eq!(stored, (capture.width, capture.height));
  }

  #[test]
  fn only_a_single_image_file_selection_is_captured() {
    let selected = ["/copies/Exhibit A.PNG".to_string()];
    assert_eq!(
      single_clipboard_image_file(&selected),
      Some(Path::new("/copies/Exhibit A.PNG"))
    );
    assert!(single_clipboard_image_file(&[]).is_none());
    assert!(
      single_clipboard_image_file(&[
        "/copies/one.png".to_string(),
        "/copies/two.png".to_string(),
      ])
      .is_none()
    );
    assert!(single_clipboard_image_file(&["/copies/deed.pdf".to_string()]).is_none());
    assert!(single_clipboard_image_file(&["/copies/README".to_string()]).is_none());
  }

  #[test]
  fn a_copied_image_file_is_read_only_as_a_bounded_regular_file() {
    let file = temp_test_path("copy.png");
    std::fs::write(&file, b"exhibit bytes").unwrap();
    assert_eq!(read_bounded_image_file(&file).unwrap(), b"exhibit bytes");
    std::fs::remove_file(&file).unwrap();

    let empty = temp_test_path("empty.png");
    std::fs::write(&empty, b"").unwrap();
    assert!(read_bounded_image_file(&empty).is_err());
    std::fs::remove_file(&empty).unwrap();

    let directory = temp_test_path("bundle.png");
    std::fs::create_dir(&directory).unwrap();
    assert!(read_bounded_image_file(&directory).is_err());
    std::fs::remove_dir(&directory).unwrap();

    assert!(read_bounded_image_file(&temp_test_path("missing.png")).is_err());
  }

  #[test]
  fn a_capture_name_is_trimmed_bounded_and_kept_on_the_item() {
    assert_eq!(
      bounded_item_name("  Exhibit A  ").as_deref(),
      Some("Exhibit A")
    );
    assert!(bounded_item_name("   ").is_none());
    assert_eq!(
      bounded_item_name(&"界".repeat(MAX_ITEM_NAME_CHARACTERS + 5))
        .unwrap()
        .chars()
        .count(),
      MAX_ITEM_NAME_CHARACTERS
    );

    let mut manager = ready_manager();
    manager
      .capture(ClipboardCapture::Image(ClipboardImageCapture {
        checksum: "file-checksum".to_string(),
        copied_at: Utc::now(),
        height: 2,
        image: vec![0x89, 0x50, 0x4e, 0x47],
        preview: vec![0x89, 0x50, 0x4e, 0x47],
        source_app: None,
        source_app_visual: None,
        source_file_name: bounded_item_name("Exhibit A"),
        width: 3,
      }))
      .unwrap();

    assert_eq!(manager.items[0].name(), None);
    assert_eq!(manager.items[0].source_file_name(), Some("Exhibit A"));
    assert_eq!(manager.items[0].for_webview().name(), Some("Exhibit A"));
    assert!(!manager.items[0].is_organised());
  }

  #[test]
  fn image_capture_tries_later_advertised_representations_after_an_error() {
    let advertised = vec!["public.png".to_string(), "public.tiff".to_string()];
    let mut attempted = Vec::new();

    let selected = first_supported_clipboard_representation(
      &advertised,
      &["public.png", "public.tiff"],
      |format| {
        attempted.push(format.to_string());
        if format == "public.png" {
          return Err("malformed PNG".to_string());
        }
        Ok(format.to_string())
      },
    )
    .unwrap();

    assert_eq!(selected, "public.tiff");
    assert_eq!(attempted, ["public.png", "public.tiff"]);
  }

  #[test]
  fn native_image_capture_tries_the_next_available_format_after_an_error() {
    let mut attempted = Vec::new();

    let selected = first_successful_clipboard_representation([17, 8], |format| {
      attempted.push(format);
      if format == 17 {
        return Err("malformed DIBV5".to_string());
      }
      Ok(format)
    })
    .unwrap();

    assert_eq!(selected, 8);
    assert_eq!(attempted, [17, 8]);
  }

  #[test]
  fn clipboard_image_source_size_is_bounded_before_copying() {
    assert!(validate_clipboard_image_source_size(0).is_err());
    assert!(validate_clipboard_image_source_size(MAX_ITEM_IMAGE_SOURCE_BYTES).is_ok());
    assert!(
      validate_clipboard_image_source_size(MAX_ITEM_IMAGE_SOURCE_BYTES + 1).is_err()
    );
  }

  #[test]
  fn encrypted_persistence_status_serializes_image_cleanup_state() {
    let status = ClipboardPersistenceStatus::Encrypted {
      image_cleanup: ClipboardImageCleanupStatus::PendingRetry,
    };

    assert_eq!(
      serde_json::to_value(status).unwrap(),
      serde_json::json!({
        "imageCleanup": "pendingRetry",
        "status": "encrypted",
      })
    );
  }

  #[test]
  fn failed_image_capture_explicitly_continues_with_text() {
    assert!(matches!(
      resolve_clipboard_image_capture(Err("malformed image".to_string())),
      ClipboardImageCaptureAttempt::ContinueWithText { .. }
    ));
  }

  #[test]
  fn encrypted_image_reads_outlive_the_manager_lock() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"full image";
    let preview: &[u8] = b"image preview";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload { image, preview },
      )
      .unwrap();
    let item = stored_image_item(
      "image",
      &blob_id,
      &hex::encode(Sha256::digest(image)),
      image.len(),
    );
    let mut manager = ready_manager();
    manager.items.push(item);
    manager.persistence = ClipboardPersistence::Encrypted(store);
    let state = Arc::new(Mutex::new(manager));

    let read = {
      let manager = state.lock().unwrap();
      manager
        .image_preview("image", &ClipboardCaller::for_test())
        .unwrap()
    };

    assert!(state.try_lock().is_ok());
    assert_eq!(read.load().unwrap(), preview);
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn image_recovery_isolates_invalid_shared_blob_references() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let valid_blob_id = uuid::Uuid::new_v4().to_string();
    let invalid_blob_id = uuid::Uuid::new_v4().to_string();
    let valid_image: &[u8] = b"valid full image";
    let invalid_image: &[u8] = b"invalid full image";
    for (blob_id, image) in [
      (&valid_blob_id, valid_image),
      (&invalid_blob_id, invalid_image),
    ] {
      store
        .persist_image(
          blob_id,
          crate::clipboard_store::ClipboardImagePayload {
            image,
            preview: b"preview",
          },
        )
        .unwrap();
    }
    let valid_checksum = hex::encode(Sha256::digest(valid_image));
    let formatted = ClipboardItem::FormattedText {
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      html: "<strong>Clause</strong>".to_string(),
      id: "formatted".to_string(),
      name: None,
      plain_text: "Clause".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      rtf: None,
      source_app: None,
    };
    let mut malformed = stored_image_item(
      "malformed",
      &uuid::Uuid::new_v4().to_string(),
      &valid_checksum,
      valid_image.len(),
    );
    let ClipboardItem::Image { width, .. } = &mut malformed else {
      panic!("image fixture must remain an image");
    };
    *width = 0;
    let text = ClipboardItem::Text {
      copied_at: Utc::now(),
      full_byte_size: None,
      group_id: None,
      grouped_at: None,
      id: "text".to_string(),
      name: None,
      origin: ClipboardItemOrigin::Copied,
      plain_text: "text".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: None,
    };
    let mut items = vec![
      text,
      formatted,
      stored_image_item("valid", &valid_blob_id, &valid_checksum, valid_image.len()),
      stored_image_item(
        "valid-duplicate",
        &valid_blob_id,
        &valid_checksum,
        valid_image.len(),
      ),
      stored_image_item(
        "conflicting",
        &valid_blob_id,
        &"0".repeat(64),
        valid_image.len(),
      ),
      stored_image_item(
        "invalid",
        &invalid_blob_id,
        &"0".repeat(64),
        invalid_image.len(),
      ),
      malformed,
    ];

    assert!(retain_valid_images(&mut items, &store));
    assert_eq!(
      items.iter().map(ClipboardItem::id).collect::<Vec<_>>(),
      ["text", "formatted", "valid", "valid-duplicate"]
    );

    assert_eq!(
      store
        .discover_orphaned_image_blob_ids(&image_blob_ids(&items))
        .unwrap(),
      BTreeSet::from([invalid_blob_id.clone()])
    );
    store.remove_image(&invalid_blob_id).unwrap();
    assert_eq!(
      store.load_image(&valid_blob_id, valid_image.len()).unwrap(),
      valid_image
    );
    assert!(
      store
        .load_image(&invalid_blob_id, invalid_image.len())
        .is_err()
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn image_recovery_preserves_references_during_storage_failures() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"valid full image";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image,
          preview: b"preview",
        },
      )
      .unwrap();
    let image_path = store_path
      .with_extension("images")
      .join(format!("{blob_id}.image.enc"));
    std::fs::remove_file(&image_path).unwrap();
    std::fs::create_dir(&image_path).unwrap();
    let mut items = vec![stored_image_item(
      "image",
      &blob_id,
      &hex::encode(Sha256::digest(image)),
      image.len(),
    )];

    assert!(!retain_valid_images(&mut items, &store));
    assert_eq!(
      items.iter().map(ClipboardItem::id).collect::<Vec<_>>(),
      ["image"]
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn image_recovery_removes_missing_blob_references() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"missing full image";
    let mut items = vec![stored_image_item(
      "missing",
      &blob_id,
      &hex::encode(Sha256::digest(image)),
      image.len(),
    )];

    assert!(retain_valid_images(&mut items, &store));
    assert!(items.is_empty());
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn image_deletion_journal_retries_failed_cleanup() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"valid full image";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image,
          preview: b"preview",
        },
      )
      .unwrap();
    let mut manager = ready_manager();
    manager.items.push(stored_image_item(
      "image",
      &blob_id,
      &hex::encode(Sha256::digest(image)),
      image.len(),
    ));
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.persist().unwrap();
    let image_path = store_path
      .with_extension("images")
      .join(format!("{blob_id}.image.enc"));
    std::fs::remove_file(&image_path).unwrap();
    std::fs::create_dir(&image_path).unwrap();

    assert!(manager.delete_item("image").unwrap());
    let pending_state = store.load().unwrap().unwrap();
    assert!(pending_state.items.is_empty());
    assert_eq!(
      pending_state.pending_image_blob_ids,
      BTreeSet::from([blob_id.clone()])
    );
    assert_eq!(
      manager.snapshot(&ClipboardCaller::for_test()).persistence,
      ClipboardPersistenceStatus::Encrypted {
        image_cleanup: ClipboardImageCleanupStatus::PendingRetry,
      }
    );

    std::fs::remove_dir(&image_path).unwrap();
    let mut restarted = ClipboardManager::new();
    restarted.install(ClipboardLoad::Encrypted {
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      store: store.clone(),
      state: Some(pending_state),
    });
    restarted
      .set_capture_status(ClipboardCaptureStatus::Paused)
      .unwrap();

    assert!(
      store
        .load()
        .unwrap()
        .unwrap()
        .pending_image_blob_ids
        .is_empty()
    );
    assert_eq!(
      restarted.snapshot(&ClipboardCaller::for_test()).persistence,
      ClipboardPersistenceStatus::Encrypted {
        image_cleanup: ClipboardImageCleanupStatus::Idle,
      }
    );
    assert!(
      !store_path
        .with_extension("images")
        .join(format!("{blob_id}.preview.enc"))
        .exists()
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn pending_image_cleanup_is_not_tracked_outside_encrypted_persistence() {
    for persistence in [
      ClipboardPersistence::MemoryOnly,
      ClipboardPersistence::DeletionOnly(unique_store_path()),
    ] {
      let mut manager = ready_manager();
      manager.items.push(image_item(
        "image",
        &uuid::Uuid::new_v4().to_string(),
        &"0".repeat(64),
        4,
      ));
      manager.pending_image_blob_ids =
        BTreeSet::from([uuid::Uuid::new_v4().to_string()]);
      manager.persistence = persistence;

      assert!(manager.delete_item("image").unwrap());
      assert!(manager.pending_image_blob_ids.is_empty());
    }
  }

  #[test]
  fn hourly_pruning_retries_pending_image_cleanup_without_expiring_items() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"full image";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image,
          preview: b"preview",
        },
      )
      .unwrap();
    let image_path = store_path
      .with_extension("images")
      .join(format!("{blob_id}.image.enc"));
    std::fs::remove_file(&image_path).unwrap();
    std::fs::create_dir(&image_path).unwrap();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.pending_image_blob_ids = BTreeSet::from([blob_id.clone()]);

    assert!(!manager.prune_expired(Utc::now()).unwrap());
    assert_eq!(
      manager.pending_image_blob_ids,
      BTreeSet::from([blob_id.clone()])
    );

    std::fs::remove_dir(&image_path).unwrap();
    assert!(manager.prune_expired(Utc::now()).unwrap());
    assert!(manager.pending_image_blob_ids.is_empty());
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn successful_image_deletions_leave_only_failures_in_the_retry_journal() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blocked_blob_id = uuid::Uuid::new_v4().to_string();
    let removable_blob_id = uuid::Uuid::new_v4().to_string();
    for blob_id in [&blocked_blob_id, &removable_blob_id] {
      store
        .persist_image(
          blob_id,
          crate::clipboard_store::ClipboardImagePayload {
            image: b"full image",
            preview: b"preview",
          },
        )
        .unwrap();
    }
    let blocked_image_path = store_path
      .with_extension("images")
      .join(format!("{blocked_blob_id}.image.enc"));
    std::fs::remove_file(&blocked_image_path).unwrap();
    std::fs::create_dir(&blocked_image_path).unwrap();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.pending_image_blob_ids =
      BTreeSet::from([blocked_blob_id.clone(), removable_blob_id.clone()]);

    assert!(!manager.prune_expired(Utc::now()).unwrap());
    assert_eq!(
      manager.pending_image_blob_ids,
      BTreeSet::from([blocked_blob_id.clone()])
    );
    assert_eq!(
      store.load().unwrap().unwrap().pending_image_blob_ids,
      BTreeSet::from([blocked_blob_id.clone()])
    );
    assert!(
      store
        .load_image(&removable_blob_id, b"full image".len())
        .is_err()
    );

    std::fs::remove_dir(&blocked_image_path).unwrap();
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn orphan_cleanup_failure_keeps_the_journal_durable_before_deletion() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image: b"orphaned full image",
          preview: b"preview",
        },
      )
      .unwrap();
    let image_path = store_path
      .with_extension("images")
      .join(format!("{blob_id}.image.enc"));
    std::fs::remove_file(&image_path).unwrap();
    std::fs::create_dir(&image_path).unwrap();

    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.persist().unwrap();

    assert_eq!(
      store.load().unwrap().unwrap().pending_image_blob_ids,
      BTreeSet::from([blob_id])
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn persistence_failure_preserves_newly_discovered_orphans_for_retry() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image: b"orphaned full image",
          preview: b"preview",
        },
      )
      .unwrap();
    std::fs::create_dir(&store_path).unwrap();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());

    assert!(
      manager
        .set_capture_status(ClipboardCaptureStatus::Paused)
        .is_err()
    );
    assert_eq!(manager.capture_status, ClipboardCaptureStatus::Active);
    assert_eq!(
      manager.pending_image_blob_ids,
      BTreeSet::from([blob_id.clone()])
    );

    std::fs::remove_dir(&store_path).unwrap();
    assert!(manager.prune_expired(Utc::now()).unwrap());
    assert!(manager.pending_image_blob_ids.is_empty());
    assert!(
      store
        .discover_orphaned_image_blob_ids(&HashSet::new())
        .unwrap()
        .is_empty()
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn failed_orphan_discovery_is_retried_without_a_known_blob_id() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let image_directory = store_path.with_extension("images");
    std::fs::write(&image_directory, b"temporarily unavailable").unwrap();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());

    assert!(
      manager
        .set_capture_status(ClipboardCaptureStatus::Paused)
        .is_err()
    );
    assert_eq!(
      manager.snapshot(&ClipboardCaller::for_test()).persistence,
      ClipboardPersistenceStatus::Encrypted {
        image_cleanup: ClipboardImageCleanupStatus::PendingRetry,
      }
    );

    std::fs::remove_file(&image_directory).unwrap();
    let blob_id = uuid::Uuid::new_v4().to_string();
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image: b"orphaned full image",
          preview: b"preview",
        },
      )
      .unwrap();

    assert!(manager.prune_expired(Utc::now()).unwrap());
    assert_eq!(
      manager.snapshot(&ClipboardCaller::for_test()).persistence,
      ClipboardPersistenceStatus::Encrypted {
        image_cleanup: ClipboardImageCleanupStatus::Idle,
      }
    );
    assert!(
      store
        .discover_orphaned_image_blob_ids(&HashSet::new())
        .unwrap()
        .is_empty()
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn deleting_a_shared_image_reference_keeps_the_blob_out_of_the_journal() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let blob_id = uuid::Uuid::new_v4().to_string();
    let image: &[u8] = b"shared full image";
    store
      .persist_image(
        &blob_id,
        crate::clipboard_store::ClipboardImagePayload {
          image,
          preview: b"preview",
        },
      )
      .unwrap();
    let checksum = hex::encode(Sha256::digest(image));
    let mut manager = ready_manager();
    manager.items = vec![
      stored_image_item("first", &blob_id, &checksum, image.len()),
      stored_image_item("second", &blob_id, &checksum, image.len()),
    ];
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    manager.persist().unwrap();

    assert!(manager.delete_item("first").unwrap());
    let persisted = store.load().unwrap().unwrap();
    assert_eq!(
      persisted
        .items
        .iter()
        .map(ClipboardItem::id)
        .collect::<Vec<_>>(),
      ["second"]
    );
    assert!(persisted.pending_image_blob_ids.is_empty());
    assert_eq!(store.load_image(&blob_id, image.len()).unwrap(), image);
    assert_eq!(
      store
        .load_image_preview(&blob_id, b"preview".len())
        .unwrap(),
      b"preview"
    );
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn contents_without_a_readable_format_list_are_ignored() {
    assert!(should_ignore_formats(&[]));
  }

  #[test]
  fn confidential_and_transient_formats_are_ignored() {
    assert!(should_ignore_formats(&[
      "org.nspasteboard.ConcealedType".to_string()
    ]));
    assert!(should_ignore_formats(&[
      "com.agilebits.onepassword".to_string()
    ]));
    assert!(should_ignore_formats(&[
      WINDOWS_MONITOR_PROCESSING_EXCLUSION_FORMAT.to_string()
    ]));
    assert!(should_ignore_formats(&[
      "x-kde-passwordManagerHint".to_string()
    ]));
    assert!(!should_ignore_formats(&[
      "public.utf8-plain-text".to_string()
    ]));
  }

  #[test]
  fn windows_clipboard_history_control_is_privacy_preserving() {
    assert!(!windows_history_control_allows_capture(
      &0_u32.to_le_bytes()
    ));
    assert!(windows_history_control_allows_capture(&1_u32.to_le_bytes()));
    assert!(!windows_history_control_allows_capture(&[1, 0, 0]));
  }

  #[test]
  fn capture_deduplicates_and_moves_content_to_the_front() {
    let now = Utc::now();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::MemoryOnly;

    assert!(capture(&mut manager, "first", None, now));
    let first_id = manager.items[0].id().to_string();
    assert!(capture(&mut manager, "second", None, now));
    assert!(capture(&mut manager, "first", None, now));

    assert_eq!(manager.items.len(), 2);
    assert_eq!(manager.items[0].plain_text(), Some("first"));
    // The clip keeps its id, so an editor opened on it can still read it.
    assert_eq!(manager.items[0].id(), first_id);
    assert!(
      manager
        .item_for_webview(&first_id, &ClipboardCaller::for_test())
        .is_some()
    );
  }

  #[test]
  fn duplicating_an_item_preserves_its_content_metadata_and_group() {
    let original_time = Utc::now() - Duration::minutes(5);
    let duplicate_time = Utc::now();
    let original = ClipboardItem::FormattedText {
      copied_at: original_time,
      group_id: Some("research".to_string()),
      grouped_at: Some(original_time),
      html: "<strong>Clause</strong>".to_string(),
      rtf: None,
      id: "original".to_string(),
      name: Some("Key clause".to_string()),
      plain_text: "Clause".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: Some(ClipboardSourceApp {
        identifier: Some("com.microsoft.Word".to_string()),
        name: "Microsoft Word".to_string(),
        page: None,
        visual_key: None,
      }),
    };
    let mut manager = ready_manager();
    manager.items.push(original.clone());

    assert!(
      manager
        .duplicate_item_at("original", duplicate_time)
        .unwrap()
    );
    assert_eq!(manager.items.len(), 2);
    assert_ne!(manager.items[0].id(), original.id());
    assert_eq!(manager.items[0].copied_at(), duplicate_time);
    assert_eq!(manager.items[0].plain_text(), original.plain_text());
    assert_eq!(manager.items[0].html(), original.html());
    assert_eq!(manager.items[0].group_id(), original.group_id());
    // The duplicate joins the group now, so it sorts as the newest member.
    assert_eq!(manager.items[0].grouped_at(), Some(duplicate_time));
    assert_eq!(manager.items[0].name(), original.name());
    assert_eq!(manager.items[0].source_app(), original.source_app());
    assert_eq!(manager.items[1], original);
  }

  #[test]
  fn duplicating_an_image_shares_its_immutable_native_payload() {
    let original = image_item("original", "original-blob", "original-checksum", 4);
    let mut manager = ready_manager();
    manager.items.push(original);

    assert!(manager.duplicate_item("original").unwrap());
    let [duplicate, original] = manager.items.as_slice() else {
      panic!("image duplication should create exactly two items");
    };
    let (
      ClipboardItem::Image {
        image: Some(duplicate_image),
        preview: Some(duplicate_preview),
        ..
      },
      ClipboardItem::Image {
        image: Some(original_image),
        preview: Some(original_preview),
        ..
      },
    ) = (duplicate, original)
    else {
      panic!("image duplication should preserve native payloads");
    };
    assert!(Arc::ptr_eq(duplicate_image, original_image));
    assert!(Arc::ptr_eq(duplicate_preview, original_preview));
  }

  #[test]
  fn touching_an_item_refreshes_its_timestamp_and_moves_it_to_the_front() {
    let now = Utc::now();
    let mut manager = ready_manager();
    let newest = text_item(now - Duration::minutes(1), "newest");
    let older = text_item(now - Duration::hours(2), "older");
    let older_id = older.id().to_string();
    manager.items = vec![newest.clone(), older];

    assert!(manager.touch_item(&older_id, now).unwrap());
    assert_eq!(manager.items.len(), 2);
    assert_eq!(manager.items[0].id(), older_id);
    assert_eq!(manager.items[0].copied_at(), now);
    assert_eq!(manager.items[0].plain_text(), Some("older"));
    assert_eq!(manager.items[1], newest);

    assert!(!manager.touch_item("missing", now).unwrap());
  }

  #[test]
  fn item_names_are_bounded_and_survive_recapture() {
    let now = Utc::now();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::MemoryOnly;
    assert!(capture(&mut manager, "Named content", None, now));
    let item_id = manager.items[0].id().to_string();

    assert!(manager.set_item_name(&item_id, "  Key clause  ").unwrap());
    assert_eq!(manager.items[0].name(), Some("Key clause"));
    assert!(capture(
      &mut manager,
      "Named content",
      None,
      now + Duration::minutes(1),
    ));
    assert_eq!(manager.items[0].name(), Some("Key clause"));

    let oversized_name = "界".repeat(MAX_ITEM_NAME_CHARACTERS + 1);
    let recaptured_item_id = manager.items[0].id().to_string();
    assert!(
      manager
        .set_item_name(&recaptured_item_id, &oversized_name)
        .is_err()
    );
    assert_eq!(manager.items[0].name(), Some("Key clause"));
  }

  #[test]
  fn renaming_reapplies_the_total_history_byte_limit() {
    let now = Utc::now();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::MemoryOnly;
    let target = text_item(now, "target");
    let target_id = target.id().to_string();
    manager.items.push(target);
    let large_text = "x".repeat(MAX_ITEM_TEXT_BYTES);
    for _ in 0..(MAX_HISTORY_BYTES / MAX_ITEM_TEXT_BYTES - 1) {
      manager.items.push(text_item(now, &large_text));
    }
    let bytes_before_filler = manager
      .items
      .iter()
      .map(ClipboardItem::byte_len)
      .sum::<usize>();
    let filler_overhead = text_item(now, "").byte_len();
    let filler_size = MAX_HISTORY_BYTES - bytes_before_filler - filler_overhead - 1;
    manager.items.push(text_item(now, &"x".repeat(filler_size)));
    assert_eq!(
      manager
        .items
        .iter()
        .map(ClipboardItem::byte_len)
        .sum::<usize>(),
      MAX_HISTORY_BYTES - 1
    );

    assert!(manager.set_item_name(&target_id, "Key clause").unwrap());

    let renamed = manager.item(&target_id).unwrap();
    assert_eq!(renamed.name(), Some("Key clause"));
    assert!(
      manager
        .items
        .iter()
        .map(ClipboardItem::byte_len)
        .sum::<usize>()
        <= MAX_HISTORY_BYTES
    );
  }

  #[test]
  fn duplicating_a_missing_item_does_not_change_history() {
    let mut manager = ready_manager();

    assert!(!manager.duplicate_item_at("missing", Utc::now()).unwrap());
    assert!(manager.items.is_empty());
  }

  #[test]
  fn pruning_enforces_retention_count_and_byte_bounds() {
    let now = Utc::now();
    let mut items = vec![text_item(now - Duration::days(31), "expired")];
    items.extend(
      (0..=MAX_HISTORY_ITEMS).map(|index| text_item(now, &format!("item-{index}"))),
    );

    prune_items(&mut items, ClipboardRetention::Month, now);

    assert_eq!(items.len(), MAX_HISTORY_ITEMS);
    assert!(
      items
        .iter()
        .all(|item| item.plain_text() != Some("expired"))
    );
    assert!(
      items.iter().map(ClipboardItem::byte_len).sum::<usize>() <= MAX_HISTORY_BYTES
    );
  }

  #[test]
  fn organised_items_outlive_retention_and_count_limits() {
    let now = Utc::now();
    let mut grouped = text_item(now - Duration::days(400), "grouped");
    grouped.set_group_id(Some("templates".to_string()), Utc::now());
    let mut named = text_item(now - Duration::days(400), "named");
    named.set_name(Some("Key clause".to_string()));
    let mut items = vec![text_item(now - Duration::days(31), "expired")];
    items.extend(
      (0..=MAX_HISTORY_ITEMS).map(|index| text_item(now, &format!("item-{index}"))),
    );
    items.push(grouped);
    items.push(named);

    prune_items(&mut items, ClipboardRetention::Month, now);

    let kept: Vec<&str> = items.iter().filter_map(ClipboardItem::plain_text).collect();
    assert!(kept.contains(&"grouped"));
    assert!(kept.contains(&"named"));
    assert!(!kept.contains(&"expired"));
    assert_eq!(
      items.iter().filter(|item| !item.is_organised()).count(),
      MAX_HISTORY_ITEMS
    );
  }

  #[test]
  fn byte_limit_removes_plain_items_before_organised_ones() {
    let now = Utc::now();
    let large_text = "x".repeat(MAX_ITEM_TEXT_BYTES);
    let mut items = vec![text_item(now, "plain")];
    for _ in 0..(MAX_HISTORY_BYTES / MAX_ITEM_TEXT_BYTES + 1) {
      let mut item = text_item(now - Duration::days(1), &large_text);
      item.set_group_id(Some("templates".to_string()), Utc::now());
      items.push(item);
    }

    prune_items(&mut items, ClipboardRetention::Month, now);

    assert!(items.iter().all(|item| item.plain_text() != Some("plain")));
    assert!(items.iter().all(ClipboardItem::is_organised));
    assert!(!items.is_empty());
    assert!(
      items.iter().map(ClipboardItem::byte_len).sum::<usize>() <= MAX_HISTORY_BYTES
    );
  }

  #[test]
  fn ungrouping_an_item_reapplies_retention() {
    let now = Utc::now();
    let mut manager = ready_manager();
    let group_id = manager
      .create_group("Templates", ClipboardGroupColor::default(), None)
      .unwrap();
    let mut ungrouped = text_item(now - Duration::days(400), "ungrouped");
    ungrouped.set_group_id(Some(group_id.clone()), Utc::now());
    let ungrouped_id = ungrouped.id().to_string();
    let mut orphaned = text_item(now - Duration::days(400), "orphaned");
    orphaned.set_group_id(Some(group_id.clone()), Utc::now());
    manager.items.push(ungrouped);
    manager.items.push(orphaned);

    assert!(manager.set_item_group(&ungrouped_id, None).unwrap());
    assert!(
      manager
        .items
        .iter()
        .all(|item| item.plain_text() != Some("ungrouped"))
    );
    assert!(
      manager
        .items
        .iter()
        .any(|item| item.plain_text() == Some("orphaned"))
    );
  }

  #[test]
  fn editing_reapplies_the_total_history_byte_limit() {
    let now = Utc::now();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::MemoryOnly;
    let large_text = "x".repeat(MAX_ITEM_TEXT_BYTES);
    for _ in 0..(MAX_HISTORY_BYTES / MAX_ITEM_TEXT_BYTES - 1) {
      manager.items.push(text_item(now, &large_text));
    }
    manager.items.push(text_item(now, "x"));
    manager
      .items
      .push(text_item(now - Duration::minutes(1), "editable"));

    assert!(
      !manager
        .update_item("missing", &large_text, None, None)
        .unwrap()
    );
    let editable_id = manager.items.last().unwrap().id().to_string();
    assert!(
      manager
        .update_item(&editable_id, &large_text, None, None)
        .unwrap()
    );
    assert!(manager.items.iter().any(|item| item.id() == editable_id));
    assert!(
      manager
        .items
        .iter()
        .map(ClipboardItem::byte_len)
        .sum::<usize>()
        <= MAX_HISTORY_BYTES
    );
  }

  #[test]
  fn persistence_failure_rolls_back_history_mutations() {
    let store_path = unique_store_path();
    std::fs::create_dir_all(&store_path).unwrap();
    let mut manager = ready_manager();
    let deleted = text_item(Utc::now(), "deleted before");
    let deleted_id = deleted.id().to_string();
    manager.items.push(deleted);
    assert!(manager.delete_item(&deleted_id).unwrap());
    manager.persistence =
      ClipboardPersistence::Encrypted(ClipboardStore::new([7; 32], store_path.clone()));
    manager.items.push(text_item(Utc::now(), "must remain"));

    assert!(manager.clear().is_err());
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].plain_text(), Some("must remain"));
    assert!(manager.can_restore_deleted_item());

    std::fs::remove_dir(store_path).unwrap();
  }

  #[test]
  fn persistence_failure_rolls_back_source_app_exclusion_changes() {
    let store_path = unique_store_path();
    std::fs::create_dir_all(&store_path).unwrap();
    let mut manager = ready_manager();
    manager.persistence =
      ClipboardPersistence::Encrypted(ClipboardStore::new([7; 32], store_path.clone()));
    let mut item = text_item(Utc::now(), "existing");
    let ClipboardItem::Text {
      source_app: item_source_app,
      ..
    } = &mut item
    else {
      panic!("text fixture must remain text");
    };
    *item_source_app = Some(source_app(Some("com.example.editor"), "Editor"));
    let item_id = item.id().to_string();
    manager.items.push(item);

    assert!(manager.exclude_source_app(&item_id).is_err());
    assert!(manager.source_app_exclusions.is_empty());

    manager
      .source_app_exclusions
      .push(ClipboardSourceAppExclusion {
        identifier: "com.example.editor".to_string(),
        name: "Editor".to_string(),
      });
    assert!(
      manager
        .remove_source_app_exclusion("com.example.editor")
        .is_err()
    );
    assert_eq!(manager.source_app_exclusions.len(), 1);

    std::fs::remove_dir(store_path).unwrap();
  }

  #[test]
  fn deletion_only_clear_removes_unreadable_encrypted_history() {
    let store_path = unique_store_path();
    std::fs::write(&store_path, b"encrypted history").unwrap();
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::DeletionOnly(store_path.clone());

    manager.clear().unwrap();

    assert!(!store_path.exists());
    assert_eq!(
      manager
        .persistence
        .status_with_image_cleanup(ClipboardImageCleanupStatus::Idle),
      ClipboardPersistenceStatus::MemoryOnly
    );
  }

  #[test]
  fn deletion_only_rejects_retention_changes() {
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::DeletionOnly(unique_store_path());

    let result = manager.set_retention(ClipboardRetention::Week);

    assert_eq!(result, Err("clipboard history is unavailable".to_string()));
    assert_eq!(manager.retention, ClipboardRetention::Month);
  }

  #[test]
  fn retention_pruning_is_written_to_encrypted_history() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([9; 32], store_path.clone());
    let now = Utc::now();
    let state = PersistedClipboardState {
      capture_status: ClipboardCaptureStatus::Active,
      groups: Vec::new(),
      image_source_name_migrated: false,
      items: vec![
        text_item(now - Duration::days(31), "expired"),
        text_item(now, "current"),
      ],
      pending_image_blob_ids: BTreeSet::new(),
      retention: ClipboardRetention::Month,
      source_app_exclusions: Vec::new(),
      source_app_visuals: Vec::new(),
    };
    store.persist(&state).unwrap();

    let mut manager = ready_manager();
    manager.items = state.items;
    manager.persistence = ClipboardPersistence::Encrypted(store);

    assert!(manager.prune_expired(now).unwrap());
    assert_eq!(manager.items.len(), 1);
    let persisted = ClipboardStore::new([9; 32], store_path.clone())
      .load()
      .unwrap()
      .unwrap();
    assert_eq!(persisted.items.len(), 1);
    assert_eq!(persisted.items[0].plain_text(), Some("current"));

    std::fs::remove_file(store_path).unwrap();
  }

  fn editor_capture() -> ClipboardCapture {
    ClipboardCapture::Text(ClipboardTextCapture {
      copied_at: Utc::now(),
      html: None,
      plain_text: "clause".to_string(),
      rtf: None,
      source_app: Some(ClipboardSourceApp {
        identifier: Some("com.example.editor".to_string()),
        name: "Editor".to_string(),
        page: None,
        visual_key: None,
      }),
      source_app_visual: Some(ClipboardSourceAppVisual {
        color: Some("#336699".to_string()),
        icon_data_url: Some("data:image/png;base64,QUJD".to_string()),
        key: "com.example.editor".to_string(),
      }),
    })
  }

  #[test]
  fn source_app_visuals_survive_a_restart() {
    let store_path = unique_store_path();
    let mut manager = ClipboardManager::new();
    manager.install(ClipboardLoad::Encrypted {
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      store: ClipboardStore::new([9; 32], store_path.clone()),
      state: None,
    });
    assert_eq!(
      manager.capture(editor_capture()).unwrap(),
      ClipboardCaptureOutcome::Captured
    );

    let store = ClipboardStore::new([9; 32], store_path.clone());
    let state = store.load().unwrap().unwrap();
    let mut restarted = ClipboardManager::new();
    restarted.install(ClipboardLoad::Encrypted {
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      store,
      state: Some(state),
    });

    let snapshot = restarted.snapshot(&ClipboardCaller::for_test());
    assert_eq!(snapshot.source_app_visuals.len(), 1);
    assert_eq!(snapshot.source_app_visuals[0].key, "com.example.editor");
    assert_eq!(
      snapshot.source_app_visuals[0].icon_data_url.as_deref(),
      Some("data:image/png;base64,QUJD")
    );

    std::fs::remove_file(store_path).unwrap();
  }

  #[test]
  fn unreferenced_source_app_visuals_are_not_persisted() {
    let store_path = unique_store_path();
    let mut manager = ClipboardManager::new();
    manager.install(ClipboardLoad::Encrypted {
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      store: ClipboardStore::new([9; 32], store_path.clone()),
      state: None,
    });
    assert_eq!(
      manager.capture(editor_capture()).unwrap(),
      ClipboardCaptureOutcome::Captured
    );
    let id = manager.items[0].id().to_string();
    assert!(manager.delete_item(&id).unwrap());

    // The in-memory map is capped, so the stale entry must leave it too or it
    // would eventually block icons for new source apps.
    assert!(manager.source_app_visuals.is_empty());
    let persisted = ClipboardStore::new([9; 32], store_path.clone())
      .load()
      .unwrap()
      .unwrap();
    assert!(persisted.source_app_visuals.is_empty());

    std::fs::remove_file(store_path).unwrap();
  }

  #[test]
  fn install_drops_source_app_visuals_without_a_backing_item() {
    let mut manager = ClipboardManager::new();
    manager.install(ClipboardLoad::Encrypted {
      image_discovery_status: ClipboardImageCleanupStatus::Idle,
      store: ClipboardStore::new([9; 32], unique_store_path()),
      state: Some(PersistedClipboardState {
        capture_status: ClipboardCaptureStatus::Active,
        groups: Vec::new(),
        image_source_name_migrated: true,
        items: Vec::new(),
        pending_image_blob_ids: BTreeSet::new(),
        retention: ClipboardRetention::Month,
        source_app_exclusions: Vec::new(),
        source_app_visuals: vec![ClipboardSourceAppVisual {
          color: None,
          icon_data_url: Some("data:image/png;base64,QUJD".to_string()),
          key: "com.example.expired".to_string(),
        }],
      }),
    });

    assert!(manager.source_app_visuals.is_empty());
  }

  #[test]
  fn retention_choice_bounds_pruning_and_persists() {
    let store_path = unique_store_path();
    let now = Utc::now();
    let mut manager = ready_manager();
    manager.items = vec![
      text_item(now - Duration::days(200), "old"),
      text_item(now - Duration::days(20), "recent"),
      text_item(now, "current"),
    ];
    manager.persistence =
      ClipboardPersistence::Encrypted(ClipboardStore::new([9; 32], store_path.clone()));

    manager.set_retention(ClipboardRetention::Year).unwrap();
    assert_eq!(manager.items.len(), 3);
    assert!(!manager.prune_expired(now).unwrap());

    manager.set_retention(ClipboardRetention::Week).unwrap();
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].plain_text(), Some("current"));

    let persisted = ClipboardStore::new([9; 32], store_path.clone())
      .load()
      .unwrap()
      .unwrap();
    assert_eq!(persisted.retention, ClipboardRetention::Week);
    assert_eq!(persisted.items.len(), 1);

    std::fs::remove_file(store_path).unwrap();
  }

  #[test]
  fn frontend_retention_contract_matches_native_values() {
    let source = include_str!("../../src/clipboard/clipboard-types.ts");
    let list_prefix = "export const CLIPBOARD_RETENTIONS = ";
    let list_start = source
      .find(list_prefix)
      .unwrap_or_else(|| panic!("frontend contract has no retention list"));
    let list = &source[list_start + list_prefix.len()..];
    let list_end = list
      .find(" as const;")
      .unwrap_or_else(|| panic!("frontend retention list has no end"));
    let frontend_values = serde_json::from_str::<Vec<String>>(&list[..list_end])
      .unwrap_or_else(|error| panic!("frontend retention list is invalid: {error}"));
    let native_values = ClipboardRetention::ALL
      .iter()
      .map(|retention| {
        serde_json::to_value(retention)
          .unwrap()
          .as_str()
          .unwrap()
          .to_string()
      })
      .collect::<Vec<_>>();

    assert_eq!(frontend_values, native_values);
  }

  #[test]
  fn paused_capture_does_not_record_content() {
    let mut manager = ready_manager();
    manager
      .set_capture_status(ClipboardCaptureStatus::Paused)
      .unwrap();

    assert!(!capture(&mut manager, "ignored", None, Utc::now()));
    assert!(manager.items.is_empty());
  }

  #[test]
  fn clipboard_item_json_matches_the_frontend_contract() {
    let item = ClipboardItem::FormattedText {
      copied_at: Utc::now(),
      group_id: None,
      grouped_at: None,
      html: "<strong>formatted</strong>".to_string(),
      id: "item-id".to_string(),
      name: Some("Formatted note".to_string()),
      plain_text: "formatted".to_string(),
      retention_class: ClipboardItemRetentionClass::History,
      rtf: None,
      source_app: Some(ClipboardSourceApp {
        identifier: Some("com.apple.TextEdit".to_string()),
        name: "TextEdit".to_string(),
        page: None,
        visual_key: None,
      }),
    };

    let value = serde_json::to_value(item).unwrap();

    assert_eq!(value["type"], "formattedText");
    assert!(value.get("rtf").is_none());
    assert!(value.get("retentionClass").is_none());
    assert!(value.get("copiedAt").is_some());
    assert_eq!(value["plainText"], "formatted");
    assert_eq!(value["name"], "Formatted note");
    assert!(value.get("groupId").is_some());
    assert_eq!(value["sourceApp"]["identifier"], "com.apple.TextEdit");
    assert_eq!(value["sourceApp"]["name"], "TextEdit");
    assert!(value.get("copied_at").is_none());
    assert!(value.get("plain_text").is_none());
  }

  #[test]
  fn image_json_contains_metadata_but_never_payload_bytes() {
    let item = image_item("image-item", "blob-item", "checksum-item", 4);

    let value = serde_json::to_value(&item).unwrap();

    assert_eq!(value["type"], "image");
    assert_eq!(value["blobId"], "blob-item");
    assert_eq!(value["checksum"], "checksum-item");
    assert_eq!(value["byteSize"], 4);
    assert_eq!(value["width"], 3);
    assert_eq!(value["height"], 2);
    assert!(value.get("image").is_none());
    assert!(value.get("preview").is_none());

    let webview = serde_json::to_value(item.for_webview()).unwrap();
    assert_eq!(webview["type"], "image");
    assert_eq!(webview["byteSize"], 4);
    assert_eq!(webview["width"], 3);
    assert_eq!(webview["height"], 2);
    assert!(webview.get("blobId").is_none());
    assert!(webview.get("checksum").is_none());
    assert!(webview.get("image").is_none());
    assert!(webview.get("preview").is_none());
  }

  #[test]
  fn image_history_bytes_counts_each_blob_and_its_preview_once() {
    let items = vec![
      image_item("first", "shared-blob", "first-checksum", 12),
      image_item("second", "shared-blob", "second-checksum", 12),
      image_item("other", "other-blob", "other-checksum", 5),
    ];

    assert_eq!(
      image_history_bytes(&items),
      17 + 2 * MAX_ITEM_IMAGE_PREVIEW_BYTES
    );
  }

  #[test]
  fn image_history_pruning_removes_oldest_plain_images_but_keeps_organised_images() {
    let mut organised = image_item(
      "organised",
      "organised-blob",
      "organised-checksum",
      MAX_HISTORY_IMAGE_BYTES - 2 * MAX_ITEM_IMAGE_PREVIEW_BYTES - 2,
    );
    organised.set_group_id(Some("screenshots".to_string()), Utc::now());
    let newest = image_item("newest", "newest-blob", "newest-checksum", 1);
    let oldest = image_item(
      "oldest",
      "oldest-blob",
      "oldest-checksum",
      MAX_HISTORY_IMAGE_BYTES,
    );
    let mut items = vec![organised, newest, oldest];

    assert!(prune_image_history(&mut items));
    assert!(items.iter().any(|item| item.id() == "organised"));
    assert!(items.iter().any(|item| item.id() == "newest"));
    assert!(!items.iter().any(|item| item.id() == "oldest"));
  }

  #[test]
  fn image_history_pruning_never_evicts_organised_images() {
    let mut newest = image_item(
      "newest",
      "newest-blob",
      "newest-checksum",
      MAX_HISTORY_IMAGE_BYTES,
    );
    newest.set_group_id(Some("screenshots".to_string()), Utc::now());
    let mut oldest = image_item("oldest", "oldest-blob", "oldest-checksum", 1);
    oldest.set_name(Some("Older screenshot".to_string()));
    let mut items = vec![newest, oldest];

    assert!(!prune_image_history(&mut items));
    assert_eq!(items.len(), 2);
    assert!(items.iter().all(ClipboardItem::is_organised));
  }

  #[test]
  fn organised_images_do_not_starve_plain_image_capture_and_enforce_their_own_quota() {
    let mut manager = ready_manager();
    let mut organised = image_item(
      "organised",
      "organised-blob",
      "organised-checksum",
      MAX_HISTORY_IMAGE_BYTES - MAX_ITEM_IMAGE_PREVIEW_BYTES,
    );
    organised.set_group_id(Some("screenshots".to_string()), Utc::now());
    manager.items.push(organised.clone());

    let outcome = manager
      .capture(ClipboardCapture::Image(ClipboardImageCapture {
        checksum: "new-checksum".to_string(),
        copied_at: Utc::now(),
        height: 1,
        image: vec![1],
        preview: vec![1],
        source_app: None,
        source_app_visual: None,
        source_file_name: None,
        width: 1,
      }))
      .unwrap();

    assert_eq!(outcome, ClipboardCaptureOutcome::Captured);
    assert_eq!(manager.items.len(), 2);
    assert!(plain_image_history_bytes(&manager.items) <= MAX_HISTORY_IMAGE_BYTES);

    // Organising images past MAX_ORGANISED_IMAGE_BYTES is refused instead of
    // silently deleting existing kept clips.
    let mut quota_manager = ready_manager();
    let mut full = image_item(
      "full",
      "full-blob",
      "full-checksum",
      MAX_ORGANISED_IMAGE_BYTES - MAX_ITEM_IMAGE_PREVIEW_BYTES,
    );
    full.set_group_id(Some("screenshots".to_string()), Utc::now());
    let plain = image_item("plain", "plain-blob", "plain-checksum", 1);
    quota_manager.items = vec![plain, full];
    let error = quota_manager
      .set_item_name("plain", "Too much")
      .unwrap_err();
    assert_eq!(error, ORGANISED_IMAGE_QUOTA_ERROR);
    assert_eq!(quota_manager.items[0].name(), None);
    assert!(!quota_manager.items[0].is_organised());
  }

  #[test]
  fn a_marked_up_image_is_stored_beside_its_untouched_original() {
    let store = ClipboardStore::new([7; 32], unique_store_path());
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store);
    let capture = |checksum: &str, image: Vec<u8>| ClipboardImageCapture {
      checksum: checksum.to_string(),
      copied_at: Utc::now(),
      height: 1,
      image,
      preview: vec![4, 5],
      source_app: None,
      source_app_visual: None,
      source_file_name: None,
      width: 1,
    };
    manager
      .capture(ClipboardCapture::Image(capture("original", vec![1, 2, 3])))
      .unwrap();
    let original_id = manager.items[0].id().to_string();
    let rename = || ClipboardEditorNameUpdate::Set {
      value: "Marked".to_string(),
    };

    assert!(
      manager
        .save_marked_up_image(
          &original_id,
          rename(),
          Some("missing-group".to_string()),
          capture("refused", vec![9]),
        )
        .is_err()
    );
    assert_eq!(manager.items.len(), 1);
    assert!(
      !manager
        .save_marked_up_image("gone", rename(), None, capture("gone", vec![9]))
        .unwrap()
    );
    assert!(
      manager
        .save_marked_up_image(
          &original_id,
          rename(),
          None,
          capture("marked", vec![6, 7, 8]),
        )
        .unwrap()
    );

    let [marked, original] = manager.items.as_slice() else {
      panic!("expected the marked-up clip and its original");
    };
    assert_eq!(marked.name(), Some("Marked"));
    assert_eq!(original.id(), original_id);
    assert_eq!(original.name(), None);
    let bytes = |id: &str| manager.image(id).unwrap().load().unwrap();
    assert_eq!(bytes(marked.id()), vec![6, 7, 8]);
    assert_eq!(bytes(&original_id), vec![1, 2, 3]);
  }

  #[test]
  fn each_picture_is_searched_by_the_words_read_in_it() {
    let store = ClipboardStore::new([7; 32], unique_store_path());
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store.clone());
    let capture = |checksum: &str, image: Vec<u8>| ClipboardImageCapture {
      checksum: checksum.to_string(),
      copied_at: Utc::now(),
      height: 1,
      image,
      preview: vec![4, 5],
      source_app: None,
      source_app_visual: None,
      source_file_name: None,
      width: 1,
    };
    let unread = |manager: &ClipboardManager, skipped: &HashSet<String>| {
      manager
        .next_unread_image(skipped)
        .map(|(checksum, image)| (checksum, image.unwrap().load().unwrap()))
    };
    let words = |item: &ClipboardItem| {
      serde_json::to_value(item.for_webview()).unwrap()["imageText"].clone()
    };
    let none = HashSet::new();
    manager
      .capture(ClipboardCapture::Image(capture("original", vec![1, 2, 3])))
      .unwrap();
    assert_eq!(
      unread(&manager, &none),
      Some(("original".to_string(), vec![1, 2, 3]))
    );
    assert_eq!(words(&manager.items[0]), serde_json::Value::Null);
    let revision = manager.revision;
    assert!(
      manager
        .set_image_text("original", " IBAN CZ65 0800\n")
        .unwrap()
    );
    assert_eq!(manager.revision, revision);
    let caller = ClipboardCaller::for_test();
    assert_eq!(
      words(
        &manager
          .item_for_webview(manager.items[0].id(), &caller)
          .unwrap()
      ),
      serde_json::Value::Null
    );
    assert_eq!(unread(&manager, &none), None);

    // A marked-up copy never inherits words its marks may cover.
    let original_id = manager.items[0].id().to_string();
    manager
      .save_marked_up_image(
        &original_id,
        ClipboardEditorNameUpdate::Preserve,
        None,
        capture("marked", vec![6, 7, 8]),
      )
      .unwrap();
    assert_eq!(words(&manager.items[0]), serde_json::Value::Null);
    assert_eq!(words(&manager.items[1]), "IBAN CZ65 0800");
    assert_eq!(
      unread(&manager, &none),
      Some(("marked".to_string(), vec![6, 7, 8]))
    );
    assert_eq!(
      unread(&manager, &HashSet::from(["marked".to_string()])),
      None
    );
    // A picture without words counts as read.
    assert!(manager.set_image_text("marked", "").unwrap());
    assert_eq!(unread(&manager, &none), None);

    let stored = store.load().unwrap().unwrap();
    assert_eq!(words(&stored.items[1]), "IBAN CZ65 0800");

    // The same picture copied again keeps its words, also after a restart.
    manager
      .capture(ClipboardCapture::Image(capture("original", vec![1, 2, 3])))
      .unwrap();
    assert_eq!(words(&manager.items[0]), "IBAN CZ65 0800");
    let stored = store.load().unwrap().unwrap();
    assert_eq!(words(&stored.items[0]), "IBAN CZ65 0800");

    // Words read after the picture was deleted are dropped.
    manager.items.clear();
    assert!(!manager.set_image_text("original", "IBAN").unwrap());
  }

  #[test]
  fn picture_words_are_bounded_at_a_character() {
    let long = "č".repeat(MAX_IMAGE_TEXT_BYTES);
    let kept = bounded_image_text(&long);
    assert_eq!(kept.len(), MAX_IMAGE_TEXT_BYTES);
    assert_eq!(
      bounded_image_text(&format!("a{long}")).len(),
      kept.len() - 1
    );
  }

  #[test]
  fn room_for_a_marked_up_image_never_comes_from_its_original() {
    let mut manager = ready_manager();
    manager
      .items
      .push(image_item("newer", "newer-blob", "newer-checksum", 1));
    manager.items.push(image_item(
      "original",
      "original-blob",
      "original-checksum",
      MAX_HISTORY_IMAGE_BYTES - 2 * MAX_ITEM_IMAGE_PREVIEW_BYTES - 1,
    ));

    assert!(
      manager
        .save_marked_up_image(
          "original",
          ClipboardEditorNameUpdate::Preserve,
          None,
          ClipboardImageCapture {
            checksum: "marked".to_string(),
            copied_at: Utc::now(),
            height: 1,
            image: vec![1],
            preview: vec![1],
            source_app: None,
            source_app_visual: None,
            source_file_name: None,
            width: 1,
          },
        )
        .unwrap()
    );

    assert!(manager.items.iter().any(|item| item.id() == "original"));
    assert!(manager.items.iter().all(|item| item.id() != "newer"));
  }

  #[test]
  fn copied_image_files_stay_plain_history_and_bounded_on_disk() {
    let store_path = unique_store_path();
    let store = ClipboardStore::new([7; 32], store_path.clone());
    let mut manager = ready_manager();
    manager.persistence = ClipboardPersistence::Encrypted(store);
    let now = Utc::now();

    // Capture a plain image, then re-copy it with a filename: it must remain plain.
    manager
      .capture(ClipboardCapture::Image(ClipboardImageCapture {
        checksum: "recopy-checksum".to_string(),
        copied_at: now,
        height: 1,
        image: vec![1, 2, 3],
        preview: vec![4, 5],
        source_app: None,
        source_app_visual: None,
        source_file_name: None,
        width: 1,
      }))
      .unwrap();
    manager
      .capture(ClipboardCapture::Image(ClipboardImageCapture {
        checksum: "recopy-checksum".to_string(),
        copied_at: now + Duration::seconds(1),
        height: 1,
        image: vec![1, 2, 3],
        preview: vec![4, 5],
        source_app: None,
        source_app_visual: None,
        source_file_name: bounded_item_name("Screenshot 2026-12-13"),
        width: 1,
      }))
      .unwrap();
    assert_eq!(manager.items.len(), 1);
    assert!(!manager.items[0].is_organised());
    assert_eq!(
      manager.items[0].source_file_name(),
      Some("Screenshot 2026-12-13")
    );
    assert_eq!(
      manager.items[0].for_webview().name(),
      Some("Screenshot 2026-12-13")
    );

    // Clearing the filename label in the editor removes `source_file_name`.
    let recopied_id = manager.items[0].id().to_string();
    assert!(
      manager
        .save_editor_item(
          &recopied_id,
          ClipboardEditorNameUpdate::Set {
            value: String::new(),
          },
          None,
          None,
        )
        .unwrap()
    );
    assert_eq!(manager.items[0].source_file_name(), None);
    assert_eq!(manager.items[0].for_webview().name(), None);
    assert!(!manager.items[0].is_organised());

    // Capturing > MAX_HISTORY_ITEMS file-copied images must stay bounded at
    // MAX_HISTORY_ITEMS and leave no orphaned blobs on disk.
    for index in 0..(MAX_HISTORY_ITEMS + 15) {
      let bytes = index.to_le_bytes().to_vec();
      let checksum = hex::encode(Sha256::digest(&bytes));
      manager
        .capture(ClipboardCapture::Image(ClipboardImageCapture {
          checksum,
          copied_at: now + Duration::seconds(index as i64 + 2),
          height: 1,
          image: bytes,
          preview: vec![1],
          source_app: None,
          source_app_visual: None,
          source_file_name: bounded_item_name(&format!("Screenshot-{index}")),
          width: 1,
        }))
        .unwrap();
    }
    assert_eq!(manager.items.len(), MAX_HISTORY_ITEMS);
    assert!(manager.items.iter().all(|item| !item.is_organised()));
    assert!(plain_image_history_bytes(&manager.items) <= MAX_HISTORY_IMAGE_BYTES);
    let image_files = std::fs::read_dir(store_path.with_extension("images"))
      .unwrap()
      .count();
    assert_eq!(image_files, MAX_HISTORY_ITEMS * 2);
    ClipboardStore::remove(&store_path).unwrap();
  }

  #[test]
  fn legacy_image_source_name_migration_demotes_only_ungrouped_history_images_once() {
    let mut ungrouped = image_item("ungrouped", "b1", "c1", 10);
    ungrouped.set_name(Some("CleanShot 2026-12-13".to_string()));
    let mut grouped = image_item("grouped", "b2", "c2", 10);
    grouped.set_name(Some("Exhibit B".to_string()));
    grouped.set_group_id(Some("group-1".to_string()), Utc::now());
    let mut kept = image_item("kept", "b3", "c3", 10);
    kept.set_name(Some("Retained scan".to_string()));
    kept.set_retention_class(ClipboardItemRetentionClass::Kept);

    let mut state = PersistedClipboardState {
      capture_status: ClipboardCaptureStatus::Active,
      groups: Vec::new(),
      image_source_name_migrated: false,
      items: vec![ungrouped, grouped, kept],
      pending_image_blob_ids: BTreeSet::new(),
      retention: ClipboardRetention::Month,
      source_app_exclusions: Vec::new(),
      source_app_visuals: Vec::new(),
    };

    assert!(migrate_legacy_image_source_names(&mut state));
    assert!(state.image_source_name_migrated);
    assert_eq!(state.items[0].name(), None);
    assert_eq!(
      state.items[0].source_file_name(),
      Some("CleanShot 2026-12-13")
    );
    assert!(!state.items[0].is_organised());
    assert_eq!(state.items[1].name(), Some("Exhibit B"));
    assert!(state.items[1].is_organised());
    assert_eq!(state.items[2].name(), Some("Retained scan"));
    assert!(state.items[2].is_organised());

    // After migration, an explicit user rename on an ungrouped image stays protected
    // across future restarts.
    state.items[0].set_name(Some("User label".to_string()));
    assert!(!migrate_legacy_image_source_names(&mut state));
    assert_eq!(state.items[0].name(), Some("User label"));
    assert!(state.items[0].is_organised());
  }

  #[test]
  fn recapturing_an_image_reuses_its_blob_and_preserves_metadata() {
    let mut manager = ready_manager();
    let copied_at = Utc::now();
    let capture_image = |copied_at| {
      ClipboardCapture::Image(ClipboardImageCapture {
        checksum: "same-checksum".to_string(),
        copied_at,
        height: 2,
        image: vec![0x89, 0x50, 0x4e, 0x47],
        preview: vec![0x89, 0x50, 0x4e, 0x47],
        source_app: None,
        source_app_visual: None,
        source_file_name: None,
        width: 3,
      })
    };

    assert_eq!(
      manager.capture(capture_image(copied_at)).unwrap(),
      ClipboardCaptureOutcome::Captured
    );
    let original_id = manager.items[0].id().to_string();
    let original_blob_id = manager.items[0].image_blob_id().unwrap().to_string();
    manager.items[0].set_name(Some("Pinned screenshot".to_string()));
    manager.items[0].set_group_id(Some("screenshots".to_string()), Utc::now());

    assert_eq!(
      manager
        .capture(capture_image(copied_at + Duration::minutes(1)))
        .unwrap(),
      ClipboardCaptureOutcome::Captured
    );
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].id(), original_id);
    assert_eq!(
      manager.items[0].image_blob_id(),
      Some(original_blob_id.as_str())
    );
    assert_eq!(manager.items[0].name(), Some("Pinned screenshot"));
    assert_eq!(manager.items[0].group_id(), Some("screenshots"));
    assert!(manager.items[0].image_payload().is_some());
  }

  #[test]
  fn image_items_cannot_enter_the_text_editor_update_path() {
    let item = image_item("image", "image-blob", "image-checksum", 4);
    let mut manager = ready_manager();
    manager.items.push(item.clone());

    assert_eq!(
      manager.update_item("image", "replacement", None, None),
      Err("clipboard image cannot be edited as text".to_string())
    );
    assert_eq!(manager.items, vec![item]);
  }

  #[test]
  fn editor_save_names_regroups_and_rewrites_a_text_clip_together() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "old", None, Utc::now()));
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#34d399").unwrap(),
        None,
      )
      .unwrap();
    let item_id = manager.items[0].id().to_string();

    assert!(
      manager
        .save_editor_item(
          &item_id,
          ClipboardEditorNameUpdate::Set {
            value: "  K 21/24  ".to_string()
          },
          Some(group_id.clone()),
          Some(("new", None)),
        )
        .unwrap()
    );
    assert_eq!(manager.items[0].name(), Some("K 21/24"));
    assert_eq!(manager.items[0].group_id(), Some(group_id.as_str()));
    assert_eq!(manager.items[0].plain_text(), Some("new"));

    // Clearing the field unnames the clip.
    assert!(
      manager
        .save_editor_item(
          &item_id,
          ClipboardEditorNameUpdate::Set {
            value: " ".to_string()
          },
          None,
          Some(("new", None))
        )
        .unwrap()
    );
    assert_eq!(manager.items[0].name(), None);
    assert_eq!(manager.items[0].group_id(), None);
  }

  #[test]
  fn editor_save_moves_an_edited_clip_to_the_front_and_keeps_a_filed_one_in_place() {
    let now = Utc::now();
    let mut manager = ready_manager();
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#34d399").unwrap(),
        None,
      )
      .unwrap();
    let newest = text_item(now - Duration::minutes(1), "newest");
    let older = text_item(now - Duration::hours(2), "older");
    let newest_id = newest.id().to_string();
    let older_id = older.id().to_string();
    manager.items = vec![newest, older];
    let save = |manager: &mut ClipboardManager,
                name: ClipboardEditorNameUpdate,
                group_id: Option<String>,
                text: &str| {
      assert!(
        manager
          .save_editor_item(&older_id, name, group_id, Some((text, None)))
          .unwrap()
      );
    };
    let order = |manager: &ClipboardManager| {
      manager
        .items
        .iter()
        .map(|item| item.id().to_string())
        .collect::<Vec<_>>()
    };

    // Filing it, or saving it unchanged, is not an edit.
    save(
      &mut manager,
      ClipboardEditorNameUpdate::Preserve,
      Some(group_id.clone()),
      "older",
    );
    save(
      &mut manager,
      ClipboardEditorNameUpdate::Set {
        value: String::new(),
      },
      Some(group_id.clone()),
      "older",
    );
    assert_eq!(order(&manager), [newest_id.clone(), older_id.clone()]);
    assert_eq!(manager.items[1].copied_at(), now - Duration::hours(2));

    save(
      &mut manager,
      ClipboardEditorNameUpdate::Preserve,
      Some(group_id.clone()),
      "older, revised",
    );
    assert_eq!(order(&manager), [older_id.clone(), newest_id.clone()]);
    let edited_at = manager.items[0].copied_at();
    assert!(edited_at >= now);
    assert_eq!(manager.items[0].plain_text(), Some("older, revised"));

    // A rename is an edit too.
    manager.items.swap(0, 1);
    save(
      &mut manager,
      ClipboardEditorNameUpdate::Set {
        value: "Clause 4".to_string(),
      },
      Some(group_id),
      "older, revised",
    );
    assert_eq!(order(&manager), [older_id, newest_id]);
    assert!(manager.items[0].copied_at() >= edited_at);
  }

  #[test]
  fn editor_save_names_an_image_without_text() {
    let item = image_item("image", "image-blob", "image-checksum", 4);
    let mut manager = ready_manager();
    manager.items.push(item);

    assert!(
      manager
        .save_editor_item(
          "image",
          ClipboardEditorNameUpdate::Set {
            value: "Signature page".to_string()
          },
          None,
          None
        )
        .unwrap()
    );
    assert_eq!(manager.items[0].name(), Some("Signature page"));
    assert_eq!(
      manager.save_editor_item(
        "image",
        ClipboardEditorNameUpdate::Set {
          value: "Other".to_string()
        },
        None,
        Some(("text", None))
      ),
      Err("clipboard image cannot be edited as text".to_string())
    );
    assert_eq!(manager.items[0].name(), Some("Signature page"));
  }

  #[test]
  fn editor_save_with_an_invalid_part_changes_nothing() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "old", None, Utc::now()));
    let item_id = manager.items[0].id().to_string();
    let before = manager.items.clone();

    assert_eq!(
      manager.save_editor_item(
        &item_id,
        ClipboardEditorNameUpdate::Set {
          value: "界".repeat(MAX_ITEM_NAME_CHARACTERS + 1)
        },
        None,
        Some(("new", None)),
      ),
      Err("clipboard item name is invalid".to_string())
    );
    assert_eq!(
      manager.save_editor_item(
        &item_id,
        ClipboardEditorNameUpdate::Set {
          value: "Name".to_string()
        },
        None,
        None
      ),
      Err("clipboard item text is invalid".to_string())
    );
    assert_eq!(
      manager.save_editor_item(
        &item_id,
        ClipboardEditorNameUpdate::Set {
          value: "Name".to_string()
        },
        Some("missing".to_string()),
        Some(("new", None)),
      ),
      Err("clipboard group does not exist".to_string())
    );
    assert_eq!(manager.items, before);
  }

  #[test]
  fn unrelated_editor_saves_preserve_names_changed_after_the_editor_loaded() {
    for item in [
      text_item(Utc::now(), "old"),
      image_item("image", "image-blob", "image-checksum", 4),
    ] {
      for external_name in ["Timeline rename", ""] {
        let mut manager = ready_manager();
        let item_id = item.id().to_string();
        manager.items.push(item.clone());
        assert!(
          manager
            .set_item_name(&item_id, "Editor initial name")
            .unwrap()
        );
        let group_id = manager
          .create_group(
            "Research",
            ClipboardGroupColor::parse("#34d399").unwrap(),
            None,
          )
          .unwrap();

        // A timeline rename wins even when its refresh has not reached the editor.
        assert!(manager.set_item_name(&item_id, external_name).unwrap());
        let text = match &item {
          ClipboardItem::Image { .. } => None,
          _ => Some(("Edited text", None)),
        };
        assert!(
          manager
            .save_editor_item(
              &item_id,
              ClipboardEditorNameUpdate::Preserve,
              Some(group_id.clone()),
              text
            )
            .unwrap()
        );
        let saved = manager
          .items
          .iter()
          .find(|saved| saved.id() == item_id)
          .unwrap();
        assert_eq!(
          saved.name(),
          (!external_name.is_empty()).then_some(external_name)
        );
        assert_eq!(saved.group_id(), Some(group_id.as_str()));
        if text.is_some() {
          assert_eq!(saved.plain_text(), Some("Edited text"));
        }
      }
    }
  }

  #[test]
  fn persisted_items_without_a_name_remain_readable() {
    let item = serde_json::from_value::<ClipboardItem>(serde_json::json!({
      "type": "text",
      "copiedAt": Utc::now(),
      "groupId": null,
      "id": "legacy-item",
      "plainText": "Legacy content",
      "sourceApp": null
    }))
    .unwrap();

    assert_eq!(item.name(), None);
  }

  #[test]
  fn creating_a_group_without_an_item_leaves_history_unchanged() {
    let mut manager = ready_manager();
    manager.items.push(text_item(Utc::now(), "unfiled"));
    let items_before = manager.items.clone();

    let group_id = manager
      .create_group("Research", ClipboardGroupColor::default(), None)
      .unwrap();

    assert_eq!(manager.groups.len(), 1);
    assert_eq!(manager.groups[0].id, group_id);
    assert_eq!(manager.groups[0].name, "Research");
    assert_eq!(manager.items, items_before);
  }

  #[test]
  fn creating_a_group_can_file_an_item_atomically() {
    let mut manager = ready_manager();
    manager.items.push(text_item(Utc::now(), "clause"));
    let item_id = manager.items[0].id().to_string();

    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#60a5fa").unwrap(),
        Some(&item_id),
      )
      .unwrap();

    assert_eq!(manager.groups.len(), 1);
    assert_eq!(manager.groups[0].id, group_id);
    assert_eq!(manager.items[0].group_id(), Some(group_id.as_str()));
    assert!(manager.items[0].grouped_at().is_some());
  }

  #[test]
  fn creating_a_group_for_a_missing_item_changes_nothing() {
    let mut manager = ready_manager();
    manager.items.push(text_item(Utc::now(), "clause"));
    let groups_before = manager.groups.clone();
    let items_before = manager.items.clone();

    assert_eq!(
      manager
        .create_group("Research", ClipboardGroupColor::default(), Some("missing"),),
      Err("clipboard item no longer exists".to_string())
    );
    assert_eq!(manager.groups, groups_before);
    assert_eq!(manager.items, items_before);
  }

  #[test]
  fn failed_group_creation_restores_the_group_and_item() {
    let store_path = unique_store_path();
    std::fs::create_dir_all(&store_path).unwrap();
    let mut manager = ready_manager();
    manager.items.push(text_item(Utc::now(), "clause"));
    let item_id = manager.items[0].id().to_string();
    let groups_before = manager.groups.clone();
    let items_before = manager.items.clone();
    manager.persistence =
      ClipboardPersistence::Encrypted(ClipboardStore::new([7; 32], store_path.clone()));

    assert!(
      manager
        .create_group("Research", ClipboardGroupColor::default(), Some(&item_id),)
        .is_err()
    );
    assert_eq!(manager.groups, groups_before);
    assert_eq!(manager.items, items_before);

    std::fs::remove_dir(store_path).unwrap();
  }

  #[test]
  fn deleting_a_group_can_preserve_its_clips() {
    let mut manager = ready_manager();
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#60a5fa").unwrap(),
        None,
      )
      .unwrap();
    let mut grouped = text_item(Utc::now() - Duration::days(400), "grouped");
    let grouped_id = grouped.id().to_string();
    grouped.set_group_id(Some(group_id.clone()), Utc::now());
    manager.items.push(grouped);

    assert!(
      manager
        .delete_group(&group_id, ClipboardGroupDeletionMode::KeepClips)
        .unwrap()
    );
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].group_id(), None);
    assert!(manager.set_item_group(&grouped_id, None).unwrap());
    assert!(!manager.prune_expired(Utc::now()).unwrap());

    let persisted = serde_json::to_value(&manager.items[0]).unwrap();
    assert_eq!(persisted["retentionClass"], "kept");
    let restored: ClipboardItem = serde_json::from_value(persisted).unwrap();
    assert!(restored.is_organised());

    let webview = serde_json::to_value(restored.for_webview()).unwrap();
    assert!(webview.get("retentionClass").is_none());
  }

  #[test]
  fn deleting_a_group_can_delete_its_clips() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "grouped", None, Utc::now()));
    assert!(capture(&mut manager, "ungrouped", None, Utc::now()));
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#60a5fa").unwrap(),
        None,
      )
      .unwrap();
    let grouped_id = manager.items[1].id().to_string();
    assert!(
      manager
        .set_item_group(&grouped_id, Some(group_id.clone()))
        .unwrap()
    );

    assert!(
      manager
        .delete_group(&group_id, ClipboardGroupDeletionMode::DeleteClips)
        .unwrap()
    );
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].plain_text(), Some("ungrouped"));
  }

  #[test]
  fn updating_a_group_trims_and_rejects_duplicate_names() {
    let mut manager = ready_manager();
    let research_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#60a5fa").unwrap(),
        None,
      )
      .unwrap();
    manager
      .create_group("Templates", ClipboardGroupColor::default(), None)
      .unwrap();
    let groups_before_duplicate = manager.groups.clone();
    assert_eq!(
      manager.create_group(" templates ", ClipboardGroupColor::default(), None),
      Err("clipboard group name already exists".to_string())
    );
    assert_eq!(manager.groups, groups_before_duplicate);
    let amber = ClipboardGroupColor::parse("#fbbf24").unwrap();

    assert!(
      manager
        .update_group(&research_id, "  Sources  ", amber.clone())
        .unwrap()
    );
    assert_eq!(manager.groups[0].name, "Sources");
    assert_eq!(manager.groups[0].color, amber);
    assert!(
      manager
        .update_group(&research_id, "templates", amber.clone())
        .is_err()
    );
    assert_eq!(manager.groups[0].name, "Sources");
    assert!(!manager.update_group("missing", "Sources", amber).unwrap());
  }

  #[test]
  fn moving_a_group_reorders_the_rail() {
    let mut manager = ready_manager();
    let ids: Vec<String> = ["Code", "Keys", "Prompts"]
      .into_iter()
      .map(|name| {
        manager
          .create_group(name, ClipboardGroupColor::default(), None)
          .unwrap()
      })
      .collect();
    let names = |groups: &[ClipboardGroup]| {
      groups
        .iter()
        .map(|group| group.name.clone())
        .collect::<Vec<_>>()
    };

    assert!(manager.move_group(&ids[2], 0).unwrap());
    assert_eq!(names(&manager.groups), ["Prompts", "Code", "Keys"]);
    assert!(manager.move_group(&ids[2], 99).unwrap());
    assert_eq!(names(&manager.groups), ["Code", "Keys", "Prompts"]);
    assert!(manager.move_group(&ids[0], 1).unwrap());
    assert_eq!(names(&manager.groups), ["Keys", "Code", "Prompts"]);
    assert!(manager.move_group(&ids[0], 1).unwrap());
    assert_eq!(names(&manager.groups), ["Keys", "Code", "Prompts"]);
    assert!(!manager.move_group("missing", 0).unwrap());
    assert_eq!(names(&manager.groups), ["Keys", "Code", "Prompts"]);
  }

  #[test]
  fn settings_snapshot_carries_settings_and_never_a_clip() {
    let mut manager = ready_manager();
    let clip_text = "Draft settlement figure for the client";
    manager.items.push(text_item(Utc::now(), clip_text));
    manager
      .create_group("Prompts", ClipboardGroupColor::default(), None)
      .unwrap();
    manager.set_retention(ClipboardRetention::Week).unwrap();
    manager
      .set_capture_status(ClipboardCaptureStatus::Paused)
      .unwrap();

    let full =
      serde_json::to_value(manager.snapshot(&ClipboardCaller::for_test())).unwrap();
    assert!(full.to_string().contains(clip_text));

    let settings = manager.settings_snapshot(&ClipboardSettingsCaller::for_test());
    assert_eq!(settings.revision, manager.revision);
    let json = serde_json::to_value(settings).unwrap();
    let mut keys = json
      .as_object()
      .unwrap()
      .keys()
      .cloned()
      .collect::<Vec<_>>();
    keys.sort();
    assert_eq!(
      keys,
      [
        "captureStatus",
        "encryptedHistory",
        "groupLimit",
        "groups",
        "retention",
        "revision",
        "screenCapture",
        "sourceAppExclusionLimit",
        "sourceAppExclusions",
      ]
    );
    assert!(!json.to_string().contains(clip_text));
    assert_eq!(json["retention"], "week");
    assert_eq!(json["captureStatus"], "paused");
    assert_eq!(json["encryptedHistory"], false);
    let store = ClipboardStore::new([7; 32], temp_test_path("settings"));
    manager.persistence = ClipboardPersistence::Encrypted(store);
    assert!(
      manager
        .settings_snapshot(&ClipboardSettingsCaller::for_test())
        .encrypted_history
    );
    assert_eq!(json["groupLimit"], MAX_GROUPS);
    assert_eq!(json["groups"][0]["name"], "Prompts");
    assert_eq!(json["sourceAppExclusionLimit"], MAX_CAPTURE_EXCLUSIONS);
  }

  #[test]
  fn group_count_and_names_are_bounded() {
    let mut manager = ready_manager();
    for index in 0..MAX_GROUPS {
      manager
        .create_group(
          &format!("Group {index}"),
          ClipboardGroupColor::default(),
          None,
        )
        .unwrap();
    }

    assert!(
      manager
        .create_group("One too many", ClipboardGroupColor::default(), None)
        .is_err()
    );

    let snapshot = manager.snapshot(&ClipboardCaller::for_test());
    assert_eq!(snapshot.group_limit, MAX_GROUPS);
    let snapshot_json = serde_json::to_value(snapshot).unwrap();
    assert_eq!(snapshot_json["groupLimit"], MAX_GROUPS);

    let persisted = PersistedClipboardState {
      capture_status: manager.capture_status,
      groups: manager.groups.clone(),
      image_source_name_migrated: manager.image_source_name_migrated,
      items: manager.items.clone(),
      pending_image_blob_ids: manager.pending_image_blob_ids.clone(),
      retention: manager.retention,
      source_app_exclusions: manager.source_app_exclusions.clone(),
      source_app_visuals: Vec::new(),
    };
    let persisted_json = serde_json::to_value(persisted).unwrap();
    assert!(persisted_json.get("groupLimit").is_none());

    let mut manager = ready_manager();
    assert!(
      manager
        .create_group(
          &"x".repeat(MAX_GROUP_NAME_CHARACTERS + 1),
          ClipboardGroupColor::default(),
          None,
        )
        .is_err()
    );
  }

  #[test]
  fn group_name_limit_counts_unicode_characters() {
    let mut manager = ready_manager();
    let international_name = "界".repeat(MAX_GROUP_NAME_CHARACTERS);

    assert!(
      manager
        .create_group(
          &international_name,
          ClipboardGroupColor::parse("#60a5fa").unwrap(),
          None,
        )
        .is_ok()
    );
    assert!(
      manager
        .create_group(
          &format!("{international_name}界"),
          ClipboardGroupColor::parse("#60a5fa").unwrap(),
          None,
        )
        .is_err()
    );
  }

  #[test]
  fn persisted_groups_without_a_color_take_the_default_accent() {
    let group: ClipboardGroup = serde_json::from_value(serde_json::json!({
      "id": "legacy-group",
      "name": "Legacy"
    }))
    .unwrap();

    assert_eq!(group.color, ClipboardGroupColor::default());
    assert_eq!(serde_json::to_value(group).unwrap()["color"], "#a3a3a3");
  }

  #[test]
  fn group_colors_parse_hex_and_reject_everything_else() {
    assert_eq!(
      ClipboardGroupColor::parse("  #FBBF24  ").unwrap().as_str(),
      "#fbbf24"
    );
    for invalid in ["fbbf24", "#fff", "#gggggg", "red", ""] {
      assert!(ClipboardGroupColor::parse(invalid).is_err());
    }
  }

  #[test]
  fn group_colors_round_trip_and_read_legacy_names() {
    let group = ClipboardGroup {
      color: ClipboardGroupColor::parse("#a78bfa").unwrap(),
      id: "group-1".to_string(),
      name: "Research".to_string(),
    };
    let persisted = serde_json::to_value(&group).unwrap();

    assert_eq!(persisted["color"], "#a78bfa");
    assert_eq!(
      serde_json::from_value::<ClipboardGroup>(persisted).unwrap(),
      group
    );

    let legacy: ClipboardGroup = serde_json::from_value(serde_json::json!({
      "color": "blue",
      "id": "legacy-group",
      "name": "Legacy"
    }))
    .unwrap();

    assert_eq!(legacy.color.as_str(), "#60a5fa");
    assert!(
      serde_json::from_value::<ClipboardGroup>(serde_json::json!({
        "color": "chartreuse",
        "id": "legacy-group",
        "name": "Legacy"
      }))
      .is_err()
    );
  }

  #[test]
  fn recopying_grouped_content_keeps_its_group() {
    let now = Utc::now();
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "grouped", None, now));
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#34d399").unwrap(),
        None,
      )
      .unwrap();
    let item_id = manager.items[0].id().to_string();
    manager
      .update_item(&item_id, "grouped", None, Some(group_id.clone()))
      .unwrap();

    let grouped_at = manager.items[0].grouped_at();
    assert!(grouped_at.is_some());

    assert!(capture(&mut manager, "grouped", None, now));

    assert_eq!(manager.items[0].group_id(), Some(group_id.as_str()));
    assert_eq!(manager.items[0].grouped_at(), grouped_at);
  }

  #[test]
  fn grouping_stamps_the_join_time_and_ungrouping_clears_it() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "clause", None, Utc::now()));
    let group_id = manager
      .create_group(
        "Research",
        ClipboardGroupColor::parse("#34d399").unwrap(),
        None,
      )
      .unwrap();
    let item_id = manager.items[0].id().to_string();

    assert!(manager.set_item_group(&item_id, Some(group_id)).unwrap());
    let joined = manager.items[0].grouped_at().unwrap();
    assert!(joined <= Utc::now());
    // Copying the clip again refreshes its timeline position, not its place
    // in the group.
    assert!(manager.touch_item(&item_id, Utc::now()).unwrap());
    assert_eq!(manager.items[0].grouped_at(), Some(joined));

    assert!(manager.set_item_group(&item_id, None).unwrap());
    assert_eq!(manager.items[0].grouped_at(), None);
  }

  #[test]
  fn editing_formatted_text_produces_a_consistent_plain_text_item() {
    let mut manager = ready_manager();
    assert!(capture(
      &mut manager,
      "old",
      Some("<strong>old</strong>"),
      Utc::now(),
    ));
    let item_id = manager.items[0].id().to_string();

    assert!(manager.update_item(&item_id, "new", None, None).unwrap());
    assert!(matches!(manager.items[0], ClipboardItem::Text { .. }));
    assert_eq!(manager.items[0].plain_text(), Some("new"));
  }

  #[test]
  fn editing_formatted_text_preserves_safe_formatting() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "old", None, Utc::now()));
    let item_id = manager.items[0].id().to_string();

    assert!(
      manager
        .update_item(
          &item_id,
          "new",
          Some("<strong>new</strong><script>ignored()</script>"),
          None,
        )
        .unwrap()
    );

    let ClipboardItem::FormattedText { html, .. } = &manager.items[0] else {
      panic!("formatted edit should produce formatted clipboard content");
    };
    assert_eq!(html, "<strong>new</strong>");
  }

  #[test]
  fn captured_rtf_is_persisted_but_never_sent_to_the_webview() {
    let mut manager = ready_manager();
    assert!(capture_with_rtf(&mut manager, Some("<b>Clause</b>")));

    assert_eq!(manager.items[0].rtf(), Some(WORD_RTF));
    let persisted = serde_json::to_value(&manager.items[0]).unwrap();
    assert_eq!(persisted["rtf"], WORD_RTF);
    assert_eq!(
      manager.snapshot(&ClipboardCaller::for_test()).items[0].rtf(),
      None
    );
    let item_id = manager.items[0].id().to_string();
    assert_eq!(manager.item(&item_id).unwrap().for_webview().rtf(), None);
  }

  #[test]
  fn rtf_is_dropped_without_formatting_worth_keeping() {
    let mut manager = ready_manager();
    assert!(capture_with_rtf(&mut manager, None));

    assert!(matches!(manager.items[0], ClipboardItem::Text { .. }));
  }

  #[test]
  fn editing_a_clip_drops_its_rtf_while_metadata_edits_keep_it() {
    let mut manager = ready_manager();
    assert!(capture_with_rtf(&mut manager, Some("<b>Clause</b>")));
    let item_id = manager.items[0].id().to_string();

    assert!(
      manager
        .update_item(&item_id, "Clause", Some("<b>Clause</b>"), None)
        .unwrap()
    );
    assert_eq!(manager.items[0].rtf(), Some(WORD_RTF));

    assert!(
      manager
        .update_item(&item_id, "Clause", Some("<b>Clause</b><i>!</i>"), None)
        .unwrap()
    );
    assert_eq!(manager.items[0].rtf(), None);
  }

  #[test]
  fn recapturing_the_same_content_refreshes_its_rtf() {
    let mut manager = ready_manager();
    assert!(capture(
      &mut manager,
      "Clause",
      Some("<b>Clause</b>"),
      Utc::now()
    ));
    assert_eq!(manager.items[0].rtf(), None);

    assert!(capture_with_rtf(&mut manager, Some("<b>Clause</b>")));
    assert_eq!(manager.items.len(), 1);
    assert_eq!(manager.items[0].rtf(), Some(WORD_RTF));
  }

  #[test]
  fn a_dictation_is_kept_at_the_front_labelled_as_a_dictation() {
    let mut manager = ready_manager();
    assert!(capture(&mut manager, "Copied clause", None, Utc::now()));
    let revision = manager.revision;

    assert!(
      manager
        .keep_dictation(
          " Lhůta je 24 dní.\nKonec. ",
          Some("com.microsoft.Word"),
          Utc::now()
        )
        .unwrap()
    );
    assert_eq!(manager.items.len(), 2);
    assert_eq!(
      manager.items[0].plain_text(),
      Some("Lhůta je 24 dní.\nKonec.")
    );
    assert_eq!(manager.items[0].origin(), ClipboardItemOrigin::Dictation);
    assert!(manager.items[0].source_app().is_none());
    assert_eq!(manager.items[1].origin(), ClipboardItemOrigin::Copied);
    assert!(manager.revision > revision);

    // The window sees the label on the dictation and on nothing else.
    let items =
      serde_json::to_value(manager.snapshot(&ClipboardCaller::for_test()).items)
        .unwrap();
    assert_eq!(items[0]["origin"], "dictation");
    assert_eq!(items[0]["type"], "text");
    assert!(items[1].get("origin").is_none());
  }

  #[test]
  fn a_dictation_already_in_history_moves_to_the_front_under_its_id() {
    let mut manager = ready_manager();
    assert!(manager.keep_dictation("Ano.", None, Utc::now()).unwrap());
    let id = manager.items[0].id().to_string();
    assert!(capture(&mut manager, "Copied clause", None, Utc::now()));

    assert!(manager.keep_dictation("Ano.", None, Utc::now()).unwrap());
    assert_eq!(manager.items.len(), 2);
    assert_eq!(manager.items[0].id(), id);
    assert_eq!(manager.items[0].origin(), ClipboardItemOrigin::Dictation);
  }

  #[test]
  fn history_holds_a_kept_dictation_until_it_is_deleted_paused_or_copied_over() {
    let mut manager = ready_manager();
    assert!(manager.keep_dictation("Ano.", None, Utc::now()).unwrap());
    let id = manager.items[0].id().to_string();
    assert!(manager.holds_dictation(&id));
    assert!(!manager.holds_dictation("another"));

    manager
      .set_capture_status(ClipboardCaptureStatus::Paused)
      .unwrap();
    assert!(!manager.holds_dictation(&id));
    manager
      .set_capture_status(ClipboardCaptureStatus::Active)
      .unwrap();
    assert!(manager.holds_dictation(&id));

    assert!(manager.delete_item(&id).unwrap());
    assert!(!manager.holds_dictation(&id));

    // A copy of the same text is a clip, not the dictation.
    assert!(capture(&mut manager, "Ano.", None, Utc::now()));
    let copied = manager.items[0].id().to_string();
    assert!(!manager.holds_dictation(&copied));
  }

  #[test]
  fn a_dictation_is_not_kept_while_history_is_paused_or_for_a_left_out_app() {
    let mut manager = ready_manager();
    manager
      .set_capture_status(ClipboardCaptureStatus::Paused)
      .unwrap();
    assert!(!manager.keep_dictation("Ano.", None, Utc::now()).unwrap());
    assert!(manager.items.is_empty());

    manager
      .set_capture_status(ClipboardCaptureStatus::Active)
      .unwrap();
    manager
      .source_app_exclusions
      .push(AppExclusion::new("com.example.Vault", "Vault").unwrap());
    assert!(
      !manager
        .keep_dictation("Ano.", Some("com.example.vault"), Utc::now())
        .unwrap()
    );
    assert!(!manager.keep_dictation("  \n ", None, Utc::now()).unwrap());
    let oversized = "x".repeat(MAX_ITEM_TEXT_BYTES + 1);
    assert!(
      !manager
        .keep_dictation(&oversized, None, Utc::now())
        .unwrap()
    );
    assert!(manager.items.is_empty());
  }

  #[test]
  fn a_dictation_is_not_kept_before_history_has_loaded() {
    let mut manager = ClipboardManager::new();
    assert!(manager.keep_dictation("Ano.", None, Utc::now()).is_err());
    assert!(manager.items.is_empty());
  }

  #[test]
  fn an_edited_dictation_stays_labelled_while_it_stays_plain_text() {
    let mut manager = ready_manager();
    assert!(manager.keep_dictation("Ano.", None, Utc::now()).unwrap());
    let id = manager.items[0].id().to_string();
    let mut item = manager.items[0].clone();
    item.replace_content("Ano, souhlasím.".to_string(), None);
    assert_eq!(item.origin(), ClipboardItemOrigin::Dictation);
    assert_eq!(
      item.duplicate_at(Utc::now()).origin(),
      ClipboardItemOrigin::Dictation
    );
    assert_eq!(item.for_webview().origin(), ClipboardItemOrigin::Dictation);
    assert_eq!(item.id(), id);
  }

  /// Text one byte past the editable maximum, ending in a multi-byte
  /// character that straddles the preview boundary.
  fn long_text() -> String {
    let mut text = "x".repeat(MAX_ITEM_TEXT_BYTES - 1);
    text.push('č');
    text
  }

  fn long_capture(plain_text: &str, copied_at: DateTime<Utc>) -> ClipboardCapture {
    ClipboardCapture::Text(ClipboardTextCapture {
      copied_at,
      html: Some("<b>log</b>".to_string()),
      plain_text: plain_text.to_string(),
      rtf: Some("{\\rtf1 log}".to_string()),
      source_app: None,
      source_app_visual: None,
    })
  }

  #[test]
  fn a_long_copy_is_kept_whole_as_plain_text_and_the_window_gets_a_preview() {
    let mut manager = ready_manager();
    let text = long_text();
    assert!(matches!(
      manager.capture(long_capture(&text, Utc::now())),
      Ok(ClipboardCaptureOutcome::Captured)
    ));
    let item = &manager.items[0];
    assert!(matches!(item, ClipboardItem::Text { .. }));
    assert_eq!(item.plain_text(), Some(text.as_str()));
    assert!(item.is_large_text());

    let ClipboardItem::Text {
      full_byte_size,
      plain_text,
      ..
    } = item.for_webview()
    else {
      panic!("a long clip reaches the window as text");
    };
    assert_eq!(full_byte_size, Some(text.len()));
    assert_eq!(plain_text, "x".repeat(MAX_ITEM_TEXT_BYTES - 1));
    let json = serde_json::to_value(item.for_webview()).unwrap();
    assert_eq!(json["fullByteSize"], text.len());
    assert!(
      serde_json::to_value(item)
        .unwrap()
        .get("fullByteSize")
        .is_none()
    );
  }

  #[test]
  fn a_short_copy_reaches_the_window_whole_without_a_size() {
    let item = text_item(Utc::now(), &"x".repeat(MAX_ITEM_TEXT_BYTES));
    assert!(!item.is_large_text());
    let json = serde_json::to_value(item.for_webview()).unwrap();
    assert!(json.get("fullByteSize").is_none());
    assert_eq!(
      json["plainText"].as_str().map(str::len),
      Some(MAX_ITEM_TEXT_BYTES)
    );
  }

  #[test]
  fn a_copy_past_the_long_clip_maximum_is_not_kept() {
    let mut manager = ready_manager();
    let text = "x".repeat(MAX_LARGE_ITEM_TEXT_BYTES + 1);
    assert!(matches!(
      manager.capture(long_capture(&text, Utc::now())),
      Ok(ClipboardCaptureOutcome::Ignored)
    ));
    assert!(manager.items.is_empty());
  }

  #[test]
  fn a_long_clip_leaves_history_after_a_day_unless_kept() {
    let now = Utc::now();
    let day_ago =
      now - Duration::hours(LARGE_TEXT_RETENTION_HOURS) - Duration::minutes(1);
    let short = text_item(day_ago, "short");
    let long = text_item(day_ago, &long_text());
    let mut kept = text_item(day_ago, &long_text());
    kept.set_name(Some("Crash log".to_string()));
    let fresh = text_item(now, &long_text());
    let mut items = vec![fresh.clone(), short.clone(), long, kept.clone()];

    assert!(prune_items(&mut items, ClipboardRetention::Month, now));
    let ids: Vec<_> = items.iter().map(ClipboardItem::id).collect();
    assert_eq!(ids, [fresh.id(), short.id(), kept.id()]);
  }

  #[test]
  fn long_clips_have_their_own_budget_and_never_push_short_clips_out() {
    let now = Utc::now();
    let per_item = MAX_LARGE_ITEM_TEXT_BYTES;
    let count = MAX_HISTORY_LARGE_TEXT_BYTES / per_item + 1;
    let mut items: Vec<_> = (0..count)
      .map(|index| {
        text_item(
          now - Duration::seconds(i64::try_from(index).unwrap()),
          &"x".repeat(per_item),
        )
      })
      .collect();
    let short = text_item(now - Duration::hours(1), "short");
    items.push(short.clone());
    let oldest_long = items[count - 1].id().to_string();

    assert!(prune_items(&mut items, ClipboardRetention::Month, now));
    assert_eq!(items.len(), count);
    assert!(items.iter().all(|item| item.id() != oldest_long));
    assert!(items.iter().any(|item| item.id() == short.id()));
    let long_bytes: usize = items.iter().map(ClipboardItem::large_text_byte_len).sum();
    assert!(long_bytes <= MAX_HISTORY_LARGE_TEXT_BYTES);
  }

  #[test]
  fn many_small_long_clips_leave_before_short_clips_at_the_byte_cap() {
    let now = Utc::now();
    let long_len = MAX_ITEM_TEXT_BYTES + 1;
    let long_count = MAX_HISTORY_LARGE_TEXT_BYTES / long_len;
    let mut items: Vec<_> = (0..long_count)
      .map(|index| {
        text_item(
          now - Duration::seconds(i64::try_from(index).unwrap()),
          &"x".repeat(long_len),
        )
      })
      .collect();
    let shorts = [
      text_item(now - Duration::hours(1), &"s".repeat(40_000)),
      text_item(now - Duration::hours(2), &"t".repeat(40_000)),
    ];
    items.extend(shorts.iter().cloned());
    assert!(
      items.iter().map(ClipboardItem::byte_len).sum::<usize>() > MAX_HISTORY_BYTES
    );

    assert!(prune_items(&mut items, ClipboardRetention::Month, now));
    for short in &shorts {
      assert!(items.iter().any(|item| item.id() == short.id()));
    }
    assert!(
      items.iter().map(ClipboardItem::byte_len).sum::<usize>() <= MAX_HISTORY_BYTES
    );
  }

  #[test]
  fn a_long_clip_never_pushes_short_clips_out_at_the_count_cap() {
    let now = Utc::now();
    let mut items = vec![text_item(now, &"x".repeat(MAX_ITEM_TEXT_BYTES + 1))];
    items.extend((1..=MAX_HISTORY_ITEMS).map(|index| {
      text_item(
        now - Duration::seconds(i64::try_from(index).unwrap()),
        "short",
      )
    }));

    assert!(!prune_items(&mut items, ClipboardRetention::Month, now));
    assert_eq!(items.len(), MAX_HISTORY_ITEMS + 1);

    // A further short clip still drops the oldest short one, not the long clip.
    let long_id = items[0].id().to_string();
    let oldest_short = items[MAX_HISTORY_ITEMS].id().to_string();
    items.insert(0, text_item(now + Duration::seconds(1), "newest"));
    assert!(prune_items(&mut items, ClipboardRetention::Month, now));
    assert!(items.iter().any(|item| item.id() == long_id));
    assert!(items.iter().all(|item| item.id() != oldest_short));
  }

  #[test]
  fn a_preserved_long_clip_counts_toward_the_long_clip_budget() {
    let now = Utc::now();
    let per_item = MAX_LARGE_ITEM_TEXT_BYTES;
    let count = MAX_HISTORY_LARGE_TEXT_BYTES / per_item + 1;
    let mut items: Vec<_> = (0..count)
      .map(|index| {
        text_item(
          now - Duration::seconds(i64::try_from(index).unwrap()),
          &"x".repeat(per_item),
        )
      })
      .collect();
    // The oldest is the one being saved, e.g. its name was just cleared.
    let preserved = items[count - 1].id().to_string();
    let next_oldest = items[count - 2].id().to_string();

    assert!(prune_items_preserving(
      &mut items,
      ClipboardRetention::Month,
      now,
      &[&preserved],
    ));
    assert!(items.iter().any(|item| item.id() == preserved));
    assert!(items.iter().all(|item| item.id() != next_oldest));
    let long_bytes: usize = items.iter().map(ClipboardItem::large_text_byte_len).sum();
    assert!(long_bytes <= MAX_HISTORY_LARGE_TEXT_BYTES);
  }

  #[test]
  fn a_long_clip_cannot_be_edited_but_can_be_named_and_grouped() {
    let mut manager = ready_manager();
    let text = long_text();
    manager.capture(long_capture(&text, Utc::now())).unwrap();
    let id = manager.items[0].id().to_string();
    let preview = text_preview(&text).to_string();

    assert_eq!(
      manager.save_editor_item(
        &id,
        ClipboardEditorNameUpdate::Preserve,
        None,
        Some((preview.as_str(), None)),
      ),
      Err(LARGE_TEXT_EDIT_ERROR.to_string())
    );
    assert_eq!(
      manager.update_item(&id, &preview, None, None),
      Err(LARGE_TEXT_EDIT_ERROR.to_string())
    );
    assert!(
      manager
        .save_editor_item(
          &id,
          ClipboardEditorNameUpdate::Set {
            value: "Crash log".to_string(),
          },
          None,
          None,
        )
        .unwrap()
    );
    let item = &manager.items[0];
    assert_eq!(item.name(), Some("Crash log"));
    assert_eq!(item.plain_text(), Some(text.as_str()));
  }

  #[test]
  fn kept_long_clips_are_refused_past_their_quota() {
    let mut manager = ready_manager();
    let now = Utc::now();
    let per_item = MAX_LARGE_ITEM_TEXT_BYTES;
    let kept_count = MAX_ORGANISED_LARGE_TEXT_BYTES / per_item;
    let capture_next = |manager: &mut ClipboardManager, index: usize| {
      manager
        .capture(long_capture(
          &format!("{index}{}", "x".repeat(per_item - 2)),
          now + Duration::seconds(i64::try_from(index).unwrap()),
        ))
        .unwrap();
      manager.items[0].id().to_string()
    };
    let mut kept = Vec::new();
    for index in 0..kept_count {
      let id = capture_next(&mut manager, index);
      assert!(manager.set_item_name(&id, "Kept").unwrap());
      kept.push(id);
    }
    let plain = capture_next(&mut manager, kept_count);
    assert_eq!(
      manager.set_item_name(&plain, "One too many"),
      Err(ORGANISED_LARGE_TEXT_QUOTA_ERROR.to_string())
    );
    assert_eq!(manager.items[0].name(), None);
    assert_eq!(
      manager.duplicate_item(&kept[0]),
      Err(ORGANISED_LARGE_TEXT_QUOTA_ERROR.to_string())
    );
    assert_eq!(manager.items.len(), kept_count + 1);
  }
}

#[cfg(feature = "allocation-tests")]
#[path = "clipboard_allocation_harness.rs"]
pub mod allocation_harness;
