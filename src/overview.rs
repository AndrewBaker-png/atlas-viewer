use crate::library::{valid_county, Library};
use crate::parcels::{ParcelIndex, pin};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize, Serialize)]
pub struct ParcelBounds {
    pin: String,
    bounds: [f64; 4],
}

#[derive(Deserialize, Serialize)]
pub struct Overview {
    pub county: String,
    pub version: String,
    pub items: Vec<ParcelBounds>,
}

#[derive(Deserialize, Serialize)]
struct Cached {
    fetched: u64,
    data: Overview,
}

fn path(dir: &Path, county: &str) -> Result<PathBuf> {
    ensure!(valid_county(county), "Choose a supported county");
    Ok(dir.join(format!("parcel-extents-{county}.json")))
}

pub fn load(dir: &Path, lib: &Library, index: &ParcelIndex, county: &str) -> Result<Value> {
    let path = path(dir, county)?;
    let miss = json!({"items": null, "version": lib.index_key});
    if !index.ready() {
        return Ok(miss);
    }
    let Some(saved) = File::open(path)
        .ok()
        .and_then(|f| serde_json::from_reader::<_, Cached>(BufReader::new(f)).ok())
    else {
        return Ok(miss);
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    if saved.data.county != county
        || saved.data.version != lib.index_key
        || saved.fetched > now
        || now - saved.fetched >= 86400
    {
        return Ok(miss);
    }
    let mut items = vec![];
    for feature in saved.data.items {
        let hits = index.hits(county, &feature.pin)?;
        if !hits.is_empty() {
            let kind = ParcelIndex::match_kind(lib, hits, &feature.pin);
            items.push(json!({"pin":feature.pin,"bounds":feature.bounds,"kind":kind}));
        }
    }
    Ok(json!({"version":lib.index_key,"items":items,"fetched":saved.fetched}))
}

pub fn save(dir: &Path, lib: &Library, index: &ParcelIndex, data: Overview) -> Result<Value> {
    let target = path(dir, &data.county)?;
    ensure!(
        data.version == lib.index_key && index.ready(),
        "The parcel index changed. Repeat the county search."
    );
    let mut unique = HashSet::new();
    for feature in &data.items {
        let [west, south, east, north] = feature.bounds;
        ensure!(
            feature
                .bounds
                .iter()
                .all(|n| n.is_finite() && n.abs() <= 20_037_509.0)
                && west <= east
                && south <= north,
            "Invalid Web Mercator parcel bounds"
        );
        ensure!(
            pin(&feature.pin).as_ref() == Some(&feature.pin)
                && unique.insert(&feature.pin)
                && !index.hits(&data.county, &feature.pin)?.is_empty(),
            "Invalid or duplicate county parcel"
        );
    }
    let count = data.items.len();
    let saved = Cached {
        fetched: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
        data,
    };
    fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".extent-{}.tmp", uuid::Uuid::new_v4()));
    let write = || -> Result<()> {
        let mut writer = BufWriter::new(File::create_new(&temp)?);
        serde_json::to_writer(&mut writer, &saved)?;
        writer.flush()?;
        writer.get_ref().sync_all()?;
        drop(writer);
        fs::rename(&temp, target)?;
        Ok(())
    };
    if let Err(e) = write() {
        let _ = fs::remove_file(temp);
        return Err(e);
    }
    Ok(json!({"parcels":count}))
}
