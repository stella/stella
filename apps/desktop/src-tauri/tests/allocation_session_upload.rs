mod allocation_support;

#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

/// How many blocks one upload may take, whatever the document's size.
/// Windows takes more: a store write there opens and holds every folder on the
/// way to the file, which takes two blocks a folder and the growth of the path
/// and of the list of folders. That growth is not a fixed number a folder, so
/// the limit leaves room for a few folders more than a runner has.
const MAX_BLOCKS: u64 = if cfg!(windows) { 240 } else { 200 };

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
      "at most 200 blocks (Windows: 240) and a peak of one payload and 48 KiB",
      |stats| stats.total_blocks <= MAX_BLOCKS && stats.max_bytes <= size + 48 * 1024,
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
