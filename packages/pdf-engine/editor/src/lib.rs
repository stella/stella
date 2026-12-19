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
    scan: Option<(Ref, [f64; 6])>,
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
        let mut d = Dict::new();
        d.set("Type", Obj::name(b"XObject"));
        d.set("Subtype", Obj::name(b"Image"));
        d.set("Width", Obj::Int(width as i64));
        d.set("Height", Obj::Int(height as i64));
        d.set("ColorSpace", Obj::name(b"DeviceGray"));
        d.set("BitsPerComponent", Obj::Int(if binary { 1 } else { 8 }));
        let image = stream(&mut self.doc, d, pixels);
        self.images.push(image);
        Ok(self.images.len() - 1)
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
            (
                0,
                0,
                Some((
                    reference,
                    placement.try_into().map_err(|_| "invalid_placement")?,
                )),
            )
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
        let options = AssembleOptions {
            outline: OutlineMode::None,
            attachments: false,
            ..Default::default()
        };
        edit::set_pages(&mut doc, &picks, &options).map_err(|e| e.code())?;
        for (index, plan) in self.pages.into_iter().enumerate() {
            let r = doc.page(index).map_err(|e| e.code())?;
            let mut d = doc.get_dict(r).ok_or("invalid_page")?;
            let base = if let Some((image, [pw, ph, x, y, w, h])) = plan.scan {
                let mut objects = Dict::new();
                objects.set("Scan", image);
                let mut resources = Dict::new();
                resources.set("XObject", Obj::Dict(objects));
                d.set("Resources", Obj::Dict(resources));
                let commands = format!("q {w:.8} 0 0 {h:.8} {x:.8} {y:.8} cm /Scan Do Q");
                d.set(
                    "Contents",
                    stream(&mut doc, Dict::new(), commands.into_bytes()),
                );
                let media = [0., 0., pw, ph];
                d.set("MediaBox", rect(media));
                d.set("CropBox", rect(media));
                media
            } else {
                PageGeom::of(&doc, r).crop
            };
            d.set("Rotate", Obj::Int(i64::from(plan.rotation)));
            if let Some([x, y, w, h]) = plan.crop {
                let [l, b, right, t] = base;
                d.set(
                    "CropBox",
                    rect([
                        l + x * (right - l),
                        b + y * (t - b),
                        l + (x + w) * (right - l),
                        b + (y + h) * (t - b),
                    ]),
                );
            }
            doc.set(r, Obj::Dict(d));
        }
        doc.to_bytes(&SaveOptions {
            mode: SaveMode::Rewrite,
            new_file: true,
            ..Default::default()
        })
        .map_err(|e| e.code().into())
    }
}
