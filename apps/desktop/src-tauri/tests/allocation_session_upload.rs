mod allocation_support;

#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

/// Checkpoints move one file buffer and release the manager.
fn main() {
  allocation_support::run(|size, profiles| {
    let fixture = stella_desktop_lib::session_allocation_harness::Fixture::new(size);
    let warm_server = fixture.start_upload();
    fixture.retry();
    warm_server.join().unwrap();
    fixture.reset_reads();
    let server = fixture.start_upload();
    let profile = profiles.start();
    fixture.retry();
    server.join().unwrap();
    assert_eq!(
      fixture.reads(),
      1,
      "the upload fingerprint must prevent a second read/hash"
    );
    // One owned file buffer plus fixed HTTP/runtime/store overhead: at most
    // 1.75 times the payload at S, and 1.075 times at 10S.
    let stats = profile.check(
      "at most 200 blocks and a peak of one payload and 48 KiB",
      |stats| stats.total_blocks <= 200 && stats.max_bytes <= size + 48 * 1024,
    );
    drop(fixture);
    let freed = profile.check("nothing kept after teardown", |freed| {
      freed.curr_blocks == 0
    });
    drop(profile);
    println!(
      "session upload size={size} reads=1 allocations={} peak={} retained_after_teardown={}",
      stats.total_blocks, stats.max_bytes, freed.curr_bytes
    );
  });
}
