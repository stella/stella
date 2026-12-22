use objc2::{AnyThread, available, rc::autoreleasepool};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
use objc2_vision::{
  VNImageRequestHandler, VNRecognizeTextRequest, VNRequest,
  VNRequestTextRecognitionLevel,
};

use crate::{ImageText, LanguageSupport};

/// The recognizer closest to a language, and how well it can read it.
fn vision_language(language: &str) -> (&'static str, LanguageSupport) {
  let tag = match language.split('-').next().unwrap_or(language) {
    "cs" => "cs-CZ",
    // Vision has no Slovak; Czech shares its letters but for `ľ`, `ĺ`, `ŕ`, `ô`
    // and `ä`, and reads it far better than no hint at all.
    "sk" => return ("cs-CZ", LanguageSupport::Approximate),
    "en" => "en-US",
    "de" => "de-DE",
    "es" => "es-ES",
    "fr" => "fr-FR",
    "it" => "it-IT",
    "pl" => "pl-PL",
    "pt" => "pt-BR",
    "ar" => "ar-SA",
    _ => return ("en-US", LanguageSupport::Approximate),
  };
  (tag, LanguageSupport::Available)
}

/// The languages to try, best guess first, of those this macOS can read; an
/// unsupported one fails the whole request. Empty keeps Vision's default.
fn languages(
  request: &VNRecognizeTextRequest,
  expected: &'static str,
) -> Vec<&'static str> {
  if !available!(macos = 12.0) {
    return Vec::new();
  }
  // SAFETY: the method exists from macOS 12, and takes no arguments.
  let Ok(supported) =
    (unsafe { request.supportedRecognitionLanguagesAndReturnError() })
  else {
    return Vec::new();
  };
  let supported: Vec<String> = supported.iter().map(|tag| tag.to_string()).collect();
  [expected, "en-US"]
    .into_iter()
    .filter(|tag| supported.iter().any(|known| known == tag))
    .collect()
}

pub(crate) fn read(image: &[u8], language: &str) -> Result<ImageText, String> {
  autoreleasepool(|_| {
    let request = VNRecognizeTextRequest::new();
    request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
    request.setUsesLanguageCorrection(true);
    // The picture may be in any language; the app's own is the first guess.
    if available!(macos = 13.0) {
      request.setAutomaticallyDetectsLanguage(true);
    }
    let (expected, support) = vision_language(language);
    let languages = languages(&request, expected);
    // Before macOS 12 the list is unknown, and only English is certain.
    let support = if languages.contains(&expected) || expected == "en-US" {
      support
    } else {
      LanguageSupport::Approximate
    };
    let languages: Vec<_> = languages.into_iter().map(NSString::from_str).collect();
    if !languages.is_empty() {
      request.setRecognitionLanguages(&NSArray::from_retained_slice(&languages));
    }
    let handler = VNImageRequestHandler::initWithData_options(
      VNImageRequestHandler::alloc(),
      &NSData::with_bytes(image),
      &NSDictionary::new(),
    );
    let requests: &VNRequest = &request;
    handler
      .performRequests_error(&NSArray::from_slice(&[requests]))
      .map_err(|error| {
        format!("Vision could not read the picture: {}", error.code())
      })?;
    let lines = request
      .results()
      .map(|results| {
        results
          .iter()
          .filter_map(|line| {
            Some(line.topCandidates(1).firstObject()?.string().to_string())
          })
          .collect::<Vec<_>>()
      })
      .unwrap_or_default();
    Ok(ImageText {
      text: lines.join("\n"),
      language: support,
    })
  })
}
