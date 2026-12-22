use objc2::{AnyThread, rc::autoreleasepool};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
use objc2_vision::{
  VNImageRequestHandler, VNRecognizeTextRequest, VNRequest,
  VNRequestTextRecognitionLevel,
};

use crate::{ImageText, LanguageSupport};

/// Vision has no Slovak; Czech shares its letters but for `ľ`, `ĺ`, `ŕ`, `ô`
/// and `ä`, and reads it far better than no hint at all.
fn vision_language(language: &str) -> &str {
  match language.split('-').next().unwrap_or(language) {
    "cs" | "sk" => "cs-CZ",
    "de" => "de-DE",
    "es" => "es-ES",
    "fr" => "fr-FR",
    "it" => "it-IT",
    "pl" => "pl-PL",
    "pt" => "pt-BR",
    "ar" => "ar-SA",
    _ => "en-US",
  }
}

pub(crate) fn read(image: &[u8], language: &str) -> Result<ImageText, String> {
  autoreleasepool(|_| {
    let request = VNRecognizeTextRequest::new();
    request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
    request.setUsesLanguageCorrection(true);
    // The picture may be in any language; the app's own is the first guess.
    request.setAutomaticallyDetectsLanguage(true);
    request.setRecognitionLanguages(&NSArray::from_retained_slice(&[
      NSString::from_str(vision_language(language)),
      NSString::from_str("en-US"),
    ]));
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
      language: LanguageSupport::Available,
    })
  })
}
