use crate::{annotations::python_path, importer, library::Library};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{path::Path, process::{Command, Stdio}};

pub fn exhibit(lib: &Library, id: &str, pages: &str, rotation: &str, expand: &str, kind: &str) -> Result<Vec<u8>> {
    ensure!(matches!(kind, "png" | "pdf") && matches!(rotation, "0" | "90" | "180" | "270"), "Choose a format and rotation.");
    ensure!(pages.len() <= 2000 && !pages.is_empty() && pages.bytes().all(|b| b.is_ascii_digit() || b", -".contains(&b)), "Enter original page numbers or ranges.");
    let (source, _, _) = lib.open_media("original", id)?;
    ensure!(source.metadata()?.len() <= importer::MAX_PDF as u64, "Choose a PDF of up to 128 MiB.");
    let mut command = Command::new(importer::runtime().context("Install the bundled PDF runtime.")?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let result = command.args(["-I", "-B", "-c", include_str!("exhibit.py"), pages, rotation, expand, kind])
        .stdin(Stdio::from(source)).output()?;
    ensure!(result.status.success(), "Check the original page range. PNG export requires one page.");
    Ok(result.stdout)
}

pub fn collection(lib: &Library, destination: &Path) -> Result<()> {
    lib.check_selection()?;
    let mut entries = Vec::new();
    for doc in lib.docs.values() {
        let source = doc.original.as_ref().context("A catalog document has no bound original")?;
        lib.files.open(source)?;
        entries.push(json!([python_path(&source.path), source.hash, "Documents", doc.label,
                            doc.recording, doc.id.to_string(), "pdf"]));
    }
    for sheet in lib.sheets.values() {
        let doc = lib.doc(sheet.document.context("A sheet has no bound original")?)?;
        lib.files.open(&sheet.png)?;
        entries.push(json!([python_path(&sheet.png.path), sheet.png.hash, "Maps", "",
                            doc.recording, sheet.id, "png"]));
    }
    let mut child = Command::new(importer::runtime().context("Install the bundled Atlas runtime to export ZIP files.")?)
        .args(["-I", "-B", "-c", include_str!("export_zip.py")])
        .arg(destination).stdin(Stdio::piped()).spawn()?;
    let written = serde_json::to_writer(child.stdin.take().context("Missing export input")?, &entries);
    let status = child.wait()?;
    written?;
    ensure!(status.success(), "Collection export failed");
    Ok(())
}
