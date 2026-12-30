//! Whether the lid of a portable Mac is closed. macOS cuts its built-in
//! microphone off then, yet still lists it and lets it deliver silence.

use core_foundation::{
  base::{CFType, CFTypeRef, TCFType},
  boolean::CFBoolean,
  string::{CFString, CFStringRef},
};
use std::ffi::{CStr, c_char, c_void};

const POWER_ROOT: &CStr = c"IOPMrootDomain";
/// Present only on a Mac with a lid.
const LID_CLOSED: &str = "AppleClamshellState";

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
  fn IOServiceMatching(name: *const c_char) -> *mut c_void;
  fn IOServiceGetMatchingService(main_port: u32, matching: *mut c_void) -> u32;
  fn IORegistryEntryCreateCFProperty(
    entry: u32,
    key: CFStringRef,
    allocator: *const c_void,
    options: u32,
  ) -> CFTypeRef;
  fn IOObjectRelease(object: u32) -> i32;
}

/// A Mac without a lid, or one whose state cannot be read, counts as open.
pub fn lid_closed() -> bool {
  // SAFETY: The name is a live C string. The dictionary it returns (or null,
  // which finds nothing) is consumed by the lookup.
  let root =
    unsafe { IOServiceGetMatchingService(0, IOServiceMatching(POWER_ROOT.as_ptr())) };
  if root == 0 {
    return false;
  }
  let key = CFString::from_static_string(LID_CLOSED);
  // SAFETY: `root` is a live registry entry and `key` a live CFString; a null
  // allocator is the default one. The result is owned here, or null.
  let state = unsafe {
    IORegistryEntryCreateCFProperty(
      root,
      key.as_concrete_TypeRef(),
      std::ptr::null(),
      0,
    )
  };
  // SAFETY: The lookup handed `root` to this call, which releases it once.
  let _released = unsafe { IOObjectRelease(root) };
  if state.is_null() {
    return false;
  }
  // SAFETY: Non-null and owned by this call under the create rule.
  let state = unsafe { CFType::wrap_under_create_rule(state) };
  state
    .downcast::<CFBoolean>()
    .is_some_and(|closed| closed == CFBoolean::true_value())
}

#[cfg(test)]
mod tests {
  #[test]
  fn the_lid_reads_without_failing() {
    let _closed = super::lid_closed();
  }
}
