//! The one place that decides which screen a window opens on.
//!
//! Every window the app creates resolves its screen through
//! [`target_work_area`]; the raw Tauri and AppKit screen APIs are disallowed
//! everywhere else (`clippy.toml`), so a second rule cannot creep in. The rule:
//! the screen under the cursor, else the focused screen, else the primary.

use tauri::{
  AppHandle, LogicalPosition, LogicalSize, Position, WebviewWindow, Wry,
  webview::WebviewWindowBuilder,
};

/// A screen's work area in Tauri logical coordinates: origin at the top-left
/// of the primary screen, y down, in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorkArea {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
  /// Screen pixels per logical unit. 1 on macOS, which places windows in
  /// points whatever the screen's density.
  pub scale_factor: f64,
}

/// `origin` as the window system takes it. Tauri converts a logical position
/// with the scale of the screen the window is on now, not of the screen it
/// goes to, so on Windows a reused window would land elsewhere whenever the
/// two differ; pixels mean one place.
fn native_position(origin: LogicalPosition<f64>, area: WorkArea) -> Position {
  if cfg!(target_os = "macos") {
    Position::Logical(origin)
  } else {
    Position::Physical(origin.to_physical(area.scale_factor))
  }
}

/// Moves an existing window to `origin` on the screen of `area`, resized to
/// `size`.
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of window positions; the ban keeps unscaled ones from appearing elsewhere"
)]
pub fn place_window(
  window: &WebviewWindow,
  area: WorkArea,
  origin: LogicalPosition<f64>,
  size: LogicalSize<f64>,
) -> tauri::Result<()> {
  let position = native_position(origin, area);
  // On the target screen first: a size is converted with the scale of the
  // screen the window is on. Then again, as a scale change may nudge it.
  window.set_position(position)?;
  window.set_size(size)?;
  window.set_position(position)
}

/// Top-left corner that centres a window of `size` in `work_area`, pinned to
/// the area's origin when the area is smaller than the window.
pub fn centered_origin(
  work_area: WorkArea,
  size: LogicalSize<f64>,
) -> LogicalPosition<f64> {
  LogicalPosition::new(
    work_area.x + ((work_area.width - size.width) / 2.0).max(0.0),
    work_area.y + ((work_area.height - size.height) / 2.0).max(0.0),
  )
}

/// Keeps a resizing window's current top-left origin on `work_area`, shifting
/// only enough to keep the resized window inside the work area.
pub fn anchored_top_origin(
  current: LogicalPosition<f64>,
  work_area: WorkArea,
  size: LogicalSize<f64>,
) -> LogicalPosition<f64> {
  let max_x = (work_area.x + work_area.width - size.width).max(work_area.x);
  let max_y = (work_area.y + work_area.height - size.height).max(work_area.y);
  LogicalPosition::new(
    current.x.clamp(work_area.x, max_x),
    current.y.clamp(work_area.y, max_y),
  )
}

/// The work area of the screen `window` is currently on, falling back to the
/// target screen when unknown.
#[cfg(target_os = "macos")]
pub fn window_work_area(window: &WebviewWindow) -> Option<WorkArea> {
  use tauri::Manager;

  let point = window
    .outer_position()
    .ok()
    .zip(window.scale_factor().ok())
    .map(|(pos, scale)| {
      LogicalPosition::new(f64::from(pos.x) / scale, f64::from(pos.y) / scale)
    });
  point
    .and_then(|origin| work_area_at(window.app_handle(), origin))
    .or_else(|| target_work_area(window.app_handle()))
}

/// The work area of the screen `window` is currently on, falling back to the
/// target screen when unknown.
#[cfg(not(target_os = "macos"))]
#[allow(
  clippy::disallowed_methods,
  reason = "window_placement is the owner of screen selection"
)]
pub fn window_work_area(window: &WebviewWindow) -> Option<WorkArea> {
  use tauri::Manager;

  window
    .current_monitor()
    .ok()
    .flatten()
    .map(|monitor| monitor_area(&monitor))
    .or_else(|| target_work_area(window.app_handle()))
}

/// Centres a window being built on the target screen. Tauri's own centring
/// (primary screen) is the fallback only when no screen is known at all.
pub fn centered_on_target_screen<'a>(
  app: &AppHandle,
  builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
  size: LogicalSize<f64>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
  match target_work_area(app) {
    Some(work_area) => {
      let origin = centered_origin(work_area, size);
      builder.position(origin.x, origin.y)
    }
    #[allow(
      clippy::disallowed_methods,
      reason = "the fallback when no screen is known; every other caller goes through this owner"
    )]
    None => builder.center(),
  }
}

/// Runs `f` on the main thread and waits for its result; `default` when the
/// event loop is gone or does not answer in time.
#[cfg(target_os = "macos")]
pub(crate) fn on_main_thread<T: Send + 'static>(
  app: &AppHandle,
  default: T,
  f: impl FnOnce() -> T + Send + 'static,
) -> T {
  use objc2::MainThreadMarker;

  if MainThreadMarker::new().is_some() {
    return f();
  }
  let (sender, receiver) = std::sync::mpsc::sync_channel(1);
  if app
    .run_on_main_thread(move || {
      crate::logging::best_effort(sender.send(f()), "main-thread result had no waiter");
    })
    .is_err()
  {
    return default;
  }
  receiver
    .recv_timeout(std::time::Duration::from_secs(1))
    .unwrap_or(default)
}

// AppKit is queried directly: tao's `cursor_position` returns primary-scaled
// physical pixels while its `monitor_from_point` compares against display
// bounds in points, so on mixed-DPI setups the lookup misses and falls back
// to the primary display. Screen frames and the mouse location share one
// coordinate space here, so containment is exact.
#[cfg(target_os = "macos")]
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of screen selection; the ban keeps a second rule from appearing elsewhere"
)]
pub fn target_work_area(app: &AppHandle) -> Option<WorkArea> {
  use objc2::MainThreadMarker;
  use objc2_app_kit::{NSEvent, NSScreen};

  on_main_thread(app, None, || {
    let main_thread = MainThreadMarker::new()?;
    let screens = NSScreen::screens(main_thread);
    let primary = screens.iter().next()?;
    let primary_height = primary.frame().size.height;
    let cursor = NSEvent::mouseLocation();
    let under_cursor = screens.iter().find(|screen| {
      let frame = screen.frame();
      cursor.x >= frame.origin.x
        && cursor.x < frame.origin.x + frame.size.width
        && cursor.y >= frame.origin.y
        && cursor.y < frame.origin.y + frame.size.height
    });
    let focused = NSScreen::mainScreen(main_thread);
    let screen = under_cursor.or(focused).unwrap_or(primary);
    Some(logical_work_area(primary_height, screen.visibleFrame()))
  })
}

/// The work area of the screen containing `point` (Tauri logical
/// coordinates), for a window that docks beside another app's window.
#[cfg(target_os = "macos")]
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of screen selection; the ban keeps a second rule from appearing elsewhere"
)]
pub fn work_area_at(app: &AppHandle, point: LogicalPosition<f64>) -> Option<WorkArea> {
  use objc2::MainThreadMarker;
  use objc2_app_kit::NSScreen;

  on_main_thread(app, None, move || {
    let main_thread = MainThreadMarker::new()?;
    let screens = NSScreen::screens(main_thread);
    let primary_height = screens.iter().next()?.frame().size.height;
    screens.iter().find_map(|screen| {
      let frame = logical_work_area(primary_height, screen.frame());
      let contains = point.x >= frame.x
        && point.x < frame.x + frame.width
        && point.y >= frame.y
        && point.y < frame.y + frame.height;
      contains.then(|| logical_work_area(primary_height, screen.visibleFrame()))
    })
  })
}

/// Cocoa work area (origin bottom-left of the primary screen, y up) as a Tauri
/// logical work area (origin top-left, y down).
#[cfg(target_os = "macos")]
pub(crate) fn logical_work_area(
  primary_height: f64,
  visible_frame: objc2_foundation::NSRect,
) -> WorkArea {
  WorkArea {
    x: visible_frame.origin.x,
    y: primary_height - (visible_frame.origin.y + visible_frame.size.height),
    width: visible_frame.size.width,
    height: visible_frame.size.height,
    scale_factor: 1.0,
  }
}

#[cfg(not(target_os = "macos"))]
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of screen selection; the ban keeps a second rule from appearing elsewhere"
)]
pub fn target_work_area(app: &AppHandle) -> Option<WorkArea> {
  use tauri::Manager;

  let monitor = app
    .cursor_position()
    .ok()
    .and_then(|position| {
      app
        .monitor_from_point(position.x, position.y)
        .ok()
        .flatten()
    })
    // The focused screen: the one holding the window the user is working in.
    .or_else(|| {
      app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false))
        .and_then(|window| window.current_monitor().ok().flatten())
    })
    .or_else(|| app.primary_monitor().ok().flatten())?;
  Some(monitor_area(&monitor))
}

#[cfg(not(target_os = "macos"))]
fn monitor_area(monitor: &tauri::Monitor) -> WorkArea {
  let scale_factor = monitor.scale_factor();
  let work_area = monitor.work_area();
  let position = work_area.position.to_logical::<f64>(scale_factor);
  let size = work_area.size.to_logical::<f64>(scale_factor);
  WorkArea {
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    scale_factor,
  }
}

/// A window and its owning screen in the same logical coordinate space.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScreenPlacement {
  pub frame: WorkArea,
  pub screen: WorkArea,
}

/// Use the native window's owning screen before converting either frame.
/// Tray rectangles expressed in physical pixels have display-dependent
/// scaling and cannot identify that screen on mixed-density desktops.
#[cfg(target_os = "macos")]
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of screen selection; the ban keeps a second rule from appearing elsewhere"
)]
pub fn native_window_placement(
  window: &objc2_app_kit::NSWindow,
  main_thread: objc2::MainThreadMarker,
) -> Option<ScreenPlacement> {
  use objc2_app_kit::NSScreen;

  let screens = NSScreen::screens(main_thread);
  let primary_height = screens.iter().next()?.frame().size.height;
  Some(ScreenPlacement {
    frame: logical_work_area(primary_height, window.frame()),
    screen: logical_work_area(primary_height, window.screen()?.frame()),
  })
}

/// A physical rectangle and its containing screen, converted together.
#[cfg(not(target_os = "macos"))]
#[allow(
  clippy::disallowed_methods,
  reason = "this is the owner of screen selection; the ban keeps a second rule from appearing elsewhere"
)]
pub fn physical_rect_placement(
  app: &AppHandle,
  rect: tauri::Rect,
) -> Option<ScreenPlacement> {
  let position = rect.position.to_physical::<f64>(1.0);
  let size = rect.size.to_physical::<f64>(1.0);
  let monitor = app
    .monitor_from_point(
      position.x + size.width / 2.0,
      position.y + size.height / 2.0,
    )
    .ok()
    .flatten()?;
  let scale_factor = monitor.scale_factor();
  let screen_position = monitor.position().to_logical::<f64>(scale_factor);
  let screen_size = monitor.size().to_logical::<f64>(scale_factor);
  Some(ScreenPlacement {
    frame: WorkArea {
      x: position.x / scale_factor,
      y: position.y / scale_factor,
      width: size.width / scale_factor,
      height: size.height / scale_factor,
      scale_factor,
    },
    screen: WorkArea {
      x: screen_position.x,
      y: screen_position.y,
      width: screen_size.width,
      height: screen_size.height,
      scale_factor,
    },
  })
}

/// Prefer the typing window over the pointer, which can be on another
/// display. Distinguish screens with the same model name by their order.
#[cfg(target_os = "macos")]
#[allow(clippy::disallowed_methods, reason = "screen selection owner")]
pub fn typing_display(app: &AppHandle, pid: i64) -> Option<(String, WorkArea)> {
  use objc2::MainThreadMarker;
  use objc2_app_kit::NSScreen;

  let bounds = stella_desktop_macos::frontmost_window_bounds(i32::try_from(pid).ok()?)?;
  on_main_thread(app, None, move || {
    let screens = NSScreen::screens(MainThreadMarker::new()?);
    let primary_height = screens.iter().next()?.frame().size.height;
    let mut names = std::collections::BTreeMap::new();
    let mut best = None;
    let mut max_area = 0.0;
    for screen in screens.iter() {
      let name = screen.localizedName().to_string();
      let ordinal = names.entry(name.clone()).or_insert(0_u32);
      *ordinal += 1;
      let frame = logical_work_area(primary_height, screen.frame());
      let width =
        (frame.x + frame.width).min(bounds.x + bounds.width) - frame.x.max(bounds.x);
      let height =
        (frame.y + frame.height).min(bounds.y + bounds.height) - frame.y.max(bounds.y);
      let overlap = width.max(0.0) * height.max(0.0);
      if overlap > max_area {
        max_area = overlap;
        best = Some((
          format!("{name}-{ordinal}"),
          logical_work_area(primary_height, screen.visibleFrame()),
        ));
      }
    }
    best
  })
}

#[cfg(target_os = "windows")]
#[allow(clippy::disallowed_methods, reason = "screen selection owner")]
pub fn typing_display(app: &AppHandle, pid: i64) -> Option<(String, WorkArea)> {
  let window = winsafe::HWND::GetForegroundWindow()?;
  if i64::from(window.GetWindowThreadProcessId().1) != pid {
    return None;
  }
  let rect = window.GetWindowRect().ok()?;
  let monitor = app
    .monitor_from_point(
      f64::from(rect.left.midpoint(rect.right)),
      f64::from(rect.top.midpoint(rect.bottom)),
    )
    .ok()??;
  Some((monitor.name()?.clone(), monitor_area(&monitor)))
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn typing_display(_: &AppHandle, _: i64) -> Option<(String, WorkArea)> {
  None
}

/// On the UI thread, in logical units relative to the webview's top left.
#[cfg(target_os = "macos")]
pub fn panel_pointer(window: &WebviewWindow) -> Option<(f64, f64)> {
  stella_desktop_macos::panel_pointer(window)
}

#[cfg(not(target_os = "macos"))]
#[allow(clippy::disallowed_methods, reason = "window geometry owner")]
pub fn panel_pointer(window: &WebviewWindow) -> Option<(f64, f64)> {
  let point = window.cursor_position().ok()?;
  let origin = window.inner_position().ok()?;
  let scale = window.scale_factor().ok()?;
  Some((
    (point.x - f64::from(origin.x)) / scale,
    (point.y - f64::from(origin.y)) / scale,
  ))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn centres_on_the_given_screen_not_the_primary() {
    // Secondary 2560x1440 display left of the primary, 25pt menu bar.
    let work_area = WorkArea {
      x: -2560.0,
      y: 25.0,
      width: 2560.0,
      height: 1415.0,
      scale_factor: 1.0,
    };

    let origin = centered_origin(work_area, LogicalSize::new(700.0, 520.0));

    assert_eq!(origin.x, -2560.0 + (2560.0 - 700.0) / 2.0);
    assert_eq!(origin.y, 25.0 + (1415.0 - 520.0) / 2.0);
  }

  #[test]
  fn pins_to_the_work_area_origin_when_the_window_does_not_fit() {
    let work_area = WorkArea {
      x: 100.0,
      y: 40.0,
      width: 600.0,
      height: 400.0,
      scale_factor: 1.0,
    };

    let origin = centered_origin(work_area, LogicalSize::new(700.0, 520.0));

    assert_eq!((origin.x, origin.y), (100.0, 40.0));
  }

  #[test]
  fn anchored_top_origin_keeps_top_edge_while_growing_within_screen() {
    let area = WorkArea {
      x: 0.0,
      y: 25.0,
      width: 1440.0,
      height: 875.0,
      scale_factor: 1.0,
    };
    let current = LogicalPosition::new(500.0, 200.0);
    let grown = anchored_top_origin(current, area, LogicalSize::new(440.0, 420.0));
    assert_eq!((grown.x, grown.y), (500.0, 200.0));

    // When growth would cross the bottom edge, shift up only enough to fit.
    let tall = anchored_top_origin(
      LogicalPosition::new(500.0, 600.0),
      area,
      LogicalSize::new(440.0, 420.0),
    );
    assert_eq!((tall.x, tall.y), (500.0, 480.0));
  }

  #[cfg(not(target_os = "macos"))]
  #[test]
  fn a_window_lands_on_the_target_screen_from_a_screen_of_any_scale() {
    // Screens starting at pixel 1920, right of a 1920x1080 one.
    for target_scale in [1.0, 1.25, 1.5, 2.0] {
      let area = WorkArea {
        x: 1920.0 / target_scale,
        y: 0.0,
        width: 2560.0 / target_scale,
        height: 1400.0 / target_scale,
        scale_factor: target_scale,
      };
      let size = LogicalSize::new(700.0, 520.0);
      let position = native_position(centered_origin(area, size), area);
      for current_scale in [1.0, 1.25, 1.5, 2.0] {
        let placed = position.to_physical::<f64>(current_scale);
        let expected_x = 1920.0 + (2560.0 - 700.0 * target_scale) / 2.0;
        let expected_y = (1400.0 - 520.0 * target_scale) / 2.0;
        assert!((placed.x - expected_x).abs() <= 1.0, "{placed:?}");
        assert!((placed.y - expected_y).abs() <= 1.0, "{placed:?}");
      }
    }
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn cocoa_work_areas_flip_into_top_left_logical_coordinates() {
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    // External display above a 1117pt laptop screen, 25pt menu bar.
    let area = logical_work_area(
      1117.0,
      NSRect::new(NSPoint::new(-416.0, 1117.0), NSSize::new(2560.0, 1415.0)),
    );

    assert_eq!(
      area,
      WorkArea {
        x: -416.0,
        y: -1415.0,
        width: 2560.0,
        height: 1415.0,
        scale_factor: 1.0,
      }
    );
  }
}
