use crate::library::{valid_county, Library, exists};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

fn gap(c: char) -> bool {
    matches!(c, ' ' | '\t' | '-' | '\u{2010}'..='\u{2014}')
}
pub fn pin(value: &str) -> Option<String> {
    let s: String = value
        .chars()
        .filter(|&c| !gap(c))
        .map(|c| c.to_ascii_uppercase())
        .collect();
    valid(&s).then_some(s)
}
fn valid(s: &str) -> bool {
    ((8..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
        || (s.len() == 10 && s.as_bytes()[..6].iter().all(u8::is_ascii_digit)
            && s.as_bytes()[6..].iter().all(u8::is_ascii_uppercase))
}

// Atlas accepts one arbitrary printed split, or one of these documented multi-part layouts.
const CUTS: &[&[usize]] = &[
    &[6, 9],
    &[6, 9, 13],
    &[4, 6, 8],
    &[4, 8],
    &[3, 6],
    &[3, 6, 9],
    &[2, 4, 6],
];
fn identifiers(text: &str, mut emit: impl FnMut(&str, usize, usize)) {
    if !text
        .as_bytes()
        .windows(2)
        .any(|b| b[0].is_ascii_digit() && b[1].is_ascii_digit())
    {
        return;
    }
    let mut iter = text.char_indices().peekable();
    let mut pieces: Vec<(usize, usize)> = Vec::with_capacity(4);
    let mut previous = 0;
    while let Some((start, c)) = iter.next() {
        if !c.is_alphanumeric() {
            continue;
        }
        while iter.peek().is_some_and(|(_, next)| next.is_alphanumeric()) {
            iter.next();
        }
        let end = iter.peek().map_or(text.len(), |(i, _)| *i);
        let token = &text[start..end];
        if token.len() > 16 || !token.is_ascii() {
            pieces.clear();
            continue;
        }
        let upper = token.to_ascii_uppercase();
        let rest = upper.trim_start_matches(|c: char| c.is_ascii_digit());
        // Printed suffixes can be county codes such as HYDR. Avoid joining an
        // ordinary word after a number unless the source uses a dash or capitals.
        let suffix = upper.len()==4 && upper.bytes().all(|b|b.is_ascii_uppercase())
            && (token==upper || text[..start].trim_end().ends_with(['-', '\u{2010}', '\u{2011}', '\u{2012}', '\u{2013}', '\u{2014}']));
        let matches = valid(&upper) || suffix || if rest.len() < upper.len() {
            matches!(rest, "" | "T" | "TR" | "TRC" | "TRCT")
        } else {
            matches!(rest, "TRCT" | "RCT" | "CT" | "T")
        };
        if !matches {
            pieces.clear();
            continue;
        }
        if !text[previous..start].chars().all(gap) {
            pieces.clear()
        }
        if pieces.len() == 4 {
            pieces.remove(0);
        }
        pieces.push((start, end));
        previous = end;
        for i in 0..pieces.len() {
            let mut buf = [0u8; 16];
            let mut len = 0;
            let mut cuts = [0usize; 3];
            for (j, &(a, b)) in pieces[i..].iter().enumerate() {
                if j > 0 {
                    cuts[j - 1] = len;
                }
                if len + b - a > 16 {
                    len = 17;
                    break;
                }
                for ch in text[a..b].bytes() {
                    buf[len] = ch.to_ascii_uppercase();
                    len += 1;
                }
            }
            let n = pieces.len() - i - 1;
            if !(8..=16).contains(&len) || (n > 1 && !CUTS.contains(&&cuts[..n])) {
                continue;
            }
            let candidate = std::str::from_utf8(&buf[..len]).unwrap();
            if valid(candidate) {
                emit(candidate, pieces[i].0, end)
            }
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Hit {
    pub document: i64,
    pub page: String,
    pub source: String,
    pub text: String,
}
type Pins = HashMap<String, Vec<Hit>>;
type Counties = HashMap<String, Pins>;

fn priority(source: &str, page: &str) -> (bool, bool, u8, u64) {
    (
        source != "Verified original PDF",
        page != "1",
        match source {
            "Reviewed OCR" => 0,
            "Original OCR" => 1,
            "Reviewed document link" => 3,
            "Source of reviewed sheet" => 4,
            _ => 2,
        },
        page.parse().unwrap_or(u64::MAX),
    )
}
fn put(
    pins: &mut Pins,
    key: &str,
    id: i64,
    page: &str,
    source: &str,
    text: impl FnOnce() -> String,
) {
    let matches = pins.entry(key.into()).or_default();
    if let Some(hit) = matches.iter_mut().find(|h| h.document == id) {
        if priority(source, page) >= priority(&hit.source, &hit.page) {
            return;
        }
        *hit = Hit {
            document: id,
            page: page.into(),
            source: source.into(),
            text: text(),
        };
    } else {
        matches.push(Hit {
            document: id,
            page: page.into(),
            source: source.into(),
            text: text(),
        });
    }
}
fn search_phrases(id: &str) -> Vec<String> {
    let mut phrases = vec![format!("\"{id}\"")];
    let splits = (1..id.len()).map(|n| vec![n]).chain(
        CUTS.iter()
            .filter(|c| c.last().is_some_and(|&n| n < id.len()))
            .map(|c| c.to_vec()),
    );
    for cuts in splits {
        let mut start = 0;
        let mut parts = vec![];
        for end in cuts.into_iter().chain([id.len()]) {
            parts.push(&id[start..end]);
            start = end;
        }
        phrases.push(format!("\"{}\"", parts.join(" ")));
    }
    phrases
}

fn excerpt(text: &str, start: usize, end: usize) -> String {
    let first = text[..start]
        .char_indices()
        .rev()
        .nth(64)
        .map_or(0, |(i, _)| i);
    let last = text[end..]
        .char_indices()
        .nth(65)
        .map_or(text.len(), |(i, _)| end + i);
    text[first..last]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn seed(lib: &Library) -> Counties {
    let mut data = Counties::new();
    for doc in lib.docs.values() {
        let pins = data.entry(doc.county.clone()).or_default();
        for p in &doc.verified_parcels {
            if let Some(id) = p["parcel_id"].as_str().and_then(pin) {
                put(
                    pins,
                    &id,
                    doc.id,
                    &p["page"].to_string(),
                    "Verified original PDF",
                    || {
                        format!(
                            "{} (ROW {})",
                            p["printed_id"].as_str().unwrap_or(&id),
                            p["row_id"].as_str().unwrap_or("")
                        )
                    },
                );
            }
        }
    }
    for rows in lib.parcel_review.records.values() {
        for row in rows {
            let source = if row.kind == "map" { "Source of reviewed sheet" } else { "Reviewed document link" };
            put(data.entry(row.county.clone()).or_default(), &row.key, row.atlas_document,
                "", source, || row.role.clone());
        }
    }
    data
}

pub struct ParcelIndex {
    base: Counties,
    complete: OnceLock<Counties>,
    progress: AtomicU64,
    error: Mutex<Option<String>>,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    identity: String,
    counties: Counties,
}

impl ParcelIndex {
    pub fn start(lib: Arc<Library>, dir: std::path::PathBuf) -> Arc<Self> {
        let this = Arc::new(Self {
            base: seed(&lib),
            complete: OnceLock::new(),
            progress: AtomicU64::new(0),
            error: Mutex::new(None),
        });
        let work = this.clone();
        std::thread::spawn(move || match work.load_or_build(&lib, &dir) {
            Ok(index) => {
                let _ = work.complete.set(index);
            }
            Err(e) => {
                *work.error.lock().unwrap() = Some(format!("{e:#}"));
            }
        });
        this
    }
    fn load_or_build(&self, lib: &Library, dir: &Path) -> Result<Counties> {
        // One replaceable cache per collection and selected database, even after OCR edits.
        let location = crate::files::digest(&serde_json::to_vec(&(&lib.root, &lib.database))?);
        let path = dir.join(format!("parcels-{location}.json"));
        if let Ok(file) = File::open(&path) {
            if let Ok(saved) = serde_json::from_reader::<_, Saved>(BufReader::new(file)) {
                if saved.identity == lib.index_key {
                    return Ok(saved.counties);
                }
            }
        }
        let mut con = lib.connect()?;
        let version: i64 = con.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        let tx = con.transaction()?;
        lib.check_index_revision(&tx)?;
        let mut all = self.base.clone();
        if exists(&tx, "record_search")? {
            let max: i64 =
                tx.query_row("SELECT coalesce(max(id),1) FROM entries", [], |r| r.get(0))?;
            let mut stmt=tx.prepare("SELECT f.rowid,e.document,e.page,f.original_text,f.reviewed_text
                FROM record_search f CROSS JOIN entries e ON e.id=f.rowid
                WHERE (f.original_text GLOB '*[0-9][0-9]*' OR f.reviewed_text GLOB '*[0-9][0-9]*') AND e.page IS NOT NULL")?;
            let mut rows = stmt.query([])?;
            let mut n = 0;
            while let Some(r) = rows.next()? {
                n += 1;
                if n % 4096 == 0 {
                    self.progress.store(
                        (r.get::<_, i64>(0)? * 99 / max.max(1)) as u64,
                        Ordering::Relaxed,
                    );
                }
                let doc = r.get::<_, i64>(1)?;
                let Some(d) = lib.docs.get(&doc) else {
                    continue;
                };
                let page = r.get_ref(2)?.as_str()?;
                let pins = all.get_mut(&d.county).unwrap();
                for (col, source) in [(4, "Reviewed OCR"), (3, "Original OCR")] {
                    if let Ok(content) = r.get_ref(col)?.as_str() {
                        identifiers(content, |s, a, b| {
                            put(pins, s, doc, page, source, || excerpt(content, a, b))
                        });
                    }
                }
            }
        }
        if exists(&tx, "atlas_imported_ocr_pages")? {
            let mut stmt=tx.prepare("SELECT document,cast(page as text),text FROM atlas_imported_ocr_pages ORDER BY document,page")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id = r.get::<_, i64>(0)?;
                let Some(doc) = lib.docs.get(&id) else {
                    continue;
                };
                let pins = all.get_mut(&doc.county).unwrap();
                let page = r.get_ref(1)?.as_str()?;
                let text = r.get_ref(2)?.as_str()?;
                identifiers(text, |s, a, b| {
                    put(pins, s, id, page, "Imported text", || excerpt(text, a, b))
                });
            }
        }
        tx.commit()?;
        let now: i64 = con.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        ensure!(
            now == version,
            "The collection changed during indexing. Reload it in Settings."
        );
        let saved = Saved {
            identity: lib.index_key.clone(),
            counties: all,
        };
        // The in-memory index remains usable if the optional cache cannot be written.
        if fs::create_dir_all(dir).is_ok() {
            let temp = dir.join(format!(".parcels-{}.tmp", uuid::Uuid::new_v4()));
            let persist = || -> Result<()> {
                let mut out = BufWriter::new(File::create_new(&temp)?);
                serde_json::to_writer(&mut out, &saved)?;
                out.flush()?;
                out.get_ref().sync_all()?;
                drop(out);
                fs::rename(&temp, &path)?;
                Ok(())
            };
            if persist().is_err() {
                let _ = fs::remove_file(&temp);
            }
        }
        Ok(saved.counties)
    }
    pub fn status(&self) -> Value {
        json!({"ready":self.complete.get().is_some(),"progress":self.progress.load(Ordering::Relaxed),
               "error":self.error.lock().unwrap().clone()})
    }
    pub fn ready(&self) -> bool {
        self.complete.get().is_some()
    }
    fn county(&self, name: &str) -> Result<Option<&Pins>> {
        ensure!(
            valid_county(name),
            "Choose a county"
        );
        Ok(self.complete.get().unwrap_or(&self.base).get(name))
    }
    pub fn hits(&self, county: &str, number: &str) -> Result<&[Hit]> {
        let id = pin(number).context("Enter a complete parcel number")?;
        Ok(self
            .county(county)?
            .and_then(|m| m.get(&id))
            .map_or(&[], Vec::as_slice))
    }
    // A direct research request gets complete evidence even on the first launch.
    // Viewport batches wait for the index instead of issuing a query for every visible PIN.
    pub fn exact(&self, lib: &Library, county: &str, number: &str) -> Result<Vec<Hit>> {
        let id = pin(number).context("Enter a complete parcel number")?;
        let current = self.hits(county, &id)?;
        if self.ready() {
            return Ok(self.hits(county, &id)?.to_vec());
        }
        let mut data = Pins::new();
        data.insert(id.clone(), current.to_vec());
        let con = lib.connect()?;
        if exists(&con, "record_search")? {
            let phrases = search_phrases(&id);
            let mut stmt=con.prepare("SELECT e.document,e.page,f.original_text,f.reviewed_text FROM record_search f
                CROSS JOIN entries e ON e.id=f.rowid WHERE record_search MATCH ? AND e.page IS NOT NULL")?;
            let mut rows = stmt.query([phrases.join(" OR ")])?;
            while let Some(r) = rows.next()? {
                let doc = r.get::<_, i64>(0)?;
                if !lib.docs.get(&doc).is_some_and(|d| d.county == county) {
                    continue;
                }
                let page = r.get_ref(1)?.as_str()?;
                for (col, source) in [(3, "Reviewed OCR"), (2, "Original OCR")] {
                    if let Ok(text) = r.get_ref(col)?.as_str() {
                        identifiers(text, |key, start, end| {
                            if key == id {
                                put(&mut data, &id, doc, page, source, || {
                                    excerpt(text, start, end)
                                });
                            }
                        });
                    }
                }
            }
        }
        if exists(&con, "atlas_imported_ocr_search")? {
            let mut stmt=con.prepare("SELECT p.document,cast(p.page as text),p.text FROM atlas_imported_ocr_search f
                JOIN atlas_imported_ocr_pages p ON p.id=f.rowid WHERE atlas_imported_ocr_search MATCH ?")?;
            let mut rows = stmt.query([search_phrases(&id).join(" OR ")])?;
            while let Some(r) = rows.next()? {
                let doc = r.get::<_, i64>(0)?;
                if !lib.docs.get(&doc).is_some_and(|d| d.county == county) {
                    continue;
                }
                let text = r.get_ref(2)?.as_str()?;
                let page = r.get_ref(1)?.as_str()?;
                identifiers(text, |key, start, end| {
                    if key == id {
                        put(&mut data, &id, doc, page, "Imported text", || {
                            excerpt(text, start, end)
                        });
                    }
                });
            }
        }
        Ok(data.remove(&id).unwrap_or_default())
    }
    pub fn highlights(&self, lib: &Library, county: &str, numbers: &str) -> Result<Value> {
        let m = self.county(county)?;
        let mut matches = serde_json::Map::new();
        for (i, id) in numbers.split(',').enumerate() {
            ensure!(i < 512, "Request at most 512 visible parcels");
            let k = pin(id).context("Invalid parcel number")?;
            if let Some(hits) = m.and_then(|m| m.get(&k)) {
                let kind = Self::match_kind(lib, hits, &k);
                matches.insert(k, Value::from(kind));
            }
        }
        Ok(json!({"matches":matches,"index":self.status()}))
    }
    pub fn match_kind(lib: &Library, hits: &[Hit], key: &str) -> &'static str {
        let mut related = false;
        for hit in hits {
            if let Some(sheets) = lib.by_doc.get(&hit.document) {
                related = true;
                if sheets.iter().any(|id| lib.parcel_review.rows(id).iter().any(|row| row.key == key && row.county == lib.docs[&hit.document].county)) {
                    return "footprint";
                }
            }
        }
        if related { "map" } else { "document" }
    }
    pub fn research(&self, lib: &Library, county: &str, id: &str) -> Result<Value> {
        let key = pin(id).context("Invalid parcel number")?;
        let mut docs = vec![];
        let mut maps = std::collections::BTreeMap::new();
        for h in self.exact(lib, county, id)? {
            let doc = lib.doc(h.document)?;
            docs.push(
                json!({"id":doc.id,"filename":doc.filename,"available":doc.available,"evidence":h,"reviewed_links":lib.parcel_review.rows(&doc.document_id).iter().filter(|r| r.key == key).collect::<Vec<_>>()}),
            );
            if let Some(sheets) = lib.by_doc.get(&h.document) {
                for sheet in sheets {
                    maps.entry(sheet).or_insert_with(BTreeSet::new).insert(doc.id);
                }
            }
        }
        docs.sort_by(|a, b| a["filename"].as_str().cmp(&b["filename"].as_str()));
        let maps: Vec<_> = maps.into_iter().filter_map(|(id, documents)| {
            let mut sheet = json!(lib.sheets.get(id)?);
            sheet["footprint_links"] = json!(lib.parcel_review.rows(id).iter().filter(|r| r.key == key && r.county == county).collect::<Vec<_>>());
            sheet["review_pending"] = json!(lib.parcel_review.queued.get(id));
            sheet["matching_documents"] = json!(documents);
            Some(sheet)
        }).collect();
        let history=lib.parcel_review.history.get(county).and_then(|rows|rows.get(&key));
        Ok(json!({"documents":docs,"maps":maps,"historical_links":history,"index":self.status()}))
    }
    pub fn candidates(&self, county: &str) -> Result<Value> {
        let m = self.county(county)?;
        let max = 16;
        let keys: BTreeSet<_> = m
            .into_iter()
            .flat_map(|m| m.keys())
            .filter(|s| s.len() <= max)
            .collect();
        Ok(json!({"pins":keys,"index":self.status()}))
    }
    pub fn wait(&self) -> Result<()> {
        while !self.ready() {
            if let Some(e) = self.error.lock().unwrap().as_ref() {
                bail!("{e}")
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parcel_identifiers_preserve_boundaries_and_printed_groups() {
        let mut hits = BTreeSet::new();
        identifiers(
            "PIN 001234-567-8901; abc9999999999 and 123456–TRCT, 9876543210Z.",
            |s, _, _| {
                hits.insert(s.to_owned());
            },
        );
        assert!(hits.contains("0012345678901"));
        assert!(hits.contains("123456TRCT"));
        assert!(!hits.contains("9999999999"));
        assert!(!hits.contains("9876543210"));
        let mut imported = vec![];
        identifiers("PIN 001234-567-8901", |s, _, _| {
            imported.push(s.to_owned())
        });
        assert!(imported.contains(&"0012345678901".to_owned()));
        assert!(search_phrases("0012345678901").contains(&r#""001234 567 8901""#.to_owned()));
        assert_eq!(pin(" 001234–5678 ").as_deref(), Some("0012345678"));
        assert_eq!(pin("000123-hydr").as_deref(),Some("000123HYDR"));
        for printed in ["000123-HYDR","000123hydr","000123–hydr","000123 HYDR"] {
            let mut found=false;
            identifiers(printed,|s,_,_|found |= s=="000123HYDR");
            assert!(found,"{printed}");
        }
    }
}
