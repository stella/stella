use windows::{
  Globalization::Language,
  Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform,
    ColorManagementMode, ExifOrientationMode, SoftwareBitmap,
  },
  Media::Ocr::OcrEngine,
  Storage::Streams::{DataWriter, InMemoryRandomAccessStream},
  core::HSTRING,
};

use crate::{ImageText, LanguageSupport};

pub(crate) fn read(image: &[u8], language: &str) -> Result<ImageText, String> {
  read_with_ocr(image, language)
    .map_err(|error| format!("Windows could not read the picture: {}", error.code()))
}

fn read_with_ocr(image: &[u8], language: &str) -> windows::core::Result<ImageText> {
  let asked = Language::CreateLanguage(&HSTRING::from(language))?;
  let supported = OcrEngine::IsLanguageSupported(&asked)?;
  let support = if supported {
    LanguageSupport::Available
  } else {
    LanguageSupport::PackMissing
  };
  let engine = if supported {
    OcrEngine::TryCreateFromLanguage(&asked)
  } else {
    OcrEngine::TryCreateFromUserProfileLanguages()
  };
  let Ok(engine) = engine else {
    // No pack at all: nothing was read, and the missing one is why.
    return Ok(ImageText {
      text: String::new(),
      language: LanguageSupport::PackMissing,
    });
  };
  let bitmap = decode(image)?;
  let mut lines = Vec::new();
  for line in &engine.RecognizeAsync(&bitmap)?.join()?.Lines()? {
    lines.push(line.Text()?.to_string_lossy());
  }
  Ok(ImageText {
    text: lines.join("\n"),
    language: support,
  })
}

/// Decodes the image, scaled down to what the recognizer accepts.
fn decode(image: &[u8]) -> windows::core::Result<SoftwareBitmap> {
  let stream = InMemoryRandomAccessStream::new()?;
  let writer = DataWriter::CreateDataWriter(&stream)?;
  writer.WriteBytes(image)?;
  writer.StoreAsync()?.join()?;
  writer.DetachStream()?;
  stream.Seek(0)?;
  let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
  let transform = BitmapTransform::new()?;
  let (width, height) = (decoder.PixelWidth()?, decoder.PixelHeight()?);
  let limit = OcrEngine::MaxImageDimension()?;
  let longest = width.max(height);
  if longest > limit {
    let scaled = |side: u32| {
      let side = u64::from(side) * u64::from(limit) / u64::from(longest);
      u32::try_from(side).unwrap_or(limit).max(1)
    };
    transform.SetScaledWidth(scaled(width))?;
    transform.SetScaledHeight(scaled(height))?;
  }
  decoder
    .GetSoftwareBitmapTransformedAsync(
      BitmapPixelFormat::Bgra8,
      BitmapAlphaMode::Premultiplied,
      &transform,
      ExifOrientationMode::IgnoreExifOrientation,
      ColorManagementMode::DoNotColorManage,
    )?
    .join()
}
