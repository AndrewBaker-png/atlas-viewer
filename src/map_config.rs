use anyhow::{Context, Result, ensure};
use axum::http::Uri;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize)]
pub struct CountyLayer {
    layer: u32,
    center: [f64; 2],
}

#[derive(Deserialize, Serialize)]
pub struct ParcelMap {
    service: String,
    basemap: String,
    attribution: String,
    counties: BTreeMap<String, CountyLayer>,
}

impl ParcelMap {
    pub fn origins(&self) -> Result<String> {
        let origin = |url: &str| -> Result<String> {
            let uri: Uri = url.parse()?;
            let host = uri.authority().context("Missing map service host")?.as_str();
            ensure!(uri.scheme_str() == Some("https") && !host.contains('@')
                && host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c))
                && uri.query().is_none(), "Use an HTTPS map service URL without credentials or a query");
            Ok(format!("https://{host}"))
        };
        Ok(format!("{} {}", origin(&self.service)?, origin(&self.basemap)?))
    }
}

pub fn load() -> Result<Option<ParcelMap>> {
    let Some(path) = std::env::var_os("ATLAS_PARCEL_MAP") else { return Ok(None) };
    let map: ParcelMap = crate::files::json_file(std::path::Path::new(&path))?;
    map.origins()?;
    ensure!(map.counties.keys().all(|c| crate::library::valid_county(c)), "Invalid county in parcel map configuration");
    Ok(Some(map))
}
