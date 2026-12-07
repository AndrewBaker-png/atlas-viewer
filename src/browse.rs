use crate::library::{Library, exists, ro};
use crate::parcels::{ParcelIndex, pin};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

pub type Params = HashMap<String, String>;
pub fn val<'a>(p: &'a Params, k: &str) -> &'a str {
    p.get(k).map(String::as_str).unwrap_or("")
}
pub fn number(p: &Params, k: &str, default: usize) -> Result<usize> {
    Ok(match p.get(k) {
        Some(v) if !v.is_empty() => v.parse().context("Invalid page or offset")?,
        _ => default,
    })
}
fn page<T: serde::Serialize>(list: Vec<T>, p: &Params) -> Result<Value> {
    let limit = number(p, "limit", 30)?.clamp(1, 100);
    let offset = number(p, "offset", 0)?.min(list.len().saturating_sub(1) / limit * limit);
    Ok(
        json!({"items":list.iter().skip(offset).take(limit).collect::<Vec<_>>(),"offset":offset,"total":list.len(),"limit":limit}),
    )
}
pub fn docs(lib: &Library, index: &ParcelIndex, p: &Params) -> Result<Value> {
    let q = val(p, "q").trim().to_lowercase();
    let exact = val(p, "match") == "recording" && !q.is_empty();
    ensure!(q.len() <= 300, "Search is too long");
    let county = val(p, "county");
    let label = val(p, "type");
    let ocr = val(p, "ocr");
    let mut matches = BTreeSet::new();
    let identifier = if exact { None } else { pin(&q) };
    if let Some(id) = &identifier {
        for c in lib.counties() {
            if county.is_empty() || county == c {
                matches.extend(index.exact(lib, c, id)?.iter().map(|h| h.document));
            }
        }
    }
    if !exact && !q.is_empty() && q.chars().any(char::is_alphanumeric) {
        let con = lib.connect()?;
        if exists(&con, "atlas_imported_ocr_search")? {
            let mut stmt=con.prepare("SELECT DISTINCT p.document FROM atlas_imported_ocr_search f JOIN atlas_imported_ocr_pages p ON p.id=f.rowid WHERE atlas_imported_ocr_search MATCH ?")?;
            for id in stmt.query_map([phrase(&q)], |r| r.get::<_, i64>(0))? {
                matches.insert(id?);
            }
        }
    }
    let mut rows: Vec<_> = lib
        .docs
        .values()
        .filter(|d| {
            (county.is_empty() || d.county == county)
                && (label.is_empty() || label == d.label)
                && (ocr.is_empty() || (ocr == "ran") == (d.ocr_pages > 0))
                && (val(p, "flagged") != "1" || d.review_required)
                && (if exact { d.recording.eq_ignore_ascii_case(&q) } else { d.searchable.contains(&q)
                    || identifier.as_deref() == Some(d.recording.as_str())
                    || matches.contains(&d.id) })
        })
        .collect();
    match val(p, "sort") {
        "recording-asc" | "recording-desc" => {
            rows.sort_by(|a, b| {
                (a.recording.len(), &a.recording, a.id).cmp(&(
                    b.recording.len(),
                    &b.recording,
                    b.id,
                ))
            });
            if val(p, "sort") == "recording-desc" {
                rows.reverse();
            }
        }
        _ => rows.sort_by_cached_key(|d| (d.filename.to_lowercase(), d.id)),
    }
    page(rows, p)
}
pub fn maps(lib: &Library, p: &Params) -> Result<Value> {
    let q = val(p, "q").trim().to_lowercase();
    let exact = val(p, "match") == "recording" && !q.is_empty();
    ensure!(q.len() <= 300, "Search is too long");
    let county = val(p, "county");
    let filter = val(p, "kind");
    let document = p.get("document").map(|s| s.parse::<i64>()).transpose()?;
    let mut rows: Vec<_> = lib
        .sheets
        .values()
        .filter(|s| {
            document.is_none_or(|id| s.document == Some(id))
                && (county.is_empty() || s.county == county)
                && (filter.is_empty() || (filter == "review") == s.review_choice)
                && (if exact { s.recording.eq_ignore_ascii_case(&q) } else {
                    s.filename.to_lowercase().contains(&q) || s.recording.to_lowercase().contains(&q)
                })
        })
        .collect();
    rows.sort_by(|a, b| (&a.county, &a.filename).cmp(&(&b.county, &b.filename)));
    page(rows, p)
}
pub fn document(lib: &Library, id: i64) -> Result<Value> {
    let d = lib.doc(id)?;
    let con = lib.connect()?;
    let sql = if d.id >= 1_000_000_000 && exists(&con, "atlas_imported_ocr_pages")? {
        "SELECT cast(page AS text),method FROM atlas_imported_ocr_pages WHERE document=? ORDER BY page"
    } else {
        "SELECT page,status FROM pages WHERE document=? ORDER BY cast(page as integer),page"
    };
    let mut stmt = con.prepare(sql)?;
    let pages: Vec<_> = stmt
        .query_map([id], |r| {
            Ok(json!({"page":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?}))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(
        json!({"document":d,"reviewed_parcels":lib.parcel_review.rows(&d.document_id),"parcel_na":lib.parcel_review.not_applicable.get(&d.document_id),"portions":lib.parcel_review.portions.get(&d.document_id).map(Vec::as_slice).unwrap_or_default(),"state_parcels":lib.parcel_review.state_parcels.get(&d.document_id).map(Vec::as_slice).unwrap_or_default(),"parcel_review_pending":lib.parcel_review.queued.get(&d.document_id),"ocr":pages,"mapping":lib.page_mapping(d)?,"maps":lib.by_doc.get(&id).into_iter().flatten().filter_map(|key|lib.sheets.get(key)).collect::<Vec<_>>(),
        "links":lib.links.get(&("document".into(),id.to_string())).cloned().unwrap_or_default()}),
    )
}
pub fn text(lib: &Library, id: i64, page: &str) -> Result<Value> {
    lib.doc(id)?;
    ensure!(
        !page.is_empty() && page.len() <= 40,
        "Choose a saved OCR page"
    );
    let con = lib.connect()?;
    if id >= 1_000_000_000 && exists(&con, "atlas_imported_ocr_pages")? {
        let (content, method): (String, String) = con.query_row(
            "SELECT text,method FROM atlas_imported_ocr_pages WHERE document=? AND page=?",
            params![id, page],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        return Ok(json!({"blocks":[{"text":content,"source":method}]}));
    }
    let mut stmt=con.prepare("SELECT v.effective_text,v.record_type,v.review_active,v.original_text FROM entries e
        JOIN reviewed_records v ON v.entry_id=e.id JOIN kinds k ON k.id=e.kind WHERE e.document=? AND e.page=?
        AND k.name IN ('paragraph','discovery_page','ocr_page') ORDER BY e.id")?;
    let raw: Vec<_> = stmt
        .query_map(params![id, page], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let paragraphs = raw.iter().any(|(_, t, _, _)| t == "paragraph");
    let blocks:Vec<_>=raw.into_iter().filter(|(_,t,_,_)|!paragraphs||t=="paragraph").map(|(t,k,r,o)|json!({"text":t,"source":if r{"Reviewed OCR"}else{"Original OCR"},"kind":k,"original":if r{Some(o)}else{None}})).collect();
    Ok(json!({"blocks":blocks}))
}
fn phrase(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}
pub fn search_text(lib: &Library, p: &Params) -> Result<Value> {
    let search = val(p, "q").trim();
    ensure!(
        !search.is_empty() && search.len() <= 300 && search.chars().any(char::is_alphanumeric),
        "Enter a word or phrase"
    );
    let con = lib.connect()?;
    let county = val(p, "county");
    let phrase = phrase(search);
    let cursor = val(p, "cursor");
    let (stage, after) = if cursor.is_empty() {
        ("i", 0)
    } else {
        let (s, n) = cursor.split_once(':').context("Invalid search cursor")?;
        ensure!(matches!(s, "i" | "o"), "Invalid search cursor");
        (s, n.parse::<i64>()?)
    };
    let mut items = vec![];
    let mut next = None;
    for (name, sql) in [
        (
            "i",
            "SELECT f.rowid,p.document,cast(p.page AS text),p.method,snippet(atlas_imported_ocr_search,0,'','',' … ',22) FROM atlas_imported_ocr_search f CROSS JOIN atlas_imported_ocr_pages p ON p.id=f.rowid WHERE atlas_imported_ocr_search MATCH ?1 AND f.rowid>?2 ORDER BY f.rowid",
        ),
        (
            "o",
            "SELECT f.rowid,e.document,e.page,k.name,snippet(record_search,-1,'','',' … ',22) FROM record_search f CROSS JOIN entries e ON e.id=f.rowid JOIN kinds k ON k.id=e.kind WHERE record_search MATCH ?1 AND f.rowid>?2 AND e.page IS NOT NULL ORDER BY f.rowid",
        ),
    ] {
        if (name == "i" && (stage == "o" || !exists(&con, "atlas_imported_ocr_search")?))
            || (name == "o" && !exists(&con, "record_search")?) {
            continue;
        }
        let start = if stage == name { after } else { 0 };
        let mut stmt = con.prepare(sql)?;
        let mut rows = stmt.query(params![phrase, start])?;
        while let Some(r) = rows.next()? {
            let row: i64 = r.get(0)?;
            let id: i64 = r.get(1)?;
            let Some(d) = lib.docs.get(&id) else { continue };
            if !county.is_empty() && d.county != county {
                continue;
            }
            if items.len() == 30 {
                next = Some(format!("{name}:{}", row - 1));
                break;
            }
            items.push(json!({"id":id,"filename":d.filename,"county":d.county,"page":r.get::<_,String>(2)?,"kind":r.get::<_,String>(3)?,"text":r.get::<_,String>(4)?}));
        }
        if next.is_some() {
            break;
        }
    }
    Ok(json!({"items":items,"next":next}))
}

fn wiki_matches(page: &Value, query: &str) -> bool {
    if query.trim().is_empty() {
        return true;
    }
    fn flatten(nodes: &Value, text: &mut String, depth: usize) -> Option<()> {
        if depth > 50 {
            return None;
        }
        for node in nodes.as_array()? {
            if let Some(value) = node.as_str() {
                text.push_str(value);
            } else {
                flatten(&node["children"], text, depth + 1)?;
                if matches!(
                    node["tag"].as_str()?,
                    "p" | "div" | "br" | "h2" | "h3" | "h4" | "li" | "blockquote" | "pre"
                ) {
                    text.push('\n');
                }
            }
        }
        Some(())
    }
    let body = page["body"].as_str().unwrap_or_default();
    let mut rendered = String::new();
    let rich = body
        .strip_prefix("<!-- atlas-rich-text:v1 -->\n")
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let visible = if rich
        .as_ref()
        .and_then(|nodes| flatten(nodes, &mut rendered, 0))
        .is_some()
    {
        rendered.as_str()
    } else {
        body
    };
    let text = format!("{} {visible}", page["title"].as_str().unwrap_or_default()).to_lowercase();
    query.split_whitespace().all(|term| text.contains(term))
}
pub fn wiki(lib: &Library, p: &Params) -> Result<Value> {
    let path = lib.root.join("data/wiki/atlas_wiki.sqlite3");
    let id = val(p, "id");
    let q = val(p, "q").to_lowercase();
    if !path.exists() {
        ensure!(id.is_empty(), "Unknown Wiki page");
        return Ok(json!({"items":[]}));
    }
    let con = ro(&path)?;
    let deleted = if exists(&con, "wiki_page_events")? {
        "coalesce((SELECT deleted FROM wiki_page_events e WHERE e.page_id=p.id ORDER BY e.revision DESC LIMIT 1),0)"
    } else {
        "0"
    };
    let select = format!(
        "SELECT p.id,r.title,r.body,r.revision,r.updated_at,{deleted} FROM wiki_pages p JOIN wiki_revisions r ON r.page_id=p.id"
    );
    fn item(r: &rusqlite::Row) -> rusqlite::Result<Value> {
        Ok(
            json!({"id":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?,"body":r.get::<_,String>(2)?,
        "revision":r.get::<_,i64>(3)?,"updated_at":r.get::<_,Option<String>>(4)?,"deleted":r.get::<_,bool>(5)?}),
        )
    }
    if !id.is_empty() {
        let rev = val(p, "rev");
        let page = con
            .query_row(
                &format!("{select} WHERE p.id=?1 AND r.revision=coalesce(?2,p.revision)"),
                params![
                    id,
                    if rev.is_empty() {
                        None
                    } else {
                        Some(rev.parse::<i64>()?)
                    }
                ],
                item,
            )
            .optional()?
            .context("Unknown Wiki page or revision")?;
        let mut stmt = con.prepare(
            "SELECT revision FROM wiki_revisions WHERE page_id=? ORDER BY revision DESC",
        )?;
        let versions: Vec<i64> = stmt
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        return Ok(
            json!({"page":page,"revisions":versions,"links":lib.links.get(&("wiki".into(),id.into())).cloned().unwrap_or_default()}),
        );
    }
    let mut stmt = con.prepare(&format!(
        "{select} WHERE p.revision=r.revision ORDER BY r.title COLLATE NOCASE"
    ))?;
    let mut readings = vec![];
    for record in stmt.query_map([], item)? {
        let mut v = record?;
        if (v["deleted"] == true) == (val(p, "trash") == "1") && wiki_matches(&v, &q) {
            v.as_object_mut().unwrap().remove("body");
            readings.push(v);
        }
    }
    Ok(json!({"items":readings}))
}
