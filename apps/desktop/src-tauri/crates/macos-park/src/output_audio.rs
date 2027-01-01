//! The default output device: whether it plays through headphones, and its
//! volume, read and set through CoreAudio. Devices are named by their
//! CoreAudio UID, which stays the same across launches. No permission
//! prompt is involved, and no audio is read.

use std::{mem::size_of, ptr};

use core_foundation::{
  base::TCFType,
  string::{CFString, CFStringRef},
};

use crate::microphone::{
  AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize,
  AudioObjectPropertyAddress, AudioTransport, ELEMENT_MAIN, SYSTEM_OBJECT, address,
  device_for_uid, four_char_code, transport,
};

const DEFAULT_OUTPUT_DEVICE: u32 = four_char_code(b"dOut");
const DEVICE_UID: u32 = four_char_code(b"uid ");
const DATA_SOURCE: u32 = four_char_code(b"ssrc");
/// The headphone jack of a built-in output.
const HEADPHONES_SOURCE: u32 = four_char_code(b"hdpn");
/// The volume the menu bar control sets, across all channels.
const VIRTUAL_MAIN_VOLUME: u32 = four_char_code(b"vmvc");
const SCOPE_OUTPUT: u32 = four_char_code(b"outp");
const SCOPE_INPUT: u32 = four_char_code(b"inpt");
const DEVICE_STREAMS: u32 = four_char_code(b"stm#");
const STREAM_TERMINAL_TYPE: u32 = four_char_code(b"term");
/// What an output stream ends in when it is worn or held to the ear:
/// CoreAudio's headphones, then USB's headphones, handset and headset.
const EAR_TERMINALS: [u32; 4] = [four_char_code(b"hdph"), 0x0302, 0x0401, 0x0402];
/// More streams than this on one device are not read.
const MAX_STREAMS: usize = 64;

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
  fn AudioObjectSetPropertyData(
    object: u32,
    address: *const AudioObjectPropertyAddress,
    qualifier_size: u32,
    qualifier: *const std::ffi::c_void,
    size: u32,
    data: *const std::ffi::c_void,
  ) -> i32;
}

const fn output_address(selector: u32) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress {
    selector,
    scope: SCOPE_OUTPUT,
    element: ELEMENT_MAIN,
  }
}

/// The UID of the device sound plays through now.
pub fn default_output_device_id() -> Option<String> {
  let mut device = 0u32;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the property is an AudioObjectID and `device` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      SYSTEM_OBJECT,
      &address(DEFAULT_OUTPUT_DEVICE),
      0,
      ptr::null(),
      &mut size,
      (&raw mut device).cast(),
    )
  };
  if status != 0 || device == 0 {
    return None;
  }
  let mut uid: CFStringRef = ptr::null();
  let mut size = size_of::<CFStringRef>() as u32;
  // SAFETY: the property is a CFStringRef and `uid` is a writable pointer.
  let status = unsafe {
    AudioObjectGetPropertyData(
      device,
      &address(DEVICE_UID),
      0,
      ptr::null(),
      &mut size,
      (&raw mut uid).cast(),
    )
  };
  if status != 0 || uid.is_null() {
    return None;
  }
  // SAFETY: CoreAudio returns the UID retained for the caller (create
  // rule); wrapping takes that ownership and releases it on drop.
  let uid = unsafe { CFString::wrap_under_create_rule(uid) }.to_string();
  (!uid.is_empty()).then_some(uid)
}

/// Whether the device with UID `id` plays into the listener's ears rather
/// than the room: Bluetooth (most of which are headphones or headsets), a
/// built-in output on its headphone jack, or another device that says it is
/// worn or has a microphone, as a USB headset does. `None` while it is not
/// connected.
pub fn output_plays_on_headphones(id: &str) -> Option<bool> {
  let device = device_for_uid(id)?;
  Some(match transport(device)? {
    AudioTransport::Bluetooth => true,
    AudioTransport::BuiltIn => read_u32(device, DATA_SOURCE) == Some(HEADPHONES_SOURCE),
    AudioTransport::Other => plays_on_headset(
      streams(device, SCOPE_OUTPUT)
        .into_iter()
        .filter_map(terminal_type),
      !streams(device, SCOPE_INPUT).is_empty(),
    ),
  })
}

/// Whether a device that is neither built in nor Bluetooth is a headset.
/// Many USB headsets call their output a speaker, so a microphone on the
/// same device counts too.
fn plays_on_headset(
  mut output_terminals: impl Iterator<Item = u32>,
  has_microphone: bool,
) -> bool {
  has_microphone || output_terminals.any(|terminal| EAR_TERMINALS.contains(&terminal))
}

/// The CoreAudio objects of a device's streams in `scope`.
fn streams(device: u32, scope: u32) -> Vec<u32> {
  let address = AudioObjectPropertyAddress {
    selector: DEVICE_STREAMS,
    scope,
    element: ELEMENT_MAIN,
  };
  let mut size = 0u32;
  // SAFETY: only the property's size is asked for, written to a u32.
  let status = unsafe {
    AudioObjectGetPropertyDataSize(device, &address, 0, ptr::null(), &mut size)
  };
  let count = (size as usize / size_of::<u32>()).min(MAX_STREAMS);
  if status != 0 || count == 0 {
    return Vec::new();
  }
  let mut streams = vec![0u32; count];
  let mut size = (count * size_of::<u32>()) as u32;
  // SAFETY: the property is an array of AudioObjectIDs, and `size` is what
  // `streams` holds, so no more than that is written.
  let status = unsafe {
    AudioObjectGetPropertyData(
      device,
      &address,
      0,
      ptr::null(),
      &mut size,
      streams.as_mut_ptr().cast(),
    )
  };
  if status != 0 {
    return Vec::new();
  }
  streams.truncate(size as usize / size_of::<u32>());
  streams
}

fn terminal_type(stream: u32) -> Option<u32> {
  let mut terminal = 0u32;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the property is a UInt32 and `terminal` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      stream,
      &address(STREAM_TERMINAL_TYPE),
      0,
      ptr::null(),
      &mut size,
      (&raw mut terminal).cast(),
    )
  };
  (status == 0).then_some(terminal)
}

/// The volume of the device with UID `id`, from 0 to 1; `None` for a
/// device without a volume of its own, such as most digital outputs.
pub fn output_volume(id: &str) -> Option<f32> {
  let device = device_for_uid(id)?;
  let mut volume = 0f32;
  let mut size = size_of::<f32>() as u32;
  // SAFETY: the property is a Float32 and `volume` is a writable f32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      device,
      &output_address(VIRTUAL_MAIN_VOLUME),
      0,
      ptr::null(),
      &mut size,
      (&raw mut volume).cast(),
    )
  };
  (status == 0 && volume.is_finite()).then_some(volume.clamp(0.0, 1.0))
}

/// Sets the volume of the device with UID `id`; whether it took.
pub fn set_output_volume(id: &str, volume: f32) -> bool {
  let Some(device) = device_for_uid(id) else {
    return false;
  };
  let volume = volume.clamp(0.0, 1.0);
  // SAFETY: the property is a Float32, `volume` lives across the call and
  // its size is given.
  let status = unsafe {
    AudioObjectSetPropertyData(
      device,
      &output_address(VIRTUAL_MAIN_VOLUME),
      0,
      ptr::null(),
      size_of::<f32>() as u32,
      (&raw const volume).cast(),
    )
  };
  status == 0
}

fn read_u32(device: u32, selector: u32) -> Option<u32> {
  let mut value = 0u32;
  let mut size = size_of::<u32>() as u32;
  // SAFETY: the property is a UInt32 and `value` is a writable u32.
  let status = unsafe {
    AudioObjectGetPropertyData(
      device,
      &output_address(selector),
      0,
      ptr::null(),
      &mut size,
      (&raw mut value).cast(),
    )
  };
  (status == 0).then_some(value)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn an_unknown_device_has_no_route_or_volume() {
    let id = "stella-no-such-audio-device";
    assert_eq!(output_plays_on_headphones(id), None);
    assert_eq!(output_volume(id), None);
    assert!(!set_output_volume(id, 0.5));
  }

  #[test]
  fn a_headset_is_told_from_a_speaker() {
    const USB_SPEAKER: u32 = 0x0301;
    const USB_HEADSET: u32 = 0x0402;
    assert!(plays_on_headset([USB_HEADSET].into_iter(), false));
    // Its output says speaker, but it has a microphone.
    assert!(plays_on_headset([USB_SPEAKER].into_iter(), true));
    assert!(!plays_on_headset([USB_SPEAKER].into_iter(), false));
    assert!(!plays_on_headset([].into_iter(), false));
  }

  /// The selectors above are written by hand; this proves the default
  /// output lookup against the running system wherever it has one, without
  /// changing anything.
  #[test]
  fn the_default_output_reads_back_by_its_uid() {
    let Some(id) = default_output_device_id() else {
      return;
    };
    assert!(output_plays_on_headphones(&id).is_some());
    let device = device_for_uid(&id).unwrap();
    assert!(!streams(device, SCOPE_OUTPUT).is_empty());
    if let Some(volume) = output_volume(&id) {
      assert!((0.0..=1.0).contains(&volume));
    }
  }
}
