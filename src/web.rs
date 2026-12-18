use crate::{
    browse::{self, Params, val},
    library::Library,
    parcels::ParcelIndex,
    preview::Previews,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::{Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use tokio::io::AsyncReadExt;
use tokio_util::io::ReaderStream;

struct View {
    lib: Arc<Library>,
    index: Arc<ParcelIndex>,
    previews: Previews,
}
pub struct App {
    view: RwLock<Arc<View>>,
    cache: PathBuf,
    reload: Mutex<()>,
    renders: Arc<tokio::sync::Semaphore>,
    theme: Mutex<String>,
    imports: Mutex<crate::importer::Imports>,
    parcel_map: Option<crate::map_config::ParcelMap>,
}
impl App {
    pub fn new(lib: Arc<Library>, index: Arc<ParcelIndex>, cache: PathBuf, parcel_map: Option<crate::map_config::ParcelMap>) -> Self {
        let theme = std::fs::read_to_string(cache.join("theme.txt"))
            .ok()
            .filter(|s| matches!(s.as_str(), "system" | "dark" | "light"))
            .unwrap_or_else(|| "system".into());
        Self {
            view: RwLock::new(Arc::new(View {
                lib,
                index,
                previews: Previews::new(),
            })),
            cache,
            reload: Mutex::new(()),
            renders: Arc::new(tokio::sync::Semaphore::new(3)),
            theme: Mutex::new(theme),
            imports: Mutex::new(crate::importer::Imports::new()),
            parcel_map,
        }
    }
    #[cfg(windows)]
    pub fn review_paths(&self) -> Result<(PathBuf,PathBuf)> {
        let view = self.current();
        Ok((crate::annotations::installed_root(&view.lib.root)?, crate::annotations::python_path(&view.lib.database)))
    }
    fn current(&self) -> Arc<View> {
        self.view.read().unwrap().clone()
    }
    fn reload(&self) -> Result<Value> {
        let _loading = self.reload.lock().unwrap();
        let old = self.current();
        let lib = Arc::new(Library::open(old.lib.root.clone())?);
        let index = if lib.index_key == old.lib.index_key && old.index.status()["error"].is_null() {
            old.index.clone()
        } else {
            ParcelIndex::start(lib.clone(), self.cache.clone())
        };
        *self.view.write().unwrap() = Arc::new(View {
            lib,
            index,
            previews: Previews::new(),
        });
        Ok(json!({"reloaded":true}))
    }
}
fn error(code: StatusCode, e: impl std::fmt::Display) -> Response {
    (code, Json(json!({"error":e.to_string()}))).into_response()
}
async fn job<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await?
}

async fn data(
    State(app): State<Arc<App>>,
    Path(op): Path<String>,
    Query(p): Query<Params>,
) -> Response {
    let v = app.current();
    let result = job(move || {
        let lib = &v.lib;
        let county = val(&p, "county");
        let id = val(&p, "id");
        let document_id = || id.parse::<i64>().context("Choose a document ID");
        match op.as_str() {
            "status" => Ok(json!({
                "mcp_api":"atlas-rust-viewer/v1", "app_version":env!("CARGO_PKG_VERSION"),
                "importer":crate::importer::runtime().is_some(),
                "parcel_map":app.parcel_map, "counties":lib.counties(), "editor":crate::annotations::installed_root(&lib.root).is_ok(),
                "documents": lib.docs.len(),
                "maps": lib.sheets.len(),
                "flags": lib.docs.values().filter(|doc| doc.review_required).count(),
                "types": lib.docs.values().map(|doc| &doc.label).collect::<BTreeSet<_>>(),
                "collection": lib.root.display().to_string(),
                "database": lib.database.display().to_string(),
                "run": lib.run_id,
                "parcel_review": {"revision":lib.parcel_review.revision, "unbound_rows":lib.parcel_review.skipped,"queued_records":lib.parcel_review.queued.len()},
                "index": v.index.status(),
                "theme": app.theme.lock().unwrap().clone()
            })),
            "gis-sources" => {
                let sources = crate::files::optional_json(&lib.root.join("data/gis-sources.json"))?;
                if sources.is_null() { Ok(json!([])) } else {
                    ensure!(sources.is_array(), "GIS sources must be a JSON array");
                    Ok(sources)
                }
            }
            "index" => Ok(v.index.status()),
            "worksheets" => crate::traverse::list(lib),
            "worksheet" => crate::traverse::read(lib, document_id()?, val(&p,"page").parse()?),
            "parcel-work" if id.is_empty() => Ok(json!(lib.parcel_review.work.iter().map(|(id,e)|
                json!({"unreviewed":lib.parcel_review.unreviewed(id),"status":lib.parcel_review.status(id),"finished":!lib.parcel_review.queued.contains_key(id),"id":e["id"],"kind":e["kind"],"county":e["county"],"recording":e["recording"]})).collect::<Vec<_>>())),
            "parcel-work" => {
                let entry = lib.parcel_review.work.get(id).context("Record is no longer queued")?;
                let county_history=lib.parcel_review.history.get(entry["county"].as_str().unwrap_or(""));
                let history:std::collections::BTreeMap<_,_>=lib.parcel_review.rows(id).iter()
                    .filter_map(|r|Some((&r.key,county_history?.get(&r.key)?))).collect();
                Ok(json!({"entry":entry,"source_tokens":lib.parcel_review.rows(id).iter().map(crate::parcel_review::source_token).collect::<Vec<_>>(),"manual_tokens":lib.parcel_review.manual_tokens.get(id),"run":lib.run_id,"links":lib.parcel_review.rows(id),"parcel_na":lib.parcel_review.not_applicable.get(id),"portions":lib.parcel_review.portions.get(id).map(Vec::as_slice).unwrap_or_default(),"state_parcels":lib.parcel_review.state_parcels.get(id).map(Vec::as_slice).unwrap_or_default(),
                    "history":history,"context":crate::files::digest(entry.to_string().as_bytes())}))
            }
            "documents" => browse::docs(lib, &v.index, &p),
            "maps" => browse::maps(lib, &p),
            "document" => browse::document(lib, document_id()?),
            "text" => browse::text(lib, document_id()?, val(&p, "page")),
            "map" => {
                let sheet = lib.sheet(id)?;
                Ok(json!({
                    "map": sheet,
                    "reviewed_parcels": lib.parcel_review.rows(id),"parcel_na":lib.parcel_review.not_applicable.get(id),"portions":lib.parcel_review.portions.get(id).map(Vec::as_slice).unwrap_or_default(),"state_parcels":lib.parcel_review.state_parcels.get(id).map(Vec::as_slice).unwrap_or_default(),
                    "parcel_review_pending": lib.parcel_review.queued.get(id),
                    "document": sheet.document.and_then(|doc| lib.docs.get(&doc)),
                    "links": lib.links.get(&("map".into(),sheet.id.clone())).cloned().unwrap_or_default()
                }))
            }
            "parcel-research" => v.index.research(lib, county, val(&p, "pin")),
            "parcel-highlights" => v.index.highlights(lib, county, val(&p, "pins")),
            "county-parcel-candidates" => v.index.candidates(county),
            "ocr-search" => browse::search_text(lib, &p),
            "wiki" => browse::wiki(lib, &p),
            "map-annotations" => lib.map_annotations(id),
            _ => bail!("Unknown viewer operation"),
        }
    }).await;
    match result {
        Ok(value) => Json(value).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, format!("{e:#}")),
    }
}
async fn save_worksheet(State(app): State<Arc<App>>, Json(edit): Json<crate::traverse::Edit>) -> Response {
    match job(move || crate::traverse::save(&app.current().lib, edit)).await {
        Ok(Some(value)) => Json(value).into_response(),
        Ok(None) => error(StatusCode::CONFLICT, "The source or worksheet changed. Your draft is still available."),
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, e),
    }
}
async fn get_overview(State(app): State<Arc<App>>, Query(p): Query<Params>) -> Response {
    let view = app.current();
    match job(move || crate::overview::load(&app.cache, &view.lib, &view.index, val(&p, "county")))
        .await
    {
        Ok(data) => Json(data).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    }
}
async fn save_overview(
    State(app): State<Arc<App>>,
    Json(data): Json<crate::overview::Overview>,
) -> Response {
    let view = app.current();
    match job(move || crate::overview::save(&app.cache, &view.lib, &view.index, data)).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    }
}
async fn reload(State(app): State<Arc<App>>) -> Response {
    match job(move || app.reload()).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => error(StatusCode::CONFLICT, e),
    }
}
async fn save_parcel(State(app): State<Arc<App>>, Json(d): Json<crate::parcel_review::Submission>) -> Response {
    match job(move || {
        crate::parcel_review::save(&app.current().lib, d)?;
        app.reload().context("Link saved. Reload the collection to display it")
    }).await {
        Ok(v) => Json(v).into_response(),
        Err(e) if e.is::<crate::parcel_review::DuplicateParcels>() => {
            let duplicates = e.downcast_ref::<crate::parcel_review::DuplicateParcels>().unwrap();
            (StatusCode::CONFLICT, Json(serde_json::json!({
                "error": duplicates.to_string(), "duplicate_rows": duplicates.rows
            }))).into_response()
        }
        Err(e) => error(StatusCode::CONFLICT, format!("{e:#}")),
    }
}
async fn import_preview(State(app): State<Arc<App>>, Query(p): Query<Params>,
    headers: HeaderMap, pdf: axum::body::Bytes) -> Response {
    if headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) != Some("application/pdf") {
        return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send the selected PDF.");
    }
    match job(move || {
        let mut imports = app.imports.try_lock().map_err(|_| anyhow::anyhow!("Another PDF import is running. Try again when it finishes."))?;
        imports.preview(&app.current().lib, val(&p, "filename"), pdf)
    }).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
    }
}

async fn inspect_scan(State(app): State<Arc<App>>, Json(page): Json<crate::importer::ScanPage>) -> Response {
    match job(move || {
        let mut imports = app.imports.try_lock().map_err(|_| anyhow::anyhow!("Another import is running."))?;
        imports.inspect(&app.current().lib, page)
    }).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
    }
}

async fn import_save(State(app): State<Arc<App>>, Json(review): Json<crate::importer::Review>) -> Response {
    match job(move || {
        let mut imports = app.imports.lock().unwrap();
        let view = app.current();
        let mut result = imports.save(&view.lib, review)?;
        if let Err(e) = app.reload() {
            result["warning"] = format!("Reload the collection in Settings to display this document. {e:#}").into();
        }
        Ok(result)
    }).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => error(StatusCode::CONFLICT, format!("{e:#}")),
    }
}

async fn exhibit(State(app): State<Arc<App>>, Query(p): Query<Params>) -> Response {
    let Ok(permit) = app.renders.clone().acquire_owned().await else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "Viewer is closing.");
    };
    let png = val(&p, "kind") == "png";
    match job(move || {
        let _permit = permit;
        crate::export::exhibit(&app.current().lib, val(&p,"id"), val(&p,"pages"),
            val(&p,"rotation"), val(&p,"expand"), val(&p,"kind"))
    }).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, if png {"image/png"} else {"application/pdf"}),
            (header::CONTENT_DISPOSITION, if png {"attachment; filename=map.png"} else {"attachment; filename=exhibit.pdf"})], bytes).into_response(),
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
    }
}

async fn theme(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Response {
    let Some(mode) = body["theme"]
        .as_str()
        .filter(|s| matches!(*s, "system" | "light" | "dark"))
    else {
        return error(StatusCode::BAD_REQUEST, "Unknown appearance");
    };
    let result = (|| -> Result<()> {
        let mut current = app.theme.lock().unwrap();
        std::fs::create_dir_all(&app.cache)?;
        let temp = app
            .cache
            .join(format!(".theme-{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&temp, mode)?;
        std::fs::rename(&temp, app.cache.join("theme.txt"))?;
        *current = mode.into();
        Ok(())
    })();
    match result {
        Ok(()) => Json(json!({"theme":mode})).into_response(),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
async fn preview(
    State(app): State<Arc<App>>,
    Path(kind): Path<String>,
    Query(p): Query<Params>,
) -> Response {
    let v = app.current();
    let permits = app.renders.clone();
    let permit = match permits.acquire_owned().await {
        Ok(p) => p,
        Err(e) => return error(StatusCode::SERVICE_UNAVAILABLE, e),
    };
    let result = job(move || {
        let _permit = permit;
        let width = browse::number(&p, "width", 180)?.try_into()?;
        let page = browse::number(&p, "page", 1)?.try_into()?;
        ensure!(kind == "sheet" || kind == "pdf", "Unknown preview");
        v.previews.render(&v.lib, &kind, val(&p, "id"), page, width)
    })
    .await;
    match result {
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/png")], bytes).into_response(),
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
    }
}
fn byte_range(range: Option<&str>, len: u64) -> Result<(u64, u64, bool)> {
    let Some(value) = range else {
        return Ok((0, len, false));
    };
    let (start, end) = value
        .strip_prefix("bytes=")
        .and_then(|s| s.split_once('-'))
        .context("Invalid byte range")?;
    ensure!(len > 0, "Empty file");
    if start.is_empty() {
        let n = end.parse::<u64>()?.min(len);
        ensure!(n > 0, "Empty byte range");
        return Ok((len - n, n, true));
    }
    let from: u64 = start.parse()?;
    let to = if end.is_empty() {
        len - 1
    } else {
        end.parse::<u64>()?.min(len - 1)
    };
    ensure!(
        from < len && from <= to,
        "Requested bytes are outside the file"
    );
    Ok((from, to - from + 1, true))
}
async fn stream(
    mut file: std::fs::File,
    name: String,
    mime: &str,
    attachment: bool,
    h: &HeaderMap,
) -> Result<Response> {
    let len = file.metadata()?.len();
    let (start, n, partial) =
        match byte_range(h.get(header::RANGE).and_then(|r| r.to_str().ok()), len) {
            Ok(r) => r,
            Err(_) => {
                return Ok((
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{len}"))],
                )
                    .into_response());
            }
        };
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || " ._-()".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let disp = if attachment { "attachment" } else { "inline" };
    let mut response = Response::builder()
        .status(if partial {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, n)
        .header(
            header::CONTENT_DISPOSITION,
            format!("{disp}; filename=\"{safe}\""),
        );
    if partial {
        response = response.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{len}", start + n - 1),
        );
    }
    file.seek(SeekFrom::Start(start))?;
    Ok(response.body(Body::from_stream(ReaderStream::new(
        tokio::fs::File::from_std(file).take(n),
    )))?)
}
async fn media(
    State(app): State<Arc<App>>,
    Path((kind, id)): Path<(String, String)>,
    Query(p): Query<Params>,
    h: HeaderMap,
) -> Response {
    let v = app.current();
    let result = async {
        let (file, name, mime) = job(move || v.lib.open_media(&kind, &id)).await?;
        stream(file, name, mime, val(&p, "download") == "1", &h).await
    }
    .await;
    match result {
        Ok(r) => r,
        Err(e) => error(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
    }
}
async fn reader_annotations(
    State(app): State<Arc<App>>, Path(op): Path<String>, Query(params): Query<Params>,
    method: axum::http::Method, headers: HeaderMap, bytes: axum::body::Bytes,
) -> Response {
    let result = async {
        let body = if method == axum::http::Method::POST {
            ensure!(headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) == Some("application/json"), "Send annotation edits as JSON");
            Some(serde_json::from_slice(&bytes)?)
        } else { None };
        let permit = app.renders.clone().acquire_owned().await?;
        let view = app.current();
        job(move || {let _permit = permit; crate::annotations::run(&view.lib, &op, params, body)}).await
    }.await;
    match result { Ok(response) => response, Err(e) => error(StatusCode::BAD_REQUEST, format!("{e:#}")) }
}

async fn asset(Path(name): Path<String>) -> Response {
    let (mime, data) = match name.as_str() {
        "atlas.css" => ("text/css", include_str!("../assets/atlas.css")),
        "viewer.css" => ("text/css", include_str!("../assets/viewer.css")),
        "map-annotations.js" => ("text/javascript", include_str!("../assets/map-annotations.js")),
        "document-annotations.js" => ("text/javascript", include_str!("../assets/document-annotations.js")),
        "readers.js" => ("text/javascript", include_str!("../assets/readers.js")),
        "viewer.js" => ("text/javascript", include_str!("../assets/viewer.js")),
        "import.js" => ("text/javascript", include_str!("../assets/import.js")),
        "parcel-work.js" => ("text/javascript", include_str!("../assets/parcel-work.js")),
        "parcels.js" => ("text/javascript", include_str!("../assets/parcels.js")),
        "wiki.js" => ("text/javascript", include_str!("../assets/wiki.js")),
        "traverse.js" => ("text/javascript", include_str!("../assets/traverse.js")),
        "traverse.css" => ("text/css", include_str!("../assets/traverse.css")),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    (
        [(header::CONTENT_TYPE, format!("{mime}; charset=utf-8"))],
        data,
    )
        .into_response()
}
pub async fn serve(listener: tokio::net::TcpListener, app: Arc<App>, token: &str) -> Result<()> {
    let host = listener.local_addr()?.to_string();
    let origins = app.parcel_map.as_ref().map(|m| m.origins()).transpose()?.unwrap_or_default();
    let policy = format!("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: {origins}; connect-src 'self' {origins}; frame-src 'self' blob:; object-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'").parse::<axum::http::HeaderValue>()?;
    let inner = Router::new()
        .route("/{name}", get(asset))
        .route("/api/reload", post(reload))
        .route("/api/import-preview", post(import_preview).layer(axum::extract::DefaultBodyLimit::max(crate::importer::MAX_PDF)))
        .route("/api/import-save", post(import_save))
        .route("/api/import-scan", post(inspect_scan))
        .route("/api/exhibit", get(exhibit))
        .route("/api/parcel-link", post(save_parcel))
        .route("/api/worksheet-save", post(save_worksheet))
        .route("/api/theme", post(theme))
        .route(
            "/api/county-overview",
            get(get_overview).post(save_overview),
        )
        .route("/editor/{op}", get(reader_annotations).post(reader_annotations))
        .route("/api/{op}", get(data))
        .route("/preview/{kind}", get(preview))
        .route("/media/{kind}/{id}", get(media));
    let prefix = format!("/{token}");
    let app=Router::new().nest(&prefix,inner)
        .route(&format!("{prefix}/"),get(||async{axum::response::Html(include_str!("../assets/index.html"))}))
        .with_state(app).layer(middleware::from_fn(move|r:Request,next:Next|{
            let valid=r.headers().get(header::HOST).and_then(|v|v.to_str().ok())==Some(host.as_str());
            let policy = policy.clone();
            async move{
                if !valid{return StatusCode::FORBIDDEN.into_response()}
                let mut res=next.run(r).await;let h=res.headers_mut();
                h.insert(header::REFERRER_POLICY,"no-referrer".parse().unwrap());
                h.insert(header::CACHE_CONTROL,"no-store".parse().unwrap());
                h.insert("x-content-type-options","nosniff".parse().unwrap());
                h.insert("x-frame-options","SAMEORIGIN".parse().unwrap());
                h.insert(header::CONTENT_SECURITY_POLICY, policy);
                res
            }
        }));
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pdf_ranges() {
        assert_eq!(byte_range(Some("bytes=-4"), 10).unwrap(), (6, 4, true));
        assert_eq!(byte_range(Some("bytes=2-100"), 10).unwrap(), (2, 8, true));
        assert!(byte_range(Some("bytes=10-"), 10).is_err());
        assert!(byte_range(Some("bytes=0-1,3-"), 10).is_err());
    }
}
