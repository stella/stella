use super::DocumentEditor;
use flate2::read::ZlibDecoder;
use reader_ops::edit::{
    self, EditDoc, FontSpec, StandardFont, TextBox, annots, page_images, picture, text,
};
use skrifa::{FontRef, MetadataProvider};
use std::cell::RefCell;
use std::io::Read;
use std::sync::{Arc, OnceLock};
use wasm_bindgen::prelude::*;

// A native text edit verifies glyph coverage and compares both rendered pages.
// The editor has a separate Wasm instance from the reader and needs its fonts.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(start)]
pub fn init_editor_fonts() -> Result<(), JsValue> {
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

fn bounds(coords: &[f64]) -> Result<[f64; 4], JsValue> {
    let area: [f64; 4] = coords.try_into().map_err(|_| "invalid_bounds")?;
    if !area.iter().all(|n| n.is_finite()) || area[0] >= area[2] || area[1] >= area[3] {
        return Err("invalid_bounds".into());
    }
    Ok(area)
}

// Reader lines and editor runs can have slightly different glyph bounds. Only
// select a single visible run covering the line in both directions. Ambiguous
// selections must never rewrite an adjacent line or one part of a mixed line.
fn selected_run(doc: &EditDoc, page: usize, coords: &[f64]) -> Result<(text::Run, usize), JsValue> {
    let [x, y, right, bottom] = bounds(coords)?;
    let runs = text::runs(doc, page).map_err(|e| e.code())?;
    let count = runs.len();
    let mut matched = runs.into_iter().filter(|run| {
        let [a, b, c, d] = run.rect;
        let width = right.min(c) - x.max(a);
        let height = bottom.min(d) - y.max(b);
        run.visible
            && width > 0.5 * (right - x).min(c - a)
            && height > 0.5 * (bottom - y).min(d - b)
    });
    let run = matched.next().ok_or("unsupported_text_selection")?;
    let [a, _, c, _] = run.rect;
    let covered = right.min(c) - x.max(a);
    if matched.next().is_some() || run.blocked.is_some() || covered <= 0.75 * (right - x).max(c - a)
    {
        return Err("unsupported_text_selection".into());
    }
    Ok((run, count))
}

// Keep externally supplied script fonts in the worker's own Wasm instance.
struct InstalledFace {
    bytes: Arc<Vec<u8>>,
    bold: bool,
    italic: bool,
}

thread_local! {
    static INSTALLED_FACES: RefCell<Vec<InstalledFace>> = const { RefCell::new(Vec::new()) };
}

#[wasm_bindgen(js_name = installContentFont)]
pub fn install_content_font(bytes: Vec<u8>, bold: bool, italic: bool) -> Result<(), JsValue> {
    FontRef::from_index(&bytes, 0).map_err(|_| "invalid_font")?;
    INSTALLED_FACES.with_borrow_mut(|faces| {
        if !faces
            .iter()
            .any(|face| face.bold == bold && face.italic == italic && *face.bytes == bytes)
        {
            faces.push(InstalledFace {
                bytes: Arc::new(bytes),
                bold,
                italic,
            });
        }
    });
    Ok(())
}

fn covers(bytes: &[u8], text: &str) -> bool {
    FontRef::from_index(bytes, 0).is_ok_and(|font| {
        let map = font.charmap();
        text.chars()
            .all(|c| matches!(c, '\r' | '\n') || map.map(c).is_some())
    })
}

pub(super) fn editing_font(text: &str, bold: bool, italic: bool) -> Result<FontSpec, JsValue> {
    let (standard, packed) = match (bold, italic) {
        (false, false) => (
            StandardFont::Helvetica,
            include_bytes!("../upstream/crates/ops/fonts/LiberationSans-Regular.ttf.z").as_slice(),
        ),
        (true, false) => (
            StandardFont::HelveticaBold,
            include_bytes!("../upstream/crates/ops/fonts/LiberationSans-Bold.ttf.z").as_slice(),
        ),
        (false, true) => (
            StandardFont::HelveticaOblique,
            include_bytes!("../upstream/crates/ops/fonts/LiberationSans-Italic.ttf.z").as_slice(),
        ),
        (true, true) => (
            StandardFont::HelveticaBoldOblique,
            include_bytes!("../upstream/crates/ops/fonts/LiberationSans-BoldItalic.ttf.z")
                .as_slice(),
        ),
    };
    let standard = FontSpec::Standard(standard);
    if text
        .lines()
        .all(|line| edit::measure_text(&standard, line, 1.0).is_ok())
    {
        return Ok(standard);
    }
    static LATIN: [OnceLock<Result<Arc<Vec<u8>>, ()>>; 4] = [const { OnceLock::new() }; 4];
    let bytes = LATIN[usize::from(bold) + 2 * usize::from(italic)]
        .get_or_init(|| {
            let mut bytes = Vec::new();
            ZlibDecoder::new(packed)
                .read_to_end(&mut bytes)
                .map_err(|_| ())?;
            Ok(Arc::new(bytes))
        })
        .as_ref()
        .map_err(|_| "invalid_font_assets")?;
    if covers(bytes, text) {
        return Ok(FontSpec::embedded(bytes.clone(), 0));
    }
    INSTALLED_FACES.with_borrow(|faces| {
        faces
            .iter()
            .find(|f| f.bold == bold && f.italic == italic && covers(&f.bytes, text))
            .map(|f| FontSpec::embedded(f.bytes.clone(), 0))
            .ok_or_else(|| "unsupported_font_coverage".into())
    })
}

fn image_data(name: String, bytes: Vec<u8>) -> picture::ImageData {
    picture::ImageData {
        name,
        bytes: Arc::new(bytes),
    }
}

fn image_index(id: &str) -> Result<usize, JsValue> {
    id.parse().map_err(|_| "invalid_image".into())
}

#[wasm_bindgen]
impl DocumentEditor {
    #[wasm_bindgen(js_name = lineInfo)]
    pub fn line_info(&self, page: usize, coords: &[f64]) -> Result<String, JsValue> {
        let (run, _) = selected_run(&self.0, page, coords)?;
        Ok(serde_json::json!({"text":run.text, "size":run.size, "font":run.font}).to_string())
    }

    #[wasm_bindgen(js_name = replaceLine)]
    pub fn replace_line(
        &mut self,
        page: usize,
        coords: &[f64],
        value: &str,
        size: Option<f64>,
        face: Option<String>,
    ) -> Result<(), JsValue> {
        let (run, previous_count) = selected_run(&self.0, page, coords)?;
        let font = match face.as_deref() {
            None => None,
            Some("regular") => Some(editing_font(value, false, false)?),
            Some("bold") => Some(editing_font(value, true, false)?),
            Some("italic") => Some(editing_font(value, false, true)?),
            Some("boldItalic") => Some(editing_font(value, true, true)?),
            _ => return Err("invalid_font".into()),
        };
        let mut candidate = self.0.clone();
        text::edit_in_styled(
            &mut candidate,
            page,
            run.index,
            value,
            font.as_ref(),
            size,
            None,
        )
        .map_err(|e| e.code())?;
        // A rewrite may split one source run into several lines or font runs.
        // Check just the replacement, leaving unrelated off-page source text alone.
        let after = text::runs(&candidate, page).map_err(|e| e.code())?;
        let count = after
            .len()
            .checked_sub(previous_count - 1)
            .ok_or("invalid_text_geometry")?;
        let replacement = after
            .get(run.index..run.index + count)
            .ok_or("invalid_text_geometry")?;
        let id = candidate.page(page).map_err(|e| e.code())?;
        let (w, h) = edit::PageGeom::of(&candidate, id).size();
        if replacement.iter().any(|r| {
            let [x, y, right, bottom] = r.rect;
            x < -0.01 || y < -0.01 || right > w + 0.01 || bottom > h + 0.01
        }) {
            return Err("text_does_not_fit".into());
        }
        self.0 = candidate;
        Ok(())
    }

    #[wasm_bindgen(js_name = addTextBox)]
    pub fn add_text_box(
        &mut self,
        page: usize,
        coords: &[f64],
        value: String,
        size: f64,
        bold: bool,
        italic: bool,
    ) -> Result<(), JsValue> {
        let font = editing_font(&value, bold, italic)?;
        let item = TextBox {
            rect: bounds(coords)?,
            text: value,
            size,
            font,
            ..Default::default()
        };
        let mut candidate = self.0.clone();
        let set = edit::add_text(&mut candidate, page, &item).map_err(|e| e.code())?;
        if set.lines_left != 0 {
            return Err("text_does_not_fit".into());
        }
        self.0 = candidate;
        Ok(())
    }

    #[wasm_bindgen(js_name = addShape)]
    pub fn add_shape(
        &mut self,
        page: usize,
        kind: &str,
        coords: &[f64],
        color: &[f64],
        width: f64,
    ) -> Result<(), JsValue> {
        use annots::{LineEnding, Markup, Shape};
        let color: [f64; 3] = color.try_into().map_err(|_| "invalid_color")?;
        if !color.iter().all(|c| (0.0..=1.0).contains(c)) || !width.is_finite() || width <= 0.0 {
            return Err("invalid_style".into());
        }
        if !coords.iter().all(|n| n.is_finite()) {
            return Err("invalid_bounds".into());
        }
        let shape = match (kind, coords) {
            ("rectangle", _) => Shape::Square(bounds(coords)?),
            ("ellipse", _) => Shape::Circle(bounds(coords)?),
            ("line", &[x, y, u, v]) => Shape::Line {
                from: [x, y],
                to: [u, v],
                start_end: LineEnding::None,
                end_end: LineEnding::None,
            },
            ("arrow", &[x, y, u, v]) => Shape::Arrow([x, y], [u, v]),
            ("ink", _) if coords.len() >= 4 && coords.len().is_multiple_of(2) => {
                Shape::Ink(vec![coords.as_chunks::<2>().0.to_vec()])
            }
            _ => return Err("invalid_shape".into()),
        };
        let markup = Markup {
            shape,
            color,
            width,
            ..Default::default()
        };
        let (name, date) = annots::stamp();
        annots::add(&mut self.0, page, &markup, &name, &date)
            .map(|_| ())
            .map_err(|e| e.code().into())
    }

    #[wasm_bindgen(js_name = addImage)]
    pub fn add_image(
        &mut self,
        page: usize,
        coords: &[f64],
        id: &str,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<(), JsValue> {
        picture::add(
            &mut self.0,
            page,
            bounds(coords)?,
            &image_data(name, bytes),
            id,
        )
        .map_err(|e| e.code().into())
    }

    #[wasm_bindgen(js_name = placedImages)]
    pub fn placed_images(&self, page: usize) -> Result<String, JsValue> {
        let images = page_images::list(&self.0, page).map_err(|e| e.code())?;
        Ok(serde_json::Value::Array(
            images
                .into_iter()
                .map(|image| {
                    serde_json::json!({
                        "id": image.index.to_string(), "bounds": image.rect,
                        "movable": image.fixed.is_none(), "replaceable": !image.inline
                    })
                })
                .collect(),
        )
        .to_string())
    }

    #[wasm_bindgen(js_name = moveImage)]
    pub fn move_image(&mut self, page: usize, id: &str, coords: &[f64]) -> Result<(), JsValue> {
        page_images::change(
            &mut self.0,
            page,
            image_index(id)?,
            page_images::Change::To(bounds(coords)?),
        )
        .map_err(|e| e.code().into())
    }

    #[wasm_bindgen(js_name = replaceImage)]
    pub fn replace_image(
        &mut self,
        page: usize,
        id: &str,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<(), JsValue> {
        page_images::change(
            &mut self.0,
            page,
            image_index(id)?,
            page_images::Change::Replace(image_data(name, bytes)),
        )
        .map_err(|e| e.code().into())
    }
}
