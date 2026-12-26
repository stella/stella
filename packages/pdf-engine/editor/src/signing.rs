use super::*;
use edit::reservation;

fn dict(doc: &EditDoc, parent: &Dict, key: &[u8]) -> Option<Dict> {
    doc.dget(parent, key)?.as_dict().cloned()
}
fn array(doc: &EditDoc, parent: &Dict, key: &[u8]) -> Vec<Obj> {
    doc.dget(parent, key)
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}
fn permission(doc: &EditDoc, params: &Dict) -> Option<f64> {
    doc.dget(params, b"P")?.as_f64()
}

#[derive(Default)]
struct Permissions {
    certification: Option<u8>,
    locked: bool,
    signed: bool,
}
impl Permissions {
    fn signature(&mut self, doc: &EditDoc, sig: &Dict, catalog: bool) {
        self.signed = true;
        let mut found = false;
        for r in array(doc, sig, b"Reference") {
            let Obj::Dict(transform) = doc.resolve(&r) else {
                continue;
            };
            let p = dict(doc, &transform, b"TransformParams").and_then(|v| permission(doc, &v));
            match doc
                .dget(&transform, b"TransformMethod")
                .as_ref()
                .and_then(Obj::as_name)
            {
                Some(b"DocMDP") => {
                    found = true;
                    let level = match p {
                        Some(1.0) => 1,
                        Some(3.0) => 3,
                        _ => 2,
                    };
                    self.certification = Some(self.certification.unwrap_or(3).min(level));
                }
                Some(b"FieldMDP") => self.locked |= p.is_some_and(|p| p < 3.0),
                _ => {}
            }
        }
        if catalog && !found {
            self.certification = Some(2);
        }
    }
    fn read(doc: &EditDoc) -> Self {
        let mut policy = Self::default();
        let cat = doc.catalog().unwrap_or_default();
        if let Some(sig) = dict(doc, &cat, b"Perms").and_then(|v| dict(doc, &v, b"DocMDP")) {
            policy.signature(doc, &sig, true);
        }
        let form = dict(doc, &cat, b"AcroForm").unwrap_or_default();
        let mut stack = vec![(array(doc, &form, b"Fields"), false, 0)];
        let mut visited = std::collections::HashSet::new();
        while let Some((fields, parent_signed, depth)) = stack.pop() {
            if depth > 64 {
                policy.locked = true;
                break;
            }
            for entry in fields {
                if let Some(r) = entry.as_ref()
                    && !visited.insert(r)
                {
                    policy.locked = true;
                    continue;
                }
                let Obj::Dict(field) = doc.resolve(&entry) else {
                    continue;
                };
                let value = dict(doc, &field, b"V");
                if let Some(sig) = &value {
                    policy.signature(doc, sig, false);
                }
                let signed = parent_signed || value.is_some();
                if signed
                    && dict(doc, &field, b"Lock")
                        .and_then(|v| permission(doc, &v))
                        .is_some_and(|p| p < 3.0)
                {
                    policy.locked = true;
                }
                if field.has(b"Kids") {
                    stack.push((array(doc, &field, b"Kids"), signed, depth + 1));
                }
            }
        }
        policy
    }
}
fn check(doc: &EditDoc) -> Result<(), JsValue> {
    let source = doc.source(0);
    if source.trailer.startxref.is_none() || !source.repairs().is_empty() {
        return Err("cannot_append".into());
    }
    Ok(())
}
#[wasm_bindgen]
impl DocumentEditor {
    #[wasm_bindgen(js_name=signingId)]
    pub fn signing_id(&mut self, id: &[u8]) -> Result<(), JsValue> {
        self.0.signing_id = Some(id.try_into().map_err(|_| "invalid_id")?);
        Ok(())
    }
    pub fn certification(&self) -> Option<u8> {
        Permissions::read(&self.0).certification
    }
    #[wasm_bindgen(js_name=annotationsAllowed)]
    pub fn annotations_allowed(&self) -> bool {
        let p = Permissions::read(&self.0);
        !p.locked && p.certification.is_none_or(|v| v == 3)
    }
    #[wasm_bindgen(js_name=appendMarks)]
    pub fn append_marks(&self) -> Result<Vec<u8>, JsValue> {
        check(&self.0)?;
        if !self.annotations_allowed() {
            return Err("certified".into());
        }
        reservation::append(&self.0).map_err(|e| e.code().into())
    }
    #[wasm_bindgen(js_name=stampPage)]
    pub fn stamp_page(&self, index: usize) -> Option<Vec<f64>> {
        let doc = &self.0;
        let id = doc.page(index).ok()?;
        // Match the viewer: reject an entire malformed box, including extra coordinates.
        let page_box = |key: &[u8]| -> Option<[f64; 4]> {
            let obj = doc.resolve(&doc.inherited(id, key)?);
            let [a, b, c, d] = obj.as_array()?.as_slice() else {
                return None;
            };
            let [a, b, c, d] = [a, b, c, d].map(|n| doc.resolve(n).as_f64().unwrap_or(f64::NAN));
            ([a, b, c, d].iter().all(|n| n.is_finite()) && a != c && b != d).then_some([
                a.min(c),
                b.min(d),
                a.max(c),
                b.max(d),
            ])
        };
        let media = page_box(b"MediaBox").unwrap_or([0., 0., 612., 792.]);
        let geom = PageGeom {
            media,
            crop: page_box(b"CropBox").unwrap_or(media),
            rotate: 0,
        };
        let [x, y, r, t] = geom.visible();
        let unit = doc
            .dget(&doc.get_dict(id)?, b"UserUnit")
            .and_then(|v| v.as_f64())
            .filter(|v| *v > 0.0 && v.is_finite())
            .unwrap_or(1.0);
        let rotate = doc
            .inherited(id, b"Rotate")
            .and_then(|v| doc.resolve(&v).as_f64())
            .filter(|v| v % 90.0 == 0.0)
            .unwrap_or(0.0);
        Some(vec![x, y, r - x, t - y, rotate.rem_euclid(360.0), unit])
    }
    #[wasm_bindgen(js_name=needsAppearances)]
    pub fn needs_appearances(&self) -> bool {
        let doc = &self.0;
        matches!(
            doc.catalog()
                .and_then(|c| dict(doc, &c, b"AcroForm"))
                .and_then(|f| doc.dget(&f, b"NeedAppearances")),
            Some(Obj::Bool(true))
        )
    }
    #[wasm_bindgen(js_name=canAppend)]
    pub fn can_append(&self) -> bool {
        check(&self.0).is_ok()
    }
    #[wasm_bindgen(js_name=prepareForm)]
    pub fn prepare_form(&mut self) -> Result<(), JsValue> {
        if self.needs_appearances() && !Permissions::read(&self.0).signed {
            let doc = &mut self.0;
            edit::forms::redraw(doc, None).map_err(|e| e.code())?;
            edit::forms::update_form(doc, &[], true).map_err(|e| e.code())?;
            let bytes = reservation::append(doc).map_err(|e| e.code())?;
            *self = DocumentEditor::new(bytes, None)?;
        }
        Ok(())
    }
    pub fn evidence(&mut self, key: &str, bytes: Vec<u8>) -> Result<(), JsValue> {
        if !matches!(key, "Certs" | "OCSPs" | "CRLs") {
            return Err("invalid_evidence".into());
        }
        let doc = &mut self.0;
        let root = doc.root().ok_or("missing_catalog")?;
        let mut cat = doc.catalog().ok_or("missing_catalog")?;
        let mut dss = dict(doc, &cat, b"DSS").unwrap_or_default();
        dss.set("Type", Obj::name(b"DSS"));
        let mut entries = array(doc, &dss, key.as_bytes());
        entries.push(Obj::Ref(stream(doc, Dict::new(), bytes)));
        dss.set(key, Obj::Array(entries));
        cat.set("DSS", doc.add(Obj::Dict(dss)));
        doc.set(root, Obj::Dict(cat));
        Ok(())
    }
    #[wasm_bindgen(js_name=appendEvidence)]
    pub fn append_evidence(&self) -> Result<Vec<u8>, JsValue> {
        check(&self.0)?;
        reservation::append(&self.0).map_err(|e| e.code().into())
    }
}

#[wasm_bindgen]
pub struct SignatureField {
    fonts: Dict,
    appearance: Option<(usize, [f64; 4], Ref)>,
    offset: usize,
}
#[wasm_bindgen]
impl SignatureField {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            fonts: Dict::new(),
            appearance: None,
            offset: 0,
        }
    }
    #[expect(
        clippy::too_many_arguments,
        reason = "Keep the positional JavaScript binding stable"
    )]
    pub fn font(
        &mut self,
        editor: &mut DocumentEditor,
        resource: &str,
        name: &str,
        file: &[u8],
        cmap: &[u8],
        metrics: &[f64],
        widths: &[u32],
    ) -> Result<(), JsValue> {
        embed_font(
            &mut editor.0,
            &mut self.fonts,
            (resource, name),
            file,
            cmap,
            metrics,
            widths,
        )
    }
    pub fn stamp(
        &mut self,
        editor: &mut DocumentEditor,
        page: usize,
        bounds: &[f64],
        size: &[f64],
        matrix: &[f64],
        commands: Vec<u8>,
    ) -> Result<(), JsValue> {
        let [w, h] = *size else {
            return Err("invalid_size".into());
        };
        let mut resources = Dict::new();
        resources.set("Font", Obj::Dict(self.fonts.clone()));
        let mut form = Dict::new();
        form.set("Type", Obj::name(b"XObject"));
        form.set("Subtype", Obj::name(b"Form"));
        form.set("BBox", rect([0.0, 0.0, w, h]));
        form.set(
            "Matrix",
            Obj::Array(matrix.iter().copied().map(Obj::Real).collect()),
        );
        form.set("Resources", Obj::Dict(resources));
        self.appearance = Some((
            page,
            bounds.try_into().map_err(|_| "invalid_bounds")?,
            stream(&mut editor.0, form, commands),
        ));
        Ok(())
    }
    pub fn offset(&self) -> usize {
        self.offset
    }
    pub fn reserve(
        &mut self,
        editor: &mut DocumentEditor,
        capacity: usize,
        date: &str,
        reason: &str,
        location: &str,
    ) -> Result<Vec<u8>, JsValue> {
        let doc = &mut editor.0;
        check(doc)?;
        if capacity > 16 * 1024 * 1024 || Permissions::read(doc).certification == Some(1) {
            return Err("invalid_signature".into());
        }
        let root = doc.root().ok_or("missing_catalog")?;
        let mut cat = doc.catalog().ok_or("missing_catalog")?;
        let mut form = dict(doc, &cat, b"AcroForm").unwrap_or_default();
        let mut fields = array(doc, &form, b"Fields");
        let taken = edit::forms::fields(doc);
        let prefix = if date.is_empty() {
            "DocTimeStamp"
        } else {
            "StellaSignature"
        };
        let name = (1..=taken.len() + 1)
            .map(|i| format!("{prefix}{i}"))
            .find(|name| !taken.iter().any(|f| f.name == *name))
            .ok_or("duplicate_field")?;
        let value = doc.add(Obj::Null);
        let mut field = Dict::new();
        field.set("Type", Obj::name(b"Annot"));
        field.set("Subtype", Obj::name(b"Widget"));
        field.set("FT", Obj::name(b"Sig"));
        field.set("T", Obj::Str(name.into_bytes()));
        field.set("V", value);
        field.set("F", Obj::Int(4));
        let page = doc
            .page(self.appearance.map_or(0, |a| a.0))
            .map_err(|e| e.code())?;
        field.set("P", page);
        field.set("Rect", rect(self.appearance.map_or([0.0; 4], |a| a.1)));
        if let Some((_, _, appearance)) = self.appearance {
            let mut ap = Dict::new();
            ap.set("N", appearance);
            field.set("AP", Obj::Dict(ap));
        }
        let widget = doc.add(Obj::Dict(field));
        let mut page_dict = doc.get_dict(page).ok_or("missing_page")?;
        let mut annots = array(doc, &page_dict, b"Annots");
        annots.push(Obj::Ref(widget));
        page_dict.set("Annots", Obj::Array(annots));
        doc.set(page, Obj::Dict(page_dict));
        fields.push(Obj::Ref(widget));
        form.set("Fields", Obj::Array(fields));
        form.set("SigFlags", Obj::Int(3));
        if let Some(Obj::Ref(r)) = cat.get(b"AcroForm") {
            doc.set(*r, Obj::Dict(form));
        } else {
            cat.set("AcroForm", Obj::Dict(form));
            doc.set(root, Obj::Dict(cat));
        }
        let (update, start) = reservation::reserve(doc, value, capacity, date, reason, location)
            .map_err(|e| e.code())?;
        let mut bytes = doc.source(0).data().to_vec();
        self.offset = bytes.len() + start;
        bytes.extend(update);
        Ok(bytes)
    }
}
