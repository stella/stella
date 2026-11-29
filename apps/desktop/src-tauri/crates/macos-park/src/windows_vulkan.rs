//! Asks the Vulkan loader (vulkan-1.dll), which comes with the graphics
//! driver, for the Vulkan version it offers. The speech engine needs Vulkan
//! 1.2; with an older loader, or none, it must never call into the DLL.

use windows_sys::Win32::{
  Foundation::FreeLibrary,
  System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
  },
};

/// A Vulkan version, as `vkEnumerateInstanceVersion` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct VulkanVersion {
  pub major: u32,
  pub minor: u32,
}

impl VulkanVersion {
  /// From Vulkan's packed `VK_MAKE_API_VERSION` form.
  pub const fn from_packed(packed: u32) -> Self {
    Self {
      major: (packed >> 22) & 0x7f,
      minor: (packed >> 12) & 0x3ff,
    }
  }
}

/// The loader's Vulkan version; `None` without vulkan-1.dll in the system
/// folder, or with a Vulkan 1.0 loader, which lacks
/// `vkEnumerateInstanceVersion`. Only the system folder is searched, so a
/// DLL planted beside stella is never loaded here. The loader is unloaded
/// again: the speech engine runs in a process of its own.
pub fn vulkan_loader_version() -> Option<VulkanVersion> {
  let name: Vec<u16> = "vulkan-1.dll\0".encode_utf16().collect();
  // SAFETY: a NUL-terminated name and no file handle, as the call requires.
  let module = unsafe {
    LoadLibraryExW(
      name.as_ptr(),
      std::ptr::null_mut(),
      LOAD_LIBRARY_SEARCH_SYSTEM32,
    )
  };
  if module.is_null() {
    return None;
  }
  // SAFETY: a loaded module and a NUL-terminated name.
  let version =
    unsafe { GetProcAddress(module, c"vkEnumerateInstanceVersion".as_ptr().cast()) }
      .and_then(|enumerate| {
        // SAFETY: the loader exports `VkResult vkEnumerateInstanceVersion(uint32_t*)`
        // under this name, with the system calling convention.
        let enumerate: unsafe extern "system" fn(*mut u32) -> i32 = unsafe {
          std::mem::transmute::<
            unsafe extern "system" fn() -> isize,
            unsafe extern "system" fn(*mut u32) -> i32,
          >(enumerate)
        };
        let mut packed = 0u32;
        // SAFETY: the function writes one `u32`; 0 is `VK_SUCCESS`.
        (unsafe { enumerate(&raw mut packed) } == 0)
          .then(|| VulkanVersion::from_packed(packed))
      });
  // SAFETY: `module` was loaded above and is released once; nothing from it
  // is used afterwards.
  unsafe { FreeLibrary(module) };
  version
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_packed_version_reads_as_major_and_minor() {
    // VK_MAKE_API_VERSION(0, 1, 3, 290)
    let packed = (1 << 22) | (3 << 12) | 290;
    assert_eq!(
      VulkanVersion::from_packed(packed),
      VulkanVersion { major: 1, minor: 3 }
    );
    assert!(VulkanVersion::from_packed(packed) >= VulkanVersion { major: 1, minor: 2 });
  }
}
