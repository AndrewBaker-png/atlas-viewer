//! Page worksheets live beside the collection, separate from the read-only OCR index.
use crate::{
    files::digest,
    library::{self, Document, Library},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

const DATABASE: &str = "data/traverse.sqlite3";
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS worksheets (
    binding TEXT NOT NULL, page INTEGER NOT NULL, revision INTEGER NOT NULL,
    transcription TEXT NOT NULL, calls TEXT NOT NULL, status TEXT NOT NULL,
    PRIMARY KEY(binding, page))";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    id: i64,
    page: u64,
    binding: String,
    revision: i64,
    text: String,
    calls: String,
    status: String,
}

// A reused numeric ID must never inherit a different document's work.
fn binding(doc: &Document) -> Result<String> {
    Ok(digest(&serde_json::to_vec(&(
        doc.id,
        &doc.document_id,
        &doc.county,
        &doc.recording,
        doc.original.as_ref().map(|e| &e.hash),
        doc.viewing.as_ref().map(|e| &e.hash),
        doc.detail.as_ref().map(|e| &e.hash),
        &doc.received_mapping,
    ))?))
}

fn database(lib: &Library) -> Result<Option<Connection>> {
    let path = lib.root.join(DATABASE);
    if !path.try_exists()? {
        return Ok(None);
    }
    let db = library::ro(&path)?;
    Ok(library::exists(&db, "worksheets")?.then_some(db))
}

pub fn list(lib: &Library) -> Result<Value> {
    let mut states: HashMap<String, Vec<(u64, String)>> = HashMap::new();
    if let Some(db) = database(lib)? {
        let mut query =
            db.prepare("SELECT binding,page,status FROM worksheets ORDER BY binding,page")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            states
                .entry(row.get(0)?)
                .or_default()
                .push((row.get(1)?, row.get(2)?));
        }
    }
    let mut results = Vec::new();
    for doc in lib
        .docs
        .values()
        .filter(|d| d.available && d.page_count > 0)
    {
        let entry = |page: u64, status: &str| {
            json!({"id":doc.id,"recording":doc.recording,
            "county":doc.county,"filename":doc.filename,"page":page,"pages":doc.page_count,"status":status})
        };
        // Offer the next untouched page without expanding large PDFs into thousands of rows.
        let mut next = 1;
        for (page, status) in states.remove(&binding(doc)?).unwrap_or_default() {
            if page == next {
                next += 1;
            }
            results.push(entry(page, &status));
        }
        if next <= doc.page_count {
            results.push(entry(next, "New"));
        }
    }
    Ok(Value::Array(results))
}

fn document(lib: &Library, id: i64, page: u64) -> Result<&Document> {
    let doc = lib.doc(id)?;
    ensure!(
        doc.available && (1..=doc.page_count).contains(&page),
        "Choose an available PDF page."
    );
    Ok(doc)
}

pub fn read(lib: &Library, id: i64, page: u64) -> Result<Value> {
    let doc = document(lib, id, page)?;
    let key = binding(doc)?;
    let mapping = lib.page_mapping(doc)?;
    let source = mapping
        .get((page - 1) as usize)
        .context("Missing source page mapping")?;
    let mut row = json!({"id":id,"page":page,"binding":key,"revision":0,"text":"","calls":"",
        "status":"In progress","filename":doc.filename,"county":doc.county,"recording":doc.recording,
        "pages":doc.page_count,"sources":source["source_pdf_pages"]});
    if let Some(db) = database(lib)? {
        db.query_row(
            "SELECT revision,transcription,calls,status FROM worksheets WHERE binding=? AND page=?",
            params![key, page],
            |r| {
                row["revision"] = json!(r.get::<_, i64>(0)?);
                row["text"] = json!(r.get::<_, String>(1)?);
                row["calls"] = json!(r.get::<_, String>(2)?);
                row["status"] = json!(r.get::<_, String>(3)?);
                Ok(())
            },
        )
        .optional()?;
    }
    Ok(row)
}

fn commit(db: &mut Connection, e: &Edit) -> Result<Option<Value>> {
    ensure!(
        e.revision >= 0 && e.text.len() <= 256_000 && e.calls.len() <= 256_000,
        "Invalid worksheet size or revision."
    );
    match e.status.as_str() {
        "In progress" | "On hold" => {}
        "Completed" | "Processed in GIS" | "Verified" => ensure!(
            !e.text.trim().is_empty(),
            "Enter the cleaned source text first."
        ),
        _ => anyhow::bail!("Unknown worksheet status."),
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA)?;
    let current: i64 = tx
        .query_row(
            "SELECT revision FROM worksheets WHERE binding=? AND page=?",
            params![e.binding, e.page],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if current != e.revision {
        return Ok(None);
    }
    let revision = current.checked_add(1).context("Revision limit reached")?;
    tx.execute("INSERT OR REPLACE INTO worksheets(binding,page,revision,transcription,calls,status) VALUES(?,?,?,?,?,?)",
        params![e.binding,e.page,revision,e.text,e.calls,e.status])?;
    tx.commit()?;
    Ok(Some(json!({"revision":revision})))
}

pub fn save(lib: &Library, e: Edit) -> Result<Option<Value>> {
    lib.check_selection()?;
    let doc = document(lib, e.id, e.page)?;
    if binding(doc)? != e.binding {
        return Ok(None);
    }
    lib.files
        .open(doc.viewing.as_ref().context("Missing viewing PDF")?)?;
    if let Some(original) = &doc.original {
        lib.files.open(original)?;
    }
    if let Some(detail) = &doc.detail {
        lib.files.open(detail)?;
    }
    std::fs::create_dir_all(lib.root.join("data"))?;
    let mut db = Connection::open(lib.root.join(DATABASE))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    commit(&mut db, &e)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn draft() -> Edit {
        Edit {
            id: 1,
            page: 1,
            binding: "fiction".into(),
            revision: 0,
            text: "North".into(),
            calls: String::new(),
            status: "In progress".into(),
        }
    }
    #[test]
    fn stale_writers_cannot_replace_another_review() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let mut e = draft();
        assert_eq!(commit(&mut db, &e)?.unwrap()["revision"], 1);
        e.text = "East".into();
        assert!(commit(&mut db, &e)?.is_none());
        assert_eq!(
            db.query_row("SELECT transcription FROM worksheets", [], |r| r
                .get::<_, String>(0))?,
            "North"
        );
        e.revision = 1;
        assert_eq!(commit(&mut db, &e)?.unwrap()["revision"], 2);
        Ok(())
    }
    #[test]
    fn pages_and_sources_have_independent_revisions() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        for e in [
            draft(),
            Edit { page: 2, ..draft() },
            Edit {
                binding: "replacement".into(),
                ..draft()
            },
        ] {
            assert_eq!(commit(&mut db, &e)?.unwrap()["revision"], 1);
        }
        Ok(())
    }
    #[test]
    fn reject_invalid_status_and_empty_completion() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        for status in ["Completed", "Verified", "Processed in GIS", "unknown"] {
            assert!(
                commit(
                    &mut db,
                    &Edit {
                        status: status.into(),
                        text: " ".into(),
                        ..draft()
                    }
                )
                .is_err()
            );
        }
        Ok(())
    }
}
