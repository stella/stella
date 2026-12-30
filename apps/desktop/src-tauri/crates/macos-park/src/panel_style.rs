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
}
