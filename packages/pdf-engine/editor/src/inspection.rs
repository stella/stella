// Disposable worker inputs. Never return these copies as user documents.
use super::*;
use std::collections::HashMap;

fn resources(doc: &EditDoc, page: Ref) -> Dict {
    doc.inherited(page, b"Resources")
        .and_then(|v| doc.resolve(&v).as_dict().cloned())
        .unwrap_or_default()
}

/// Re-read only selected pages using the explicit simple-font encoding.
/// Localize inherited resources so shared fonts and unselected pages are untouched.
#[wasm_bindgen(js_name = encodedCopy)]
pub fn encoded_copy(bytes: Vec<u8>, pages: &[u32]) -> Result<Option<Vec<u8>>, JsValue> {
    let mut doc = DocumentEditor::new(bytes, None)?.0;
    let mut changed = false;
    for &index in pages {
        let r = doc.page(index as usize).map_err(|e| e.code())?;
        let mut res = resources(&doc, r);
        let Some(Obj::Dict(mut fonts)) = doc.dget(&res, b"Font") else {
            continue;
        };
        let mut local = false;
        for (_, v) in &mut fonts.0 {
            let Obj::Dict(mut f) = doc.resolve(v) else {
                continue;
            };
            if matches!(f.name(b"Subtype"), Some(b"Type1" | b"TrueType"))
                && f.get(b"Encoding").is_some()
                && f.remove(b"ToUnicode").is_some()
            {
                *v = Obj::Ref(doc.add(Obj::Dict(f)));
                local = true;
            }
        }
        if local {
            let mut page = doc.get_dict(r).ok_or("invalid_page")?;
            res.set("Font", Obj::Dict(fonts));
            page.set("Resources", Obj::Dict(res));
            doc.set(r, Obj::Dict(page));
            changed = true;
        }
    }
    changed.then(|| rewrite(&doc)).transpose()
}

fn pixels(doc: &EditDoc, res: &Dict, depth: u8, seen: &mut HashMap<Ref, u8>) -> f64 {
    let Some(Obj::Dict(objects)) = doc.dget(res, b"XObject") else {
        return 0.;
    };
    let mut total = 0.;
    for (_, v) in objects.iter() {
        let Some(r) = v.as_ref() else { continue };
        let previous = seen.get(&r).copied();
        if previous.is_some_and(|d| d <= depth) {
            continue;
        }
        seen.insert(r, depth);
        let Some(d) = doc.get_dict(r) else { continue };
        match d.name(b"Subtype") {
            Some(b"Image") if previous.is_none() => {
                let size = |key: &[u8]| {
                    doc.dget(&d, key)
                        .and_then(|v| v.as_f64())
                        .unwrap_or_default()
                        .max(0.)
                };
                total += size(b"Width") * size(b"Height");
            }
            Some(b"Form") if depth < 8 => {
                if let Some(Obj::Dict(nested)) = doc.dget(&d, b"Resources") {
                    total += pixels(doc, &nested, depth + 1, seen);
                }
            }
            _ => (),
        }
    }
    total
}

#[wasm_bindgen(getter_with_clone)]
pub struct PrintedPage {
    pub incomplete: bool,
    pub values: Vec<String>,
    /// x0, y0, x1, y1 and whether the value is a single selection.
    pub boxes: Vec<f64>,
}

fn text(doc: &EditDoc, v: &Obj) -> Option<String> {
    match doc.resolve(v) {
        Obj::Str(bytes) => Some(reader_core::decode_text_raw(&bytes)),
        _ => None,
    }
}

fn bounds(doc: &EditDoc, d: &Dict, key: &[u8]) -> Option<[f64; 4]> {
    let Obj::Array(a) = doc.dget(d, key)? else {
        return None;
    };
    let mut b = [0.; 4];
    for (i, n) in b.iter_mut().enumerate() {
        *n = doc.resolve(a.get(i)?).as_f64()?
    }
    Some(b)
}

#[wasm_bindgen]
pub struct PrintInspection {
    doc: EditDoc,
    flatten: bool,
}
#[wasm_bindgen]
impl PrintInspection {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Result<Self, JsValue> {
        Ok(Self {
            doc: DocumentEditor::new(bytes, None)?.0,
            flatten: false,
        })
    }

    #[wasm_bindgen(getter,js_name=pageCount)]
    pub fn page_count(&self) -> usize {
        self.doc.page_count()
    }

    pub fn page(&mut self, index: usize) -> Result<PrintedPage, JsValue> {
        let doc = &mut self.doc;
        let r = doc.page(index).map_err(|e| e.code())?;
        let mut page = doc.get_dict(r).ok_or("invalid_page")?;
        let mut facts = PrintedPage {
            incomplete: matches!(
                doc.catalog().and_then(|c| doc.dget(&c, b"NeedsRendering")),
                Some(Obj::Bool(true))
            ),
            values: vec![],
            boxes: vec![],
        };
        let Some(Obj::Array(annotations)) = doc.dget(&page, b"Annots") else {
            return Ok(facts);
        };
        let mut visible = vec![];
        for item in annotations {
            let Obj::Dict(a) = doc.resolve(&item) else {
                continue;
            };
            if doc
                .dget(&a, b"F")
                .and_then(|n| n.as_f64())
                .unwrap_or_default() as u32
                & 34
                != 0
            {
                continue;
            }
            let rect = bounds(doc, &a, b"Rect");
            if rect.is_some_and(|[x, y, u, v]| x == u || y == v) {
                continue;
            }
            let widget = a.name(b"Subtype") == Some(b"Widget");
            if widget || a.name(b"Subtype") == Some(b"FreeText") {
                let entry = |key: &[u8]| {
                    doc.dget(&a, key).or_else(|| {
                        doc.inherited(a.get(b"Parent")?.as_ref()?, key)
                            .map(|v| doc.resolve(&v))
                    })
                };
                let selected = match entry(if widget { b"V" } else { b"Contents" }) {
                    Some(Obj::Array(v)) => v,
                    Some(Obj::Stream(_)) => {
                        facts.incomplete = true;
                        vec![]
                    }
                    Some(v) => vec![v],
                    None => vec![],
                };
                let mut options = HashMap::new();
                if let Some(Obj::Array(opts)) = entry(b"Opt") {
                    for opt in opts {
                        if let Obj::Array(pair) = doc.resolve(&opt)
                            && let [key, value] = pair.as_slice()
                            && let (Some(k), Some(v)) = (text(doc, key), text(doc, value))
                        {
                            options.insert(k, v);
                        }
                    }
                }
                for v in &selected {
                    let Some(value) = text(doc, v) else { continue };
                    let value = options.get(&value).unwrap_or(&value);
                    if value.trim().is_empty() {
                        continue;
                    }
                    let appearance = doc
                        .dget(&a, b"AP")
                        .and_then(|ap| doc.dget(ap.as_dict()?, b"N"));
                    let bbox = appearance
                        .as_ref()
                        .and_then(|n| bounds(doc, n.as_dict()?, b"BBox"));
                    if rect.is_none()
                        || bbox.is_none_or(|[x, y, u, v]| x == u || y == v)
                        || item.as_ref().is_none()
                    {
                        facts.incomplete = true;
                    }
                    if facts.values.len() >= 500 {
                        facts.incomplete = true;
                        break;
                    }
                    facts.values.push(value.clone());
                    facts.boxes.extend(rect.unwrap_or_default());
                    facts.boxes.push(if selected.len() == 1 { 1. } else { 0. });
                }
            }
            if a.get(b"AP").is_some() && visible.len() < 500 {
                visible.push(item);
                self.flatten = true;
            } else if visible.len() >= 500 {
                facts.incomplete = true
            }
        }
        page.set("Annots", Obj::Array(visible));
        doc.set(r, Obj::Dict(page));
        Ok(facts)
    }

    // A widget's appearance can itself contain a scan. Count resources
    // after flattening, including images inside those added forms.
    #[wasm_bindgen(js_name = imagePixels)]
    pub fn image_pixels(&self, index: usize) -> Result<f64, JsValue> {
        let r = self.doc.page(index).map_err(|e| e.code())?;
        Ok(pixels(
            &self.doc,
            &resources(&self.doc, r),
            0,
            &mut HashMap::new(),
        ))
    }

    pub fn flattened(&mut self) -> Result<Option<Vec<u8>>, JsValue> {
        if !self.flatten {
            return Ok(None);
        }
        // Use existing appearances only. Regenerating them would hide stale fields.
        edit::form_author::flatten(&mut self.doc, None).map_err(|e| e.code())?;
        edit::form_author::flatten_annotations(&mut self.doc, None).map_err(|e| e.code())?;
        rewrite(&self.doc).map(Some)
    }
}
