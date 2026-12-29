mod allocation_support;

#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

/// Unchanged sessions neither read nor allocate payloads.
fn main() {
  allocation_support::run(|size, profiles| {
    let fixture = stella_desktop_lib::session_allocation_harness::Fixture::new(size);
    fixture.retry();
    let profile = profiles.start();
    for _ in 0..4 {
      fixture.retry();
    }
    assert_eq!(
      fixture.reads(),
      0,
      "unchanged files must not be read or hashed"
    );
    profile.check("no allocation", |stats| {
      stats.total_blocks == 0 && stats.max_bytes == 0 && stats.curr_blocks == 0
    });
    drop(profile);
    println!("session gate size={size} reads=0 allocations=0 peak=0");

    fixture.invalidate_observation();
    let profile = profiles.start();
    fixture.retry();
    fixture.retry();
    assert_eq!(
      fixture.reads(),
      1,
      "changed metadata reads/hashes equal content exactly once"
    );
    // The newly computed digest replaces the session's observed hash.
    let stats = profile.check(
      "10 blocks, a peak of one payload, and a digest of 64 bytes kept",
      |stats| {
        stats.total_blocks == 10
          && stats.max_bytes <= size + 512
          && stats.curr_bytes == 64
      },
    );
    drop(fixture);
    profile.check("nothing kept after teardown", |freed| {
      freed.curr_blocks == 0
    });
    drop(profile);
    println!(
      "session hash size={size} reads=1 allocations={} peak={}",
      stats.total_blocks, stats.max_bytes
    );
  });
}
