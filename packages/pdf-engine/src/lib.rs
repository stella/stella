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
