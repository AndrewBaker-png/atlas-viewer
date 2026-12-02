use crate::files::{
    Evidence, Locations, VerifiedFiles, digest, filename, json_file, key, optional_json,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

pub const MAP_ROOT: &str = "maps_archive";
pub fn valid_county(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 100 &&
        name.chars().all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '\''))
}
pub fn ro(path: &Path) -> Result<Connection> {
    let con = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    con.busy_timeout(std::time::Duration::from_secs(5))?;
    con.execute_batch("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;")?;
    Ok(con)
}
pub fn exists(con: &Connection, table: &str) -> Result<bool> {
    Ok(con.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1)",
        [table],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
mod database_tests {
    use super::*;

    #[test]
    fn collection_connections_reject_writes() -> Result<()> {
        let file = std::env::temp_dir().join(format!("atlas-ro-{}.sqlite", uuid::Uuid::new_v4()));
        let original = Connection::open(&file)?;
        original.execute_batch(
            "CREATE TABLE evidence(id INTEGER PRIMARY KEY); INSERT INTO evidence VALUES (1);",
        )?;
        drop(original);
        let reader = ro(&file)?;
        assert!(reader.execute("DELETE FROM evidence", []).is_err());
        assert_eq!(
            reader.query_row("SELECT count(*) FROM evidence", [], |r| r.get::<_, i64>(0))?,
            1
        );
        drop(reader);
        std::fs::remove_file(file)?;
        Ok(())
    }
}
pub fn string<'a>(row: &'a Value, field: &str) -> Result<&'a str> {
    row[field]
        .as_str()
        .with_context(|| format!("Missing {field} in collection metadata"))
}
pub fn collection_json(path: &Path, schema: &str, array: &str) -> Result<Vec<Value>> {
    let mut data = optional_json(path)?;
    if data.is_null() {
        return Ok(Vec::new());
    }
    ensure!(
        data["schema"] == schema,
        "Unsupported format in {}",
        filename(path)
    );
    Ok(std::mem::take(
        data[array]
            .as_array_mut()
            .context("Missing catalog entries")?,
    ))
}

#[derive(Serialize, Clone)]
pub struct Document {
    pub id: i64,
    pub document_id: String,
    pub county: String,
    pub recording: String,
    pub filename: String,
    pub label: String,
    pub page_count: u64,
    pub ocr_pages: u64,
    pub review_reason: String,
    pub review_required: bool,
    pub kind: String,
    pub available: bool,
    pub verified_parcels: Vec<Value>,
    #[serde(skip)]
    pub original: Option<Evidence>,
    #[serde(skip)]
    pub viewing: Option<Evidence>,
    #[serde(skip)]
    pub detail: Option<Evidence>,
    #[serde(skip)]
    pub received_mapping: Vec<Value>,
    #[serde(skip)]
    pub searchable: String,
}

#[derive(Serialize, Clone)]
pub struct Sheet {
    pub id: String,
    pub filename: String,
    pub county: String,
    pub recording: String,
    pub pages: Value,
    pub width: u64,
    pub height: u64,
    pub document: Option<i64>,
    pub warning: String,
    pub review_choice: bool,
    pub has_pdf: bool,
    #[serde(skip)]
    pub png: Evidence,
    #[serde(skip)]
    pub pdf: Option<Evidence>,
}

#[derive(Serialize, Clone, PartialEq, Eq, Hash)]
pub struct Link {
    pub kind: String,
    pub id: String,
    pub label: String,
}

pub struct Library {
    pub parcel_review: crate::parcel_review::Review,
    pub root: PathBuf,
    pub database: PathBuf,
    pub run_id: String,
    pub index_key: String,
    revisions: [i64; 3],
    collection: String,
    pub docs: BTreeMap<i64, Document>,
    pub sheets: BTreeMap<String, Sheet>,
    pub by_doc: HashMap<i64, Vec<String>>,
    pub links: HashMap<(String, String), Vec<Link>>,
    pub files: VerifiedFiles,
}

fn revisions(con: &Connection) -> Result<[i64; 3]> {
    let last = |table: &str| -> Result<i64> {
        if !exists(con, table)? {
            return Ok(0);
        }
        Ok(con.query_row(
            &format!("SELECT coalesce(max(rowid),0) FROM {table}"),
            [],
            |r| r.get(0),
        )?)
    };
    Ok([
        last("text_revisions")?,
        last("atlas_imported_ocr_pages")?,
        last("atlas_received_documents")?,
    ])
}

fn document_type(name: &str, county: &str) -> String {
    let stem = Path::new(name)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy();
    let stem = stem.strip_prefix(&format!("{county}_")).unwrap_or(&stem);
    let label = stem
        .trim_end_matches(|c: char| c.is_ascii_digit() || "_ -".contains(c))
        .replace('_', " ")
        .to_lowercase();
    match label.as_str() {
        "" => "Recorded document".into(),
        "easment" => "Easement".into(),
        _ => {
            let mut chars = label.chars();
            chars.next().unwrap().to_uppercase().collect::<String>() + chars.as_str()
        }
    }
}

fn add_received(
    loc: &Locations,
    con: &Connection,
    docs: &mut BTreeMap<i64, Document>,
) -> Result<()> {
    let table = if exists(con, "atlas_visible_received_documents")? {
        "atlas_visible_received_documents"
    } else if exists(con, "atlas_received_documents")? {
        "atlas_received_documents"
    } else {
        return Ok(());
    };
    let county_col = if con
        .prepare(&format!("SELECT * FROM {table} LIMIT 0"))?
        .column_index("county")
        .is_ok()
    {
        "county"
    } else {
        "'Unspecified'"
    };
    let counts = if exists(con, "atlas_imported_ocr_pages")? {
        "(SELECT count(*) FROM atlas_imported_ocr_pages p WHERE p.document=d.id)"
    } else {
        "0"
    };
    let copies = optional_json(&loc.root.join("output/pdf/received_viewing/manifest.json"))?;
    ensure!(
        copies.is_null() || copies["schema"] == "atlas-received-viewing/v1",
        "Unsupported received PDF catalog"
    );
    let mut stmt=con.prepare(&format!("SELECT id,recording,filename,label,source_sha256,archive_path,page_count,{county_col},{counts} FROM {table} d"))?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let id = r.get(0)?;
        let mut name: String = r.get(2)?;
        let county: String = r.get(7)?;
        let hash: String = r.get(4)?;
        ensure!(
            valid_county(&county),
            "Unrecognized delivery county"
        );
        let original = Evidence::new(
            loc.file(
                &format!("source_pdfs/received/{county}"),
                r.get_ref(5)?.as_str()?,
            )?,
            &hash,
        )?;
        let mut viewing = original.clone();
        let mut count = r.get(6)?;
        let mut mapping = vec![];
        let mut kind = "retained";
        if let Some(copy) = copies["documents"].get(&hash) {
            ensure!(
                copy["original_page_count"].as_u64() == Some(count),
                "Received page count changed"
            );
            let sha = string(copy, "viewing_sha256")?;
            viewing = Evidence::new(
                loc.file("output/pdf/received_viewing", &format!("{sha}.pdf"))?,
                sha,
            )?;
            mapping = copy["pages"]
                .as_array()
                .context("Missing received page mapping")?
                .clone();
            count = mapping.len() as u64;
            kind = "corrected";
        }
        if !name
            .to_lowercase()
            .starts_with(&format!("{}_", county.to_lowercase()))
        {
            name = format!("{county}_{name}");
        }
        let doc = Document {
            id,
            document_id: format!("{}-received-{hash}", county.to_lowercase()),
            county,
            filename: name,
            recording: r.get(1)?,
            label: r.get(3)?,
            page_count: count,
            ocr_pages: r.get(8)?,
            review_reason: String::new(),
            review_required: false,
            kind: kind.into(),
            available: true,
            verified_parcels: vec![],
            original: Some(original),
            viewing: Some(viewing),
            detail: None,
            received_mapping: mapping,
            searchable: String::new(),
        };
        ensure!(
            docs.insert(id, doc).is_none(),
            "Duplicate received document ID"
        );
    }
    Ok(())
}

impl Library {
    fn selected_database(loc: &Locations) -> Result<(PathBuf, String)> {
        let saved: Value = json_file(&loc.root.join("reports/sqlite_review/current_input.json"))?;
        ensure!(
            saved["schema"] == "easement-ocr-database/v1/current",
            "Unsupported saved database selection"
        );
        let database = loc
            .recorded(string(&saved, "database_path")?)?
            .canonicalize()
            .context("Opening the selected Atlas database")?;
        Ok((database, string(&saved, "run_id")?.to_owned()))
    }

    pub fn check_selection(&self) -> Result<()> {
        let (database, run) = Self::selected_database(&Locations::load(&self.root)?)?;
        ensure!(database == self.database && run == self.run_id,
                "The selected database changed. Reload the collection and preview the PDF again.");
        Ok(())
    }

    pub fn open(root: PathBuf) -> Result<Self> {
        let root = std::path::absolute(root)?;
        let loc = Locations::load(&root)?;
        let (database, run_id) = Self::selected_database(&loc)?;
        let mut con = ro(&database)?;
        let tx = con.transaction()?;
        let meta = |key: &str| -> Result<Value> {
            let raw: String =
                tx.query_row("SELECT value FROM metadata WHERE key=?1", [key], |r| {
                    r.get(0)
                })?;
            Ok(serde_json::from_str(&raw)?)
        };
        ensure!(
            meta("schema")? == "easement-ocr-database/v1" && meta("complete")? == true,
            "Choose a completed Atlas OCR collection"
        );
        let run = meta("run_id")?;
        ensure!(
            run.as_str() == Some(run_id.as_str()),
            "Selected database has a different run identity"
        );
        let mut identity = meta("review_identity")?;
        identity
            .as_object_mut()
            .context("Missing review identity")?
            .remove("path");
        let collection = digest(&serde_json::to_vec(&identity)?);
        let verified = optional_json(&root.join("data/verified_document_parcels.json"))?;
        let verified_digest = digest(&serde_json::to_vec(&verified)?);
        let mut catalog = HashMap::new();
        for item in collection_json(
            &root.join("reports/sqlite_review/pdf_viewing_catalog.json"),
            "easement-viewing-catalog/v1",
            "documents",
        )? {
            let binding = (
                key(&loc
                    .recorded(string(&item, "source_path")?)?
                    .to_string_lossy()),
                string(&item, "county")?.to_lowercase(),
            );
            ensure!(
                catalog.insert(binding, item).is_none(),
                "Duplicate document in viewing catalog"
            );
        }
        let mut docs = BTreeMap::new();
        let mut source_docs = HashMap::new();
        {
            let mut stmt=tx.prepare("SELECT d.id,d.document_id,d.county,d.source_pdf,s.sha256,(SELECT count(*) FROM pages p WHERE p.document=d.id) FROM documents d LEFT JOIN source_files s ON s.path=d.source_pdf")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: i64 = r.get(0)?;
                let county: String = r.get(2)?;
                let path = loc.recorded(r.get_ref(3)?.as_str()?)?;
                let binding = (key(&path.to_string_lossy()), county.to_lowercase());
                ensure!(
                    source_docs.insert(binding.clone(), id).is_none(),
                    "Ambiguous source PDF in collection"
                );
                let name = filename(&path);
                let label = document_type(&name, &county);
                let hash: Option<String> = r.get(4)?;
                let original = hash
                    .as_ref()
                    .map(|h| Evidence::original(path, h, &root))
                    .transpose()?;
                let c = catalog.get(&binding).unwrap_or(&Value::Null);
                let valid = hash.is_some() && c["source_sha256"].as_str() == hash.as_deref();
                let evidence = |path: &str, hash: &str| -> Result<Option<Evidence>> {
                    if !valid {
                        return Ok(None);
                    }
                    Ok(Some(Evidence::new(
                        loc.file("output/pdf", string(c, path)?)?,
                        string(c, hash)?,
                    )?))
                };
                let warning = if valid {
                    c["review_reason"].as_str().unwrap_or("")
                } else {
                    "A verified viewing copy is unavailable for this source."
                };
                let recording = c["recording"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        let stem = Path::new(&name)
                            .file_stem()
                            .unwrap_or_default()
                            .to_string_lossy();
                        stem[stem.trim_end_matches(|c: char| c.is_ascii_digit()).len()..].to_owned()
                    });
                docs.insert(
                    id,
                    Document {
                        id,
                        document_id: r.get(1)?,
                        county,
                        recording,
                        filename: name,
                        label,
                        page_count: c["page_count"].as_u64().unwrap_or(0),
                        ocr_pages: r.get(5)?,
                        review_reason: warning.into(),
                        review_required: !valid || c["review_required"] == true,
                        kind: c["kind"].as_str().unwrap_or("unavailable").into(),
                        available: valid,
                        verified_parcels: vec![],
                        original,
                        viewing: evidence("viewing", "viewing_sha256")?,
                        detail: evidence("detail", "detail_sha256")?,
                        received_mapping: vec![],
                        searchable: String::new(),
                    },
                );
            }
        }
        add_received(&loc, &tx, &mut docs)?;
        for d in docs.values_mut() {
            let v = &verified[&d.document_id];
            if let Some(e) = &d.original {
                if v["source_sha256"] == e.hash && v["recording"] == d.recording {
                    d.verified_parcels = v["parcels"]
                        .as_array()
                        .context("Invalid verified parcels")?
                        .clone();
                }
                source_docs
                    .entry((key(&e.path.to_string_lossy()), d.county.to_lowercase()))
                    .or_insert(d.id);
            }
            d.searchable = format!(
                "{} {} {} {}",
                d.filename, d.recording, d.label, d.document_id
            )
            .to_lowercase();
        }
        let archive = root.join(MAP_ROOT);
        let mut pdfs = HashMap::new();
        for m in collection_json(
            &archive.join("viewer_pdfs.json"),
            "atlas-map-viewing-pdfs/v1",
            "maps",
        )? {
            ensure!(
                pdfs.insert(string(&m, "id")?.to_owned(), m).is_none(),
                "Duplicate map PDF"
            );
        }
        let mut sheets = BTreeMap::new();
        let mut by_doc: HashMap<i64, Vec<String>> = HashMap::new();
        for row in collection_json(
            &archive.join("manifest.json"),
            "easement-full-map-archive/v1",
            "exports",
        )? {
            let rel = string(&row, "archive_path")?;
            ensure!(
                (rel.starts_with("maps/") || rel.starts_with("review_choices/"))
                    && rel.ends_with(".png"),
                "Invalid sheet location"
            );
            let id = digest(rel.as_bytes())[..24].to_owned();
            let county = string(&row, "county")?.to_owned();
            let source = loc.recorded(string(&row, "source_pdf")?)?;
            let doc = source_docs
                .get(&(key(&source.to_string_lossy()), county.to_lowercase()))
                .copied()
                .filter(|id| {
                    docs[id]
                        .original
                        .as_ref()
                        .is_some_and(|o| row["source_sha256"] == o.hash)
                });
            let png = Evidence::new(loc.file(MAP_ROOT, rel)?, string(&row, "png_sha256")?)?;
            let width = row["width_px"].as_u64().context("Missing sheet width")?;
            let height = row["height_px"].as_u64().context("Missing sheet height")?;
            let pdf = pdfs
                .get(&id)
                .filter(|v| {
                    v["archive_path"] == rel
                        && v["width"] == width
                        && v["height"] == height
                        && v["png_sha256"] == png.hash
                        && v["source_sha256"] == row["source_sha256"]
                })
                .map(|v| {
                    Evidence::new(
                        loc.file("output/pdf", string(v, "pdf")?)?,
                        string(v, "pdf_sha256")?,
                    )
                })
                .transpose()?;
            let choice =
                rel.starts_with("review_choices/") || row["review_status"] != "map_candidate";
            let mut warnings = Vec::new();
            if doc.is_none() {
                warnings.push("This sheet is not bound to a document in the selected database.");
            }
            if choice {
                warnings.push("Review choice. The map association is unconfirmed.");
            }
            if pdfs.contains_key(&id) && pdf.is_none() {
                warnings.push("The finalized PDF binding differs from the archived image.");
            }
            let sheet = Sheet {
                id: id.clone(),
                filename: filename(&png.path),
                county,
                recording: string(&row, "recording_number")?.into(),
                pages: row["original_pdf_pages"].clone(),
                width,
                height,
                document: doc,
                warning: warnings.join(" "),
                review_choice: choice,
                has_pdf: pdf.is_some(),
                png,
                pdf,
            };
            if let Some(doc) = doc {
                by_doc.entry(doc).or_default().push(id.clone());
            }
            ensure!(sheets.insert(id, sheet).is_none(), "Duplicate map sheet");
        }
        let parcel_review = crate::parcel_review::Review::load(&root, &run_id, &docs, &sheets)?;
        let revisions = revisions(&tx)?;
        // Both Atlas OCR tables are append-only. Include the visible document set for duplicate suppression.
        let visible: Vec<_> = docs.values().map(|d| (d.id, &d.document_id)).collect();
        let index_key = digest(&serde_json::to_vec(&(
            5,
            &database,
            &run_id,
            collection.as_str(),
            verified_digest,
            &parcel_review.revision,
            revisions,
            visible,
        ))?);
        tx.commit()?;
        let files = VerifiedFiles::new(&root)?;
        let mut lib = Self {
            parcel_review,
            root,
            database,
            run_id,
            index_key,
            revisions,
            collection: collection.clone(),
            docs,
            sheets,
            by_doc,
            files,
            links: HashMap::new(),
        };
        lib.read_links(&collection)?;
        Ok(lib)
    }

    pub fn counties(&self) -> std::collections::BTreeSet<&str> {
        self.docs.values().map(|d| d.county.as_str())
            .chain(self.sheets.values().map(|s| s.county.as_str())).collect()
    }

    pub fn doc(&self, id: i64) -> Result<&Document> {
        self.docs.get(&id).context("Unknown Atlas document")
    }
    pub fn sheet(&self, id: &str) -> Result<&Sheet> {
        self.sheets.get(id).context("Unknown Atlas map sheet")
    }
    pub fn connect(&self) -> Result<Connection> {
        let con = ro(&self.database)?;
        let run: String =
            con.query_row("SELECT value FROM metadata WHERE key='run_id'", [], |r| {
                r.get(0)
            })?;
        ensure!(
            serde_json::from_str::<String>(&run)? == self.run_id,
            "The selected database changed. Reload the collection in Settings."
        );
        Ok(con)
    }
    pub fn check_index_revision(&self, con: &Connection) -> Result<()> {
        ensure!(
            revisions(con)? == self.revisions,
            "The OCR records changed. Reload the collection in Settings."
        );
        Ok(())
    }

    pub fn page_mapping(&self, doc: &Document) -> Result<Vec<Value>> {
        if let Some(item) = &doc.detail {
            let d = self.files.json(item)?;
            ensure!(
                d["source_sha256"] == doc.original.as_ref().unwrap().hash
                    && d["viewing_sha256"] == doc.viewing.as_ref().unwrap().hash,
                "Page mapping belongs to a different PDF"
            );
            let pages = d["pages"].as_array().context("Missing page mappings")?;
            ensure!(
                pages.len() as u64 == doc.page_count,
                "Page mapping differs from the PDF catalog"
            );
            return Ok(pages.iter().map(|p| json!({"page":p["page"],"source_pdf_pages":p["source_pdf_pages"],"county_stamped_page":p["county_stamped_page"],"repeat_occurrence":p["repeat_occurrence"]})).collect());
        }
        if !doc.received_mapping.is_empty() {
            return Ok(doc.received_mapping.clone());
        }
        Ok((1..=doc.page_count)
            .map(|n| json!({"page":n,"source_pdf_pages":[n]}))
            .collect())
    }

    pub fn map_annotations(&self, id: &str) -> Result<Value> {
        use rusqlite::OptionalExtension;
        let s = self.sheet(id)?;
        let doc = self.doc(s.document.context("Unbound map")?)?;
        self.open_media("sheet", id)?;
        let binding = digest(&serde_json::to_vec(&json!([
            self.collection,
            id,
            s.png.hash,
            doc.original.as_ref().unwrap().hash,
            s.width,
            s.height
        ]))?);
        let file = self
            .root
            .join("data/map_annotations/atlas_map_annotations.sqlite3");
        let marked = if file.is_file() {
            ro(&file)?.query_row("SELECT revision,items FROM annotation_revisions WHERE binding=? AND map_id=? ORDER BY revision DESC LIMIT 1",
                rusqlite::params![binding,id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?
        } else {
            None
        };
        let (revision, items) = marked.unwrap_or((0, "[]".into()));
        Ok(json!({"revision":revision,"items":serde_json::from_str::<Value>(&items)?}))
    }

    fn read_links(&mut self, collection: &str) -> Result<()> {
        let path = self.root.join("data/wiki/atlas_wiki.sqlite3");
        if !path.is_file() {
            return Ok(());
        }
        let con = ro(&path)?;
        if !exists(&con, "atlas_links")? {
            return Ok(());
        }
        let mut entities = HashMap::new();
        for d in self.docs.values() {
            if let Some(o) = &d.original {
                let identity = serde_json::to_string(&json!([d.document_id, d.county, o.hash]))?;
                entities.insert(
                    ("document", identity),
                    Link {
                        kind: "document".into(),
                        id: d.id.to_string(),
                        label: d.filename.clone(),
                    },
                );
            }
        }
        for s in self.sheets.values() {
            if let Some(d) = s.document {
                let identity = serde_json::to_string(&json!([
                    s.id,
                    s.png.hash,
                    self.docs[&d].original.as_ref().unwrap().hash
                ]))?;
                entities.insert(
                    ("map", identity),
                    Link {
                        kind: "map".into(),
                        id: s.id.clone(),
                        label: s.filename.clone(),
                    },
                );
            }
        }
        let resolve = |payload: &str| -> Result<Option<Link>> {
            let v: Value = serde_json::from_str(payload)?;
            let r = &v["ref"];
            let kind = string(r, "kind")?;
            let identity = string(r, "identity")?;
            if kind == "wiki" && r["collection"] == "wiki" {
                return Ok(Some(Link {
                    kind: kind.into(),
                    id: identity.into(),
                    label: string(&v, "label")?.into(),
                }));
            }
            if r["collection"] != collection {
                return Ok(None);
            }
            Ok(entities.get(&(kind, identity.to_owned())).cloned())
        };
        let mut stmt = con.prepare("SELECT a_json,b_json FROM atlas_links WHERE active=1")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            if let (Some(a), Some(b)) = (
                resolve(r.get_ref(0)?.as_str()?)?,
                resolve(r.get_ref(1)?.as_str()?)?,
            ) {
                for (source, target) in [(&a, &b), (&b, &a)] {
                    self.links
                        .entry((source.kind.clone(), source.id.clone()))
                        .or_default()
                        .push(target.clone());
                    if source.kind == "document" && target.kind == "map" {
                        let items = self.by_doc.entry(source.id.parse()?).or_default();
                        if !items.contains(&target.id) {
                            items.push(target.id.clone());
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub fn open_media(
        &self,
        kind: &str,
        id: &str,
    ) -> Result<(std::fs::File, String, &'static str)> {
        match kind {
            "pdf" | "original" => {
                let doc = self.doc(id.parse()?)?;
                let original = doc.original.as_ref().context("Original PDF is unbound")?;
                let file = self.files.open(original)?;
                if kind == "original" {
                    return Ok((file, doc.filename.clone(), "application/pdf"));
                }
                let copy = doc
                    .viewing
                    .as_ref()
                    .context("Verified viewing PDF is unavailable")?;
                Ok((
                    self.files.open(copy)?,
                    format!("{}_{}_viewing.pdf", doc.county, doc.recording),
                    "application/pdf",
                ))
            }
            "sheet" | "sheet-pdf" => {
                let s = self.sheet(id)?;
                let doc = self.doc(s.document.context("This sheet is unbound")?)?;
                self.files
                    .open(doc.original.as_ref().context("Missing map source")?)?;
                let file = self.files.open(&s.png)?;
                if kind == "sheet" {
                    return Ok((file, s.filename.clone(), "image/png"));
                }
                let pdf = s.pdf.as_ref().context("No finalized PDF for this sheet")?;
                Ok((
                    self.files.open(pdf)?,
                    filename(&pdf.path),
                    "application/pdf",
                ))
            }
            _ => bail!("Unknown media type"),
        }
    }
}
