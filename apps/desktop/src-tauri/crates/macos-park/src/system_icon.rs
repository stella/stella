//! The icons macOS itself uses, drawn as PNG, so a setting the app points at
//! looks the way System Settings shows it.

use objc2::{AnyThread, available, rc::Retained};
use objc2_app_kit::{
  NSBitmapImageFileType, NSBitmapImageRep, NSFontWeightRegular, NSImage,
  NSImageSymbolConfiguration, NSWorkspace,
};
use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString};
use objc2_uniform_type_identifiers::UTType;

/// Points; a Retina screen shows it at 32 points in full detail.
const ICON_SIZE: f64 = 64.0;
/// Points; the menu bar draws its symbols at about half of it.
const SYMBOL_SIZE: f64 = 32.0;

/// The type of any data at all, which has no icon of its own.
const BLANK_DOCUMENT_TYPE: &str = "public.data";

/// Where an icon comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemIcon<'a> {
  /// The type identifier of an icon the system draws.
  ContentType(&'a str),
  /// The bundle whose icon Finder shows.
  Bundle(&'a str),
  /// The name of a symbol the system draws, black on nothing, in its own
  /// proportions.
  Symbol(&'a str),
}

/// The icon as PNG; `None` where this macOS version has none.
pub fn system_icon_png(icon: SystemIcon<'_>) -> Option<Vec<u8>> {
  // Content types, their icons and the symbols came with macOS 11.
  if !available!(macos = 11.0) {
    return None;
  }
  objc2::rc::autoreleasepool(|_| {
    let icon_size = NSSize::new(ICON_SIZE, ICON_SIZE);
    let image = image(icon)?;
    match icon {
      SystemIcon::Symbol(_) => png(&image, image.size()),
      SystemIcon::Bundle(_) => png(&image, icon_size),
      // AppKit answers a type without an icon of its own with the blank
      // document every unknown file gets, which says nothing.
      SystemIcon::ContentType(_) => png(&image, icon_size)
        .filter(|drawn| blank_document_png(icon_size).as_ref() != Some(drawn)),
    }
  })
}

fn blank_document_png(size: NSSize) -> Option<Vec<u8>> {
  let blank = image(SystemIcon::ContentType(BLANK_DOCUMENT_TYPE))?;
  png(&blank, size)
}

fn image(icon: SystemIcon<'_>) -> Option<Retained<NSImage>> {
  let workspace = NSWorkspace::sharedWorkspace();
  match icon {
    SystemIcon::ContentType(identifier) => {
      let content_type = UTType::typeWithIdentifier(&NSString::from_str(identifier))?;
      Some(workspace.iconForContentType(&content_type))
    }
    // AppKit answers a missing file with a generic icon.
    SystemIcon::Bundle(path) => std::path::Path::new(path)
      .exists()
      .then(|| workspace.iconForFile(&NSString::from_str(path))),
    SystemIcon::Symbol(name) => {
      // SAFETY: AppKit's weight constant is set for the life of the process.
      let weight = unsafe { NSFontWeightRegular };
      NSImage::imageWithSystemSymbolName_accessibilityDescription(
        &NSString::from_str(name),
        None,
      )?
      .imageWithSymbolConfiguration(
        &NSImageSymbolConfiguration::configurationWithPointSize_weight(
          SYMBOL_SIZE,
          weight,
        ),
      )
    }
  }
}

fn png(image: &NSImage, size: NSSize) -> Option<Vec<u8>> {
  let mut rect = NSRect::new(NSPoint::new(0.0, 0.0), size);
  // SAFETY: `rect` is a live, writable NSRect for the whole call, and no
  // hints are passed.
  let drawn =
    unsafe { image.CGImageForProposedRect_context_hints(&raw mut rect, None, None) }?;
  let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &drawn);
  // SAFETY: An empty dictionary holds no value of a wrong type.
  let data = unsafe {
    bitmap.representationUsingType_properties(
      NSBitmapImageFileType::PNG,
      &NSDictionary::new(),
    )
  }?;
  Some(data.to_vec())
}

#[cfg(test)]
mod tests {
  use super::{SystemIcon, system_icon_png};

  const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

  #[test]
  fn a_known_bundle_has_an_icon_and_a_missing_one_has_none() {
    let finder = SystemIcon::Bundle("/System/Library/CoreServices/Finder.app");
    assert!(system_icon_png(finder).unwrap().starts_with(PNG_SIGNATURE));
    assert_eq!(
      system_icon_png(SystemIcon::Bundle("/System/Library/None.app")),
      None
    );
    assert_eq!(
      system_icon_png(SystemIcon::ContentType("app.stll.no-such-type")),
      None
    );
  }

  #[test]
  fn a_type_without_an_icon_of_its_own_has_none() {
    assert_eq!(
      system_icon_png(SystemIcon::ContentType(super::BLANK_DOCUMENT_TYPE)),
      None
    );
    let folder = system_icon_png(SystemIcon::ContentType("public.folder")).unwrap();
    assert!(folder.starts_with(PNG_SIGNATURE));
  }

  #[test]
  fn the_menu_bar_symbols_exist_and_keep_their_proportions() {
    // The PNG header holds the width, then the height, big endian.
    let side =
      |png: &[u8], at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
    for name in ["battery.100", "magnifyingglass", "switch.2", "wifi"] {
      let png = system_icon_png(SystemIcon::Symbol(name)).unwrap();
      assert!(png.starts_with(PNG_SIGNATURE), "{name}");
    }
    let battery = system_icon_png(SystemIcon::Symbol("battery.100")).unwrap();
    assert!(side(&battery, 16) > side(&battery, 20));
    assert_eq!(
      system_icon_png(SystemIcon::Symbol("app.stll.no-such-symbol")),
      None
    );
  }
}
