use reader_core::{CancelToken, Document, PixelRect, RenderRequest};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn init() -> Result<(), JsValue> {
    if !reader_core::install_web_standard_fonts(include_bytes!(concat!(
        env!("OUT_DIR"),
        "/fonts.bin"
    ))) || !reader_core::install_web_cmaps(include_bytes!(
        "../upstream/vendor/hayro-cmap/assets/cmaps.brotli"
    )) {
        return Err("invalid_font_assets".into());
    }
    Ok(())
}

#[wasm_bindgen]
pub struct PdfDocument(Document);
fn failure(error: reader_core::Error) -> JsValue {
    error.code().into()
}

#[wasm_bindgen]
impl PdfDocument {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>, password: Option<String>) -> Result<Self, JsValue> {
        Document::from_bytes(bytes, password.as_deref())
            .map(Self)
            .map_err(failure)
    }
    #[wasm_bindgen(getter)]
    pub fn encrypted(&self) -> bool {
        self.0.is_encrypted()
    }
    #[wasm_bindgen(getter, js_name = pageCount)]
    pub fn page_count(&self) -> usize {
        self.0.page_count()
    }
    pub fn width(&self, page: usize) -> Result<f32, JsValue> {
        Ok(self.0.page_size(page).map_err(failure)?.w)
    }
    pub fn height(&self, page: usize) -> Result<f32, JsValue> {
        Ok(self.0.page_size(page).map_err(failure)?.h)
    }
    pub fn text(&self, page: usize) -> Result<String, JsValue> {
        Ok(self.0.text_page(page).map_err(failure)?.text())
    }
    pub fn render(&self, page: usize, w: u32, h: u32) -> Result<Vec<u8>, JsValue> {
        if w == 0 || h == 0 || w.saturating_mul(h) > 16_777_216 {
            return Err("invalid_size".into());
        }
        let size = self.0.page_size(page).map_err(failure)?;
        let scale = (w as f32 / size.w).max(h as f32 / size.h);
        let req = RenderRequest::page(page, scale).region(PixelRect { x: 0, y: 0, w, h });
        let bitmap = self.0.render(&req, &CancelToken::new()).map_err(failure)?;
        if bitmap.truncated || bitmap.provisional || bitmap.width != w || bitmap.height != h {
            return Err("incomplete_render".into());
        }
        Ok(bitmap.data)
    }
}

/// Geometry in displayed page points, measured from the top left.
#[wasm_bindgen(getter_with_clone)]
pub struct PageLine {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[wasm_bindgen]
impl PdfDocument {
    pub fn lines(&self, page: usize) -> Result<Vec<PageLine>, JsValue> {
        let text = self.0.text_page(page).map_err(failure)?;
        let mut runs = Vec::new();
        // Keep real spaces inside words and phrases. A wide gap inserted
        // by the reader between columns separates two independent runs.
        for line in &text.lines {
            for chars in text.chars[line.chars.clone()].split(|c| {
                let b = c.quad.bbox();
                c.synthetic && b.x1 - b.x0 > 0.6 * c.size
            }) {
                if chars.is_empty() {
                    continue;
                }
                let b = chars
                    .iter()
                    .fold(reader_core::Rect::EMPTY, |r, c| r.union(&c.quad.bbox()));
                runs.push(PageLine {
                    text: chars.iter().map(|c| c.c).collect(),
                    x: b.x0,
                    y: b.y0,
                    width: b.x1 - b.x0,
                    height: b.y1 - b.y0,
                });
            }
        }
        Ok(runs)
    }
}

/// Live search uses PDF user space and one rectangle per UTF-16 unit.
/// Keep the text and rectangles together so joining lines cannot shift matches.
#[wasm_bindgen(getter_with_clone)]
pub struct SearchPage {
    pub text: String,
    pub boxes: Vec<f32>,
}

#[wasm_bindgen]
impl PdfDocument {
    #[wasm_bindgen(getter, js_name = hasEmbeddedFiles)]
    pub fn has_embedded_files(&self) -> Result<bool, JsValue> {
        use hayro_syntax::object::Dict;
        let file = self.0.engine_pdf().ok_or("missing_engine")?;
        let xref = file.xref();
        let root = xref
            .get::<Dict<'_>>(xref.root_id())
            .ok_or("missing_catalog")?;
        Ok(root
            .get::<Dict<'_>>(b"Names")
            .is_some_and(|names| names.contains_key(b"EmbeddedFiles")))
    }

    #[wasm_bindgen(js_name = searchPage)]
    pub fn search_page(&self, page: usize) -> Result<SearchPage, JsValue> {
        let file = self.0.engine_pdf().ok_or("missing_engine")?;
        let p = file.pages().get(page).ok_or("invalid_page")?;
        let to_user = kurbo::Affine::new(p.initial_transform(true).as_coeffs()).inverse();
        let content = self.0.text_page(page).map_err(failure)?;
        let mut text = String::new();
        let mut boxes = Vec::with_capacity(content.chars.len() * 4);
        for line in &content.lines {
            if !text.is_empty() {
                text.push('\n');
                boxes.extend([0.0; 4]);
            }
            for ch in &content.chars[line.chars.clone()] {
                text.push(ch.c);
                let b = ch.quad.bbox();
                let r = to_user.transform_rect_bbox(kurbo::Rect::new(
                    b.x0 as f64,
                    b.y0 as f64,
                    b.x1 as f64,
                    b.y1 as f64,
                ));
                for _ in 0..ch.c.len_utf16() {
                    boxes.extend([
                        r.x0 as f32,
                        r.y0 as f32,
                        r.width() as f32,
                        r.height() as f32,
                    ]);
                }
            }
        }
        Ok(SearchPage { text, boxes })
    }
}
