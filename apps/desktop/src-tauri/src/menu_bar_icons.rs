//! The menu bar's own symbols, for the picture of it setup ends with.

/// Each symbol as a data URL; `None` where the system offers none, and the
/// window draws its own.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuBarIcons {
  battery: Option<String>,
  control_center: Option<String>,
  search: Option<String>,
  wifi: Option<String>,
}

#[cfg(target_os = "macos")]
pub fn read() -> MenuBarIcons {
  use std::sync::LazyLock;

  use stella_desktop_macos::SystemIcon;

  // Read once per launch: the last step reads its state again on every
  // change.
  static ICONS: LazyLock<MenuBarIcons> = LazyLock::new(|| {
    let symbol =
      |name| crate::permission_icons::system_icon_data_url(SystemIcon::Symbol(name));
    MenuBarIcons {
      battery: symbol("battery.100"),
      control_center: symbol("switch.2"),
      search: symbol("magnifyingglass"),
      wifi: symbol("wifi"),
    }
  });
  ICONS.clone()
}

#[cfg(not(target_os = "macos"))]
pub fn read() -> MenuBarIcons {
  MenuBarIcons::default()
}
