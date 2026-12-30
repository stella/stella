//! Safe wrappers over local desktop window and accessibility calls:
//! presenting it as a non-activating panel and parking it. The desktop crate
//! forbids `unsafe` code, so the class swap, pointer derefs and the
//! private-selector call live here behind a minimal API that owns their
//! soundness (pointers are obtained from live Tauri windows, and the main
//! thread is verified before any AppKit call).
//!
//! Activity metadata is returned only as owned values; native pointers never
//! cross this crate's safe API. Clipboard presentation is macOS-only.

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod activity_window;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub use activity_window::{
  FocusedWindowDetails, WindowSignals, capture_activity_window,
};

#[cfg(any(test, target_os = "macos", target_os = "windows"))]
mod browser_page;

#[cfg(target_os = "macos")]
mod system_icon;
#[cfg(target_os = "macos")]
pub use system_icon::{SystemIcon, system_icon_png};

#[cfg(target_os = "macos")]
mod focused_window;
#[cfg(target_os = "macos")]
#[doc(hidden)]
pub use focused_window::ax_focused_window_title;
#[cfg(target_os = "macos")]
pub use focused_window::{
  WatchedField, accessibility_trusted, focused_field_is_secure, focused_window_details,
  request_accessibility_permission, selected_text, text_before_cursor,
  watch_focused_field,
};

/// What one read of a watched field found.
#[cfg(any(target_os = "macos", target_os = "windows"))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldRead {
  /// The field's whole text.
  Text(String),
  /// Keyboard focus is on another element or app now.
  FocusLeft,
  /// A password field now, longer than the caller takes, or a failed read.
  NotRead,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[cfg_attr(
  not(target_os = "windows"),
  allow(
    dead_code,
    reason = "the Windows matcher is tested everywhere, used on Windows"
  )
)]
mod hold_key_edges;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub use hold_key_edges::{Escape, HoldEdge, HoldKey, OtherKey, WindowsMatcher};

#[cfg(target_os = "macos")]
mod hold_key;
#[cfg(target_os = "macos")]
pub use hold_key::{
  ClaimedPresses, HoldKeyListener, HoldKeyUnsupported, globe_key_usage,
  listen_for_hold_key,
};

#[cfg(target_os = "windows")]
mod windows_hold_key;
#[cfg(target_os = "windows")]
pub use hold_key_edges::EscapeClaim;
#[cfg(target_os = "windows")]
pub use windows_hold_key::{
  HoldKeyListener, HoldKeyUnsupported, listen_for_hold_key, mouse_pressed,
};

#[cfg(target_os = "macos")]
mod idle_sleep;
#[cfg(target_os = "macos")]
pub use idle_sleep::{IdleSleepAssertion, on_battery_power, prevent_idle_sleep};
#[cfg(target_os = "macos")]
mod lid;
#[cfg(target_os = "macos")]
pub use lid::lid_closed;

#[cfg(any(test, target_os = "windows"))]
mod vulkan_devices;
#[cfg(target_os = "windows")]
mod windows_vulkan;
#[cfg(target_os = "windows")]
pub use windows_vulkan::{VulkanVersion, vulkan_has_device, vulkan_loader_version};

#[cfg(target_os = "windows")]
mod windows_idle_sleep;
#[cfg(target_os = "windows")]
pub use windows_idle_sleep::{
  IdleSleepAssertion, on_battery_power, prevent_idle_sleep,
};

/// Whether the screen could be read while no input came.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenState {
  On,
  Locked,
  /// The display slept or was turned off.
  DisplayAsleep,
}

#[cfg(target_os = "macos")]
mod screen_state;
#[cfg(target_os = "macos")]
pub use screen_state::screen_state;

#[cfg(target_os = "windows")]
mod windows_screen_state;
#[cfg(target_os = "windows")]
pub use windows_screen_state::screen_state;

#[cfg(target_os = "macos")]
mod managed_preferences;
#[cfg(target_os = "macos")]
pub use managed_preferences::{
  ManagedPreference, managed_preference, refresh_managed_preferences,
};

#[cfg(target_os = "macos")]
mod menu_tracking;
#[cfg(target_os = "macos")]
pub use menu_tracking::menu_is_open;

#[cfg(target_os = "macos")]
mod microphone;
#[cfg(target_os = "macos")]
pub use microphone::{
  AudioTransport, audio_device_transport, microphone_input_bundle_ids,
};

#[cfg(target_os = "macos")]
mod output_audio;
#[cfg(target_os = "macos")]
pub use output_audio::{
  default_output_device_id, output_plays_on_headphones, output_volume,
  set_output_volume,
};

#[cfg(target_os = "windows")]
mod windows_output_audio;
#[cfg(target_os = "windows")]
pub use windows_output_audio::{
  default_output_device_id, output_volume, set_output_volume,
};

#[cfg(target_os = "macos")]
mod system_permissions;
#[cfg(target_os = "macos")]
pub use system_permissions::{
  LoginItemApproval, MicrophoneAuthorization, NotificationAuthorization,
  login_item_approval, microphone_authorization, notification_authorization,
  request_microphone_permission, request_notification_authorization,
};

#[cfg(target_os = "macos")]
mod input_count;
#[cfg(target_os = "macos")]
pub use input_count::{InputCount, input_count, pointer_count};

#[cfg(target_os = "macos")]
pub mod pasteboard;
#[cfg(target_os = "macos")]
mod text_input;
#[cfg(target_os = "macos")]
pub use text_input::{
  FormattingKey, TEXT_EVENT_UNITS, TypeTextError, post_text, press_key,
};

#[cfg(target_os = "macos")]
mod user_languages;
#[cfg(target_os = "macos")]
pub use user_languages::{keyboard_languages, preferred_languages};

#[cfg(target_os = "macos")]
mod work_priority;
#[cfg(target_os = "macos")]
pub use work_priority::prefer_user_initiated;

#[cfg(target_os = "windows")]
mod windows_clock;
#[cfg(target_os = "windows")]
pub use windows_clock::taskbar_date;

#[cfg(target_os = "windows")]
mod windows_languages;
#[cfg(target_os = "windows")]
pub use windows_languages::{keyboard_languages, preferred_languages};

#[cfg(target_os = "macos")]
mod window_bounds;
#[cfg(target_os = "macos")]
pub use window_bounds::{
  WindowBounds, frontmost_window_bounds, frontmost_window_number, largest_window_bounds,
};

#[cfg_attr(
  not(target_os = "windows"),
  allow(
    dead_code,
    reason = "the WinHTTP list and bypass parsers are tested everywhere, used on Windows"
  )
)]
mod system_proxy;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub use system_proxy::system_proxy_for;
pub use system_proxy::{Hop, Proxy, ProxyProtocol, SystemRoute, UnsupportedProxy};

#[cfg(target_os = "macos")]
mod system_proxy_macos;

#[cfg(target_os = "windows")]
mod windows_system_proxy;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod process_identity;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub use process_identity::parent_process_id;
#[cfg(target_os = "windows")]
pub use process_identity::{create_owner_only_pipe, named_pipe_client_process_id};

#[cfg(target_os = "macos")]
mod quit_event;
#[cfg(target_os = "macos")]
pub use quit_event::observe_quit_events;

#[cfg(target_os = "windows")]
mod windows_process_job;
#[cfg(target_os = "windows")]
pub use windows_process_job::{contain_process, end_contained};

/// Why the operating system could not decode a recording.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemAudioError {
  /// No decoder on this computer reads the file.
  Unsupported,
  /// The file stopped decoding partway, or reported an impossible format.
  Unreadable,
}

#[cfg(target_os = "macos")]
mod system_audio;
#[cfg(target_os = "macos")]
pub use system_audio::SystemAudioReader;

#[cfg(target_os = "windows")]
mod system_audio_windows;
#[cfg(target_os = "windows")]
pub use system_audio_windows::SystemAudioReader;

#[cfg(target_os = "windows")]
mod windows_media_sessions;
#[cfg(target_os = "windows")]
pub use windows_media_sessions::{MediaPlayback, MediaSession, media_sessions};

#[cfg(any(test, target_os = "windows"))]
mod clipboard_turn;
#[cfg(target_os = "windows")]
pub use clipboard_turn::{ClipboardTurn, ClipboardTurns};
#[cfg(target_os = "windows")]
mod windows_clipboard_turn;
#[cfg(any(test, target_os = "windows"))]
pub mod windows_pasteboard;

#[cfg(target_os = "windows")]
mod windows_password_field;
#[cfg(target_os = "windows")]
pub use windows_password_field::focused_field_is_secure;

#[cfg(target_os = "windows")]
mod windows_selection;
#[cfg(target_os = "windows")]
pub use windows_selection::{WatchedField, selected_text, watch_focused_field};

#[cfg_attr(
  not(target_os = "windows"),
  allow(
    dead_code,
    reason = "the Windows panel style helper is tested everywhere, used on Windows"
  )
)]
mod panel_style;

#[cfg(target_os = "windows")]
mod windows_window;
#[cfg(target_os = "windows")]
pub use windows_window::{
  focused_window_title, hide_dictation_panel, place_dictation_panel,
  present_dictation_panel, set_dictation_panel_ignore_cursor_events,
};
#[cfg(target_os = "windows")]
mod windows_browser_page;

#[cfg(target_os = "macos")]
mod app_switch;
#[cfg(target_os = "macos")]
pub use app_switch::{AppSwitchWatch, watch_app_switches};

#[cfg(target_os = "windows")]
mod windows_app_switch;
#[cfg(target_os = "windows")]
pub use windows_app_switch::{AppSwitchWatch, watch_app_switches};

#[cfg_attr(
  not(target_os = "windows"),
  allow(
    dead_code,
    reason = "the Windows shell window table is tested everywhere, used on Windows"
  )
)]
mod shell_windows;
#[cfg(target_os = "windows")]
pub use shell_windows::is_transient_shell_window_class;

#[cfg(target_os = "macos")]
mod activation;
#[cfg(target_os = "macos")]
pub use activation::{
  ActivationRequest, ActivationReturn, EditingWindow, EditingWindowActivation,
  InputActivationMonitor, activate_for_dialog, install_input_activation,
  return_activation,
};

#[cfg(target_os = "macos")]
mod park;
#[cfg(target_os = "macos")]
pub use park::{
  disable_occlusion_detection, editing_window_activation, is_panel_presented,
  observe_panel_deactivation, panel_pointer, park_unshown_window, park_window,
  prepare_transient_overlay, present_activating_window, present_dictation_panel,
  present_key_panel,
};
