use crate::library::Library;
use anyhow::{Context, Result, ensure};
use axum::body::Bytes;
use image::{ImageFormat, ImageReader};
use lru::LruCache;
use std::io::{BufReader, Cursor};
use std::num::NonZeroUsize;
use std::sync::Mutex;

pub struct Previews(Mutex<LruCache<String, Bytes>>);
impl Previews {
    pub fn new() -> Self {
        Self(Mutex::new(LruCache::new(NonZeroUsize::new(96).unwrap())))
    }
    pub fn render(
        &self,
        lib: &Library,
        kind: &str,
        id: &str,
        page: u32,
        width: u32,
    ) -> Result<Bytes> {
        ensure!(
            matches!(width, 180 | 300 | 1200 | 1800),
            "Unsupported preview width"
        );
        let (file, _, _) = lib.open_media(kind, id)?;
        let evidence = if kind == "sheet" {
            &lib.sheet(id)?.png
        } else {
            lib.doc(id.parse()?)?
                .viewing
                .as_ref()
                .context("PDF unavailable")?
        };
        let key = format!("{}-{page}-{width}", evidence.hash);
        if let Some(hit) = self.0.lock().unwrap().get(&key).cloned() {
            return Ok(hit);
        }
        let bytes = if kind == "sheet" {
            let img = ImageReader::with_format(BufReader::new(file), ImageFormat::Png).decode()?;
            let thumb = img.thumbnail(width, width);
            let mut out = Cursor::new(Vec::new());
            thumb.write_to(&mut out, ImageFormat::Png)?;
            out.into_inner()
        } else {
            ensure!(
                page > 0 && page as u64 <= lib.doc(id.parse()?)?.page_count,
                "Choose a page in this document"
            );
            let result = pdf_page(&evidence.path, page, width)?;
            drop(file);
            result
        };
        let bytes = Bytes::from(bytes);
        if width <= 300 {
            self.0.lock().unwrap().put(key, bytes.clone());
        }
        Ok(bytes)
    }
}

#[cfg(windows)]
fn pdf_page(path: &std::path::Path, page: u32, width: u32) -> Result<Vec<u8>> {
    use windows::{
        Data::Pdf::{PdfDocument, PdfPageRenderOptions},
        Graphics::Imaging::BitmapEncoder,
        Storage::{
            StorageFile,
            Streams::{DataReader, InMemoryRandomAccessStream},
        },
        Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
        core::HSTRING,
    };
    unsafe {
        RoInitialize(RO_INIT_MULTITHREADED)?;
    }
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() }
        }
    }
    let _apt = Apartment;
    let absolute = std::path::absolute(path)?;
    let path = absolute.to_string_lossy().replace('/', "\\");
    let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(
        path.strip_prefix(r"\\?\").unwrap_or(&path),
    ))?
    .get()?;
    let pdf = PdfDocument::LoadFromFileAsync(&file)?.get()?;
    let page = pdf.GetPage(page - 1)?;
    let size = page.Size()?;
    let settings = PdfPageRenderOptions::new()?;
    let scale = (width as f32 / size.Width).min(2800.0 / size.Width.max(size.Height));
    settings.SetDestinationWidth((size.Width * scale).round().max(1.0) as u32)?;
    settings.SetBitmapEncoderId(BitmapEncoder::PngEncoderId()?)?;
    let out = InMemoryRandomAccessStream::new()?;
    page.RenderWithOptionsToStreamAsync(&out, &settings)?
        .get()?;
    let n = u32::try_from(out.Size()?)?;
    let reader = DataReader::CreateDataReader(&out.GetInputStreamAt(0)?)?;
    ensure!(
        reader.LoadAsync(n)?.get()? == n,
        "Incomplete PDF page preview"
    );
    let mut bytes = vec![0; n as usize];
    reader.ReadBytes(&mut bytes)?;
    page.Close()?;
    Ok(bytes)
}
#[cfg(not(windows))]
fn pdf_page(_: &std::path::Path, _: u32, _: u32) -> Result<Vec<u8>> {
    anyhow::bail!("Windows PDF rendering is required for page previews")
}
