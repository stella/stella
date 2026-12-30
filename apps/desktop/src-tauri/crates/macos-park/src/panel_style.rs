//! Pure extended-style transitions for the Windows dictation preview panel.

/// Returns the next `GWL_EXSTYLE` for toggling click-through on a natively
/// shown preview panel: keeps `layered` and all unrelated bits intact and
/// flips only `transparent`.
pub const fn click_through_ex_style(
  style: isize,
  ignore: bool,
  layered: isize,
  transparent: isize,
) -> isize {
  let base = style | layered;
  if ignore {
    base | transparent
  } else {
    base & !transparent
  }
}

/// Whether the style read back from `GWL_EXSTYLE` reflects the requested
/// click-through state with `layered` still present.
pub const fn click_through_applied(
  actual: isize,
  ignore: bool,
  layered: isize,
  transparent: isize,
) -> bool {
  (actual & layered) != 0 && ((actual & transparent) != 0) == ignore
}

/// Desired window bounds in physical screen pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PanelBounds {
  pub x: i32,
  pub y: i32,
  pub width: i32,
  pub height: i32,
}

impl PanelBounds {
  pub const fn matches_rect(
    self,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
  ) -> bool {
    left == self.x
      && top == self.y
      && right.saturating_sub(left) == self.width
      && bottom.saturating_sub(top) == self.height
  }
}

/// Places a panel and once more when the first move triggers a display-scale
/// change (`WM_DPICHANGED`) that alters the window rectangle. Returns whether
/// the system took the call: a rectangle it still adjusts by a pixel is placed.
pub fn place_panel_with(
  asked: PanelBounds,
  mut apply: impl FnMut() -> bool,
  mut read_rect: impl FnMut() -> Option<(i32, i32, i32, i32)>,
) -> bool {
  if !apply() {
    return false;
  }
  if read_rect().is_some_and(|(l, t, r, b)| asked.matches_rect(l, t, r, b)) {
    return true;
  }
  apply()
}

#[cfg(test)]
mod tests {
  use super::*;

  const LAYERED: isize = 0x0008_0000;
  const TRANSPARENT: isize = 0x0000_0020;
  const NOACTIVATE: isize = 0x0800_0000;
  const TOPMOST: isize = 0x0000_0008;
  const TOOLWINDOW: isize = 0x0000_0080;

  #[test]
  fn toggling_click_through_keeps_layered_and_unrelated_bits() {
    let other = NOACTIVATE | TOPMOST | TOOLWINDOW;

    let ignored = click_through_ex_style(other, true, LAYERED, TRANSPARENT);
    assert_eq!(ignored, other | LAYERED | TRANSPARENT);
    assert!(click_through_applied(ignored, true, LAYERED, TRANSPARENT));
    assert!(!click_through_applied(ignored, false, LAYERED, TRANSPARENT));

    let accepted = click_through_ex_style(ignored, false, LAYERED, TRANSPARENT);
    assert_eq!(accepted, other | LAYERED);
    assert!(click_through_applied(accepted, false, LAYERED, TRANSPARENT));
    assert!(!click_through_applied(accepted, true, LAYERED, TRANSPARENT));

    let ignored_again = click_through_ex_style(accepted, true, LAYERED, TRANSPARENT);
    assert_eq!(ignored_again, other | LAYERED | TRANSPARENT);
    assert!(click_through_applied(
      ignored_again,
      true,
      LAYERED,
      TRANSPARENT
    ));
  }

  #[test]
  fn missing_layered_bit_is_rejected_on_readback() {
    assert!(!click_through_applied(
      TRANSPARENT,
      true,
      LAYERED,
      TRANSPARENT
    ));
    assert!(!click_through_applied(
      NOACTIVATE,
      false,
      LAYERED,
      TRANSPARENT
    ));
  }

  #[test]
  fn placement_retries_once_when_first_move_is_nudged_by_scale_change() {
    let asked = PanelBounds {
      x: 40,
      y: 50,
      width: 380,
      height: 176,
    };
    let mut calls = 0;
    assert!(place_panel_with(
      asked,
      || {
        calls += 1;
        true
      },
      || Some((40, 50, 420, 226)),
    ));
    assert_eq!(calls, 1);

    let dpi_calls = std::cell::Cell::new(0);
    assert!(place_panel_with(
      asked,
      || {
        dpi_calls.set(dpi_calls.get() + 1);
        true
      },
      || {
        if dpi_calls.get() == 1 {
          Some((60, 75, 630, 339))
        } else {
          Some((40, 50, 420, 226))
        }
      },
    ));
    assert_eq!(dpi_calls.get(), 2);

    // A rectangle the system keeps a pixel off is still a placed panel.
    let mut adjusted_calls = 0;
    assert!(place_panel_with(
      asked,
      || {
        adjusted_calls += 1;
        true
      },
      || Some((40, 50, 421, 226)),
    ));
    assert_eq!(adjusted_calls, 2);

    assert!(!place_panel_with(
      asked,
      || false,
      || Some((40, 50, 420, 226))
    ));
  }
}
