//! Count-only physical-device query. No layers, extensions or logical device
//! are needed to discover whether a compute backend can start.

use std::{ffi::c_void, ptr};

const VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO: u32 = 1;
const VK_SUCCESS: i32 = 0;

#[repr(C)]
pub(super) struct InstanceCreateInfo {
  structure_type: u32,
  next: *const c_void,
  flags: u32,
  application_info: *const c_void,
  layer_count: u32,
  layers: *const *const std::ffi::c_char,
  extension_count: u32,
  extensions: *const *const std::ffi::c_char,
}

type Handle = *mut c_void;
pub(super) type Create = unsafe extern "system" fn(
  *const InstanceCreateInfo,
  *const c_void,
  *mut Handle,
) -> i32;
pub(super) type Enumerate =
  unsafe extern "system" fn(Handle, *mut u32, *mut Handle) -> i32;
pub(super) type Destroy = unsafe extern "system" fn(Handle, *const c_void);

/// # Safety
/// All three entry points must belong to the same live Vulkan loader.
pub(super) unsafe fn has_device(
  create: Create,
  enumerate: Enumerate,
  destroy: Destroy,
) -> bool {
  let info = InstanceCreateInfo {
    structure_type: VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
    next: ptr::null(),
    flags: 0,
    application_info: ptr::null(),
    layer_count: 0,
    layers: ptr::null(),
    extension_count: 0,
    extensions: ptr::null(),
  };
  let mut instance = ptr::null_mut();
  // SAFETY: the instance uses default allocation and no optional features.
  if unsafe { create(&raw const info, ptr::null(), &raw mut instance) } != VK_SUCCESS {
    return false;
  }
  let mut count = 0;
  // SAFETY: a null devices array requests only the count for the live instance.
  let status = unsafe { enumerate(instance, &raw mut count, ptr::null_mut()) };
  // SAFETY: the instance has no children and used the default allocator.
  unsafe { destroy(instance, ptr::null()) };
  status == VK_SUCCESS && count > 0
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::cell::Cell;

  thread_local! {
    static RESULT: Cell<(i32, u32)> = const { Cell::new((0, 0)) };
    static DESTROYS: Cell<u32> = const { Cell::new(0) };
  }

  unsafe extern "system" fn create(
    _: *const InstanceCreateInfo,
    _: *const c_void,
    out: *mut Handle,
  ) -> i32 {
    // SAFETY: the probe supplies a writable instance slot.
    unsafe { out.write(ptr::dangling_mut()) };
    VK_SUCCESS
  }

  unsafe extern "system" fn enumerate(
    _: Handle,
    count: *mut u32,
    _: *mut Handle,
  ) -> i32 {
    let (status, devices) = RESULT.get();
    // SAFETY: the probe supplies a writable device count.
    unsafe { count.write(devices) };
    status
  }

  unsafe extern "system" fn destroy(_: Handle, _: *const c_void) {
    DESTROYS.set(DESTROYS.get() + 1);
  }

  #[test]
  fn only_success_with_devices_enables_the_gpu_and_every_instance_is_released() {
    const VK_INCOMPLETE: i32 = 5;
    for status in [VK_SUCCESS, VK_INCOMPLETE, -3] {
      for count in [0, 1, 2] {
        RESULT.set((status, count));
        DESTROYS.set(0);
        // SAFETY: all three functions implement the same simulated loader.
        let available = unsafe { has_device(create, enumerate, destroy) };
        assert_eq!(available, matches!((status, count), (VK_SUCCESS, 1 | 2)));
        assert_eq!(DESTROYS.get(), 1);
      }
    }
  }
}
