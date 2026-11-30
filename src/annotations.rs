// The editing backend is the original Atlas revision store. Invoke it only for
// explicit annotation requests. Ordinary browsing stays in the Rust process.
use crate::{browse::Params, library::Library};
use anyhow::{Context, Result, ensure};
use axum::{body::Body, http::header, response::Response};
use serde_json::Value;
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};

// SQLite file URIs use ordinary drive or UNC paths in the Python backend.
pub fn python_path(path: &std::path::Path) -> PathBuf {
    let value = path.to_string_lossy();
    if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    value
        .strip_prefix(r"\\?\")
        .map(PathBuf::from)
        .unwrap_or_else(|| path.to_owned())
}

pub fn installed_root(root: &std::path::Path) -> Result<PathBuf> {
    // Collection selection can point at data elsewhere. Only load Python modules
    // from the installed sibling application, never from an arbitrary data folder.
    let installed = PathBuf::from(std::env::var_os("ATLAS_EDITOR_ROOT")
        .context("Configure ATLAS_EDITOR_ROOT to use the optional editor")?);
    ensure!(installed.join("scripts/atlas_document_annotations.py").is_file(), "Missing editor modules");
    ensure!(
        installed.canonicalize()? == root.canonicalize()?,
        "The installed annotation tools belong to a different collection"
    );
    Ok(python_path(&installed))
}

pub fn runtime(exe: &str) -> Result<PathBuf> {
    Ok(PathBuf::from(
        std::env::var_os("ProgramFiles").context("Windows Python installation unavailable")?,
    )
    .join(r"ArcGIS\Pro\bin\Python\envs\arcgispro-py3")
    .join(exe))
}

pub fn run(lib: &Library, op: &str, params: Params, body: Option<Value>) -> Result<Response> {
    ensure!(
        match op {
            "document-annotations-save" | "map-annotations-save" => body.is_some(),
            "document-annotations"
            | "map-annotations"
            | "document-annotation-image"
            | "document-annotated-png"
            | "map-annotated-png"
            | "document-annotated-pdf" => body.is_none(),
            _ => false,
        },
        "Unknown annotation operation"
    );
    let installed = installed_root(&lib.root)?;
    let python = runtime("python.exe")?;
    let mut command = Command::new(python);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .args(["-I", "-B", "-c", include_str!("annotation_operation.py")])
        .arg(installed)
        .arg(python_path(&lib.database))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .context("Could not start the Atlas annotation tools")?;
    let payload = serde_json::to_vec(&(op, params, body))?;
    child
        .stdin
        .take()
        .context("Missing annotation input")?
        .write_all(&payload)?;
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "The annotation operation stopped before returning a result"
    );
    let split = output
        .stdout
        .iter()
        .position(|c| *c == b'\n')
        .context("Incomplete annotation response")?;
    let (status, mime, name): (u16, String, String) =
        serde_json::from_slice(&output.stdout[..split])?;
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime);
    if !name.is_empty() {
        let filename: String = name
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ".-_".contains(ch) {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        response = response.header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        );
    }
    Ok(response.body(Body::from(
        axum::body::Bytes::from(output.stdout).slice(split + 1..),
    ))?)
}
