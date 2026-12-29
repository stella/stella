use reader_core::{CancelToken, Document, HiddenBy, PixelRect, RenderRequest};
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
        self.draw(RenderRequest::page(page, 1.), w, h, None)
    }

    /// The page as `render` draws it, with its text left out.
    #[wasm_bindgen(js_name = renderWithoutText)]
    pub fn render_without_text(&self, page: usize, w: u32, h: u32) -> Result<Vec<u8>, JsValue> {
        let mut req = RenderRequest::page(page, 1.);
        req.text = false;
        self.draw(req, w, h, None)
    }

    pub fn paint(
        &self,
        page: usize,
        w: u32,
        h: u32,
        annotations: bool,
        viewport_scale: Option<f32>,
    ) -> Result<Vec<u8>, JsValue> {
        let mut req = RenderRequest::page(page, 1.);
        req.annotations = annotations;
        self.draw(req, w, h, viewport_scale)
    }
}

impl PdfDocument {
    fn draw(
        &self,
        req: RenderRequest,
        w: u32,
        h: u32,
        viewport_scale: Option<f32>,
    ) -> Result<Vec<u8>, JsValue> {
        if w == 0 || h == 0 || w.saturating_mul(h) > 16_777_216 {
            return Err("invalid_size".into());
        }
        let size = self.0.page_size(req.page).map_err(failure)?;
        // Mask coordinates use the unrounded viewport. Canvas dimensions
        // include up to one extra pixel on each axis.
        let scale = viewport_scale.unwrap_or_else(|| (w as f32 / size.w).max(h as f32 / size.h));
        if !scale.is_finite() || scale <= 0. {
            return Err("invalid_scale".into());
        }
        let req = RenderRequest { scale, ..req }.region(PixelRect { x: 0, y: 0, w, h });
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

/// Court readers use printed font changes and raised type to locate footnotes.
/// Use positioned glyphs before the viewer joins words and raised indices.
#[wasm_bindgen(getter_with_clone)]
pub struct StyledPage {
    pub text: String,
    pub fonts: Vec<String>,
    pub glyphs: Vec<f32>,
    /// By character, the corners of its box in turn, from the top left. A slanted or turned
    /// letter fills less than the upright box around it in `glyphs`.
    pub quads: Vec<f32>,
    /// By character, the share of its box the drawn letter fills; 0 for signs and where the
    /// engine has no outline to draw.
    pub ink: Vec<f32>,
    /// By character, 1 for text the page holds without drawing it (render mode 3).
    pub invisible: Vec<u8>,
    /// What the page holds and does not draw, not in `text`.
    pub withheld: Vec<WithheldGlyph>,
    /// By character, the number of the glyph it belongs to, for `linesOf`.
    pub sources: Vec<u32>,
    /// Left, top, right and bottom of each picture the page draws, from the top left.
    pub images: Vec<f32>,
    /// Every glyph the page holds, drawn or not, by number.
    held: Vec<reader_core::backend::RawGlyph>,
    index: usize,
    size: reader_core::Size,
}

#[wasm_bindgen]
impl StyledPage {
    /// The numbered glyphs alone, laid out as lines in reading order.
    #[wasm_bindgen(js_name = linesOf)]
    pub fn lines_of(&self, numbers: Vec<u32>) -> Vec<PageLine> {
        let glyphs: Vec<_> = numbers
            .iter()
            .filter_map(|n| self.held.get(*n as usize).cloned())
            .collect();
        let page = reader_core::TextPage::from_glyphs(self.index, self.size, &glyphs);
        page.lines
            .iter()
            .map(|line| PageLine {
                text: page.chars[line.chars.clone()].iter().map(|c| c.c).collect(),
                x: line.bbox.x0,
                y: line.bbox.y0,
                width: line.bbox.width(),
                height: line.bbox.height(),
            })
            .collect()
    }
}

/// Why the page does not draw a glyph it holds.
#[wasm_bindgen]
#[derive(Clone, Copy)]
pub enum Withheld {
    /// Outside the clip.
    Clipped,
    /// A shape is painted over it.
    PaintedOver,
    /// Its layer is off.
    LayerOff,
}

/// A glyph's box in displayed page points, from the top left.
#[wasm_bindgen(getter_with_clone)]
#[derive(Clone)]
pub struct WithheldGlyph {
    /// Its number, for `StyledPage.linesOf`.
    pub source: u32,
    pub text: String,
    pub reason: Withheld,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// The page's hidden text as glyphs, one a character, so any of it can be laid out with the
/// glyphs the page draws. What it hides under a fill stays among the drawn glyphs (`covered`),
/// as does text beyond the page's edge, which `hidden_text` lists as clipped.
fn hidden_glyphs(
    doc: &Document,
    index: usize,
    drawn: &reader_core::TextPage,
) -> reader_core::Result<Vec<(Withheld, reader_core::backend::RawGlyph)>> {
    let place =
        |c: &reader_core::TextChar| (c.c, c.quad.points.map(|p| [p.x, p.y].map(f32::to_bits)));
    let drawn: std::collections::HashSet<_> = drawn.chars.iter().map(place).collect();
    let mut glyphs = Vec::new();
    for (by, page) in doc.hidden_text(index)? {
        let reason = match by {
            HiddenBy::Clip => Withheld::Clipped,
            HiddenBy::Layer => Withheld::LayerOff,
            HiddenBy::Fill | HiddenBy::RenderMode => continue,
        };
        glyphs.extend(
            page.chars
                .iter()
                .filter(|c| !c.synthetic && !drawn.contains(&place(c)))
                .map(|c| {
                    let glyph = reader_core::backend::RawGlyph {
                        text: c.c.to_string(),
                        quad: c.quad,
                        size: c.size,
                        ..Default::default()
                    };
                    (reason, glyph)
                }),
        );
    }
    Ok(glyphs)
}

impl WithheldGlyph {
    fn new(source: usize, g: &reader_core::backend::RawGlyph, reason: Withheld) -> Self {
        let b = g.quad.bbox();
        Self {
            source: source as u32,
            text: g.text.clone(),
            reason,
            x: b.x0,
            y: b.y0,
            width: b.width(),
            height: b.height(),
        }
    }
}

#[wasm_bindgen]
impl PdfDocument {
    #[wasm_bindgen(js_name = styledPage)]
    pub fn styled_page(&self, page: usize) -> Result<StyledPage, JsValue> {
        let (tp, content) = self.0.styled_page(page).map_err(failure)?;
        let mut styles = std::collections::BTreeMap::new();
        let fonts = content
            .fonts
            .into_iter()
            .enumerate()
            .map(|(i, f)| {
                styles.insert(f.key, i);
                f.name
            })
            .collect();
        let mut text = String::new();
        let images = content
            .images
            .iter()
            .flat_map(|q| {
                let b = q.bbox();
                [b.x0, b.y0, b.x1, b.y1]
            })
            .collect();
        let drawn = content.glyphs.len();
        let (reasons, hidden): (Vec<_>, Vec<_>) = hidden_glyphs(&self.0, page, &tp)
            .map_err(failure)?
            .into_iter()
            .unzip();
        let mut held = content.glyphs;
        held.extend(hidden);
        let mut withheld = Vec::new();
        let mut sources = Vec::new();
        let mut ink = Vec::new();
        let mut invisible = Vec::new();
        let mut glyphs = Vec::with_capacity(drawn * 6);
        let mut quads = Vec::with_capacity(drawn * 8);
        for (source, g) in held.iter().enumerate() {
            if g.text.is_empty() {
                continue;
            }
            let reason = match source.checked_sub(drawn) {
                Some(at) => Some(reasons[at]),
                None => g.covered.then_some(Withheld::PaintedOver),
            };
            if let Some(reason) = reason {
                withheld.push(WithheldGlyph::new(source, g, reason));
                continue;
            }
            let b = g.quad.bbox();
            let style = styles.get(&g.font).map_or(-1., |i| *i as f32);
            let count = g.text.chars().count() as f32;
            let width = b.width() / count;
            let [top_left, top_right, bottom_right, bottom_left] = g.quad.points;
            for (i, c) in g.text.chars().enumerate() {
                text.push(c);
                sources.push(source as u32);
                ink.push(g.ink);
                invisible.push(u8::from(g.invisible));
                glyphs.extend([
                    style,
                    g.size,
                    b.x0 + i as f32 * width,
                    tp.size.h - b.y1,
                    width,
                    b.height(),
                ]);
                let (from, to) = (i as f32 / count, (i + 1) as f32 / count);
                for (start, end, part) in [
                    (top_left, top_right, from),
                    (top_left, top_right, to),
                    (bottom_left, bottom_right, to),
                    (bottom_left, bottom_right, from),
                ] {
                    quads.extend([
                        start.x + (end.x - start.x) * part,
                        start.y + (end.y - start.y) * part,
                    ]);
                }
            }
        }
        Ok(StyledPage {
            text,
            fonts,
            glyphs,
            quads,
            ink,
            invisible,
            withheld,
            sources,
            images,
            held,
            index: page,
            size: tp.size,
        })
    }

    #[wasm_bindgen(getter, js_name = hasEmbeddedFiles)]
    pub fn has_embedded_files(&self) -> Result<bool, JsValue> {
        let file = self.0.engine_pdf().ok_or("missing_engine")?;
        Ok(reader_ops::inspect::Inspector::from_engine(file)
            .attachments()
            .iter()
            .any(|item| item.page.is_none()))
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
    #[wasm_bindgen(js_name = portfolioFiles)]
    pub fn portfolio_files(&self) -> Result<Vec<PortfolioFile>, JsValue> {
        use hayro_syntax::object::Dict;
        if self.0.page_count() > 1 {
            return Ok(Vec::new());
        }
        let file = self.0.engine_pdf().ok_or("missing_engine")?;
        let xref = file.xref();
        let root = xref
            .get::<Dict<'_>>(xref.root_id())
            .ok_or("missing_catalog")?;
        if !root
            .get::<Dict<'_>>(b"Names")
            .is_some_and(|names| names.contains_key(b"EmbeddedFiles"))
        {
            return Ok(Vec::new());
        }
        // Page annotations are separate from the portfolio name tree.
        let inspector = reader_ops::inspect::Inspector::from_engine(file);
        inspector
            .attachments()
            .into_iter()
            .filter(|item| {
                item.page.is_none() && item.filename.trim().to_ascii_lowercase().ends_with(".pdf")
            })
            .map(|item| {
                Ok(PortfolioFile {
                    filename: item.filename.trim().to_owned(),
                    content: inspector.attachment_bytes(item.index).map_err(failure)?,
                })
            })
            .collect()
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

#[wasm_bindgen(getter_with_clone)]
pub struct ViewLine {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub angle: f32,
}

#[wasm_bindgen]
impl PdfDocument {
    pub fn transform(&self, page: usize) -> Result<Vec<f64>, JsValue> {
        let pdf = self.0.engine_pdf().ok_or("missing_engine")?;
        let p = pdf.pages().get(page).ok_or("invalid_page")?;
        Ok(p.initial_transform(true).as_coeffs().to_vec())
    }

    #[wasm_bindgen(getter, js_name = hasXfa)]
    pub fn has_xfa(&self) -> Result<bool, JsValue> {
        use hayro_syntax::object::Dict;
        let pdf = self.0.engine_pdf().ok_or("missing_engine")?;
        let xref = pdf.xref();
        let root = xref
            .get::<Dict<'_>>(xref.root_id())
            .ok_or("missing_catalog")?;
        Ok(root
            .get::<Dict<'_>>(b"AcroForm")
            .is_some_and(|f| f.contains_key(b"XFA")))
    }

    #[wasm_bindgen(js_name = viewLines)]
    pub fn view_lines(&self, page: usize) -> Result<Vec<ViewLine>, JsValue> {
        let text = self.0.text_page(page).map_err(failure)?;
        Ok(text
            .lines
            .iter()
            .filter_map(|line| {
                let chars = &text.chars[line.chars.clone()];
                let [a, b, ..] = chars.first()?.quad.points;
                let angle = (b.y - a.y).atan2(b.x - a.x);
                let r = line.bbox;
                let (mut width, mut height) = (r.width(), r.height());
                if angle.sin().abs() > 0.7 {
                    std::mem::swap(&mut width, &mut height);
                }
                Some(ViewLine {
                    text: chars.iter().map(|c| c.c).collect(),
                    x: (r.x0 + r.x1) / 2.,
                    y: (r.y0 + r.y1) / 2.,
                    width,
                    height,
                    angle,
                })
            })
            .collect())
    }

    // Return a DOM caret, counted in UTF-16 units across the page's text nodes.
    pub fn caret(&self, page: usize, x: f32, y: f32) -> Result<usize, JsValue> {
        let t = self.0.text_page(page).map_err(failure)?;
        let p = reader_core::Point::new(x, y);
        let mut pos = t.caret_at(p);
        if let Some(i) = t.char_near(p) {
            let [a, b, _, _] = t.chars[i].quad.points;
            // Darkline's horizontal caret uses the x midpoint. Project onto
            // the actual advance direction for rotated text.
            if b.x <= a.x || (b.y - a.y).abs() > (b.x - a.x) * 0.01 {
                let (dx, dy) = (b.x - a.x, b.y - a.y);
                // char_near falls back to horizontal distance outside ink.
                // Compare both caret edges along the selected line instead.
                if let Some(line) = t.lines.iter().find(|line| line.chars.contains(&i)) {
                    let mut best = f32::INFINITY;
                    for j in line.chars.clone() {
                        let [left, right, bottom_right, bottom_left] = t.chars[j].quad.points;
                        for (u, v, index) in [(left, bottom_left, j), (right, bottom_right, j + 1)]
                        {
                            let distance =
                                ((x - (u.x + v.x) * 0.5) * dx + (y - (u.y + v.y) * 0.5) * dy).abs();
                            if distance < best {
                                best = distance;
                                pos = index;
                            }
                        }
                    }
                }
            }
        }
        Ok(t.lines
            .iter()
            .take_while(|l| l.chars.start < pos)
            .map(|l| {
                t.chars[l.chars.start..l.chars.end.min(pos)]
                    .iter()
                    .map(|c| c.c.len_utf16())
                    .sum::<usize>()
            })
            .sum())
    }

    #[wasm_bindgen(js_name = canMask)]
    pub fn can_mask(&self, page: usize) -> Result<bool, JsValue> {
        let pdf = self.0.engine_pdf().ok_or("missing_engine")?;
        let p = pdf.pages().get(page).ok_or("invalid_page")?;
        if self.has_xfa()? {
            return Ok(false);
        }
        // The display decoder skips broken members. Masking must account
        // for every stream, preserving operators split across boundaries.
        use hayro_syntax::object::{Array, Stream};
        if let Some(contents) = p.raw().get::<Array<'_>>(b"Contents") {
            let mut streams = contents.iter::<Stream<'_>>();
            let mut bytes = Vec::new();
            for _ in contents.raw_iter() {
                let Some(stream) = streams.next() else {
                    return Ok(false);
                };
                let Ok(decoded) = stream.decoded_data() else {
                    return Ok(false);
                };
                if decoded.len() >= 16_777_216 - bytes.len() {
                    return Ok(false);
                }
                bytes.extend_from_slice(&decoded);
                bytes.push(b' ');
            }
            return Ok(text_only(&bytes, p.resources(), 0, &mut 16_777_216));
        }
        Ok(match p.page_stream() {
            Some(data) => text_only(data, p.resources(), 0, &mut 16_777_216),
            None => !p.raw().contains_key(b"Contents"),
        })
    }
}

// Permit graphics state and text only. Forms must pass the same check.
// Bound repeated references and use an end marker so parser stops fail closed.
fn text_only(
    data: &[u8],
    res: &hayro_syntax::page::Resources<'_>,
    depth: u8,
    budget: &mut usize,
) -> bool {
    use hayro_syntax::object::{Dict, Name, Object};
    if depth > 12 || data.len() + 1 > *budget {
        return false;
    }
    *budget -= data.len() + 1;
    let mut bytes = data.to_vec();
    bytes.extend_from_slice(b"\nStellaEnd\n");
    let mut ops = hayro_syntax::content::UntypedIter::new(&bytes);
    while let Some(op) = ops.next() {
        match &**op.operator {
            b"StellaEnd" => {
                // Only the appended token can terminate the check.
                return op.operator.as_ptr() == bytes[data.len() + 1..].as_ptr()
                    && op.operands().next().is_none();
            }
            b"q" | b"Q" | b"cm" | b"w" | b"J" | b"j" | b"M" | b"d" | b"ri" | b"i" | b"BT"
            | b"ET" | b"Tc" | b"Tw" | b"Tz" | b"TL" | b"Tr" | b"Ts" | b"Td" | b"TD" | b"Tm"
            | b"T*" | b"Tj" | b"TJ" | b"'" | b"\"" | b"CS" | b"cs" | b"SC" | b"sc" | b"G"
            | b"g" | b"RG" | b"rg" | b"K" | b"k" | b"MP" | b"DP" | b"BMC" | b"BDC" | b"EMC"
            | b"BX" | b"EX" => (),
            b"Tf" | b"gs" | b"Do" => {
                let Some(Object::Name(n)) = op.operands().find(|o| matches!(o, Object::Name(_)))
                else {
                    return false;
                };
                match &**op.operator {
                    b"Tf" => {
                        let Some(f) = res.get_font(n) else {
                            return false;
                        };
                        if f.get::<Name<'_>>(b"Subtype")
                            .is_none_or(|s| s.as_ref() == b"Type3")
                        {
                            return false;
                        }
                    }
                    b"gs" => {
                        let Some(g) = res.get_ext_g_state(n) else {
                            return false;
                        };
                        if g.contains_key(b"SMask") || g.contains_key(b"Font") {
                            return false;
                        }
                    }
                    _ => {
                        let Some(form) = res.get_x_object(n) else {
                            return false;
                        };
                        if form
                            .dict()
                            .get::<Name<'_>>(b"Subtype")
                            .is_none_or(|s| s.as_ref() != b"Form")
                        {
                            return false;
                        }
                        let Ok(content) = form.decoded() else {
                            return false;
                        };
                        let nested = form
                            .dict()
                            .get::<Dict<'_>>(b"Resources")
                            .map(hayro_syntax::page::Resources::new);
                        if !text_only(&content, nested.as_ref().unwrap_or(res), depth + 1, budget) {
                            return false;
                        }
                    }
                }
            }
            _ => return false,
        }
    }
    false
}

#[wasm_bindgen(getter_with_clone)]
pub struct PortfolioFile {
    pub filename: String,
    pub content: Vec<u8>,
}
