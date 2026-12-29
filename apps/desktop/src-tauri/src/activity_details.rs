//! Opt-in local window metadata. Browser titles and sites require separate
//! consent and are withheld in recognized private windows.
//!
//! A browser window is private when its title, its identifier (Arc) or one
//! of its own control labels says so: the toolbar button where Chrome and
//! Edge put their incognito and InPrivate badge, static text outside the
//! page (Safari's Private pill) and the address field's description. Labels
//! are compared whole, never as substrings, so page content cannot match.
//! A browser window whose controls gave no label at all is unknown and kept
//! as private. macOS reads the labels through Accessibility and Windows
//! through UI Automation, with the same bounds and the same classifier here.
//!
//! Ported from screenpipe's crates/screenpipe-a11y/src/incognito/titles.rs at commit 892199f7 (MIT, see NOTICE).
//! Ported from screenpipe's crates/screenpipe-a11y/src/tree/macos.rs at commit 892199f7 (MIT, see NOTICE).
use crate::{
  activity::ActivityDetailsAccess,
  activity_scoped_exclusions::{self, ScopedExclusion},
  foreground_app::ForegroundApp,
};

/// Ordered so that combining decisions keeps the strictest one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum CapturedWindowPrivacy {
  #[default]
  Ordinary,
  ScopedExclusion,
  Private,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct WindowDetails {
  pub privacy: CapturedWindowPrivacy,
  pub window_title: Option<String>,
  pub document: Option<String>,
  pub browser_host: Option<String>,
}

/// What kind of app owns a window, which decides what its title may say
/// and whether it is kept at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowOwner {
  /// Names its private windows in the browser's own language.
  Browser,
  /// Its window titles name vault entries: only the app name is kept.
  PasswordManager,
  /// Microsoft Word, which decorates its titles with its own name and the
  /// mode an older document opens in.
  Word,
  Other,
}

impl WindowOwner {
  pub fn of(identifier: &str, name: &str) -> Self {
    if is_browser(identifier, name) {
      Self::Browser
    } else if is_password_manager(identifier) {
      Self::PasswordManager
    } else if listed(WORD_IDENTIFIERS, identifier) {
      Self::Word
    } else {
      Self::Other
    }
  }
}

/// Microsoft Word: its macOS bundle identifier and Windows executable.
const WORD_IDENTIFIERS: &[&str] = &["com.microsoft.word", "winword.exe"];

const BROWSER_FAMILIES: &[&str] = &[
  "safari", "chrome", "chromium", "msedge", "edge", "firefox", "brave", "arc",
];
const BROWSER_IDENTIFIER_PREFIXES: &[&str] = &[
  "com.apple.safari",
  "com.google.chrome",
  "org.chromium.chromium",
  "com.microsoft.edgemac",
  "org.mozilla.firefox",
  "com.brave.browser",
  "company.thebrowser.browser",
];

#[derive(serde::Deserialize)]
struct PasswordManager {
  identifiers: Vec<String>,
}

/// Password managers by bundle identifier (macOS) and executable (Windows),
/// lowercased, never by their localized names. Their window titles name
/// vault entries, which are never billable work. Settings reads the same
/// catalogue to say why such an app records its name only.
static PASSWORD_MANAGER_IDENTIFIERS: std::sync::LazyLock<Vec<String>> =
  std::sync::LazyLock::new(|| {
    serde_json::from_str::<Vec<PasswordManager>>(include_str!(
      "../../src/activity/password-managers.json"
    ))
    .expect("The shared password manager catalogue must be valid")
    .into_iter()
    .flat_map(|manager| manager.identifiers)
    .collect()
  });

/// The system's own lock, screen saver and sign-in screens: macOS bundle
/// identifiers and Windows executables, lowercased. Input there is no work
/// in any app.
const LOCK_SCREEN_IDENTIFIERS: &[&str] = &[
  "com.apple.loginwindow",
  "com.apple.screensaver.engine",
  "lockapp.exe",
  "logonui.exe",
];

/// Private-window markers that never name an ordinary window, whatever app
/// owns it. Lowercase.
const PRIVATE_WINDOW_MARKERS: &[&str] = &[
  "private browsing",
  "incognito",
  "inprivate",
  "private window",
  "private tab",
  "private mode",
];

/// How browsers name their private windows in other languages. Some are
/// ordinary words in a document's name ("anonymní", "anonym"), so they
/// count only in a browser's own windows. Lowercase.
///
/// Chromium: `IDS_ACCESSIBLE_INCOGNITO_WINDOW_TITLE_FORMAT` ("<title>
/// (Incognito)") in `chrome/app/resources/generated_resources_<locale>.xtb`.
/// Firefox: `browser-main-private-window-title` and
/// `browser-main-private-suffix-for-content` in `browser/browser/browser.ftl`.
const BROWSER_PRIVATE_WINDOW_MARKERS: &[&str] = &[
  // Czech.
  "(anonymní režim)",
  "anonymní prohlížení",
  // Slovak; also Danish, Estonian, Lithuanian and Swedish Chromium.
  "(inkognito)",
  "súkromné prehliadanie",
  // German.
  "(anonym)",
  "privater modus",
  // Polish (Chromium says "(Incognito)").
  "tryb prywatny",
  // Hungarian.
  "(inkognitó mód)",
  "privát böngészés",
  // French.
  "navigation privée",
  // Spanish.
  "(incógnito)",
  "navegación privada",
  // Italian (Chromium says "(In incognito)").
  "navigazione anonima",
  // Portuguese.
  "(modo anônimo)",
  "navegação privativa",
  "(navegação anónima)",
  "navegação privada",
  // Dutch (Chromium says "(Incognito)").
  "privénavigatie",
  // Romanian (Chromium says "(Incognito)").
  "navigare privată",
  // Croatian.
  "(anonimno)",
  "privatno pregledavanje",
  // Slovenian.
  "(anonimni način)",
  "zasebno brskanje",
  // Latvian.
  "(inkognito režīms)",
  "privātā pārlūkošana",
  // Danish, Norwegian and Swedish Firefox.
  "privat browsing",
  "privat nettlesing",
  "privat surfning",
  // Finnish (Chromium says "(Incognito)").
  "yksityinen selaus",
  // Greek.
  "(ανώνυμη περιήγηση)",
  "ιδιωτική περιήγηση",
  // Bulgarian; also Russian Chromium.
  "(инкогнито)",
  "поверително сърфиране",
  // Russian.
  "приватный просмотр",
  // Ukrainian.
  "(анонімний перегляд)",
  "приватний перегляд",
  // Turkish.
  "(gizli mod)",
  "gizli gezinti",
  // Japanese.
  "シークレット モード",
  "プライベートブラウジング",
  // Chinese.
  "（无痕）",
  "(無痕模式)",
  "隐私浏览",
  "隱私瀏覽模式",
  // Korean.
  "(시크릿 모드)",
  "사생활 보호 모드",
];

/// What a browser window's own identifier says about it: Arc names its
/// private windows there ("bigIncognitoBrowserWindow-…") and not in the
/// title. Lowercase.
const PRIVATE_WINDOW_IDENTIFIER_MARKERS: &[&str] = &["incognito", "private"];

/// Whole control labels that name a private browser window and appear in no
/// title: Safari's Private pill (also Brave's badge) and the description of
/// Safari's address field in a private window. Every title marker counts as
/// a whole label too, without its brackets: Chromium's badge says what its
/// title suffix says.
const PRIVATE_WINDOW_LABELS: &[&str] = &[
  "private",
  "smart search field in a private window",
  // Italian Chromium, whose title suffix the "incognito" marker covers.
  "in incognito",
];

/// Every title marker, folded by [`comparable`].
static FOLDED_PRIVATE_WINDOW_MARKERS: std::sync::LazyLock<Vec<String>> =
  std::sync::LazyLock::new(|| {
    PRIVATE_WINDOW_MARKERS
      .iter()
      .map(|marker| comparable(marker))
      .collect()
  });
static FOLDED_BROWSER_PRIVATE_WINDOW_MARKERS: std::sync::LazyLock<Vec<String>> =
  std::sync::LazyLock::new(|| {
    BROWSER_PRIVATE_WINDOW_MARKERS
      .iter()
      .map(|marker| comparable(marker))
      .collect()
  });
/// Every whole label that names a private browser window, folded by
/// [`whole_label`].
static FOLDED_PRIVATE_WINDOW_LABELS: std::sync::LazyLock<Vec<String>> =
  std::sync::LazyLock::new(|| {
    PRIVATE_WINDOW_MARKERS
      .iter()
      .chain(BROWSER_PRIVATE_WINDOW_MARKERS)
      .chain(PRIVATE_WINDOW_LABELS)
      .map(|marker| whole_label(marker))
      .collect()
  });

pub fn is_browser(identifier: &str, name: &str) -> bool {
  let identifier = identifier.to_lowercase();
  let name = name.to_lowercase();
  BROWSER_IDENTIFIER_PREFIXES
    .iter()
    .any(|prefix| identifier.starts_with(prefix))
    || BROWSER_FAMILIES.iter().any(|browser| {
      identifier
        .split(['.', '-', '_'])
        .any(|part| part == *browser)
        || name.split([' ', '-', '_']).any(|part| part == *browser)
    })
}

fn listed<T: AsRef<str>>(table: &[T], identifier: &str) -> bool {
  let identifier = identifier.trim().to_lowercase();
  table.iter().any(|listed| listed.as_ref() == identifier)
}

/// Whether an app is a password manager, by its bundle identifier or
/// executable.
pub fn is_password_manager(identifier: &str) -> bool {
  listed(&PASSWORD_MANAGER_IDENTIFIERS, identifier)
}

/// Whether the frontmost app is the system's lock, screen saver or sign-in
/// screen.
pub fn is_lock_screen(identifier: &str) -> bool {
  listed(LOCK_SCREEN_IDENTIFIERS, identifier)
}

fn lowercase_without_controls(value: &str) -> String {
  value
    .chars()
    .filter(|character| !character.is_control())
    .flat_map(char::to_lowercase)
    .collect()
}

/// Text without control characters, folded case-, accent- and
/// width-insensitively.
fn comparable(value: &str) -> String {
  let visible: String = value
    .chars()
    .filter(|character| !character.is_control())
    .collect();
  crate::activity_scoped_exclusions::comparable(&visible)
}

/// A control label as a whole: folded, its spacing collapsed, without the
/// brackets around it and without a trailing window count, which Chromium
/// adds to its incognito badge when several such windows are open
/// ("Incognito (2)").
fn whole_label(label: &str) -> String {
  let label = comparable(label)
    .split_whitespace()
    .collect::<Vec<_>>()
    .join(" ");
  let label = match label.rsplit_once(" (") {
    Some((name, count))
      if count.strip_suffix(')').is_some_and(|count| {
        !count.is_empty() && count.chars().all(|digit| digit.is_ascii_digit())
      }) =>
    {
      name.to_owned()
    }
    _ => label,
  };
  label
    .strip_prefix('(')
    .and_then(|inner| inner.strip_suffix(')'))
    .unwrap_or(&label)
    .trim()
    .to_owned()
}

fn is_private_window(owner: WindowOwner, title: &str) -> bool {
  let title = comparable(title);
  let browser_markers: &[String] = match owner {
    WindowOwner::Browser => &FOLDED_BROWSER_PRIVATE_WINDOW_MARKERS,
    WindowOwner::PasswordManager | WindowOwner::Word | WindowOwner::Other => &[],
  };
  FOLDED_PRIVATE_WINDOW_MARKERS
    .iter()
    .chain(browser_markers)
    .any(|marker| title.contains(marker.as_str()))
}

/// Whether a browser window's own control labels mark it private. A label
/// counts only as a whole, so a page or a tab that mentions private browsing
/// does not. No label at all means the window could not be read: it is
/// unknown and so private. `None` is a window that was not read for labels.
fn is_private_window_chrome(owner: WindowOwner, labels: Option<&[String]>) -> bool {
  match (owner, labels) {
    (WindowOwner::Browser, Some(labels)) => {
      labels.iter().all(|label| whole_label(label).is_empty())
        || labels.iter().any(|label| {
          let label = whole_label(label);
          FOLDED_PRIVATE_WINDOW_LABELS.contains(&label)
        })
    }
    (WindowOwner::Browser, None)
    | (WindowOwner::PasswordManager | WindowOwner::Word | WindowOwner::Other, _) => {
      false
    }
  }
}

#[cfg_attr(
  not(target_os = "macos"),
  allow(dead_code, reason = "only macOS reads a window identifier")
)]
fn is_private_window_identifier(owner: WindowOwner, identifier: &str) -> bool {
  let identifier = lowercase_without_controls(identifier);
  owner == WindowOwner::Browser
    && PRIVATE_WINDOW_IDENTIFIER_MARKERS
      .iter()
      .any(|marker| identifier.contains(marker))
}

#[cfg(test)]
const PRIVATE: WindowDetails = WindowDetails {
  privacy: CapturedWindowPrivacy::Private,
  window_title: None,
  document: None,
  browser_host: None,
};

pub(crate) fn sanitized_details(
  owner: WindowOwner,
  title: Option<String>,
  document: Option<String>,
) -> WindowDetails {
  finish_capture(
    owner,
    window_privacy(owner, &WindowSignals::title(title.as_deref()), "", &[]),
    title,
    document,
    None,
  )
}

/// What a window says about itself, as the platform read found it.
#[derive(Debug, Clone, Copy, Default)]
struct WindowSignals<'a> {
  title: Option<&'a str>,
  /// macOS only: a browser window's `AXIdentifier`.
  identifier: Option<&'a str>,
  /// A browser window's own control labels, possibly none; `None` when the
  /// window was not read for them.
  chrome_labels: Option<&'a [String]>,
}

impl<'a> WindowSignals<'a> {
  /// A caption already captured, checked again without a window read.
  const fn title(title: Option<&'a str>) -> Self {
    Self {
      title,
      identifier: None,
      chrome_labels: None,
    }
  }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl<'a> From<&stella_desktop_macos::WindowSignals<'a>> for WindowSignals<'a> {
  fn from(signals: &stella_desktop_macos::WindowSignals<'a>) -> Self {
    Self {
      title: signals.title,
      identifier: signals.identifier,
      chrome_labels: signals.chrome_labels,
    }
  }
}

fn window_privacy(
  owner: WindowOwner,
  signals: &WindowSignals<'_>,
  app_identifier: &str,
  rules: &[ScopedExclusion],
) -> CapturedWindowPrivacy {
  if owner == WindowOwner::PasswordManager {
    return CapturedWindowPrivacy::Ordinary;
  }
  let raw_title = signals.title;
  if raw_title.is_some_and(|title| is_private_window(owner, title))
    || signals
      .identifier
      .is_some_and(|identifier| is_private_window_identifier(owner, identifier))
    || is_private_window_chrome(owner, signals.chrome_labels)
  {
    return CapturedWindowPrivacy::Private;
  }
  if activity_scoped_exclusions::hides_details(
    rules,
    app_identifier,
    raw_title.filter(|title| !title.trim().is_empty()),
  ) {
    return CapturedWindowPrivacy::ScopedExclusion;
  }
  CapturedWindowPrivacy::Ordinary
}

fn finish_capture(
  owner: WindowOwner,
  privacy: CapturedWindowPrivacy,
  title: Option<String>,
  document: Option<String>,
  browser_host: Option<String>,
) -> WindowDetails {
  if privacy != CapturedWindowPrivacy::Ordinary || owner == WindowOwner::PasswordManager
  {
    return WindowDetails {
      privacy,
      ..WindowDetails::default()
    };
  }
  WindowDetails {
    privacy,
    // Clean decorations and scrub credentials before applying the storage cap.
    window_title: title.as_deref().and_then(|value| {
      crate::activity_scrub::kept_title(&crate::activity_titles::normalized_title(
        owner, value,
      ))
    }),
    document: document
      .as_deref()
      .and_then(crate::activity_scrub::kept_document),
    browser_host,
  }
}

#[cfg(any(test, target_os = "macos", target_os = "windows"))]
fn allows_metadata(
  owner: WindowOwner,
  privacy: CapturedWindowPrivacy,
  title: Option<&str>,
) -> bool {
  privacy == CapturedWindowPrivacy::Ordinary
    && (owner != WindowOwner::Browser || title.is_some())
}

/// The title and privacy classification for consumers such as dictation.
pub(crate) fn focused_window(owner: WindowOwner, process_id: i64) -> WindowDetails {
  read_window(owner, process_id, false, "", &[]).unwrap_or_default()
}

/// The window within bounded platform calls, or `None` if it did not answer.
#[cfg_attr(
  not(any(target_os = "macos", target_os = "windows")),
  allow(unused_variables, reason = "no window details on this platform")
)]
#[cfg_attr(
  not(target_os = "macos"),
  allow(
    clippy::unnecessary_wraps,
    reason = "only the macOS read can fail to answer"
  )
)]
fn read_window(
  owner: WindowOwner,
  process_id: i64,
  read_document_metadata: bool,
  app_identifier: &str,
  rules: &[ScopedExclusion],
) -> Option<WindowDetails> {
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  {
    // Only a browser's identifier and controls can name a private window,
    // so no other app's window pays for the extra reads. A password
    // manager's window is never read.
    let mut privacy = CapturedWindowPrivacy::Ordinary;
    let details = stella_desktop_macos::capture_activity_window(
      process_id,
      owner != WindowOwner::PasswordManager,
      owner == WindowOwner::Browser,
      |signals| {
        let signals = WindowSignals::from(signals);
        privacy = window_privacy(owner, &signals, app_identifier, rules);
        read_document_metadata && allows_metadata(owner, privacy, signals.title)
      },
    )?;
    Some(finish_capture(
      owner,
      privacy,
      details.window_title,
      details.document,
      details.browser_host,
    ))
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  Some(WindowDetails::default())
}

/// The foreground app's window details, or `None` when the read failed.
pub fn capture(
  foreground: &ForegroundApp,
  browser_titles_enabled: bool,
  app_identifier: &str,
  rules: &[ScopedExclusion],
) -> Option<WindowDetails> {
  let owner = WindowOwner::of(
    foreground.identifier.as_deref().unwrap_or(""),
    &foreground.name,
  );
  if !browser_titles_enabled && owner == WindowOwner::Browser {
    return Some(WindowDetails::default());
  }
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  let process_id = i64::from(foreground.process_id);
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  let process_id = 0;
  hide_unreadable_details(
    read_window(owner, process_id, true, app_identifier, rules),
    app_identifier,
    rules,
  )
}

fn hide_unreadable_details(
  details: Option<WindowDetails>,
  app_identifier: &str,
  rules: &[ScopedExclusion],
) -> Option<WindowDetails> {
  if details.as_ref().is_none_or(|details| {
    details.privacy == CapturedWindowPrivacy::Ordinary && details.window_title.is_none()
  }) && activity_scoped_exclusions::hides_details(rules, app_identifier, None)
  {
    // An answered, app-only sample prevents the recorder from carrying
    // earlier details for the same window into this one.
    return Some(WindowDetails {
      privacy: CapturedWindowPrivacy::ScopedExclusion,
      ..WindowDetails::default()
    });
  }
  details
}

pub fn access_status(enabled: bool) -> ActivityDetailsAccess {
  if crate::managed_policy::current().activity_details_disabled {
    return ActivityDetailsAccess::Managed;
  }
  if !enabled {
    return ActivityDetailsAccess::Disabled;
  }
  #[cfg(target_os = "macos")]
  {
    if stella_desktop_macos::accessibility_trusted() {
      ActivityDetailsAccess::Ready
    } else {
      ActivityDetailsAccess::AccessibilityRequired
    }
  }
  #[cfg(target_os = "windows")]
  {
    ActivityDetailsAccess::Ready
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    ActivityDetailsAccess::Unavailable
  }
}

pub fn request_permission() {
  #[cfg(target_os = "macos")]
  {
    stella_desktop_macos::request_accessibility_permission();
  }
}

pub fn open_accessibility_settings() -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    tauri_plugin_opener::open_url(
      crate::permissions::ACCESSIBILITY_SETTINGS_URL,
      None::<&str>,
    )
    .map_err(crate::logging::with_cause_logged(
      "activity accessibility settings could not be opened",
    ))
  }
  #[cfg(not(target_os = "macos"))]
  Err("activity accessibility settings are unavailable".to_string())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::activity::MAX_DETAIL_BYTES;

  fn private(owner: WindowOwner, title: &str) -> bool {
    sanitized_details(owner, Some(title.into()), Some("/private.docx".into()))
      == PRIVATE
  }

  /// The labels an ordinary Chrome window's own controls give on macOS.
  fn ordinary_chrome_labels() -> Vec<String> {
    [
      "Back",
      "Forward",
      "Reload",
      "Address and search bar",
      "View site information",
      "Bookmark this tab",
      "Extensions",
      "Work",
      "Chrome",
    ]
    .map(str::to_owned)
    .to_vec()
  }

  fn browser_privacy(title: &str, labels: &[String]) -> CapturedWindowPrivacy {
    window_privacy(
      WindowOwner::Browser,
      &WindowSignals {
        title: Some(title),
        identifier: None,
        chrome_labels: Some(labels),
      },
      "",
      &[],
    )
  }

  #[test]
  fn page_reads_require_a_title_and_reject_private_titles_and_identifiers() {
    let labels = ordinary_chrome_labels();
    let allows = |title, identifier| {
      let owner = WindowOwner::Browser;
      let signals = WindowSignals {
        title,
        identifier,
        chrome_labels: Some(&labels),
      };
      allows_metadata(owner, window_privacy(owner, &signals, "", &[]), title)
    };
    assert!(allows(Some("Matter list"), None));
    assert!(!allows(None, None));
    assert!(!allows(Some("Matter list — Incognito"), None));
    assert!(!allows(
      Some("Matter list"),
      Some("bigIncognitoBrowserWindow-2"),
    ));
  }

  #[test]
  fn browser_control_labels_mark_private_windows_whose_titles_do_not() {
    let title = "Matter list - Google Chrome";
    assert_eq!(
      browser_privacy(title, &ordinary_chrome_labels()),
      CapturedWindowPrivacy::Ordinary
    );
    // Chrome's incognito badge where its profile button is, also with the
    // count of open incognito windows, in other languages and in any case,
    // accent or width.
    for badge in [
      "Incognito",
      "Incognito (2)",
      "INCOGNITO",
      "Ｉｎｃｏｇｎｉｔｏ",
      "Anonymní režim",
      "Anonymni rezim",
      "Inkognitó mód",
      "Inkognito",
      "In incognito",
      "（无痕）",
      "InPrivate",
    ] {
      let mut labels = ordinary_chrome_labels();
      labels.insert(7, badge.to_owned());
      assert_eq!(
        browser_privacy(title, &labels),
        CapturedWindowPrivacy::Private,
        "{badge}"
      );
    }
    // Safari's Private pill, and its address field's description in a
    // private window, each on its own.
    for safari in [
      ["Show sidebar", "Private", "Smart Search Field", "Share"],
      [
        "Show sidebar",
        "Tab overview",
        "Smart Search Field in a Private Window",
        "Share",
      ],
    ] {
      let labels = safari.map(str::to_owned);
      assert_eq!(
        browser_privacy("Matter list", &labels),
        CapturedWindowPrivacy::Private,
        "{safari:?}"
      );
    }
    let ordinary_safari =
      ["Show sidebar", "Smart Search Field", "Share"].map(str::to_owned);
    assert_eq!(
      browser_privacy("Matter list", &ordinary_safari),
      CapturedWindowPrivacy::Ordinary
    );
  }

  #[test]
  fn browser_control_labels_count_only_as_whole_labels() {
    // Text that mentions private browsing, as a page, a tab or a bookmark
    // may, is no badge.
    for mention in [
      "Private browsing explained",
      "Incognito mode FAQ",
      "Private API docs",
      "Incognito (beta)",
      "Not private",
    ] {
      let mut labels = ordinary_chrome_labels();
      labels.push(mention.to_owned());
      assert_eq!(
        browser_privacy("Matter list - Google Chrome", &labels),
        CapturedWindowPrivacy::Ordinary,
        "{mention}"
      );
    }
  }

  #[test]
  fn browser_windows_without_readable_labels_are_private() {
    let title = "Matter list - Google Chrome";
    for labels in [Vec::new(), vec![String::new(), " \u{0} ".to_owned()]] {
      assert_eq!(
        browser_privacy(title, &labels),
        CapturedWindowPrivacy::Private,
        "{labels:?}"
      );
      // Unknown means nothing is kept: no title, no page.
      assert!(!allows_metadata(
        WindowOwner::Browser,
        browser_privacy(title, &labels),
        Some(title)
      ));
    }
    // Another app's window is never read for labels, and a caption checked
    // again after capture was not read for them either.
    assert_eq!(
      window_privacy(
        WindowOwner::Other,
        &WindowSignals {
          title: Some("Contract.docx"),
          identifier: None,
          chrome_labels: Some(&[]),
        },
        "",
        &[],
      ),
      CapturedWindowPrivacy::Ordinary
    );
    assert_eq!(
      window_privacy(
        WindowOwner::Browser,
        &WindowSignals::title(Some(title)),
        "",
        &[]
      ),
      CapturedWindowPrivacy::Ordinary
    );
  }

  #[test]
  fn scoped_exclusions_gate_metadata_and_drop_all_detail_before_cleanup_and_scrubbing()
  {
    let path = "/Spisy/Plna_moc_rc_855210-1239.docx";
    for (app, owner, raw_title, keyword, document, host) in [
      (
        "winword.exe",
        WindowOwner::Word,
        "Dodatek - Word",
        "- Word",
        Some(path),
        None,
      ),
      (
        "com.apple.safari",
        WindowOwner::Browser,
        "Osobni\u{301} (3) - Pošta",
        "OSOBNÍ (3)",
        None,
        Some("mail.invalid"),
      ),
      (
        "chrome.exe",
        WindowOwner::Browser,
        "[4] RČ 855210/1239 - Pošta",
        "855210/1239",
        None,
        Some("mail.invalid"),
      ),
    ] {
      let rule = ScopedExclusion::new(
        &crate::foreground_app::AppExclusion::new(app, app).unwrap(),
        keyword,
      )
      .unwrap();
      let ordinary = finish_capture(
        owner,
        CapturedWindowPrivacy::Ordinary,
        Some(raw_title.into()),
        document.map(str::to_owned),
        host.map(str::to_owned),
      );
      assert!(ordinary.window_title.is_some());
      assert_eq!(ordinary.browser_host.as_deref(), host);
      if document.is_some() {
        assert_eq!(
          ordinary.document.as_deref(),
          Some("/Spisy/Plna_moc_rc_[redacted].docx")
        );
      }
      assert!(!activity_scoped_exclusions::hides_details(
        std::slice::from_ref(&rule),
        app,
        ordinary.window_title.as_deref()
      ));
      let privacy =
        window_privacy(owner, &WindowSignals::title(Some(raw_title)), app, &[rule]);
      assert_eq!(privacy, CapturedWindowPrivacy::ScopedExclusion);
      assert!(!allows_metadata(owner, privacy, Some(raw_title)));
      assert_eq!(
        finish_capture(
          owner,
          privacy,
          Some(raw_title.into()),
          document.map(str::to_owned),
          host.map(str::to_owned)
        ),
        WindowDetails {
          privacy: CapturedWindowPrivacy::ScopedExclusion,
          ..WindowDetails::default()
        },
      );
    }
  }

  #[test]
  fn scoped_exclusions_make_an_unreadable_title_an_app_only_sample() {
    let app =
      crate::foreground_app::AppExclusion::new("com.apple.safari", "Safari").unwrap();
    let rules = [ScopedExclusion::new(&app, "Osobní").unwrap()];
    let owner = WindowOwner::Browser;
    let privacy =
      window_privacy(owner, &WindowSignals::default(), &app.identifier, &rules);
    assert_eq!(privacy, CapturedWindowPrivacy::ScopedExclusion);
    assert!(!allows_metadata(owner, privacy, None));

    let protected = hide_unreadable_details(None, &app.identifier, &rules)
      .expect("an unreadable title is answered with an app-only sample");
    assert_eq!(protected.privacy, CapturedWindowPrivacy::ScopedExclusion);
    assert!(protected.window_title.is_none());
    assert!(protected.document.is_none());
    assert!(protected.browser_host.is_none());
    assert!(hide_unreadable_details(None, "com.google.chrome", &rules).is_none());
  }

  #[test]
  fn private_browser_markers_and_browser_families_are_data_driven() {
    for (browser, title) in [
      ("com.apple.Safari", "Matter — Private Browsing"),
      ("com.google.Chrome", "Matter — Incognito"),
      ("com.microsoft.edgemac", "Matter — InPrivate"),
      ("org.mozilla.firefox", "Matter — Private Window"),
      ("com.brave.Browser", "Matter — Private Window"),
      ("company.thebrowser.Browser", "Matter — Private Mode"),
    ] {
      let name = match browser {
        "com.microsoft.edgemac" => "Microsoft Edge",
        "company.thebrowser.Browser" => "Arc",
        _ => browser,
      };
      assert_eq!(WindowOwner::of(browser, name), WindowOwner::Browser);
      assert!(private(WindowOwner::Browser, title));
    }
    assert!(is_browser("com.google.Chrome", "Chrome"));
    assert!(!is_browser("com.microsoft.Word", "Word"));
    assert!(!private(WindowOwner::Other, "Contract.docx — Word"));
    assert!(private(WindowOwner::Other, "Private Incog\u{0}nito window"));
    assert!(private(
      WindowOwner::Other,
      &format!("{} Incognito", "x".repeat(600))
    ));
  }

  #[test]
  fn localized_private_browser_windows_are_dropped() {
    // Captions as the browsers build them from their own translations: on
    // macOS and Windows, Chromium appends its accessible marker and Firefox
    // its private-browsing suffix or title.
    for title in [
      // Czech.
      "Nová karta - Google Chrome (Anonymní režim)",
      "Nový panel — Anonymní prohlížení",
      "Anonymní prohlížení Firefoxu",
      // Slovak.
      "Nová karta - Google Chrome (Inkognito)",
      "Nová karta — Súkromné prehliadanie",
      // German.
      "Neuer Tab - Google Chrome (anonym)",
      "Neuer Tab — Mozilla Firefox Privater Modus",
      // Polish.
      "Nowa karta - Google Chrome (Incognito)",
      "Nowa karta — Mozilla Firefox — tryb prywatny",
      // Hungarian.
      "Új lap - Google Chrome (Inkognitó mód)",
      "Új lap — Mozilla Firefox privát böngészés",
      // French.
      "Nouvel onglet - Google Chrome (Navigation privée)",
      "Navigation privée de Firefox",
      // Spanish.
      "Nueva pestaña - Google Chrome (incógnito)",
      "Nueva pestaña — Mozilla Firefox Navegación privada",
      // Italian.
      "Nuova scheda - Google Chrome (In incognito)",
      "Nuova scheda — Mozilla Firefox Navigazione anonima",
      // Japanese and Chinese, with full-width brackets.
      "新しいタブ - Google Chrome（シークレット モード）",
      "新标签页 - Google Chrome（无痕）",
    ] {
      assert!(private(WindowOwner::Browser, title), "{title}");
    }
  }

  #[test]
  fn localized_browser_words_keep_other_apps_titles() {
    // The same words name ordinary documents: only a browser's window is
    // private by them.
    for (title, kept) in [
      ("Anonymní udání.docx", "Anonymní udání.docx"),
      ("Anonym Vertrag.docx - Word", "Anonym Vertrag.docx"),
      ("Inkognito (Inkognito).pages", "Inkognito (Inkognito).pages"),
      ("Tryb prywatny - umowa.docx", "Tryb prywatny - umowa.docx"),
    ] {
      let details = sanitized_details(
        WindowOwner::of("com.microsoft.Word", "Microsoft Word"),
        Some(title.into()),
        Some("/Matters/Anonymní udání.docx".into()),
      );
      assert_eq!(details.privacy, CapturedWindowPrivacy::Ordinary, "{title}");
      assert_eq!(details.window_title.as_deref(), Some(kept));
      assert_eq!(
        details.document.as_deref(),
        Some("/Matters/Anonymní udání.docx")
      );
    }
    // A browser's ordinary page about anonymity stays: the markers name the
    // browser's own wording, not any mention of the word.
    for title in [
      "Anonymní oznámení - Google Chrome",
      "Private API docs - Google Chrome",
    ] {
      assert!(!private(WindowOwner::Browser, title), "{title}");
    }
  }

  #[test]
  fn arc_private_windows_are_named_by_their_identifier() {
    assert!(is_private_window_identifier(
      WindowOwner::Browser,
      "bigIncognitoBrowserWindow-5F2C"
    ));
    assert!(!is_private_window_identifier(
      WindowOwner::Browser,
      "bigBrowserWindow-5F2C"
    ));
    // Another app's identifier says nothing about private browsing.
    assert!(!is_private_window_identifier(
      WindowOwner::Other,
      "privateNotesWindow"
    ));
  }

  #[test]
  fn password_managers_keep_only_their_app_name() {
    for identifier in [
      "com.1password.1password",
      "1Password.exe",
      "com.bitwarden.desktop",
      "Bitwarden.exe",
      "org.keepassxc.keepassxc",
      "KeePassXC.exe",
      "com.apple.keychainaccess",
      "com.apple.Passwords",
    ] {
      let owner = WindowOwner::of(identifier, "Vault");
      assert_eq!(owner, WindowOwner::PasswordManager, "{identifier}");
      assert_eq!(
        sanitized_details(
          owner,
          Some("Bank - login".into()),
          Some("/Vaults/Personal.kdbx".into())
        ),
        WindowDetails::default()
      );
      assert_eq!(focused_window(owner, 1), WindowDetails::default());
    }
    // The shared catalogue is kept in the comparable form.
    for identifier in PASSWORD_MANAGER_IDENTIFIERS.iter() {
      assert_eq!(*identifier, identifier.trim().to_lowercase());
    }
    // By identifier only: a renamed or similarly named app is not one.
    assert_eq!(
      WindowOwner::of("com.example.notes", "1Password"),
      WindowOwner::Other
    );
  }

  #[test]
  fn lock_screens_are_known_on_both_platforms() {
    for identifier in [
      "com.apple.loginwindow",
      "com.apple.ScreenSaver.Engine",
      "LockApp.exe",
      "LogonUI.exe",
    ] {
      assert!(is_lock_screen(identifier), "{identifier}");
    }
    assert!(!is_lock_screen("com.apple.finder"));
    assert!(!is_lock_screen("explorer.exe"));
  }

  #[test]
  fn renaming_known_browser_bundles_cannot_bypass_separate_consent() {
    for identifier in [
      "com.apple.Safari",
      "com.apple.SafariTechnologyPreview",
      "com.google.Chrome.canary",
      "org.chromium.Chromium",
      "com.microsoft.edgemac",
      "com.microsoft.edgemac.Beta",
      "org.mozilla.firefox",
      "org.mozilla.firefoxdeveloperedition",
      "com.brave.Browser.beta",
      "company.thebrowser.Browser",
      "chrome.exe",
      "msedge.exe",
      "firefox.exe",
      "brave.exe",
      "Arc.exe",
    ] {
      for name in ["Legal Browser", "Prohlížeč", "Private application"] {
        assert!(is_browser(identifier, name), "{identifier}");
      }
    }
  }

  #[test]
  fn details_are_scrubbed_after_cleanup_and_before_the_cap() {
    // The number straddles the cap: the cap alone would keep its first part.
    let padding = "ž".repeat(250);
    let title = format!("{padding} RČ 855210/1239.docx - Word");
    assert!(title.find("855210").unwrap() < MAX_DETAIL_BYTES);
    let details = sanitized_details(
      WindowOwner::Word,
      Some(title),
      Some("/Spisy/2024-017 Pohledávky/Plna_moc_rc_855210-1239.docx".into()),
    );
    let kept = details.window_title.unwrap();
    assert!(kept.len() <= MAX_DETAIL_BYTES);
    assert!(kept.starts_with(&format!("{padding} RČ [")), "{kept}");
    assert!(!kept.contains("8552"), "{kept}");
    assert_eq!(
      details.document.as_deref(),
      Some("/Spisy/2024-017 Pohledávky/Plna_moc_rc_[redacted].docx")
    );
    // The private-window check reads the raw caption first.
    assert!(private(
      WindowOwner::Browser,
      "RČ 855210/1239 - Google Chrome (Anonymní režim)"
    ));
  }

  #[test]
  fn details_strip_controls_and_are_bounded_on_utf8_boundaries() {
    let details = sanitized_details(
      WindowOwner::Other,
      Some(format!("\n{}\u{0} ", "ž".repeat(400))),
      Some(" /docs/contract\u{7}.docx ".into()),
    );
    assert_eq!(
      details.window_title.as_ref().unwrap().len(),
      MAX_DETAIL_BYTES
    );
    assert_eq!(details.document.as_deref(), Some("/docs/contract.docx"));
    assert_eq!(access_status(false), ActivityDetailsAccess::Disabled);
  }
}
