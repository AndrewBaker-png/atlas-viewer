use crate::{annotations, library::Library};
use anyhow::{Context, Result, bail, ensure};
use axum::body::Bytes;
use lru::LruCache;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io::Write, num::NonZeroUsize, path::PathBuf, process::{Command, Stdio}};

pub const MAX_PDF: usize = 128 * 1024 * 1024;

struct Preview {
    database: PathBuf,
    run: String,
    filename: String,
    sha256: Value,
    readings: Value,
    pdf: Bytes,
}

pub struct Imports(LruCache<String, Preview>);

#[derive(Deserialize)]
pub struct Review {
    id: String,
    county: String,
    recording: String,
    label: String,
    #[serde(default)]
    corrections: std::collections::BTreeMap<usize, String>,
}

#[derive(Deserialize)]
pub struct ScanPage {
    id: String,
    page: usize,
    rotation: u16,
    expand: bool,
}

impl Review {
    fn readings(&self, original: &Value) -> Result<Value> {
        let mut readings = original.clone();
        let pages = readings.as_array_mut().context("Missing page readings")?;
        for (&number, text) in &self.corrections {
            ensure!((1..=pages.len()).contains(&number), "Unknown page");
            pages[number - 1] = json!([number, "Reviewed OCR", text]);
        }
        Ok(readings)
    }
}

impl Imports {
    pub fn inspect(&mut self, lib: &Library, request: ScanPage) -> Result<Value> {
        let preview = self.0.get(&request.id).context("Preview the PDF again.")?;
        ensure!(preview.database == lib.database && preview.run == lib.run_id, "Collection changed.");
        let args = json!({"action":"inspect", "filename":preview.filename, "page":request.page,
            "rotation":request.rotation, "expand":request.expand});
        worker(lib, &args, &preview.pdf)
    }

    pub fn new() -> Self {
        Self(LruCache::new(NonZeroUsize::new(2).unwrap()))
    }

    pub fn preview(&mut self, lib: &Library, filename: &str, pdf: Bytes) -> Result<Value> {
        ensure!(pdf.starts_with(b"%PDF-") && pdf.len() <= MAX_PDF, "Choose a PDF of up to 128 MiB.");
        let args = json!({"action":"preview", "run":lib.run_id, "filename":filename});
        let mut result = worker(lib, &args, &pdf)?;
        if result["state"] == "ready" {
            let id = uuid::Uuid::new_v4().to_string();
            let preview = Preview {
                database: lib.database.clone(), run: lib.run_id.clone(), filename: filename.into(),
                sha256: result.as_object_mut().unwrap().remove("sha256").context("Missing source hash")?,
                readings: result.as_object_mut().unwrap().remove("readings").context("Missing page readings")?,
                pdf,
            };
            self.0.put(id.clone(), preview);
            result["id"] = id.into();
        }
        Ok(result)
    }

    pub fn save(&mut self, lib: &Library, review: Review) -> Result<Value> {
        let preview = self.0.get(&review.id).context("This preview expired. Preview the PDF again.")?;
        ensure!(preview.database == lib.database && preview.run == lib.run_id,
                "The collection changed. Preview the PDF again.");
        lib.check_selection()?;
        let args = json!({"action":"save", "run":preview.run, "filename":preview.filename,
            "sha256":preview.sha256, "readings":review.readings(&preview.readings)?,
            "county":review.county, "label":review.label, "recording":review.recording});
        let saved = worker(lib, &args, &preview.pdf)?;
        self.0.pop(&review.id);
        Ok(saved)
    }
}

pub fn runtime() -> Option<PathBuf> {
    let file = std::env::current_exe().ok()?.parent()?.join("runtime/python.exe");
    file.is_file().then_some(file)
}

fn command() -> Result<Command> {
    let mut command = Command::new(runtime().context("Install the bundled OCR runtime")?);
    command.args(["-I", "-B", "-c", include_str!("import_operation.py")]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    Ok(command)
}

pub fn personal_collection() -> Result<PathBuf> {
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA").context("Missing local profile")?)
        .join("Atlas Viewer/collection");
    if !root.exists() {
        ensure!(command()?.arg("--init").arg(&root).status()?.success(), "Could not create personal collection");
    }
    Ok(root)
}

fn worker(lib: &Library, args: &Value, pdf: &[u8]) -> Result<Value> {
    let mut command = command()?;
    command.env("ATLAS_COUNTIES", serde_json::to_string(&lib.counties())?);
    let mut child = command
        .arg(annotations::python_path(&lib.root)).arg(annotations::python_path(&lib.database))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().context("Could not start the Atlas PDF importer")?;
    let mut input = child.stdin.take().context("Missing importer input")?;
    let written = (|| -> Result<()> {
        serde_json::to_writer(&mut input, args)?;
        input.write_all(b"\n")?;
        input.write_all(pdf)?;
        Ok(())
    })();
    drop(input);
    let output = child.wait_with_output()?;
    written?;
    ensure!(output.status.success(), "The PDF reader stopped before finishing.");
    let result: Value = serde_json::from_slice(&output.stdout).context("Incomplete importer response")?;
    if let Some(message) = result["error"].as_str() {
        bail!("{message}");
    }
    Ok(result)
}
