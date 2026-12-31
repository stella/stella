use reader_ops::Bytes;
use reader_ops::edit::{
    self, AssembleOptions, EditDoc, OutlineMode, PageGeom, Pick, SaveMode, SaveOptions,
};
use reader_ops::pdf::{Data, Dict, Obj, Ref, StreamObj};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

struct Page {
    pick: Pick,
    rotation: i32,
    crop: Option<[f64; 4]>,
    scan: Option<(Ref, [f64; 8])>,
}

#[wasm_bindgen]
pub struct PageEditor {
    doc: EditDoc,
    pages: Vec<Page>,
    images: Vec<Ref>,
}

fn stream(doc: &mut EditDoc, dict: Dict, bytes: Vec<u8>) -> Ref {
    doc.add(Obj::Stream(Box::new(StreamObj {
        dict,
        data: Data::Bytes(bytes.into()),
    })))
}

fn rect(coords: [f64; 4]) -> Obj {
    Obj::Array(coords.into_iter().map(Obj::Real).collect())
}

#[wasm_bindgen]
pub struct PdfSources {
    blank: Arc<edit::Source>,
    sources: Vec<Arc<edit::Source>>,
}

#[wasm_bindgen]
impl PdfSources {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsValue> {
        // An empty source keeps file metadata out of assembled outputs and
        // supplies a clean page for scans. No original scan content is copied.
        let empty = edit::blank_pdf(1.0, 1.0);
        let blank =
            edit::source(Arc::new(Bytes::Owned(empty)), None, None, 0).map_err(|e| e.code())?;
        Ok(Self {
            blank: Arc::new(blank),
            sources: Vec::new(),
        })
    }
    pub fn source(&mut self, bytes: Vec<u8>) -> Result<usize, JsValue> {
        let index = u16::try_from(self.sources.len() + 1).map_err(|_| "too_many_sources")?;
        let source =
            edit::source(Arc::new(Bytes::Owned(bytes)), None, None, index).map_err(|e| e.code())?;
        if source.trailer.encrypted {
            return Err("encrypted".into());
        }
        self.sources.push(Arc::new(source));
        Ok(index as usize)
    }
    /// Displayed dimensions and inherited rotation for a single-page export.
    pub fn geometry(&self, source: usize, page: usize) -> Result<Vec<f64>, JsValue> {
        let doc = self.output().doc;
        if source == 0 || source >= doc.source_count() {
            return Err("invalid_source".into());
        }
        let reference = *doc.source_pages(source).get(page).ok_or("invalid_page")?;
        let geometry = PageGeom::of(&doc, reference);
        let (width, height) = geometry.size();
        Ok(vec![width, height, f64::from(geometry.rotate)])
    }
    pub fn output(&self) -> PageEditor {
        let mut doc = EditDoc::open(self.blank.clone());
        for source in &self.sources {
            doc.add_source(source.clone());
        }
        PageEditor {
            doc,
            pages: Vec::new(),
            images: Vec::new(),
        }
    }
}

fn image_stream(
    doc: &mut EditDoc,
    (width, height): (u32, u32),
    grey: bool,
    binary: bool,
    jpeg: bool,
    data: Vec<u8>,
    mask: Option<Ref>,
) -> Ref {
    let mut d = Dict::new();
    d.set("Type", Obj::name(b"XObject"));
    d.set("Subtype", Obj::name(b"Image"));
    d.set("Width", Obj::Int(width as i64));
    d.set("Height", Obj::Int(height as i64));
    d.set(
        "ColorSpace",
        if grey {
            Obj::name(b"DeviceGray")
        } else {
            Obj::name(b"DeviceRGB")
        },
    );
    d.set("BitsPerComponent", Obj::Int(if binary { 1 } else { 8 }));
    d.set(
        "Filter",
        if jpeg {
            Obj::name(b"DCTDecode")
        } else {
            Obj::name(b"FlateDecode")
        },
    );
    if let Some(mask) = mask {
        d.set("SMask", mask);
    }
    stream(doc, d, data)
}

#[wasm_bindgen]
impl PageEditor {
    pub fn image(
        &mut self,
        width: u32,
        height: u32,
        binary: bool,
        pixels: Vec<u8>,
    ) -> Result<usize, JsValue> {
        let row = if binary { width.div_ceil(8) } else { width };
        if row == 0 || height == 0 || row.checked_mul(height) != Some(pixels.len() as u32) {
            return Err("invalid_pixels".into());
        }
        let image = image_stream(
            &mut self.doc,
            (width, height),
            true,
            binary,
            false,
            reader_ops::pdf::write::deflate(&pixels, 6),
            None,
        );
        self.images.push(image);
        Ok(self.images.len() - 1)
    }
    /// Append an encoded image from the API worker. Placement is page size
    /// followed by the six coefficients of the EXIF display transform.
    #[wasm_bindgen(js_name = imagePage)]
    #[expect(
        clippy::too_many_arguments,
        reason = "Keep the positional JavaScript binding stable"
    )]
    pub fn image_page(
        &mut self,
        width: u32,
        height: u32,
        grey: bool,
        jpeg: bool,
        data: Vec<u8>,
        alpha: Vec<u8>,
        placement: Vec<f64>,
    ) -> Result<(), JsValue> {
        let coords: [f64; 8] = placement.try_into().map_err(|_| "invalid_placement")?;
        if width == 0
            || height == 0
            || data.is_empty()
            || coords[0] <= 0.
            || coords[1] <= 0.
            || !coords.iter().all(|v| v.is_finite())
        {
            return Err("invalid_image".into());
        }
        let mask = (!alpha.is_empty()).then(|| {
            image_stream(
                &mut self.doc,
                (width, height),
                true,
                false,
                false,
                alpha,
                None,
            )
        });
        let image = image_stream(
            &mut self.doc,
            (width, height),
            grey,
            false,
            jpeg,
            data,
            mask,
        );
        self.pages.push(Page {
            pick: Pick {
                source: 0,
                page: 0,
                rotate: 0,
            },
            rotation: 0,
            crop: None,
            scan: Some((image, coords)),
        });
        Ok(())
    }
    pub fn page(
        &mut self,
        source: usize,
        page: usize,
        rotation: i32,
        crop: Vec<f64>,
        image: Option<usize>,
        placement: Vec<f64>,
    ) -> Result<(), JsValue> {
        if source == 0
            || source >= self.doc.source_count()
            || page >= self.doc.source_pages(source).len()
        {
            return Err("invalid_source_page".into());
        }
        let crop = if crop.is_empty() {
            None
        } else {
            Some(crop.try_into().map_err(|_| "invalid_crop")?)
        };
        let (source, page, scan) = if let Some(index) = image {
            let reference = *self.images.get(index).ok_or("invalid_image")?;
            let [pw, ph, x, y, w, h]: [f64; 6] =
                placement.try_into().map_err(|_| "invalid_placement")?;
            (0, 0, Some((reference, [pw, ph, w, 0., 0., h, x, y])))
        } else {
            (source, page, None)
        };
        self.pages.push(Page {
            pick: Pick {
                source,
                page,
                rotate: 0,
            },
            rotation,
            crop,
            scan,
        });
        Ok(())
    }
    pub fn save(self) -> Result<Vec<u8>, JsValue> {
        let mut doc = self.doc;
        let picks = self.pages.iter().map(|p| p.pick).collect();
        doc.set_pages(picks, assembly_options())
            .map_err(|e| e.code())?;
        for (index, plan) in self.pages.into_iter().enumerate() {
            let r = doc.page(index).map_err(|e| e.code())?;
            if let Some((image, [pw, ph, w, skew_y, skew_x, h, x, y])) = plan.scan {
                let mut d = doc.get_dict(r).ok_or("invalid_page")?;
                let mut objects = Dict::new();
                objects.set("Scan", image);
                let mut resources = Dict::new();
                resources.set("XObject", Obj::Dict(objects));
                d.set("Resources", Obj::Dict(resources));
                let commands =
                    format!("q {w:.8} {skew_y:.8} {skew_x:.8} {h:.8} {x:.8} {y:.8} cm /Scan Do Q");
                d.set(
                    "Contents",
                    stream(&mut doc, Dict::new(), commands.into_bytes()),
                );
                let media = [0., 0., pw, ph];
                d.set("MediaBox", rect(media));
                d.set("CropBox", rect(media));
                doc.set(r, Obj::Dict(d));
            }
            edit::rotate_pages(&mut doc, &[index], plan.rotation, true).map_err(|e| e.code())?;
            if let Some([x, y, w, h]) = plan.crop {
                let (width, height) = PageGeom::of(&doc, r).size();
                // The page planner measures normalized crops from the displayed bottom left.
                // Darkline accepts the displayed top-left and bottom-right points.
                let area = [
                    x * width,
                    (1.0 - y - h) * height,
                    (x + w) * width,
                    (1.0 - y) * height,
                ];
                edit::crop_page_boxes(&mut doc, &[(index, area)]).map_err(|e| e.code())?;
            }
        }
        rewrite(&doc)
    }
}

fn assembly_options() -> AssembleOptions {
    AssembleOptions {
        outline: OutlineMode::None,
        attachments: false,
        ..Default::default()
    }
}

fn rewrite(doc: &EditDoc) -> Result<Vec<u8>, JsValue> {
    doc.to_bytes(&SaveOptions {
        mode: SaveMode::Rewrite,
        new_file: true,
        ..Default::default()
    })
    .map_err(|e| e.code().into())
}

#[wasm_bindgen(getter_with_clone)]
pub struct Properties {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub creator: Option<String>,
    pub producer: Option<String>,
    pub language: Option<String>,
    pub created: Option<String>,
    pub modified: Option<String>,
    pub pages: usize,
}

#[wasm_bindgen]
pub fn properties(bytes: Vec<u8>) -> Result<Properties, JsValue> {
    let source =
        edit::source(Arc::new(Bytes::Owned(bytes)), None, None, 0).map_err(|e| e.code())?;
    if source.trailer.encrypted {
        return Err("encrypted".into());
    }
    let doc = EditDoc::open(Arc::new(source));
    let language = match doc.catalog().and_then(|d| doc.dget(&d, b"Lang")) {
        Some(Obj::Str(bytes)) => Some(reader_core::decode_text_raw(&bytes)),
        _ => None,
    };
    let info = edit::get_metadata(&doc, false);
    Ok(Properties {
        title: info.title,
        author: info.author,
        subject: info.subject,
        keywords: info.keywords,
        creator: info.creator,
        producer: info.producer,
        language,
        created: info.creation_date,
        modified: info.modification_date,
        pages: doc.page_count(),
    })
}

/// Only accepts rendered pixels. The source PDF is never opened by this writer.
#[wasm_bindgen]
pub struct RasterPdf(Option<PageEditor>);

#[wasm_bindgen]
impl RasterPdf {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsValue> {
        Ok(Self(Some(PdfSources::new()?.output())))
    }

    pub fn append(
        &mut self,
        width: u32,
        height: u32,
        points_w: f64,
        points_h: f64,
        mut rgba: Vec<u8>,
    ) -> Result<(), JsValue> {
        let output = self.0.as_mut().ok_or("already_saved")?;
        if width == 0
            || height == 0
            || width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(rgba.len() as u32)
            || !points_w.is_finite()
            || !points_h.is_finite()
            || points_w <= 0.0
            || points_h <= 0.0
        {
            return Err("invalid_pixels".into());
        }

        // Composite over paper in place. Never store concealed RGB channels.
        let pixels = rgba.len() / 4;
        for i in 0..pixels {
            let alpha = u32::from(rgba[4 * i + 3]);
            for channel in 0..3 {
                let value = u32::from(rgba[4 * i + channel]);
                rgba[3 * i + channel] = ((value * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
            }
        }
        rgba.truncate(3 * pixels);
        output.image_page(
            width,
            height,
            false,
            false,
            reader_ops::pdf::write::deflate(&rgba, 6),
            vec![],
            vec![points_w, points_h, points_w, 0., 0., points_h, 0., 0.],
        )
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, JsValue> {
        self.0.take().ok_or("already_saved")?.save()
    }
}

#[wasm_bindgen]
impl PdfSources {
    #[wasm_bindgen(js_name = pageCount)]
    pub fn page_count(&self, source: usize) -> Result<usize, JsValue> {
        let index = source.checked_sub(1).ok_or("invalid_source")?;
        Ok(self
            .sources
            .get(index)
            .ok_or("invalid_source")?
            .page_refs()
            .len())
    }

    /// Transient model input. Stamp a new page tree, keeping the source untouched.
    #[wasm_bindgen(js_name = labelPages)]
    pub fn label_pages(&self, source: usize, labels: Vec<String>) -> Result<Vec<u8>, JsValue> {
        use edit::stamp::{add_content, add_resource, pdf_string};
        use std::fmt::Write;

        if self.page_count(source)? != labels.len() {
            return Err("invalid_label_count".into());
        }
        let mut doc = self.output().doc;
        let picks = (0..labels.len())
            .map(|page| Pick {
                source,
                page,
                rotate: 0,
            })
            .collect();
        doc.set_pages(picks, assembly_options())
            .map_err(|e| e.code())?;
        let mut font = Dict::new();
        font.set("Type", Obj::name(b"Font"));
        font.set("Subtype", Obj::name(b"Type1"));
        font.set("BaseFont", Obj::name(b"Helvetica"));
        font.set("Encoding", Obj::name(b"WinAnsiEncoding"));
        let font = doc.add(Obj::Dict(font));
        for (index, label) in labels.iter().enumerate() {
            if label.is_empty() || !label.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("invalid_label".into());
            }
            let page = doc.page(index).map_err(|e| e.code())?;
            let mut dict = doc.get_dict(page).ok_or("invalid_page")?;
            let name = add_resource(&mut doc, page, &mut dict, b"Font", "Bates", font);
            let geom = PageGeom::of(&doc, page);
            let (width, height) = geom.size();
            // The four corners are relative to the displayed crop, including rotation.
            let [a, b, c, d, x, y] = geom.to_page().inverse().as_coeffs();
            let text = pdf_string(label.as_bytes());
            let box_w = 8.0
                + label
                    .bytes()
                    .map(|ch| edit::StampFont::Helvetica.width(ch))
                    .sum::<f64>()
                    / 100.0;
            let mut commands = format!("q {a} {b} {c} {d} {x:.6} {y:.6} cm\n");
            for left in [0., width - box_w] {
                for top in [0., height - 18.] {
                    writeln!(commands,
                        "0 g {left:.6} {top:.6} {box_w:.6} 18 re f 1 g BT /{name} 10 Tf 1 0 0 -1 {:.6} {:.6} Tm {text} Tj ET",
                        left + 4., top + 12.).map_err(|_| "invalid_label")?;
                }
            }
            commands.push_str("Q\n");
            add_content(&mut doc, &mut dict, commands.as_bytes(), false);
            doc.set(page, Obj::Dict(dict));
        }
        rewrite(&doc)
    }
}

/// Text and CSV previews use the application's existing shaping and subsetting.
/// Only generated text commands and trusted subset fonts cross this boundary.
#[wasm_bindgen]
pub struct TextPdf {
    doc: EditDoc,
    fonts: Dict,
    pages: Vec<Dict>,
}

fn compressed(doc: &mut EditDoc, mut dict: Dict, bytes: &[u8]) -> Ref {
    dict.set("Filter", Obj::name(b"FlateDecode"));
    stream(doc, dict, reader_ops::pdf::write::deflate(bytes, 6))
}

#[wasm_bindgen]
impl TextPdf {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsValue> {
        Ok(Self {
            doc: EditDoc::open(PdfSources::new()?.blank),
            fonts: Dict::new(),
            pages: Vec::new(),
        })
    }

    /// The following pages share one set of subsets until the next run.
    #[wasm_bindgen(js_name = beginRun)]
    pub fn begin_run(&mut self) {
        self.fonts = Dict::new();
    }

    pub fn font(
        &mut self,
        resource: &str,
        name: &str,
        file: &[u8],
        cmap: &[u8],
        metrics: &[f64],
        widths: &[u32],
    ) -> Result<(), JsValue> {
        embed_font(
            &mut self.doc,
            &mut self.fonts,
            (resource, name),
            file,
            cmap,
            metrics,
            widths,
        )
    }
    pub fn page(&mut self, width: f64, height: f64, commands: &[u8]) {
        let mut resources = Dict::new();
        resources.set("Font", Obj::Dict(self.fonts.clone()));
        let mut page = Dict::new();
        page.set("Type", Obj::name(b"Page"));
        page.set("MediaBox", rect([0., 0., width, height]));
        page.set("Resources", Obj::Dict(resources));
        page.set("Contents", compressed(&mut self.doc, Dict::new(), commands));
        self.pages.push(page);
    }

    pub fn save(self) -> Result<Vec<u8>, JsValue> {
        let mut doc = self.doc;
        let picks = (0..self.pages.len())
            .map(|_| Pick {
                source: 0,
                page: 0,
                rotate: 0,
            })
            .collect();
        doc.set_pages(picks, assembly_options())
            .map_err(|e| e.code())?;
        for (index, mut page) in self.pages.into_iter().enumerate() {
            let r = doc.page(index).map_err(|e| e.code())?;
            let old = doc.get_dict(r).ok_or("invalid_page")?;
            page.set(
                "Parent",
                old.get(b"Parent").ok_or("invalid_parent")?.clone(),
            );
            doc.set(r, Obj::Dict(page));
        }
        rewrite(&doc)
    }
}

/// Edit an existing PDF without reassembling its pages.
#[wasm_bindgen]
pub struct DocumentEditor(EditDoc);

#[wasm_bindgen]
impl DocumentEditor {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>, pages: Option<usize>) -> Result<Self, JsValue> {
        let doc = edit::open(Arc::new(Bytes::Owned(bytes)), None, None).map_err(|e| e.code())?;
        if doc.source(0).trailer.encrypted {
            return Err("encrypted".into());
        }
        if pages.is_some_and(|count| doc.page_count() != count) {
            return Err("invalid_page_count".into());
        }
        Ok(Self(doc))
    }

    /// The caller also checks the raw source for signatures in older revisions.
    #[wasm_bindgen(getter)]
    pub fn protected(&self) -> bool {
        let doc = &self.0;
        let flags = doc
            .catalog()
            .and_then(|cat| doc.dget(&cat, b"AcroForm"))
            .and_then(|form| doc.dget(form.as_dict()?, b"SigFlags"));
        doc.source(0).trailer.encrypted
            || doc.signatures() > 0
            || flags.is_some_and(|v| v.as_f64() != Some(0.0))
    }

    /// Boxes are normalized to the displayed page, with the origin at top left.
    pub fn layer(&mut self, page: usize, lines: Vec<String>, boxes: &[f64]) -> Result<(), JsValue> {
        if boxes.len() != lines.len() * 4 {
            return Err("invalid_boxes".into());
        }
        let id = self.0.page(page).map_err(|e| e.code())?;
        let (w, h) = PageGeom::of(&self.0, id).size();
        let words = lines
            .into_iter()
            .zip(boxes.as_chunks::<4>().0.iter())
            .map(|(text, b)| {
                let (x, y, right, bottom) = (b[0] * w, b[1] * h, b[2] * w, b[3] * h);
                edit::LayerWord {
                    text,
                    quad: [[x, y], [right, y], [right, bottom], [x, bottom]],
                }
            })
            .collect::<Vec<_>>();
        edit::scan::add_text_layer(&mut self.0, page, &words).map_err(|e| e.code().into())
    }

    pub fn scrub(&mut self, date: &str) -> Result<Vec<u8>, JsValue> {
        self.metadata(date, Vec::new())?;
        self.save()
    }

    /// The attachment writer supplies the name tree, MIME name and relationship.
    /// PDF/A also needs the file date in Params and the catalog's AF array.
    pub fn attach(
        &mut self,
        name: String,
        bytes: Vec<u8>,
        mime: String,
        description: String,
        relationship: String,
        date: &str,
    ) -> Result<(), JsValue> {
        use edit::attachments::{AttachmentSpec, add_attachment};
        let doc = &mut self.0;
        let spec = add_attachment(
            doc,
            &AttachmentSpec {
                name,
                bytes: Arc::new(bytes),
                mime: Some(mime),
                description: Some(description),
                relationship: Some(relationship),
                ..Default::default()
            },
        )
        .map_err(|e| e.code())?;
        let file = doc
            .get_dict(spec)
            .and_then(|fs| fs.get(b"EF")?.as_dict()?.get(b"F")?.as_ref())
            .ok_or("missing_attachment")?;
        let Some(Obj::Stream(mut embedded)) = doc.get(file) else {
            return Err("missing_stream".into());
        };
        let Some(Obj::Dict(params)) = embedded.dict.get_mut(b"Params") else {
            return Err("missing_params".into());
        };
        let stamp = Obj::Str(edit::annots::pdf_date(date).into_bytes());
        params.set("CreationDate", stamp.clone());
        params.set("ModDate", stamp);
        doc.set(file, Obj::Stream(embedded));
        let root = doc.root().ok_or("missing_catalog")?;
        let mut cat = doc.catalog().ok_or("missing_catalog")?;
        let mut files = match doc.dget(&cat, b"AF") {
            Some(Obj::Array(files)) => files,
            None => Vec::new(),
            _ => return Err("invalid_associated_files".into()),
        };
        files.push(Obj::Ref(spec));
        cat.set("AF", Obj::Array(files));
        doc.set(root, Obj::Dict(cat));
        Ok(())
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Keep the positional JavaScript binding stable"
    )]
    pub fn invoice(
        &mut self,
        title: String,
        lang: String,
        creator: String,
        producer: String,
        date: &str,
        xmp: Vec<u8>,
        profile: Vec<u8>,
    ) -> Result<Vec<u8>, JsValue> {
        self.metadata(
            date,
            vec![
                ("Title", title),
                ("Creator", creator),
                ("Producer", producer),
            ],
        )?;
        let doc = &mut self.0;
        let root = doc.root().ok_or("missing_catalog")?;
        let mut cat = doc.catalog().ok_or("missing_catalog")?;
        cat.set("Lang", Obj::Str(lang.into_bytes()));
        let mut metadata = Dict::new();
        metadata.set("Type", Obj::name(b"Metadata"));
        metadata.set("Subtype", Obj::name(b"XML"));
        cat.set("Metadata", Obj::Ref(stream(doc, metadata, xmp)));
        let mut icc = Dict::new();
        icc.set("N", Obj::Int(3));
        let mut intent = Dict::new();
        intent.set("Type", Obj::name(b"OutputIntent"));
        intent.set("S", Obj::name(b"GTS_PDFA1"));
        for key in ["OutputConditionIdentifier", "Info"] {
            intent.set(key, Obj::Str(b"sRGB IEC61966-2.1".to_vec()));
        }
        intent.set("DestOutputProfile", Obj::Ref(stream(doc, icc, profile)));
        cat.set(
            "OutputIntents",
            Obj::Array(vec![Obj::Ref(doc.add(Obj::Dict(intent)))]),
        );
        doc.set(root, Obj::Dict(cat));
        self.write(SaveMode::Rewrite, true)
    }

    /// Saved text boxes are in PDF user space. Transform both corners to the
    /// displayed crop before handing the rectangles to the annotation writer.
    pub fn mark(
        &mut self,
        page: usize,
        style: &str,
        boxes: &[f64],
        color: &[f64],
        contents: Option<String>,
        author: Option<String>,
    ) -> Result<(), JsValue> {
        use edit::annots::{self, Markup, Shape};
        let doc = &mut self.0;
        let id = doc.page(page).map_err(|e| e.code())?;
        let [a, b, c, d, e, f] = PageGeom::of(doc, id).to_page().as_coeffs();
        let point = |x, y| (a * x + c * y + e, b * x + d * y + f);
        let rects = boxes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|r| {
                let (x, y) = point(r[0], r[1]);
                let (u, v) = point(r[0] + r[2], r[1] + r[3]);
                [x.min(u), y.min(v), x.max(u), y.max(v)]
            })
            .collect();
        let shape = match style {
            "Highlight" => Shape::Highlight(rects),
            "Underline" => Shape::Underline(rects),
            "StrikeOut" => Shape::StrikeOut(rects),
            "Squiggly" => Shape::Squiggly(rects),
            _ => return Err("invalid_style".into()),
        };
        let markup = Markup {
            shape,
            color: color.try_into().map_err(|_| "invalid_color")?,
            contents,
            author,
            ..Default::default()
        };
        let (name, date) = annots::stamp();
        annots::add(doc, page, &markup, &name, &date)
            .map(|_| ())
            .map_err(|e| e.code().into())
    }

    pub fn append(&self) -> Result<Vec<u8>, JsValue> {
        self.write(SaveMode::Incremental, false)
    }

    pub fn save(&self) -> Result<Vec<u8>, JsValue> {
        self.write(SaveMode::Rewrite, false)
    }
}

impl DocumentEditor {
    fn metadata(&mut self, date: &str, mut fields: Vec<(&str, String)>) -> Result<(), JsValue> {
        fields.push(("CreationDate", date.to_owned()));
        fields.push(("ModDate", date.to_owned()));
        let changes = fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), Some(value)))
            .collect::<Vec<_>>();
        edit::set_metadata(&mut self.0, &changes, true, true).map_err(|e| e.code().into())
    }

    fn write(&self, mode: SaveMode, pdfa: bool) -> Result<Vec<u8>, JsValue> {
        if self.protected() {
            return Err("protected".into());
        }
        self.0
            .to_bytes(&SaveOptions {
                mode,
                pdfa,
                ..Default::default()
            })
            .map_err(|e| e.code().into())
    }
}

#[cfg(feature = "content")]
mod bundle;
#[cfg(feature = "content")]
mod document_content;
mod inspection;

mod signing;
fn embed_font(
    doc: &mut EditDoc,
    fonts: &mut Dict,
    (resource, name): (&str, &str),
    file: &[u8],
    cmap: &[u8],
    metrics: &[f64],
    widths: &[u32],
) -> Result<(), JsValue> {
    let [left, bottom, right, top, italic, ascent, descent, cap] = *metrics else {
        return Err("invalid_font_metrics".into());
    };
    let (advances_by_glyph, remainder) = widths.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err("invalid_widths".into());
    }
    let mut lengths = Dict::new();
    lengths.set("Length1", Obj::Int(file.len() as i64));
    let binary = compressed(doc, lengths, file);
    let unicode = compressed(doc, Dict::new(), cmap);
    let mut descriptor = Dict::new();
    descriptor.set("Type", Obj::name(b"FontDescriptor"));
    descriptor.set("FontName", Obj::name(name.as_bytes()));
    descriptor.set("Flags", Obj::Int(4));
    descriptor.set("FontBBox", rect([left, bottom, right, top]));
    descriptor.set("ItalicAngle", Obj::Real(italic));
    descriptor.set("Ascent", Obj::Real(ascent));
    descriptor.set("Descent", Obj::Real(descent));
    descriptor.set("CapHeight", Obj::Real(cap));
    descriptor.set("StemV", Obj::Int(80));
    descriptor.set("FontFile2", binary);
    let mut system = Dict::new();
    system.set("Registry", Obj::Str(b"Adobe".to_vec()));
    system.set("Ordering", Obj::Str(b"Identity".to_vec()));
    system.set("Supplement", Obj::Int(0));
    let mut cid = Dict::new();
    cid.set("Type", Obj::name(b"Font"));
    cid.set("Subtype", Obj::name(b"CIDFontType2"));
    cid.set("BaseFont", Obj::name(name.as_bytes()));
    cid.set("CIDSystemInfo", Obj::Dict(system));
    cid.set("FontDescriptor", doc.add(Obj::Dict(descriptor)));
    cid.set("CIDToGIDMap", Obj::name(b"Identity"));
    let mut advances = Vec::new();
    for pair in advances_by_glyph {
        advances.push(Obj::Int(pair[0] as i64));
        advances.push(Obj::Array(vec![Obj::Int(pair[1] as i64)]));
    }
    cid.set("W", Obj::Array(advances));
    let mut font = Dict::new();
    font.set("Type", Obj::name(b"Font"));
    font.set("Subtype", Obj::name(b"Type0"));
    font.set("BaseFont", Obj::name(name.as_bytes()));
    font.set("Encoding", Obj::name(b"Identity-H"));
    font.set(
        "DescendantFonts",
        Obj::Array(vec![Obj::Ref(doc.add(Obj::Dict(cid)))]),
    );
    font.set("ToUnicode", unicode);
    fonts.set(resource, doc.add(Obj::Dict(font)));
    Ok(())
}
