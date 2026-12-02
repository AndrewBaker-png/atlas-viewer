use crate::files::digest;
use crate::library::{Document, Sheet};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

const REPORT: &str = "reports/parcel_collection";

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct HistoricalLinks {
    pub predecessors: Vec<String>,
    pub successors: Vec<String>,
}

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
    pub history: HashMap<String,BTreeMap<String,HistoricalLinks>>,
    pub records: HashMap<String, Vec<Row>>,
    pub portions: HashMap<String, Vec<Row>>,
    pub state_parcels: HashMap<String, Vec<Row>>,
    pub not_applicable: HashMap<String, Row>,
    started: HashSet<String>,
    verified_documents: HashSet<String>,
    pub manual_tokens: HashMap<String, HashMap<String,String>>,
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
                            if entry["kind"] == "document" && doc.verified_parcels.iter().any(|p|
                                p["parcel_id"].as_str().and_then(crate::parcels::pin).is_some()) {
                                review.verified_documents.insert(id.clone());
                            }
                            review.work.insert(id, entry);
                        }
                    }
                }
            }
        }
        let file = folder.join("manual_parcel_links.sqlite");
        if file.try_exists()? {
            let db = crate::library::ro(&file)?;
            let mut applied = Vec::new();
            if db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='removed_source_links')",[],|r|r.get::<_,bool>(0))? {
                let mut stmt = db.prepare("SELECT id,context,token FROM removed_source_links WHERE run=?")?;
                let mut rows = stmt.query([run])?;
                while let Some(row) = rows.next()? {
                    let id:String = row.get(0)?;
                    let context:String = row.get(1)?;
                    let token:String = row.get(2)?;
                    if review.work.get(&id).is_some_and(|e|digest(e.to_string().as_bytes())==context) {
                        if let Some(links) = review.records.get_mut(&id) {
                            links.retain(|link| source_token(link)!=token);
                            applied.push(token);
                        }
                    }
                }
            }
            let mut stmt = db.prepare("SELECT payload,finished,context FROM decisions WHERE run=? ORDER BY rowid")?;
            let mut rows = stmt.query([run])?;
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
                review.manual_tokens.entry(id.clone()).or_default().insert(link.key.clone(),digest(payload.as_bytes()));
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
                if review.work.get(&id).is_some_and(|e|
                    record.get::<_,String>(2).ok().as_deref() == Some(&digest(e.to_string().as_bytes()))) {
                    review.started.insert(id.clone());
                    if record.get::<_,bool>(1)? { review.queued.remove(&id); }
                }
                applied.push(payload);
            }
            if db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_status')",[],|r|r.get::<_,bool>(0))? {
                let mut statuses = db.prepare("SELECT id,context,finished FROM review_status WHERE run=?")?;
                let mut saved = statuses.query([run])?;
                while let Some(row) = saved.next()? {
                    let id: String = row.get(0)?;
                    if let Some(entry) = review.work.get(&id) {
                        if digest(entry.to_string().as_bytes()) != row.get::<_,String>(1)? { continue; }
                        let finished: bool = row.get(2)?;
                        review.started.insert(id.clone());
                        if finished { review.queued.remove(&id); }
                        else { review.queued.insert(id.clone(),entry["reasons"].clone()); }
                        applied.push(format!("{id}:{finished}"));
                    }
                }
            }
            review.revision = digest(&serde_json::to_vec(&(&review.revision, applied))?);
        }
        for row in review.records.values().flatten() {
            let mut links: HistoricalLinks = match row.provenance.get("historical_links") {
                Some(value) => serde_json::from_value(value.clone())?,
                None => HistoricalLinks::default(),
            };
            if let Some(old)=row.provenance.get("former_apn").and_then(Value::as_str) {
                links.predecessors.push(old.into());
            }
            for (items, earlier) in [(links.predecessors,true),(links.successors,false)] {
                for number in items {
                    let Some(other)=crate::parcels::pin(&number) else {continue};
                    let (from,to)=if earlier {(&other,&row.key)} else {(&row.key,&other)};
                    let county=review.history.entry(row.county.clone()).or_default();
                    let forward=&mut county.entry(from.clone()).or_default().successors;
                    if !forward.contains(to){forward.push(to.clone());}
                    let backward=&mut county.entry(to.clone()).or_default().predecessors;
                    if !backward.contains(from){backward.push(from.clone());}
                }
            }
        }
        Ok(review)
    }
    pub fn unreviewed(&self, id: &str) -> bool {
        !self.verified_documents.contains(id) && self.rows(id).is_empty()
            && !self.portions.contains_key(id) && !self.state_parcels.contains_key(id)
            && !self.not_applicable.contains_key(id)
    }
    pub fn status(&self, id: &str) -> &'static str {
        if !self.queued.contains_key(id) { "done" }
        else if self.started.contains(id) || !self.unreviewed(id) { "progress" }
        else { "unreviewed" }
    }
    pub fn rows(&self, id: &str) -> &[Row] {
        self.records.get(id).map(Vec::as_slice).unwrap_or_default()
    }
}

pub fn source_token(row:&Row) -> String {
    format!("source:{}",digest(&serde_json::to_vec(row).expect("serializable parcel evidence")))
}

#[derive(Deserialize)]
pub struct Decision {
    #[serde(default)] pub historical_links: HistoricalLinks,
    #[serde(default)] pub former_apn: String,
    #[serde(default)] pub original: Option<(String,String)>,
    #[serde(default)] pub note: String,
    #[serde(default)] pub not_applicable: bool,
    #[serde(default)] pub state_parcel: bool,
    pub id: String, pub context: String, pub run: String, pub apn: String,
    pub page: String, pub role: String, pub basis: String, pub finished: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Submission { One(Decision), Grid(Vec<Decision>), Delete { id:String, run:String, context:String, delete_link:(String,String) }, Status { id:String, run:String, context:String, status_finished:bool } }

#[derive(Debug)]
pub struct DuplicateParcels {
    pub rows: Vec<usize>,
    message: String,
}

impl std::fmt::Display for DuplicateParcels {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for DuplicateParcels {}

pub fn save(lib: &crate::library::Library, submission: Submission) -> Result<()> {

    use rusqlite::{Connection,TransactionBehavior};
    let mut db = Connection::open(lib.root.join(REPORT).join("manual_parcel_links.sqlite"))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS decisions(run TEXT,id TEXT,pin TEXT,payload TEXT NOT NULL,finished INTEGER NOT NULL,context TEXT NOT NULL, saved TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(run,id,pin));
        CREATE TABLE IF NOT EXISTS review_status(run TEXT,id TEXT,context TEXT,finished INTEGER NOT NULL,PRIMARY KEY(run,id,context))")?;
    let set_status = |id:&str,run:&str,context:&str,finished:bool| -> Result<()> {
        let entry = lib.parcel_review.work.get(id).context("Unknown review record")?;
        ensure!(run == lib.run_id && context == digest(entry.to_string().as_bytes()), "The source record changed. Reopen it before saving.");
        tx.execute("INSERT OR REPLACE INTO review_status(run,id,context,finished) VALUES(?,?,?,?)",rusqlite::params![run,id,context,finished])?;
        Ok(())
    };
    let rows = match submission {
        Submission::One(d) => vec![d], Submission::Grid(rows) => rows,
        Submission::Delete{id,run,context,delete_link:(key,token)} => {
            let entry = lib.parcel_review.work.get(&id).context("Unknown review record")?;
            ensure!(run==lib.run_id && context==digest(entry.to_string().as_bytes()),"The source record changed. Reload before deleting.");
            let finished:bool = tx.query_row("SELECT COALESCE((SELECT finished FROM review_status WHERE run=?1 AND id=?2 AND context=?3),EXISTS(SELECT 1 FROM decisions WHERE run=?1 AND id=?2 AND context=?3 AND finished=1))",
                rusqlite::params![run,id,context],|r|r.get(0))?;
            ensure!(!key.starts_with("na:"),"Select a parcel link to delete.");
            remove_original(lib,&tx,&run,&id,&context,&key,&token)?;
            set_status(&id,&run,&context,finished)?;
            tx.commit()?;
            return Ok(());
        }
        Submission::Status{id,run,context,status_finished} => {
            set_status(&id,&run,&context,status_finished)?;
            tx.commit()?;
            return Ok(());
        }
    };
    let first = rows.first().context("Enter at least one parcel")?;
    let mut keys = Vec::with_capacity(rows.len());
    let mut groups = BTreeMap::<String, Vec<usize>>::new();
    for (i,d) in rows.iter().enumerate() {
        ensure!(d.id == first.id && (!d.finished || i+1 == rows.len()), "Invalid record or completion flag");
        ensure!(!d.not_applicable || (rows.len() == 1 && d.finished && !d.state_parcel && d.apn.is_empty() && d.role.is_empty() && d.page.is_empty()), "Save N/A as a separate, completed review");
        let key = decision_key(d).with_context(|| format!("Row {} ({})",i+1,d.apn))?;
        groups.entry(key.clone()).or_default().push(i+1);
        keys.push(key);
    }
    let mut flagged = Vec::new();
    let mut messages = Vec::new();
    for (key, numbers) in groups {
        let stored: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM decisions WHERE run=? AND id=? AND pin=?)",
            rusqlite::params![first.run,first.id,key], |r| r.get(0))?;
        let linked = stored || lib.parcel_review.rows(&first.id).iter().any(|r| r.key == key);
        let label = &rows[numbers[0]-1].apn;
        if numbers.len() > 1 {
            let list = numbers.iter().map(usize::to_string).collect::<Vec<_>>().join(", ");
            messages.push(format!("Rows {list} contain the same parcel ({label}). Correct or remove the repeated entries."));
            flagged.extend(&numbers);
        }
        if linked {
            for n in numbers {
                let row = &rows[n-1];
                if row.original.as_ref().is_some_and(|(old,_)| old == &key) { continue; }
                messages.push(format!("Row {n} ({}) matches an existing link. Edit the saved link or correct this row.",row.apn));
                flagged.push(n);
            }
        }
    }
    if !flagged.is_empty() {
        flagged.sort_unstable();
        flagged.dedup();
        return Err(DuplicateParcels { rows: flagged, message: messages.join(" ") }.into());
    }
    for (i,(d,key)) in rows.iter().zip(keys).enumerate() {
        insert_row(lib,d,key,&tx).with_context(|| format!("Row {} ({})",i+1,d.apn))?;
    }
    set_status(&first.id,&first.run,&first.context,rows.last().unwrap().finished)?;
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

fn decision_key(d: &Decision) -> Result<String> {
    Ok(if d.not_applicable {
        format!("na:{}",d.context)
    } else if d.state_parcel || matches!(d.role.as_str(),"State parcel" | "Agency parcel number") {
        let number = d.apn.trim();
        ensure!(number.chars().any(|c| c.is_ascii_digit()) && !number.chars().any(char::is_control), "Enter a valid state parcel number");
        format!("state:{}",number.to_ascii_uppercase())
    } else if d.role == "Legal description portion" || (matches!(d.role.as_str(),"portion per cover" | "Listed in Legal Description") && crate::parcels::pin(&d.apn).is_none()) {
        portion_key(&d.apn).context("Enter a legal portion such as POR NE 01-01-1")?
    } else { crate::parcels::pin(&d.apn).context("Enter a complete assessor parcel number. For an agency identifier, select Agency parcel number as the role.")? })
}

fn insert_row(lib: &crate::library::Library, d: &Decision, key: String, tx: &rusqlite::Transaction) -> Result<()> {
    let entry = lib.parcel_review.work.get(&d.id).context("This record is no longer in the queue")?;
    let context = digest(entry.to_string().as_bytes());
    ensure!(lib.run_id == d.run && context == d.context, "The source record changed. Reopen it before saving.");
    ensure!(d.note.chars().count() <= 3000, "Keep the note within 3000 characters");
    for (label, value, limit) in [("Parcel number",&d.apn,40),("Page locator",&d.page,160),("Parcel role",&d.role,120),("Evidence",&d.basis,3000)] {
        ensure!((d.not_applicable || !value.trim().is_empty()) && value.len() <= limit, "Enter a valid {label}");
    }
    let mut payload = serde_json::json!({"apn":d.apn.trim(),"key":key,"page":d.page.trim(),"role":d.role.trim(),"basis":d.basis.trim()});
    let mut history=HistoricalLinks::default();
    let mut seen=HashSet::new();
    let legacy=(!d.former_apn.trim().is_empty()).then_some(&d.former_apn);
    for (number,earlier) in d.historical_links.predecessors.iter().chain(legacy).map(|n|(n,true))
        .chain(d.historical_links.successors.iter().map(|n|(n,false))) {
        ensure!(crate::parcels::pin(&key).is_some(),"Historical links require an assessor parcel number");
        let other=crate::parcels::pin(number).context("Enter a complete historical parcel number")?;
        ensure!(number.len()<=40 && other!=key,"Enter a different parcel number for the historical link");
        ensure!(seen.insert(other),"A historical parcel can occur only once on this row");
        let target=if earlier {&mut history.predecessors} else {&mut history.successors};
        target.push(number.trim().to_string());
    }
    if !seen.is_empty(){
        payload["historical_links"]=serde_json::to_value(history)?;
    }
    if d.not_applicable { payload["not_applicable"] = Value::Bool(true); }
    if !d.note.trim().is_empty() { payload["note"] = Value::from(d.note.trim()); }
    if key.starts_with("portion:") { payload["identifier_type"] = Value::from("portion"); }
    if key.starts_with("state:") { payload["identifier_type"] = Value::from("state"); }
    for field in ["id","county","kind","recording","atlas_document","source","source_hash"] {
        payload[field] = entry[field].clone();
    }
    use rusqlite::params;
    if let Some((old,token)) = &d.original {
        remove_original(lib,tx,&d.run,&d.id,&context,old,token)?;
    }
    tx.execute("INSERT INTO decisions(run,id,pin,payload,finished,context) VALUES(?,?,?,?,?,?)",
        params![d.run,d.id,key,payload.to_string(),d.finished,context])?;
    Ok(())
}

fn remove_original(lib:&crate::library::Library,tx:&rusqlite::Transaction,run:&str,id:&str,context:&str,key:&str,token:&str) -> Result<()> {
    use rusqlite::params;
    if token.starts_with("source:") {
        ensure!(!lib.parcel_review.manual_tokens.get(id).is_some_and(|tokens|tokens.contains_key(key)) && lib.parcel_review.rows(id).iter().any(|r|r.key==key && source_token(r)==token),"The source link changed. Reload before editing.");
        tx.execute_batch("CREATE TABLE IF NOT EXISTS removed_source_links(run TEXT,id TEXT,context TEXT,token TEXT,PRIMARY KEY(run,id,context,token))")?;
        ensure!(tx.execute("INSERT OR IGNORE INTO removed_source_links VALUES(?,?,?,?)",params![run,id,context,token])?==1,"The source link has already changed.");
    } else {
        let previous:String = tx.query_row("SELECT payload FROM decisions WHERE run=? AND id=? AND pin=? AND context=?",params![run,id,key,context],|r|r.get(0)).context("The saved link has changed. Reload before editing.")?;
        ensure!(digest(previous.as_bytes()) == token,"The saved link has changed. Reload before editing.");
        tx.execute("DELETE FROM decisions WHERE run=? AND id=? AND pin=?",params![run,id,key])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unreviewed_uses_link_evidence_independently_of_workflow() {
        let mut review = Review::default();
        let id = "test";
        review.queued.insert(id.into(),Value::Null);
        review.started.insert(id.into());
        assert_eq!(review.status(id),"progress");
        assert!(review.unreviewed(id));
        review.queued.remove(id);
        assert_eq!(review.status(id),"done");
        assert!(review.unreviewed(id));
        review.verified_documents.insert(id.into());
        assert!(!review.unreviewed(id));
        review.verified_documents.clear();
        let row = || Row { county:String::new(), recording:String::new(), kind:"document".into(),
            id:id.into(), atlas_document:1, key:"1234567890".into(), apn:"1234567890".into(),
            role:String::new(), basis:String::new(), page:String::new(), provenance:BTreeMap::new() };
        review.not_applicable.insert(id.into(),row());
        assert!(!review.unreviewed(id));
        review.not_applicable.clear();
        review.records.insert(id.into(),vec![row()]);
        assert!(!review.unreviewed(id));
        review.records.clear();
        review.portions.insert(id.into(),vec![row()]);
        assert!(!review.unreviewed(id));
        review.portions.clear();
        review.state_parcels.insert(id.into(),vec![row()]);
        assert!(!review.unreviewed(id));
    }
    #[test]
    #[ignore = "requires ATLAS_TEST_COLLECTION with queued records; all decisions are written to a temporary directory"]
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
        let fresh = Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
        for entry in &records {
            let id = entry["id"].as_str().unwrap();
            assert_eq!(fresh.unreviewed(id), !fresh.verified_documents.contains(id));
        }
        for entry in &records {
            let id = entry["id"].as_str().unwrap();
            let decision = |apn: &str, finished| Decision {
                former_apn:String::new(),
                historical_links:HistoricalLinks::default(),
                original:None,not_applicable:false,note:"review note".into(),state_parcel:false,id:id.into(),context:digest(entry.to_string().as_bytes()),run:lib.run_id.clone(),
                apn:apn.into(),page:"1".into(),role:"test role".into(),basis:"synthetic evidence".into(),finished
            };
            let mut portion = decision("POR NE 01-01-1",false);
            portion.role = "portion per cover".into();
            save(&lib,Submission::One(portion))?;
            assert_eq!(Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?.status(id),"progress");
            let mut state = decision("001234",false);
            state.state_parcel = true;
            save(&lib,Submission::One(state))?;
            let mut agency=decision("1-00001",false);
            agency.role="Agency parcel number".into();
            save(&lib,Submission::One(agency))?;
            let mut repeated_state = decision("001234",true);
            repeated_state.state_parcel = true;
            let error = save(&lib,Submission::Grid(vec![
                decision("001234-5678",false),decision("001234 5678",false),repeated_state
            ])).unwrap_err().downcast::<DuplicateParcels>()?;
            assert_eq!(error.rows, vec![1,2,3]);
            assert!(error.message.contains("Rows 1, 2") && error.message.contains("Row 3"));
            assert_eq!(Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?.status(id),"progress");
            assert!(save(&lib,Submission::Grid(vec![decision("001234-5678",false),decision("invalid",true)])).is_err());
            let exhibit_parcels=["001234-5678","001234-5679"].map(|apn| Decision {
                role:"Exhibit B PIN".into(), ..decision(apn,false)
            });
            save(&lib,Submission::Grid(Vec::from(exhibit_parcels)))?;
            let mut na = decision("",true);
            na.not_applicable = true;
            na.page.clear();
            na.role.clear();
            save(&lib,Submission::One(na))?;
            save(&lib,Submission::One(decision("000123-HYDR",true)))?;
        }
        let review = Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
        assert!(review.work.len() == records.len() && review.queued.is_empty());
        for entry in &records {
            let rows = review.rows(entry["id"].as_str().unwrap());
            assert_eq!(rows.iter().filter(|row|row.role=="Exhibit B PIN").count(),2);
            assert_eq!(review.portions[entry["id"].as_str().unwrap()][0].apn,"POR NE 01-01-1");
            assert_eq!(review.state_parcels[entry["id"].as_str().unwrap()][0].apn,"001234");
            assert!(review.state_parcels[entry["id"].as_str().unwrap()].iter().any(|r|
                r.key=="state:1-00001" && r.apn=="1-00001" && r.role=="Agency parcel number"));
            assert_eq!(review.not_applicable[entry["id"].as_str().unwrap()].provenance["note"],"review note");
            assert_eq!(rows[0].provenance["note"],"review note");
            assert_eq!(rows.len(),3);
            assert!(rows.iter().any(|r|r.key=="000123HYDR" && r.apn=="000123-HYDR"));
            assert_eq!(rows[0].key,"0012345678");
            assert_eq!(rows[0].kind,entry["kind"]);
        }
        lib.parcel_review = review;
        for entry in &records {
            let id = entry["id"].as_str().unwrap();
            let context = digest(entry.to_string().as_bytes());
            let edit = || Decision {
                former_apn:"001234 5600".into(),
                historical_links:HistoricalLinks{predecessors:vec![],successors:vec!["0012345699".into()]},
                original:Some(("0012345678".into(),lib.parcel_review.manual_tokens[id]["0012345678"].clone())),
                not_applicable:false,note:"corrected".into(),state_parcel:false,id:id.into(),context:context.clone(),run:lib.run_id.clone(),
                apn:"0012345681".into(),page:"2".into(),role:"corrected role".into(),basis:"manual".into(),finished:true
            };
            save(&lib,Submission::One(edit()))?;
            assert!(save(&lib,Submission::One(edit())).is_err());
            let done = Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
            assert_eq!(done.status(id),"done");
            let history=&done.history[entry["county"].as_str().unwrap()];
            assert!(history["0012345600"].successors.contains(&"0012345681".into()));
            assert!(history["0012345699"].predecessors.contains(&"0012345681".into()));
            assert!(done.rows(id).iter().any(|r|r.key=="0012345681" && r.page=="2"));
            assert!(!done.rows(id).iter().any(|r|r.key=="0012345678"));
            save(&lib,Submission::Status{id:id.into(),run:lib.run_id.clone(),context,status_finished:false})?;
            let reopened = Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
            assert_eq!(reopened.status(id),"progress");
            assert_eq!(reopened.rows(id).len(),3);
        }
        let id=records[0]["id"].as_str().unwrap();
        let context=digest(records[0].to_string().as_bytes());
        let mut source=serde_json::to_value(&lib.parcel_review.rows(id)[0])?;
        source["key"]="9988776655".into();
        source["apn"]="9988776655".into();
        std::fs::write(folder.join("supported_links.json"),serde_json::to_vec(&[source])?)?;
        lib.parcel_review=Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
        let source=lib.parcel_review.rows(id).iter().find(|r|r.key=="9988776655").unwrap();
        let token=source_token(source);
        let delete=|key:&str,token:&str| Submission::Delete{id:id.into(),run:lib.run_id.clone(),context:context.clone(),delete_link:(key.into(),token.into())};
        save(&lib,delete("9988776655",&token))?;
        assert_eq!(Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?.status(id),"progress");
        assert!(save(&lib,delete("9988776655",&token)).is_err());
        save(&lib,Submission::Status{id:id.into(),run:lib.run_id.clone(),context:context.clone(),status_finished:true})?;
        let manual=&lib.parcel_review.manual_tokens[id]["0012345681"];
        assert!(save(&lib,delete("0012345681","stale")).is_err());
        save(&lib,delete("0012345681",manual))?;
        let after=Review::load(&root,&lib.run_id,&lib.docs,&lib.sheets)?;
        assert_eq!(after.status(id),"done");
        assert_eq!(after.rows(id).len(),2);
        assert!(after.rows(id).iter().all(|r|r.key!="9988776655" && r.key!="0012345681"));
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}
