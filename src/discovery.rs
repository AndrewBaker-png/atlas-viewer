use anyhow::{Context, Result};
use std::{fs, io::Write, path::PathBuf};

pub struct Registration(PathBuf);

impl Drop for Registration {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

// Keep credentials under the current user's profile, outside all collections.
pub fn publish(port: u16, token: &str) -> Result<Registration> {
    let base = std::env::var_os("LOCALAPPDATA").context("Missing local user profile")?;
    let dir = PathBuf::from(base).join("Atlas Viewer/mcp");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("rust-{}.ready.json", std::process::id()));
    let temp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let pending = Registration(temp.clone());
    let mut file = fs::File::create_new(&temp)?;
    write!(file, "{}", serde_json::json!({
        "schema":"atlas-rust-viewer/v1", "port":port, "token":token
    }))?;
    drop(file);
    fs::rename(&temp, &path)?;
    drop(pending);
    Ok(Registration(path))
}
