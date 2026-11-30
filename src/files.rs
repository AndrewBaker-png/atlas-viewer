use anyhow::{Context, Result, ensure};
use lru::LruCache;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::num::NonZeroUsize;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

pub fn json_file<T: DeserializeOwned>(path: &Path) -> Result<T> {
    serde_json::from_slice(&fs::read(path).with_context(|| format!("Opening {}", path.display()))?)
        .with_context(|| format!("Reading {}", path.display()))
}

pub fn optional_json(path: &Path) -> Result<Value> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.into()),
    }
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn relative(text: &str) -> Result<PathBuf> {
    ensure!(
        !text.is_empty() && !text.contains([':', '\0']),
        "Invalid collection filename"
    );
    let path = PathBuf::from(text.replace('\\', "/"));
    ensure!(
        path.components()
            .all(|part| matches!(part, Component::Normal(_))),
        "Invalid collection-relative path"
    );
    Ok(path)
}

pub fn filename(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

pub fn key(s: &str) -> String {
    s.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

fn suffix(path: &str, base: &str) -> Option<String> {
    let parts: Vec<_> = path
        .trim_end_matches(['/', '\\'])
        .split(['/', '\\'])
        .collect();
    let root: Vec<_> = base
        .trim_end_matches(['/', '\\'])
        .split(['/', '\\'])
        .collect();
    (parts.len() >= root.len()
        && parts
            .iter()
            .zip(&root)
            .all(|(a, b)| a.eq_ignore_ascii_case(b)))
    .then(|| parts[root.len()..].join("/"))
}

pub struct Locations {
    pub root: PathBuf,
    mappings: Vec<(String, PathBuf)>,
    names: HashMap<String, PathBuf>,
}

impl Locations {
    pub fn load(root: &Path) -> Result<Self> {
        let config = optional_json(&root.join("collection_locations.json"))?;
        let mut mappings = vec![(root.to_string_lossy().into_owned(), PathBuf::new())];
        let mut names = HashMap::new();
        if !config.is_null() {
            ensure!(
                config["schema"] == "easement-collection-locations/v1",
                "Unsupported collection locations"
            );
            let rows = config["mappings"]
                .as_array()
                .context("Missing collection mappings")?;
            let active = rows
                .iter()
                .filter_map(|row| row["active_root"].as_str())
                .min_by_key(|p| p.len())
                .unwrap_or("");
            for row in rows {
                let target = row["active_root"].as_str().context("Invalid active root")?;
                let sub = suffix(target, active).context("Mapping outside the collection")?;
                let dest = if sub.is_empty() {
                    PathBuf::new()
                } else {
                    relative(&sub)?
                };
                mappings.push((
                    row["recorded_root"]
                        .as_str()
                        .context("Invalid recorded root")?
                        .into(),
                    dest.clone(),
                ));
                mappings.push((target.into(), dest));
            }
            if let Some(aliases) = config["root_aliases"].as_array() {
                for alias in aliases {
                    mappings.push((
                        alias.as_str().context("Invalid root alias")?.into(),
                        PathBuf::new(),
                    ));
                }
            }
            if let Some(renames) = config["renames"].as_object() {
                for (prior, next) in renames {
                    names.insert(
                        key(prior),
                        relative(next.as_str().context("Invalid rename")?)?,
                    );
                }
            }
        }
        mappings.sort_by_key(|(source, _)| std::cmp::Reverse(source.len()));
        let prefixes = optional_json(&root.join("data/county_filenames.json"))?;
        let mut county_names = HashMap::new();
        if let Some(counties) = prefixes.as_object() {
            for (county, paths) in counties {
                ensure!(
                    county.chars().all(char::is_alphanumeric),
                    "Invalid county prefix"
                );
                for name in paths.as_array().context("Invalid county filename list")? {
                    let old = relative(name.as_str().context("Invalid county filename")?)?;
                    county_names.insert(
                        key(&old.to_string_lossy()),
                        old.with_file_name(format!("{county}_{}", filename(&old))),
                    );
                }
            }
        }
        for value in names.values_mut() {
            if let Some(new) = county_names.get(&key(&value.to_string_lossy())) {
                *value = new.clone();
            }
        }
        names.extend(county_names);
        Ok(Self {
            root: root.to_owned(),
            mappings,
            names,
        })
    }

    pub fn file(&self, base: &str, name: &str) -> Result<PathBuf> {
        let path = Path::new(base).join(relative(name)?);
        let resolved = self
            .names
            .get(&key(&path.to_string_lossy()))
            .unwrap_or(&path);
        ensure!(
            base.is_empty() || resolved.starts_with(base),
            "File rename escaped its archive"
        );
        Ok(self.root.join(resolved))
    }

    pub fn recorded(&self, path: &str) -> Result<PathBuf> {
        for (source, sub) in &self.mappings {
            if let Some(tail) = suffix(path, source) {
                return self.file("", &sub.join(relative(&tail)?).to_string_lossy());
            }
        }
        if !Path::new(path).is_absolute() {
            return self.file("", path);
        }
        // A saved selection or recorded original can live outside the project.
        // Mapped historical roots always resolve above, including when their new file is missing.
        Ok(PathBuf::from(path))
    }
}

#[derive(Clone, Debug)]
pub struct Evidence {
    pub path: PathBuf,
    pub hash: String,
    external_original: bool,
}

impl Evidence {
    pub fn new(path: PathBuf, hash: &str) -> Result<Self> {
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid evidence fingerprint"
        );
        Ok(Self {
            path,
            hash: hash.to_ascii_lowercase(),
            external_original: false,
        })
    }

    pub fn original(path: PathBuf, hash: &str, root: &Path) -> Result<Self> {
        let external = path.is_absolute() && !path.starts_with(root);
        let mut item = Self::new(path, hash)?;
        item.external_original = external;
        Ok(item)
    }
}

type Fingerprint = (PathBuf, String, u64, SystemTime);
pub struct VerifiedFiles {
    root: PathBuf,
    checked: Mutex<LruCache<Fingerprint, ()>>,
}

impl VerifiedFiles {
    pub fn new(root: &Path) -> Result<Self> {
        Ok(Self {
            root: root.canonicalize()?,
            checked: Mutex::new(LruCache::new(NonZeroUsize::new(512).unwrap())),
        })
    }

    pub fn open(&self, item: &Evidence) -> Result<File> {
        let path = item
            .path
            .canonicalize()
            .with_context(|| format!("Missing file {}", filename(&item.path)))?;
        ensure!(
            item.external_original || path.starts_with(&self.root),
            "File resolves outside the collection"
        );
        let mut opts = File::options();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.share_mode(1);
        }
        let mut file = opts.open(&path)?;
        let meta = file.metadata()?;
        let fingerprint = (path, item.hash.clone(), meta.len(), meta.modified()?);
        let cached = self.checked.lock().unwrap().get(&fingerprint).is_some();
        if !cached {
            let mut hash = Sha256::new();
            std::io::copy(&mut file, &mut hash)?;
            ensure!(
                format!("{:x}", hash.finalize()) == item.hash,
                "{} differs from its verified catalog copy",
                filename(&item.path)
            );
            file.seek(SeekFrom::Start(0))?;
            self.checked.lock().unwrap().put(fingerprint, ());
        }
        Ok(file)
    }

    pub fn json(&self, item: &Evidence) -> Result<Value> {
        let mut data = Vec::new();
        self.open(item)?.read_to_end(&mut data)?;
        Ok(serde_json::from_slice(&data)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registered_files_are_hash_checked_after_replacement() -> Result<()> {
        let root = std::env::temp_dir().join(format!("atlas-file-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root)?;
        let path = root.join("sheet.pdf");
        let original = b"%PDF-fixture";
        fs::write(&path, original)?;
        let item = Evidence::new(path.clone(), &digest(original))?;
        let files = VerifiedFiles::new(&root)?;
        let mut bytes = vec![];
        files.open(&item)?.read_to_end(&mut bytes)?;
        assert_eq!(bytes, original);
        fs::write(&path, b"%PDF-different-fixture")?;
        assert!(files.open(&item).is_err());
        fs::remove_file(&path)?;
        fs::remove_dir(&root)?;
        Ok(())
    }

    #[test]
    fn relocated_paths_keep_component_boundaries() {
        assert_eq!(
            suffix(r"C:\OLD\pdf\King\001.pdf", r"c:\old\PDF").as_deref(),
            Some("King/001.pdf")
        );
        assert!(suffix(r"C:\Old\PDF-copy\001.pdf", r"C:\Old\PDF").is_none());
        for name in [
            "../outside.pdf",
            r"C:\outside.pdf",
            r"\\server\share\doc.pdf",
        ] {
            assert!(relative(name).is_err());
        }
    }
}
