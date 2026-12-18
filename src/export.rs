use crate::{files::Evidence, importer, library::Library};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
};
use std::{
    path::Path,
    process::{Command, Stdio},
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

pub fn exhibit(
    lib: &Library,
    id: &str,
    pages: &str,
    rotation: &str,
    expand: &str,
    kind: &str,
) -> Result<Vec<u8>> {
    ensure!(
        matches!(kind, "png" | "pdf") && matches!(rotation, "0" | "90" | "180" | "270"),
        "Choose a format and rotation."
    );
    ensure!(
        pages.len() <= 2000
            && !pages.is_empty()
            && pages
                .bytes()
                .all(|b| b.is_ascii_digit() || b", -".contains(&b)),
        "Enter original page numbers or ranges."
    );
    let (source, _, _) = lib.open_media("original", id)?;
    ensure!(
        source.metadata()?.len() <= importer::MAX_PDF as u64,
        "Choose a PDF of up to 128 MiB."
    );
    let mut command =
        Command::new(importer::runtime().context("Install the bundled PDF runtime.")?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let result = command
        .args([
            "-I",
            "-B",
            "-c",
            include_str!("exhibit.py"),
            pages,
            rotation,
            expand,
            kind,
        ])
        .stdin(Stdio::from(source))
        .output()?;
    ensure!(
        result.status.success(),
        "Check the original page range. PNG export requires one page."
    );
    Ok(result.stdout)
}

fn component(value: &str) -> String {
    let mut name = String::new();
    let mut separator = false;
    for c in value.trim().chars().take(80) {
        if c.is_alphanumeric() || "_ -".contains(c) {
            name.push(c);
            separator = false;
        } else if !separator {
            name.push('_');
            separator = true;
        }
    }
    let name = name.trim();
    let upper = name.to_ascii_uppercase();
    if name.is_empty() {
        return "Unspecified".into();
    }
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            upper
                .strip_prefix(prefix)
                .is_some_and(|suffix| matches!(suffix.parse::<u8>(), Ok(1..=9)))
        })
    {
        return format!("_{name}");
    }
    name.into()
}

fn archive(lib: &Library, file: File) -> Result<()> {
    let mut zip = ZipWriter::new(file);
    let mut used = HashSet::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut add = |item: &Evidence, stem: String, ext: &str| -> Result<()> {
        let mut name = format!("{stem}.{ext}");
        let mut n = 1;
        while !used.insert(name.to_lowercase()) {
            n += 1;
            name = format!("{stem}-{n}.{ext}");
        }
        let mut source = lib.files.open(item)?;
        zip.start_file(
            name,
            SimpleFileOptions::default()
                .compression_method(CompressionMethod::Stored)
                .large_file(source.metadata()?.len() >= u32::MAX as u64),
        )?;
        let mut hash = Sha256::new();
        loop {
            let size = source.read(&mut buffer)?;
            if size == 0 {
                break;
            }
            hash.update(&buffer[..size]);
            zip.write_all(&buffer[..size])?;
        }
        ensure!(
            format!("{:x}", hash.finalize()) == item.hash,
            "Catalog hash mismatch during export"
        );
        Ok(())
    };
    for doc in lib.docs.values() {
        let original = doc
            .original
            .as_ref()
            .context("A catalog document has no bound original")?;
        let id = if doc.recording.is_empty() {
            doc.id.to_string()
        } else {
            component(&doc.recording)
        };
        add(
            original,
            format!("Documents/{}/{id}", component(&doc.label)),
            "pdf",
        )?;
    }
    for sheet in lib.sheets.values() {
        let doc = lib.doc(sheet.document.context("A sheet has no bound original")?)?;
        let id = if doc.recording.is_empty() {
            &sheet.id
        } else {
            &doc.recording
        };
        add(&sheet.png, format!("Maps/{}", component(id)), "png")?;
    }
    zip.finish()?.sync_all()?;
    Ok(())
}

#[cfg(windows)]
fn publish(temp: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let from = wide(temp);
    let to = wide(destination);
    // MoveFileW refuses an existing destination, including on volumes without hard links.
    // Both buffers are null-terminated and remain live through the call.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn publish(temp: &Path, destination: &Path) -> std::io::Result<()> {
    fs::hard_link(temp, destination)
}

pub fn collection(lib: &Library, destination: &Path) -> Result<()> {
    lib.check_selection()?;
    ensure!(
        destination
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
            && !destination.try_exists()?,
        "Choose a new .zip file."
    );
    let temp = destination.with_file_name(format!(".atlas-{}.tmp", uuid::Uuid::new_v4()));
    let file = File::create_new(&temp)?;
    let result = archive(lib, file).and_then(|_| {
        lib.check_selection()?;
        // Publish only complete archives. Never replace a competing export.
        publish(&temp, destination)?;
        Ok(())
    });
    if result.is_err() || !cfg!(windows) {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn competing_export_keeps_its_contents() -> std::io::Result<()> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root)?;
        let source = root.join("staging");
        let target = root.join("archive.zip");
        std::fs::write(&source, "new")?;
        std::fs::write(&target, "existing")?;
        assert!(super::publish(&source, &target).is_err());
        assert_eq!(std::fs::read_to_string(&target)?, "existing");
        std::fs::remove_file(source)?;
        std::fs::remove_file(target)?;
        std::fs::remove_dir(root)
    }

    #[test]
    fn safe_archive_names() {
        for (raw, safe) in [
            (".. /a:b", "_ _a_b"),
            ("con", "_con"),
            ("LPT1", "_LPT1"),
            ("", "Unspecified"),
            ("001", "001"),
        ] {
            assert_eq!(super::component(raw), safe);
        }
    }
}
