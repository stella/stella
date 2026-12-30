fn main() {
  // Tauri embeds common controls v6 for the app. This crate's standalone
  // test executables need their own manifest so the loader can resolve
  // the named window subclass imports before the test harness starts.
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
    && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
  {
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!(
      "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' \
       name='Microsoft.Windows.Common-Controls' version='6.0.0.0' \
       processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
    );
  }
}
