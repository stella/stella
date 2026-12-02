//! Activity details as they are kept: scrubbed by `detail_scrub`, then
//! bounded, and history kept before the current detectors brought up to them.

use crate::{
  activity::{ActivitySegment, MAX_DETAIL_BYTES},
  detail_scrub::{document, title},
  foreground_app::bounded_metadata,
};

/// A kept title in its scrubbed, bounded form.
pub fn kept_title(text: &str) -> Option<String> {
  bounded_metadata(&title(text), MAX_DETAIL_BYTES)
}

/// A kept document path in its scrubbed, bounded form.
pub fn kept_document(path: &str) -> Option<String> {
  bounded_metadata(&document(path), MAX_DETAIL_BYTES)
}

/// Segments kept before the current detectors, scrubbed. Neighbours that
/// scrubbing made the same stretch become one, so what each moment shows
/// is exactly its scrubbed self and no moment is gained or lost.
pub(crate) fn scrubbed_segments(
  segments: Vec<ActivitySegment>,
) -> Vec<ActivitySegment> {
  let mut kept: Vec<ActivitySegment> = Vec::with_capacity(segments.len());
  for mut segment in segments {
    segment.window_title = segment.window_title.as_deref().and_then(kept_title);
    segment.document = segment.document.as_deref().and_then(kept_document);
    if let Some(last) = kept.last_mut()
      && last.continues_into(&segment)
    {
      last.end = segment.end;
      continue;
    }
    kept.push(segment);
  }
  kept
}

#[cfg(test)]
mod tests {
  use chrono::{DateTime, Duration, Utc};

  use super::*;
  use crate::detail_scrub::tests::{NEGATIVES, SplitMix, positives};

  #[test]
  fn a_hit_beside_the_cap_is_never_kept_in_part() {
    for (title, secret) in positives() {
      for padding in [400, 480, MAX_DETAIL_BYTES - 6, MAX_DETAIL_BYTES - 2] {
        let title = format!("{} {title}", "ž".repeat(padding / 2));
        let kept = kept_title(&title).unwrap();
        assert!(kept.len() <= MAX_DETAIL_BYTES);
        // No start of the value that the cap could have left behind.
        let head: String = secret.chars().take(6).collect();
        assert!(!kept.contains(&head), "{secret} at {padding}: {kept}");
      }
    }
  }

  fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::<Utc>::UNIX_EPOCH + Duration::seconds(1_790_000_000 + seconds)
  }

  fn segment(
    title: Option<String>,
    matter: Option<&str>,
    start: i64,
    end: i64,
  ) -> ActivitySegment {
    ActivitySegment {
      app_identifier: "com.microsoft.Outlook".into(),
      app_name: "Outlook".into(),
      window_title: title,
      document: None,
      browser_host: None,
      matter_id: matter.map(Into::into),
      call: false,
      start: at(start),
      end: at(end),
    }
  }

  fn covering(
    segments: &[ActivitySegment],
    instant: DateTime<Utc>,
  ) -> Option<&ActivitySegment> {
    segments
      .iter()
      .find(|segment| segment.start <= instant && instant < segment.end)
  }

  #[test]
  fn scrubbing_kept_segments_keeps_every_moment() {
    let mut random = SplitMix(0x7a11);
    let mut merged = 0;
    for _ in 0..400 {
      let mut segments = Vec::new();
      let mut clock = 0;
      for _ in 0..1 + random.below(12) {
        // Neighbours touch or leave a gap.
        clock += i64::try_from(random.below(2) * random.below(90)).unwrap();
        let length = 1 + i64::try_from(random.below(600)).unwrap();
        let title = match random.below(4) {
          0 => None,
          1 => Some(NEGATIVES[random.below(3)].to_string()),
          // Different before scrubbing, the same after it.
          _ => Some(format!(
            "Platba {} – podklady",
            [
              "CZ65 0800 0000 1920 0014 5399",
              "SK3112000000198742637541",
              "4000 0000 0000 0002",
            ][random.below(3)]
          )),
        };
        let matter = ["matter-a", "matter-b"].get(random.below(3)).copied();
        segments.push(segment(title, matter, clock, clock + length));
        clock += length;
      }
      let scrubbed = scrubbed_segments(segments.clone());
      merged += segments.len() - scrubbed.len();
      assert_eq!(scrubbed_segments(scrubbed.clone()), scrubbed);
      let instants = segments
        .iter()
        .flat_map(|segment| {
          [
            segment.start,
            segment.end,
            segment.end - Duration::milliseconds(1),
          ]
        })
        .chain([at(-1), at(clock + 1)]);
      for instant in instants {
        let before = covering(&segments, instant);
        let after = covering(&scrubbed, instant);
        assert_eq!(before.is_some(), after.is_some(), "{instant}");
        if let (Some(before), Some(after)) = (before, after) {
          assert_eq!(
            after.window_title,
            before.window_title.as_deref().and_then(kept_title)
          );
          assert_eq!(after.matter_id, before.matter_id);
          assert_eq!(after.app_identifier, before.app_identifier);
        }
      }
      let total = |segments: &[ActivitySegment]| {
        segments
          .iter()
          .map(|segment| segment.end - segment.start)
          .sum::<Duration>()
      };
      assert_eq!(total(&scrubbed), total(&segments));
    }
    assert!(merged > 0, "some neighbours became one stretch");
  }
}
