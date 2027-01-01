use super::{
    DocumentEditor, PdfSources, assembly_options, document_content::editing_font, rewrite,
};
use flate2::read::ZlibDecoder;
use reader_ops::Bytes;
use reader_ops::edit::{
    self, Align, EditDoc, FontSpec, PageGeom, Pick, StandardFont, TextBox, catalog, links, outline,
    stamp,
};
use reader_ops::pdf::{Dict, Obj};
use std::collections::HashSet;
use std::io::Read;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
impl PdfSources {
    /// Assemble just the visible source pages, keeping the base catalog independent of the inputs.
    #[wasm_bindgen(js_name = bundleDocument)]
    pub fn bundle_document(&self, front: usize) -> Result<DocumentEditor, JsValue> {
        let mut doc = self.output().doc;
        let blank = edit::source(
            Arc::new(Bytes::Owned(edit::blank_pdf(595.28, 841.89))),
            None,
            None,
            doc.source_count() as u16,
        )
        .map_err(|e| e.code())?;
        let source = doc.add_source(Arc::new(blank));
        let total = (1..source)
            .map(|s| doc.source_pages(s).len())
            .sum::<usize>();
        if front > 2000 || total + front > 2000 || total == 0 {
            return Err("limit".into());
        }
        let mut picks = vec![
            Pick {
                source,
                page: 0,
                rotate: 0
            };
            front
        ];
        for source in 1..source {
            picks.extend((0..doc.source_pages(source).len()).map(|page| Pick {
                source,
                page,
                rotate: 0,
            }));
        }
        doc.set_pages(picks, assembly_options())
            .map_err(|e| e.code())?;
        DocumentEditor::new(rewrite(&doc)?, Some(total + front))
    }
}

fn attachment(annot: &Dict) -> bool {
    annot.name(b"Subtype") == Some(b"FileAttachment")
}

fn has_payload(value: &Obj) -> bool {
    let dict = match value {
        Obj::Array(values) => return values.iter().any(has_payload),
        Obj::Dict(dict) => dict,
        Obj::Stream(stream) => &stream.dict,
        _ => return false,
    };
    dict.is_type(b"EmbeddedFile")
        || (dict.has(b"EF") && (dict.is_type(b"Filespec") || dict.has(b"F") || dict.has(b"UF")))
        || dict.iter().any(|(_, v)| has_payload(v))
}

/// Remove document and page attachment associations. Reject other reachable
/// embedded payloads (for example multimedia or an attached structure element)
/// rather than silently including a file outside the selected pages.
fn exclude_attachments(doc: &mut EditDoc) -> Result<(), JsValue> {
    let root = doc.root().ok_or("unsupported")?;
    let mut cat = doc.catalog().ok_or("unsupported")?;
    cat.remove(b"AF");
    cat.remove(b"Collection");
    if let Some(Obj::Dict(mut names)) = doc.dget(&cat, b"Names")
        && names.remove(b"EmbeddedFiles").is_some()
    {
        cat.set("Names", Obj::Dict(names));
    }
    doc.set(root, Obj::Dict(cat));
    for page in doc.pages() {
        let mut pd = doc.get_dict(page).ok_or("unsupported")?;
        let mut changed = pd.remove(b"AF").is_some();
        if let Some(Obj::Array(mut annots)) = doc.dget(&pd, b"Annots") {
            let count = annots.len();
            annots.retain(|a| !doc.resolve(a).as_dict().is_some_and(attachment));
            if annots.len() != count {
                pd.set("Annots", Obj::Array(annots));
                changed = true;
            }
        }
        if changed {
            doc.set(page, Obj::Dict(pd));
        }
    }
    let mut pending = vec![root];
    if let Some(info) = doc.info_ref() {
        pending.push(info);
    }
    let mut seen = HashSet::new();
    while let Some(reference) = pending.pop() {
        if !seen.insert(reference) {
            continue;
        }
        if seen.len() > 350_000 {
            return Err("limit".into());
        }
        let Some(obj) = doc.get(reference) else {
            continue;
        };
        if has_payload(&obj) {
            return Err("unsupported".into());
        }
        obj.refs(&mut pending);
    }
    Ok(())
}

#[wasm_bindgen]
impl DocumentEditor {
    #[wasm_bindgen(js_name = bundlePageCount)]
    pub fn bundle_page_count(&self) -> Result<usize, JsValue> {
        if self.protected() {
            return Err("protected".into());
        }
        let cat = self.0.catalog().ok_or("unsupported")?;
        if self
            .0
            .dget(&cat, b"AcroForm")
            .and_then(|f| f.as_dict().map(|d| d.has(b"XFA")))
            .unwrap_or(false)
        {
            return Err("unsupported".into());
        }
        let count = self.0.page_count();
        if count == 0 || count > 2000 {
            return Err("limit".into());
        }
        Ok(count)
    }

    /// Fit a whole front-matter label inside its assigned row, including long titles.
    #[wasm_bindgen(js_name = bundleText)]
    pub fn bundle_text(
        &mut self,
        page: usize,
        coords: &[f64],
        text: String,
        size: f64,
        bold: bool,
        right: bool,
    ) -> Result<(), JsValue> {
        let rect: [f64; 4] = coords.try_into().map_err(|_| "invalid")?;
        if !(6.0..=48.0).contains(&size)
            || text.chars().count() > 512
            || !rect.iter().all(|n| n.is_finite())
            || rect[2] <= rect[0]
            || rect[3] <= rect[1]
        {
            return Err("invalid".into());
        }
        let font =
            editing_font(&text, bold, false).or_else(|_| editing_font(&text, false, false))?;
        let mut item = TextBox {
            rect,
            text,
            font,
            size,
            align: if right { Align::Right } else { Align::Left },
            ..Default::default()
        };
        let mut split_tokens = false;
        loop {
            let mut candidate = self.0.clone();
            let set = edit::add_text(&mut candidate, page, &item).map_err(|e| e.code())?;
            if set.lines_left == 0
                && set.rect[0] >= rect[0] - 0.01
                && set.rect[2] <= rect[2] + 0.01
                && set.rect[3] <= rect[3] + 0.01
            {
                self.0 = candidate;
                return Ok(());
            }
            if item.size <= 6.0 {
                if split_tokens {
                    return Err("text_does_not_fit".into());
                }
                // Native word wrapping leaves very long exhibit IDs unbroken.
                let mut wrapped = String::new();
                let mut word = String::new();
                for ch in item.text.chars() {
                    if ch.is_whitespace() {
                        wrapped.push_str(&word);
                        word.clear();
                        wrapped.push(ch);
                        continue;
                    }
                    word.push(ch);
                    if edit::measure_text(&item.font, &word, item.size).map_err(|e| e.code())?
                        > rect[2] - rect[0]
                    {
                        word.pop();
                        wrapped.push_str(&word);
                        wrapped.push('\n');
                        word.clear();
                        word.push(ch);
                    }
                }
                wrapped.push_str(&word);
                item.text = wrapped;
                split_tokens = true;
                continue;
            }
            item.size = (item.size - 1.0).max(6.0);
        }
    }

    #[wasm_bindgen(js_name = bundleLink)]
    pub fn bundle_link(
        &mut self,
        page: usize,
        coords: &[f64],
        target: usize,
    ) -> Result<(), JsValue> {
        let rect = coords.try_into().map_err(|_| "invalid")?;
        let spec = links::LinkSpec::new(
            rect,
            links::LinkTarget::GoTo {
                page: target,
                fit: links::DestFit::Fit,
            },
        );
        links::add(&mut self.0, page, &spec)
            .map(|_| ())
            .map_err(|e| e.code().into())
    }

    #[wasm_bindgen(js_name = bundleOutline)]
    pub fn bundle_outline(
        &mut self,
        titles: Vec<String>,
        pages: &[u32],
        groups: Vec<String>,
    ) -> Result<(), JsValue> {
        if titles.len() != pages.len() || titles.len() != groups.len() {
            return Err("invalid".into());
        }
        let entry = |title: String, page: usize| outline::Entry {
            title,
            target: outline::Target::Page(outline::View {
                page,
                ..Default::default()
            }),
            open: true,
            ..Default::default()
        };
        let mut items: Vec<outline::Entry> = Vec::new();
        let mut previous = String::new();
        for ((title, &page), group) in titles.into_iter().zip(pages).zip(groups) {
            let doc = entry(title, page as usize);
            if group.is_empty() {
                items.push(doc);
            } else {
                if previous != group {
                    items.push(entry(group.clone(), page as usize));
                }
                items.last_mut().ok_or("invalid")?.children.push(doc);
            }
            previous = group;
        }
        outline::set(&mut self.0, &items).map_err(|e| e.code().into())
    }

    /// Apply native page/Bates labels in physical output order. The PDF page
    /// label tree and visible stamp use the very same generated strings.
    #[wasm_bindgen(js_name = bundleNumbers)]
    #[expect(
        clippy::too_many_arguments,
        reason = "Flat wasm-bindgen arguments keep worker data typed"
    )]
    pub fn bundle_numbers(
        &mut self,
        start: u32,
        prefix: Option<String>,
        digits: usize,
        font: &str,
        size: f64,
        position: &str,
        margin: f64,
    ) -> Result<Vec<String>, JsValue> {
        if start > 999_999_999
            || !(1..=12).contains(&digits)
            || prefix.as_ref().is_some_and(|p| p.chars().count() > 64)
            || !(6.0..=36.0).contains(&size)
            || !(4.0..=144.0).contains(&margin)
        {
            return Err("invalid".into());
        }
        let count = self.bundle_page_count()?;
        let pages: Vec<_> = (0..count).collect();
        let numbering = edit::Numbering {
            format: "{n}".into(),
            start: start.into(),
            bates: prefix.as_ref().map(|_| (String::new(), digits)),
        };
        let mut labels = edit::number_labels(&numbering, &pages, count);
        if let Some(prefix) = prefix {
            for (_, label) in &mut labels {
                label.insert_str(0, &prefix);
            }
        }
        let sample = &labels.last().ok_or("invalid")?.1;
        let anchor = stamp::Anchor::parse(position).ok_or("invalid")?;
        let (standard, base) = match font {
            "Helvetica" => (StandardFont::Helvetica, stamp::StampFont::Helvetica),
            "Times-Roman" => (StandardFont::TimesRoman, stamp::StampFont::Helvetica),
            "Courier" => (StandardFont::Courier, stamp::StampFont::Courier),
            _ => return Err("invalid".into()),
        };
        let face = FontSpec::Standard(standard);
        let face = if edit::measure_text(&face, sample, size).is_err() {
            let packed: Option<&[u8]> = match font {
                "Times-Roman" => Some(include_bytes!(
                    "../upstream/crates/ops/fonts/LiberationSerif-Regular.ttf.z"
                )),
                "Courier" => Some(include_bytes!(
                    "../upstream/crates/ops/fonts/LiberationMono-Regular.ttf.z"
                )),
                _ => None,
            };
            let mut selected = None;
            if let Some(packed) = packed {
                let mut bytes = Vec::new();
                ZlibDecoder::new(packed)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "invalid_font_assets")?;
                let embedded = FontSpec::embedded(Arc::new(bytes), 0);
                if edit::measure_text(&embedded, sample, size).is_ok() {
                    selected = Some(embedded);
                }
            }
            Some(match selected {
                Some(face) => face,
                None => editing_font(sample, false, false)?,
            })
        } else if font == "Times-Roman" {
            Some(face)
        } else {
            None
        };
        let spec = stamp::StampSpec {
            font: base,
            face,
            size,
            color: [0., 0., 0.],
            opacity: 1.,
            rotate: 0.,
            anchor,
            margin,
            offset: (0., 0.),
            under: false,
            origin: None,
            invisible: false,
            letter_spacing: 0.,
            ocg: None,
            artifact_subtype: Some(
                if position.starts_with("top") {
                    "Header"
                } else {
                    "Footer"
                }
                .into(),
            ),
        };
        let boxes = stamp::stamp(&mut self.0, &labels, &spec).map_err(|e| e.code())?;
        let mut ranges = Vec::with_capacity(count);
        let mut printed = Vec::with_capacity(count);
        for ((page, label), [x, y, right, bottom]) in labels.into_iter().zip(boxes) {
            let id = self.0.page(page).map_err(|e| e.code())?;
            let (w, h) = PageGeom::of(&self.0, id).size();
            if x < -0.01 || y < -0.01 || right > w + 0.01 || bottom > h + 0.01 {
                return Err("text_does_not_fit".into());
            }
            printed.push(label.clone());
            ranges.push(catalog::PageLabelRange {
                start_page: page,
                style: catalog::LabelStyle::None,
                prefix: Some(label),
                start_num: 1,
            });
        }
        catalog::set_page_labels(&mut self.0, &ranges).map_err(|e| e.code())?;
        Ok(printed)
    }

    #[wasm_bindgen(js_name = saveBundle)]
    pub fn save_bundle(&mut self) -> Result<Vec<u8>, JsValue> {
        exclude_attachments(&mut self.0)?;
        self.save()
    }
}
