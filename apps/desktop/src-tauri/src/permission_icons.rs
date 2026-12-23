//! Each permission with the icon the operating system shows for it, so the
//! row in the app and the page in System Settings look the same.

use crate::permissions::Permission;

/// The icon as a data URL; `None` where the system offers none, and the
/// window draws its own.
#[cfg(target_os = "macos")]
pub fn icon(permission: Permission) -> Option<String> {
  use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex, PoisonError},
  };

  use stella_desktop_macos::SystemIcon;

  // Read once per launch: the permission rows refresh every few seconds.
  static ICONS: LazyLock<Mutex<HashMap<Permission, Option<String>>>> =
    LazyLock::new(Mutex::default);

  ICONS
    .lock()
    .unwrap_or_else(PoisonError::into_inner)
    .entry(permission)
    .or_insert_with(|| {
      let source = match permission {
        Permission::Notifications => {
          SystemIcon::ContentType("com.apple.graphic-icon.notifications")
        }
        Permission::Accessibility => {
          SystemIcon::ContentType("com.apple.graphic-icon.accessibility")
        }
        Permission::Microphone => {
          SystemIcon::ContentType("com.apple.graphic-icon.microphone")
        }
        Permission::OpenAtLogin => {
          SystemIcon::Bundle("/System/Library/ExtensionKit/Extensions/LoginItems.appex")
        }
      };
      system_icon_data_url(source)
    })
    .clone()
}

#[cfg(not(target_os = "macos"))]
pub fn icon(_permission: Permission) -> Option<String> {
  None
}

/// One of the system's icons as an image a window can show.
#[cfg(target_os = "macos")]
pub fn system_icon_data_url(
  icon: stella_desktop_macos::SystemIcon<'_>,
) -> Option<String> {
  use base64::{Engine as _, engine::general_purpose::STANDARD};

  stella_desktop_macos::system_icon_png(icon)
    .map(|png| format!("data:image/png;base64,{}", STANDARD.encode(png)))
}
