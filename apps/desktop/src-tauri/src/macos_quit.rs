//! The ways to quit that macOS brings along: Quit in the app's menu with its
//! shortcut, and the quit the Dock or another program asks for. AppKit answers
//! both by ending the app at once; here they go through `app_exit` like Quit
//! in the tray.

use tauri::menu::{MenuItem, MenuItemKind, Submenu};
use tauri::{AppHandle, Wry};

use crate::app_exit;
use crate::i18n::t;
use crate::tray::QUIT_ACTION;

const LABEL: &str = "tray.quitStellaDesktop";
const SHORTCUT: &str = "Cmd+Q";

/// To be called on the main thread during setup.
pub(crate) fn install(app: &AppHandle) {
  match own_menu_item(app) {
    Ok(true) => {}
    Ok(false) => tracing::error!("the app's menu does not end with Quit"),
    Err(error) => tracing::error!(%error, "Quit in the app's menu was not replaced"),
  }
  let asked = app.clone();
  if !stella_desktop_macos::observe_quit_events(move || app_exit::quit(&asked)) {
    tracing::error!("quits from outside the app are not observed");
  }
}

/// Says Quit in the language the app speaks now.
pub(crate) fn rename(app: &AppHandle) {
  let renamed = app_submenu(app).and_then(|submenu| {
    match submenu.and_then(|submenu| submenu.get(QUIT_ACTION)) {
      Some(MenuItemKind::MenuItem(item)) => item.set_text(t(LABEL)),
      _ => Ok(()),
    }
  });
  if let Err(error) = renamed {
    tracing::warn!(%error, "Quit in the app's menu kept its earlier language");
  }
}

/// Puts an item of the app's own in place of the one AppKit answers, which
/// ends the default menu's first submenu. `false` when it is not there.
fn own_menu_item(app: &AppHandle) -> tauri::Result<bool> {
  let Some(submenu) = app_submenu(app)? else {
    return Ok(false);
  };
  let Some(MenuItemKind::Predefined(quit)) = submenu.items()?.pop() else {
    return Ok(false);
  };
  submenu.remove(&quit)?;
  submenu.append(&MenuItem::with_id(
    app,
    QUIT_ACTION,
    t(LABEL),
    true,
    Some(SHORTCUT),
  )?)?;
  Ok(true)
}

fn app_submenu(app: &AppHandle) -> tauri::Result<Option<Submenu<Wry>>> {
  let Some(menu) = app.menu() else {
    return Ok(None);
  };
  Ok(match menu.items()?.into_iter().next() {
    Some(MenuItemKind::Submenu(submenu)) => Some(submenu),
    _ => None,
  })
}
