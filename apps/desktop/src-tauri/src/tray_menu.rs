//! The tray's native menu: the one place that builds it, changes it and
//! replaces it. `tray` decides what the menu says and hands it over as
//! [`MenuEntry`] values.
//!
//! A refresh can arrive while the menu is open. Replacing the menu then takes
//! its entries away under the pointer, so an open menu is never replaced: a
//! text, a check mark or an entry's availability changes in place, and a menu
//! with other entries waits until this one closes.

use std::sync::{Mutex, PoisonError};

use tauri::{
  AppHandle, Manager, Wry,
  menu::{
    CheckMenuItemBuilder, Menu, MenuItemBuilder, MenuItemKind, PredefinedMenuItem,
    Submenu, SubmenuBuilder,
  },
};

/// One entry of the menu, described apart from its native handle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuEntry {
  Separator,
  Item {
    id: String,
    text: String,
    enabled: bool,
  },
  Check {
    id: String,
    text: String,
    checked: bool,
  },
  Submenu {
    text: String,
    entries: Vec<Self>,
  },
}

impl MenuEntry {
  /// An entry that does something.
  pub fn action(id: impl Into<String>, text: impl Into<String>) -> Self {
    Self::Item {
      id: id.into(),
      text: text.into(),
      enabled: true,
    }
  }

  /// An entry that only says something.
  pub fn line(id: impl Into<String>, text: impl Into<String>) -> Self {
    Self::action(id, text).available(false)
  }

  /// The same entry, or the same entry greyed out.
  pub fn available(self, available: bool) -> Self {
    match self {
      Self::Item { id, text, .. } => Self::Item {
        id,
        text,
        enabled: available,
      },
      entry @ (Self::Separator | Self::Check { .. } | Self::Submenu { .. }) => entry,
    }
  }
}

/// Whether every entry stands where it stood, so that what differs can change
/// in place.
pub(crate) fn same_places(shown: &[MenuEntry], wanted: &[MenuEntry]) -> bool {
  shown.len() == wanted.len()
    && shown
      .iter()
      .zip(wanted)
      .all(|(shown, wanted)| match (shown, wanted) {
        (MenuEntry::Separator, MenuEntry::Separator) => true,
        (MenuEntry::Item { id: shown, .. }, MenuEntry::Item { id: wanted, .. })
        | (MenuEntry::Check { id: shown, .. }, MenuEntry::Check { id: wanted, .. }) => {
          shown == wanted
        }
        (
          MenuEntry::Submenu { entries: shown, .. },
          MenuEntry::Submenu {
            entries: wanted, ..
          },
        ) => same_places(shown, wanted),
        (
          MenuEntry::Separator
          | MenuEntry::Item { .. }
          | MenuEntry::Check { .. }
          | MenuEntry::Submenu { .. },
          _,
        ) => false,
      })
}

/// Whether a menu is open on this thread, the one that shows the tray menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NativeMenu {
  Open,
  Closed,
}

impl NativeMenu {
  #[cfg(target_os = "windows")]
  fn now() -> Self {
    use winsafe::{GetCurrentThreadId, GetGUIThreadInfo, co::GUI};

    // The thread runs the menu's own event loop until it closes, and the
    // refresh runs inside that loop.
    let open = GetGUIThreadInfo(GetCurrentThreadId()).is_ok_and(|thread| {
      thread.flags.has(GUI::INMENUMODE) || thread.flags.has(GUI::POPUPMENUMODE)
    });
    if open { Self::Open } else { Self::Closed }
  }

  #[cfg(target_os = "macos")]
  fn now() -> Self {
    if stella_desktop_macos::menu_is_open() {
      Self::Open
    } else {
      Self::Closed
    }
  }

  #[cfg(not(any(target_os = "windows", target_os = "macos")))]
  const fn now() -> Self {
    Self::Closed
  }
}

/// What a wanted menu takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuStep {
  /// Entries change where they stand; nothing does when the menus are equal.
  InPlace,
  Replace,
  /// Other entries, while the menu is open.
  AfterClose,
}

fn step(
  shown: Option<&[MenuEntry]>,
  wanted: &[MenuEntry],
  native: NativeMenu,
) -> MenuStep {
  match (shown, native) {
    (None, _) => MenuStep::Replace,
    (Some(shown), _) if same_places(shown, wanted) => MenuStep::InPlace,
    (Some(_), NativeMenu::Closed) => MenuStep::Replace,
    (Some(_), NativeMenu::Open) => MenuStep::AfterClose,
  }
}

/// The menu the tray shows, and what it was built from.
struct ShownMenu {
  native: Menu<Wry>,
  entries: Vec<MenuEntry>,
}

/// The tray's menu; managed once for the app's lifetime.
#[derive(Default)]
pub struct TrayMenu(Mutex<Option<ShownMenu>>);

/// Whether the wanted menu is the one shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Showing {
  Now,
  /// The open menu keeps its entries; the caller asks again once it closed.
  AfterClose,
}

/// Shows `wanted` in the tray, on the main thread. A failure leaves the menu
/// as it was.
#[allow(
  clippy::disallowed_methods,
  clippy::disallowed_types,
  reason = "the tray menu's owner: the tray hands its handle over on the main thread"
)]
pub fn show(
  app: &AppHandle,
  tray: &tauri::tray::TrayIcon,
  wanted: Vec<MenuEntry>,
) -> tauri::Result<Showing> {
  let menu = app.state::<TrayMenu>();
  let mut shown = menu.0.lock().unwrap_or_else(PoisonError::into_inner);
  match step(
    shown.as_ref().map(|menu| menu.entries.as_slice()),
    &wanted,
    NativeMenu::now(),
  ) {
    MenuStep::AfterClose => return Ok(Showing::AfterClose),
    MenuStep::InPlace => {
      if let Some(menu) = shown.as_mut() {
        change_in_place(&menu.native.items()?, &menu.entries, &wanted)?;
        menu.entries = wanted;
      }
    }
    MenuStep::Replace => {
      let native = Menu::new(app)?;
      for entry in &wanted {
        native.append(&native_entry(app, entry)?)?;
      }
      tray.set_menu(Some(native.clone()))?;
      *shown = Some(ShownMenu {
        native,
        entries: wanted,
      });
    }
  }
  drop(shown);
  Ok(Showing::Now)
}

fn native_entry(
  app: &AppHandle,
  entry: &MenuEntry,
) -> tauri::Result<MenuItemKind<Wry>> {
  Ok(match entry {
    MenuEntry::Separator => {
      MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?)
    }
    MenuEntry::Item { id, text, enabled } => MenuItemKind::MenuItem(
      MenuItemBuilder::with_id(id, text)
        .enabled(*enabled)
        .build(app)?,
    ),
    MenuEntry::Check { id, text, checked } => MenuItemKind::Check(
      CheckMenuItemBuilder::with_id(id, text)
        .checked(*checked)
        .build(app)?,
    ),
    MenuEntry::Submenu { text, entries } => {
      let submenu: Submenu<Wry> = SubmenuBuilder::new(app, text).build()?;
      for entry in entries {
        submenu.append(&native_entry(app, entry)?)?;
      }
      MenuItemKind::Submenu(submenu)
    }
  })
}

/// Changes only what differs; the entries stand in the same places
/// ([`same_places`]).
fn change_in_place(
  native: &[MenuItemKind<Wry>],
  shown: &[MenuEntry],
  wanted: &[MenuEntry],
) -> tauri::Result<()> {
  for (native, (shown, wanted)) in native.iter().zip(shown.iter().zip(wanted)) {
    match (native, shown, wanted) {
      (
        MenuItemKind::MenuItem(native),
        MenuEntry::Item {
          text: shown_text,
          enabled: shown_enabled,
          ..
        },
        MenuEntry::Item { text, enabled, .. },
      ) => {
        if shown_text != text {
          native.set_text(text)?;
        }
        if shown_enabled != enabled {
          native.set_enabled(*enabled)?;
        }
      }
      (
        MenuItemKind::Check(native),
        MenuEntry::Check {
          text: shown_text, ..
        },
        MenuEntry::Check { text, checked, .. },
      ) => {
        if shown_text != text {
          native.set_text(text)?;
        }
        // Choosing an entry flips its mark natively, so the mark is read from
        // the menu rather than remembered.
        if native.is_checked()? != *checked {
          native.set_checked(*checked)?;
        }
      }
      (
        MenuItemKind::Submenu(native),
        MenuEntry::Submenu {
          text: shown_text,
          entries: shown,
        },
        MenuEntry::Submenu {
          text,
          entries: wanted,
        },
      ) => {
        if shown_text != text {
          native.set_text(text)?;
        }
        change_in_place(&native.items()?, shown, wanted)?;
      }
      // A separator has nothing to change.
      _ => {}
    }
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn idle() -> Vec<MenuEntry> {
    vec![
      MenuEntry::action("clipboard", "Clipboard"),
      MenuEntry::Submenu {
        text: "Activity".into(),
        entries: vec![
          MenuEntry::line("status", "Recording · 1.2 h"),
          MenuEntry::action("open", "Open Activity"),
        ],
      },
      MenuEntry::Submenu {
        text: "Language".into(),
        entries: vec![MenuEntry::Check {
          id: "language:cs".into(),
          text: "Čeština".into(),
          checked: true,
        }],
      },
      MenuEntry::Separator,
      MenuEntry::action("quit", "Quit"),
    ]
  }

  /// Every menu made from `idle` by changing one thing that can change in
  /// place.
  fn changed_in_place() -> Vec<Vec<MenuEntry>> {
    let mut text = idle();
    text[0] = MenuEntry::action("clipboard", "Zwischenablage");
    let mut availability = idle();
    availability[4] = MenuEntry::line("quit", "Quit");
    let mut nested = idle();
    nested[1] = MenuEntry::Submenu {
      text: "Aktivität".into(),
      entries: vec![
        MenuEntry::line("status", "Recording · 1.3 h"),
        MenuEntry::action("open", "Open Activity"),
      ],
    };
    let mut check = idle();
    check[2] = MenuEntry::Submenu {
      text: "Language".into(),
      entries: vec![MenuEntry::Check {
        id: "language:cs".into(),
        text: "Čeština".into(),
        checked: false,
      }],
    };
    vec![text, availability, nested, check]
  }

  /// Every menu made from `idle` by giving it other entries.
  fn other_entries() -> Vec<Vec<MenuEntry>> {
    let mut longer = idle();
    longer.insert(0, MenuEntry::action("reconnect", "Reconnect"));
    let mut shorter = idle();
    shorter.remove(1);
    let mut replaced = idle();
    replaced[0] = MenuEntry::action("transcribe", "Clipboard");
    let mut nested = idle();
    nested[1] = MenuEntry::Submenu {
      text: "Activity".into(),
      entries: vec![MenuEntry::action("open", "Open Activity")],
    };
    let mut other_kind = idle();
    other_kind[3] = MenuEntry::action("settings", "Settings");
    vec![longer, shorter, replaced, nested, other_kind]
  }

  #[test]
  fn an_open_menu_is_never_replaced() {
    for wanted in std::iter::once(idle())
      .chain(changed_in_place())
      .chain(other_entries())
    {
      assert_ne!(
        step(Some(&idle()), &wanted, NativeMenu::Open),
        MenuStep::Replace,
        "{wanted:?}"
      );
    }
  }

  #[test]
  fn other_entries_wait_for_the_menu_to_close() {
    for wanted in other_entries() {
      assert_eq!(
        step(Some(&idle()), &wanted, NativeMenu::Open),
        MenuStep::AfterClose,
        "{wanted:?}"
      );
      assert_eq!(
        step(Some(&idle()), &wanted, NativeMenu::Closed),
        MenuStep::Replace,
        "{wanted:?}"
      );
    }
  }

  #[test]
  fn the_same_entries_keep_the_menu_open_or_closed() {
    for native in [NativeMenu::Open, NativeMenu::Closed] {
      for wanted in std::iter::once(idle()).chain(changed_in_place()) {
        assert_eq!(
          step(Some(&idle()), &wanted, native),
          MenuStep::InPlace,
          "{native:?} {wanted:?}"
        );
      }
    }
  }

  #[test]
  fn the_first_menu_is_built_at_once() {
    assert_eq!(step(None, &idle(), NativeMenu::Closed), MenuStep::Replace);
    assert_eq!(step(None, &idle(), NativeMenu::Open), MenuStep::Replace);
  }

  #[test]
  fn no_menu_is_open_on_a_thread_that_shows_none() {
    assert_eq!(NativeMenu::now(), NativeMenu::Closed);
  }
}
