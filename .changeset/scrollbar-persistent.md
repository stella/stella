---
"@stll/ui": minor
---

Add the `scrollbar-persistent` class: the subtle scroll bar, drawn for as long as the content overflows instead of only while it scrolls. Firefox follows the system setting, and Safari on iOS hides the bar when idle. Add `scrollEdgeFadeOf`, which measures the edge fade without writing it. The edge fade's `--scroll-fade-*` properties no longer inherit, so a change restyles the scroller alone.
