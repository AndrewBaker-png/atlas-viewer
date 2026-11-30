use crate::files::digest;
use crate::library::{Document, Sheet};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

const REPORT: &str = "reports/parcel_collection";

#[derive(Deserialize, Serialize)]
pub struct Row {
    pub county: String,
    pub recording: String,
    pub kind: String,
    pub id: String,
    pub atlas_document: i64,
    pub key: String,
    pub apn: String,
    pub role: String,
    pub basis: String,
    pub page: String,
    #[serde(flatten)]
    pub provenance: BTreeMap<String, Value>,
}

#[derive(Default)]
pub struct Review {
    pub records: HashMap<String, Vec<Row>>,
    pub portions: HashMap<String, Vec<Row>>,
    pub state_parcels: HashMap<String, Vec<Row>>,
    pub not_applicable: HashMap<String, Row>,
    pub queued: HashMap<String, Value>,
    pub work: BTreeMap<String, Value>,
    pub revision: String,
    pub skipped: usize,
}

impl Review {
    pub fn load(root: &Path, run: &str, docs: &BTreeMap<i64, Document>, sheets: &BTreeMap<String, Sheet>) -> Result<Self> {
        let folder = root.join(REPORT);
        let mut review = Self::default();
        if !folder.try_exists()? { return Ok(review); }
        let snapshot: Value = serde_json::from_slice(&std::fs::read(folder.join("snapshot.json"))?)?;
        if snapshot["run_id"] != run { return Ok(review); }
        let bytes = std::fs::read(folder.join("supported_links.json"))?;
        review.revision = digest(&bytes);
        for row in serde_json::from_slice::<Vec<Row>>(&bytes)? {
            let bound = docs.get(&row.atlas_document).is_some_and(|d|
                d.county == row.county && d.recording == row.recording && match row.kind.as_str() {
                    "document" => d.document_id == row.id,
                    "map" => sheets.get(&row.id).is_some_and(|s| s.document == Some(d.id)
                        && s.county == row.county && s.recording == row.recording),
                    _ => false,
                });
            if bound && crate::parcels::pin(&row.key).as_ref() == Some(&row.key) {
                review.records.entry(row.id.clone()).or_default().push(row);
            } else {
                review.skipped += 1;
            }
        }
        let queue: Vec<Value> = serde_json::from_slice(&std::fs::read(folder.join("review_queue.json"))?)?;
        for mut entry in queue {
            if let Some(id) = entry["id"].as_str() {
                let id = id.to_owned();
                review.queued.insert(id.clone(), entry["reasons"].clone());
                if let Some(doc) = entry["atlas_document"].as_i64().and_then(|n| docs.get(&n)) {
                    let hash = match entry["kind"].as_str() {
                        Some("document") if doc.document_id == id => doc.original.as_ref().map(|f| &f.hash),
                        Some("map") => sheets.get(&id).filter(|s| s.document == Some(doc.id)).map(|s| &s.png.hash),
                        _ => None,
                    };
                    if entry["county"] == doc.county && entry["recording"] == doc.recording {
                        if let Some(hash) = hash {
                            entry["source_hash"] = Value::from(hash.clone());
                            review.work.insert(id, entry);
                        }
                    }
                }
            }
        }
        let file = folder.join("manual_parcel_links.sqlite");
        if file.try_exists()? {
            let db = crate::library::ro(&file)?;
            let mut stmt = db.prepare("SELECT payload,finished,context FROM decisions WHERE run=? ORDER BY rowid")?;
            let mut rows = stmt.query([run])?;
            let mut applied = Vec::new();
            while let Some(record) = rows.next()? {
                let payload: String = record.get(0)?;
                let link: Row = serde_json::from_str(&payload)?;
                let Some(doc) = docs.get(&link.atlas_document) else {continue};
                let hash = if link.kind == "document" && link.id == doc.document_id {
                    doc.original.as_ref().map(|f| &f.hash)
                } else {
                    sheets.get(&link.id).filter(|s| s.document == Some(doc.id)).map(|s| &s.png.hash)
                };
                if link.county != doc.county || link.recording != doc.recording ||
                    !hash.is_some_and(|h| link.provenance["source_hash"] == *h) {continue}
                let id = link.id.clone();
                if link.provenance.get("not_applicable") == Some(&Value::Bool(true)) {
                    review.not_applicable.insert(id.clone(), link);
                } else {
                    let records = match link.provenance.get("identifier_type").and_then(Value::as_str) {
                        Some("portion") => &mut review.portions,
                        Some("state") => &mut review.state_parcels,
                        _ => &mut review.records,
                    };
                    let existing = records.entry(id.clone()).or_default();
                    if !existing.iter().any(|r| r.key == link.key) { existing.push(link); }
                }
                if record.get::<_,bool>(1)? && review.work.get(&id).is_some_and(|e|
                    record.get::<_,String>(2).ok().as_deref() == Some(&digest(e.to_string().as_bytes()))) {
                    review.queued.remove(&id);
                    review.work.remove(&id);
                }
                applied.push(payload);
            }
            review.revision = digest(&serde_json::to_vec(&(&review.revision, applied))?);
        }
        Ok(review)
    }
    pub fn rows(&self, id: &str) -> &[Row] {
        self.records.get(id).map(Vec::as_slice).unwrap_or_default()
    }
}

#[derive(Deserialize)]
pub struct Decision {
    #[serde(default)] pub note: String,
    #[serde(default)] pub not_applicable: bool,
    #[serde(default)] pub state_parcel: bool,
    pub id: String, pub context: String, pub run: String, pub apn: String,
    pub page: String, pub role: String, pub basis: String, pub finished: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Submission { One(Decision), Grid(Vec<Decision>) }

pub fn save(lib: &crate::library::Library, submission: Submission) -> Result<()> {
    let rows = match submission { Submission::One(d) => vec![d], Submission::Grid(rows) => rows };
    let first = rows.first().context("Enter at least one parcel")?;
    use rusqlite::{Connection,TransactionBehavior};
    let mut db = Connection::open(lib.root.join(REPORT).join("manual_parcel_links.sqlite"))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for (i,d) in rows.iter().enumerate() {
        ensure!(d.id == first.id && (!d.finished || i+1 == rows.len()), "Invalid record or completion flag");
        ensure!(!d.not_applicable || (rows.len() == 1 && d.finished && !d.state_parcel && d.apn.is_empty() && d.role.is_empty() && d.page.is_empty()), "Save N/A as a separate, completed review");
        insert_row(lib,d,&tx).with_context(|| format!("Row {} ({})",i+1,d.apn))?;
    }
    tx.commit()?;
    Ok(())
}

fn portion_key(description: &str) -> Option<String> {
    let normalized = description.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_uppercase();
    let location = normalized.strip_prefix("PORTION OF ").or_else(|| normalized.strip_prefix("PORTION ")).or_else(|| normalized.strip_prefix("POR ")).unwrap_or(&normalized);
    let (quarter, survey) = location.split_once(' ')?;
    if !matches!(quarter, "NE" | "NW" | "SE" | "SW") { return None; }
    let parts: Vec<_> = survey.split('-').map(str::trim).collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit())) { return None; }
    let section = parts[0].parse::<u8>().ok()?;
    if !(1..=36).contains(&section) { return None; }
    Some(format!("portion:{quarter} {}", parts.join("-")))
}

fn insert_row(lib: &crate::library::Library, d: &Decision, tx: &rusqlite::Transaction) -> Result<()> {
    let entry = lib.parcel_review.work.get(&d.id).context("This record is no longer in the queue")?;
    let context = digest(entry.to_string().as_bytes());
    ensure!(lib.run_id == d.run && context == d.context, "The source record changed. Reopen it before saving.");
    ensure!(d.note.chars().count() <= 3000, "Keep the note within 3000 characters");
    let key = if d.not_applicable {
        format!("na:{context}")
    } else if d.state_parcel {
        let number = d.apn.trim();
        ensure!(number.chars().any(|c| c.is_ascii_digit()) && !number.chars().any(char::is_control), "Enter a valid state parcel number");
        format!("state:{}",number.to_ascii_uppercase())
    } else if d.role == "Legal description portion" || (d.role == "portion per cover" && crate::parcels::pin(&d.apn).is_none()) {
        portion_key(&d.apn).context("Enter a legal portion such as POR NE 24-22-4")?
    } else { crate::parcels::pin(&d.apn).context("Enter a complete parcel number")? };
    ensure!(!lib.parcel_review.rows(&d.id).iter().any(|r| r.key == key), "This parcel is already linked to the record");
    for (label, value, limit) in [("Parcel number",&d.apn,40),("Page locator",&d.page,160),("Parcel role",&d.role,120),("Evidence",&d.basis,3000)] {
        ensure!((d.not_applicable || !value.trim().is_empty()) && value.len() <= limit, "Enter a valid {label}");
    }
    let mut payload = serde_json::json!({"apn":d.apn.trim(),"key":key,"page":d.page.trim(),"role":d.role.trim(),"basis":d.basis.trim()});
    if d.not_applicable { payload["not_applicable"] = Value::Bool(true); }
    if !d.note.trim().is_empty() { payload["note"] = Value::from(d.note.trim()); }
    if key.starts_with("portion:") { payload["identifier_type"] = Value::from("portion"); }
    if d.state_parcel { payload["identifier_type"] = Value::from("state"); }
    for field in ["id","county","kind","recording","atlas_document","source","source_hash"] {
        payload[field] = entry[field].clone();
    }
    use rusqlite::params;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS decisions(run TEXT,id TEXT,pin TEXT,payload TEXT NOT NULL,finished INTEGER NOT NULL,context TEXT NOT NULL, saved TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(run,id,pin))")?;
    let closed: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM decisions WHERE run=? AND id=? AND context=? AND finished=1)",params![d.run,d.id,context],|r|r.get(0))?;
    ensure!(!closed, "This record was completed in another window. Reload the collection.");
    tx.execute("INSERT INTO decisions(run,id,pin,payload,finished,context) VALUES(?,?,?,?,?,?)",
        params![d.run,d.id,key,payload.to_string(),d.finished,context])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires ATLAS_TEST_COLLECTION with a queued document and sheet; all decisions are written to a temporary directory"]
    fn manual_queue_round_trip() -> Result<()> {
        let mut lib = crate::library::Library::open(Path::new(&std::env::var("ATLAS_TEST_COLLECTION")?).to_owned())?;
        let root = std::env::temp_dir().join(format!("atlas-parcel-test-{}",uuid::Uuid::new_v4()));
        let folder = root.join(REPORT);
        std::fs::create_dir_all(&folder)?;
        let records: Vec<_> = ["document","map"].iter().map(|kind|
            lib.parcel_review.work.values().find(|e| e["kind"] == *kind).unwrap().clone()).collect();
        std::fs::write(folder.join("review_queue.json"),serde_json::to_vec(&records)?)?;
        std::fs::write(folder.join("supported_links.json"),"[]")?;
        std::fs::write(folder.join("snapshot.json"),serde_json::to_vec(&serde_json::json!({"run_id":lib.run_id}))?)?;
        lib.root = root.clone();
        for entry in &records {
            let id = entry["id"].as_str().unwrap();
            let decision = |apn: &str, finished| Decision {
                not_applicable:false,note:"review note".into(),state_parcel:false,id:id.into(),context:digest(entry.to_string().as_bytes()),run:lib.run_id.clone(),
                apn:apn.into(),page:"1".into(),role:"test role".into(),basis:"synthetic evidence".into(),finished
            };
            let mut portion = decision("POR NE 24-22-4",false);
            portion.role = "portion per cover".into();
            save(&lib,Submission::One(portion))?;
            let mut state = decision("001234",false);
            state.state_parcel = true;
            save(&lib,Submission::One(state))?;
            assert!(save(&lib,Submission::Grid(vec![decision("001234-5678",false),decision("invalid",true)])).is_err());
            save(&lib,Submission::Grid(vec![decision("001234-5678",false),decision("001234-5679",false)]))?;
            let mut na = decision("",true);
            na.not_applicable = true;
            na.page.clear();
            na.role.clear();
            save(&lib,Submission::One(na))?;
            assert!(save(&lib,Submission::One(decision("001234-5680",false))).is_err());
        }
        let review = Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
        assert!(review.work.is_empty() && review.queued.is_empty());
        for entry in &records {
            let rows = review.rows(entry["id"].as_str().unwrap());
            assert_eq!(review.portions[entry["id"].as_str().unwrap()][0].apn,"POR NE 24-22-4");
            assert_eq!(review.state_parcels[entry["id"].as_str().unwrap()][0].apn,"001234");
            assert_eq!(review.not_applicable[entry["id"].as_str().unwrap()].provenance["note"],"review note");
            assert_eq!(rows[0].provenance["note"],"review note");
            assert_eq!(rows.len(),2);
            assert_eq!(rows[0].key,"0012345678");
            assert_eq!(rows[0].kind,entry["kind"]);
        }
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}
