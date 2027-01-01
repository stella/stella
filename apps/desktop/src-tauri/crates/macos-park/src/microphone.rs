//! Which apps are capturing from a microphone right now, from CoreAudio's
//! per-process objects (macOS 14 and later; earlier systems report none).
//! Only each capturing process's bundle identifier is read: never audio,
//! devices or levels, and no permission prompt is involved. Also how an
//! audio device is connected, read from its CoreAudio properties.

use std::{ffi::c_void, mem::size_of, ptr};

use core_foundation::{
  base::TCFType,
  string::{CFString, CFStringRef},
};

#[repr(C)]
pub(crate) struct AudioObjectPropertyAddress {
  pub(crate) selector: u32,
  pub(crate) scope: u32,
  pub(crate) element: u32,
}

pub(crate) const fn four_char_code(code: &[u8; 4]) -> u32 {
  u32::from_be_bytes(*code)
}

pub(crate) const SYSTEM_OBJECT: u32 = 1;
const PROCESS_OBJECT_LIST: u32 = four_char_code(b"prs#");
const PROCESS_BUNDLE_ID: u32 = four_char_code(b"pbid");
const PROCESS_IS_RUNNING_INPUT: u32 = four_char_code(b"piri");
const TRANSLATE_UID_TO_DEVICE: u32 = four_char_code(b"uidd");
const DEVICE_TRANSPORT_TYPE: u32 = four_char_code(b"tran");
const TRANSPORT_BUILT_IN: u32 = four_char_code(b"bltn");
const TRANSPORT_BLUETOOTH: u32 = four_char_code(b"blue");
const TRANSPORT_BLUETOOTH_LE: u32 = four_char_code(b"blea");
/// What CoreAudio answers for a UID no device has.
const UNKNOWN_OBJECT: u32 = 0;
const SCOPE_GLOBAL: u32 = four_char_code(b"glob");
pub(crate) const ELEMENT_MAIN: u32 = 0;
/// More capturing processes than this is not a call worth attributing.
const MAX_PROCESSES: usize = 512;

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
  pub(crate) fn AudioObjectGetPropertyDataSize(
    object: u32,
    address: *const AudioObjectPropertyAddress,
    qualifier_size: u32,
    qualifier: *const c_void,
    size: *mut u32,
  ) -> i32;
  pub(crate) fn AudioObjectGetPropertyData(
    object: u32,
    address: *const AudioObjectPropertyAddress,
    qualifier_size: u32,
    qualifier: *const c_void,
    size: *mut u32,
    data: *mut c_void,
  ) -> i32;
}

/// Bundle identifiers of the processes capturing microphone input. Helper
/// processes report their own identifiers; callers map them to their app.
pub fn microphone_input_bundle_ids() -> Vec<String> {
  process_objects()
    .into_iter()
    .filter(|&object| is_running_input(object))
    .filter_map(bundle_id)
    .collect()
}

/// How an audio device is connected to this Mac.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioTransport {
  /// Part of the Mac itself, such as its microphone.
  BuiltIn,
  /// A Bluetooth or Bluetooth LE device, such as a headset.
  Bluetooth,
  /// USB, Thunderbolt, a virtual device or anything else.
  Other,
}

/// How the audio device with CoreAudio UID `uid` is connected; `None` when
/// no connected device has that UID.
pub fn audio_device_transport(uid: &str) -> Option<AudioTransport> {
  transport(device_for_uid(uid)?)
}

/// The CoreAudio object of the device with UID `uid`, while it is connected.
pub(crate) fn device_for_uid(uid: &str) -> Option<u32> {
  let uid = CFString::new(uid);
  let uid_ref = uid.as_concrete_TypeRef();
  let mut device = UNKNOWN_OBJECT;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the qualifier is a valid CFStringRef that `uid` keeps alive, its
  // size is given, and the answer is an AudioObjectID written to a u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      SYSTEM_OBJECT,
      &address(TRANSLATE_UID_TO_DEVICE),
      size_of::<CFStringRef>() as u32,
      (&raw const uid_ref).cast(),
      &mut size,
      (&raw mut device).cast(),
    )
  };
  (status == 0 && device != UNKNOWN_OBJECT).then_some(device)
}

/// How the device with CoreAudio object `device` is connected.
pub(crate) fn transport(device: u32) -> Option<AudioTransport> {
  let mut transport = 0u32;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the property is a UInt32 and `transport` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      device,
      &address(DEVICE_TRANSPORT_TYPE),
      0,
      ptr::null(),
      &mut size,
      (&raw mut transport).cast(),
    )
  };
  if status != 0 {
    return None;
  }
  Some(match transport {
    TRANSPORT_BUILT_IN => AudioTransport::BuiltIn,
    TRANSPORT_BLUETOOTH | TRANSPORT_BLUETOOTH_LE => AudioTransport::Bluetooth,
    _ => AudioTransport::Other,
  })
}

pub(crate) fn address(selector: u32) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress {
    selector,
    scope: SCOPE_GLOBAL,
    element: ELEMENT_MAIN,
  }
}

fn process_objects() -> Vec<u32> {
  let address = address(PROCESS_OBJECT_LIST);
  let mut size = 0u32;
  // SAFETY: `address` is a valid property address, no qualifier is passed,
  // and `size` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyDataSize(SYSTEM_OBJECT, &address, 0, ptr::null(), &mut size)
  };
  if status != 0 {
    return Vec::new();
  }
  let count = (size as usize / size_of::<u32>()).min(MAX_PROCESSES);
  if count == 0 {
    return Vec::new();
  }
  let mut objects = vec![0u32; count];
  let mut size = u32::try_from(count * size_of::<u32>()).unwrap_or(0);
  // SAFETY: `objects` provides `size` writable bytes of u32 slots, the
  // element type of this property.
  let status = unsafe {
    AudioObjectGetPropertyData(
      SYSTEM_OBJECT,
      &address,
      0,
      ptr::null(),
      &mut size,
      objects.as_mut_ptr().cast(),
    )
  };
  if status != 0 {
    return Vec::new();
  }
  objects.truncate(size as usize / size_of::<u32>());
  objects
}

fn is_running_input(object: u32) -> bool {
  let mut running = 0u32;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the property is a UInt32 and `running` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      object,
      &address(PROCESS_IS_RUNNING_INPUT),
      0,
      ptr::null(),
      &mut size,
      (&raw mut running).cast(),
    )
  };
  status == 0 && running != 0
}

fn bundle_id(object: u32) -> Option<String> {
  let mut value: CFStringRef = ptr::null();
  let mut size = size_of::<CFStringRef>() as u32;
  // SAFETY: the property is a CFStringRef and `value` is a writable pointer.
  let status = unsafe {
    AudioObjectGetPropertyData(
      object,
      &address(PROCESS_BUNDLE_ID),
      0,
      ptr::null(),
      &mut size,
      (&raw mut value).cast(),
    )
  };
  if status != 0 || value.is_null() {
    return None;
  }
  // SAFETY: CoreAudio returns the bundle identifier retained for the caller
  // (create rule); wrapping takes that ownership and releases it on drop.
  let value = unsafe { CFString::wrap_under_create_rule(value) }.to_string();
  (!value.is_empty()).then_some(value)
}

#[cfg(test)]
mod tests {
  use super::*;

  const PROCESS_PID: u32 = four_char_code(b"ppid");

  fn pid(object: u32) -> Option<i32> {
    let mut pid = 0i32;
    let mut size = size_of::<i32>() as u32;
    // SAFETY: the property is a pid_t and `pid` is a writable i32.
    let status = unsafe {
      AudioObjectGetPropertyData(
        object,
        &address(PROCESS_PID),
        0,
        ptr::null(),
        &mut size,
        (&raw mut pid).cast(),
      )
    };
    (status == 0).then_some(pid)
  }

  #[test]
  fn an_unknown_device_has_no_transport() {
    assert_eq!(audio_device_transport("stella-no-such-audio-device"), None);
  }

  /// The selectors and struct layout above are written by hand; this proves
  /// them against the running system. Querying the HAL makes this test a
  /// CoreAudio client, so it must appear in the process list (macOS 14+),
  /// not capturing input, and without a bundle identifier.
  #[test]
  fn the_process_list_finds_this_test_process_not_capturing() {
    let objects = process_objects();
    assert!(!objects.is_empty(), "CoreAudio listed no processes");
    let me = i32::try_from(std::process::id()).unwrap();
    let own = objects
      .iter()
      .copied()
      .find(|&object| pid(object) == Some(me))
      .expect("this test process is listed after querying the HAL");
    assert!(!is_running_input(own));
    assert_eq!(bundle_id(own), None);
    assert!(
      microphone_input_bundle_ids()
        .iter()
        .all(|bundle_id| !bundle_id.is_empty())
    );
  }
}
