mod allocation_support;

#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

/// Owned clipboard writes do not copy the payload.
fn main() {
  allocation_support::run(|size, profiles| {
    let text = "x".repeat(size);
    let profile = profiles.start();
    stella_desktop_lib::clipboard_allocation_harness::write(text);
    // Only the one-element contents vector is allocated; the text is moved.
    let stats = profile.check("1 block, freed again", |stats| {
      stats.total_blocks == 1 && stats.max_bytes <= size && stats.curr_blocks == 0
    });
    drop(profile);
    println!(
      "clipboard size={size} allocations={} peak={}",
      stats.total_blocks, stats.max_bytes
    );
  });
}
