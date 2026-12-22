// Compiled beside the upstream Revision in reader-ops by signing.sh.
pub fn reserve(
    doc: &EditDoc,
    value: Ref,
    capacity: usize,
    date: &str,
    reason: &str,
    location: &str,
) -> Result<(Vec<u8>, usize)> {
    let mut body = if date.is_empty() {
        b"<</Type/DocTimeStamp/Filter/Adobe.PPKLite/SubFilter/ETSI.RFC3161".to_vec()
    } else {
        let mut body = b"<</Type/Sig/Filter/Adobe.PPKLite/SubFilter/ETSI.CAdES.detached/M".to_vec();
        crate::pdf::obj::write_string(&mut body, date.as_bytes());
        body
    };
    for (key, text) in [("/Reason", reason), ("/Location", location)] {
        if !text.is_empty() {
            body.extend_from_slice(key.as_bytes());
            crate::pdf::obj::write_string(&mut body, &encode_text(text));
        }
    }
    let revision = Revision::reserve(doc, value, body, capacity)?;
    Ok((revision.update, revision.contents.start))
}
pub fn append(doc: &EditDoc) -> Result<Vec<u8>> {
    let mut bytes = doc.source(0).data().to_vec();
    doc.write_update(
        &mut bytes,
        doc.source(0).data().len() as u64,
        &mut SaveReport::default(),
        None,
    )?;
    Ok(bytes)
}
