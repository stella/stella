//! Today's date as the clock in the Windows taskbar writes it: the short
//! format of the user's region, or the one they set themselves.

use windows_sys::Win32::Globalization::{DATE_SHORTDATE, GetDateFormatEx};

/// More than any short date takes, the terminating null included.
const MAX_DATE: usize = 80;

/// `None` when Windows does not answer; the caller has its own way to write
/// a date.
pub fn taskbar_date() -> Option<String> {
  let mut date = [0_u16; MAX_DATE];
  // SAFETY: A null locale is the user's own and a null time is now; the
  // buffer holds `MAX_DATE` UTF-16 units, which the call writes at most. The
  // last parameter is reserved and null.
  let written = unsafe {
    GetDateFormatEx(
      std::ptr::null(),
      DATE_SHORTDATE,
      std::ptr::null(),
      std::ptr::null(),
      date.as_mut_ptr(),
      MAX_DATE as i32,
      std::ptr::null(),
    )
  };
  // The count includes the terminating null; zero is a failure.
  let written = usize::try_from(written).ok()?.checked_sub(1)?;
  String::from_utf16(&date[..written.min(MAX_DATE)]).ok()
}

#[cfg(test)]
mod tests {
  use super::taskbar_date;

  #[test]
  fn the_date_is_written_whole() {
    let date = taskbar_date().unwrap();
    assert!(date.chars().any(char::is_numeric), "{date:?}");
    assert!(!date.contains('\0'), "{date:?}");
  }
}
