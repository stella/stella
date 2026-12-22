use std::{env, fs, path::PathBuf};
fn main() {
    // Darkline's DLF1 bundle uses StandardFont order, with all lengths first.
    let fonts = [
        "Sans",
        "SansBold",
        "SansItalic",
        "SansBoldItalic",
        "Fixed",
        "FixedBold",
        "FixedItalic",
        "FixedBoldItalic",
        "Serif",
        "SerifBold",
        "SerifItalic",
        "SerifBoldItalic",
        "Dingbats",
        "Symbol",
    ]
    .map(|name| fs::read(format!("upstream/vendor/hayro-font/assets/Foxit{name}.pfb")).unwrap());
    let mut bytes = b"DLF1".to_vec();
    for font in &fonts {
        bytes.extend_from_slice(&(font.len() as u32).to_le_bytes());
    }
    for font in fonts {
        bytes.extend(font);
    }
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("fonts.bin"),
        bytes,
    )
    .unwrap();
}
