#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod annotations;
mod browse;
#[cfg(windows)]
mod desktop;
mod files;
mod export;
mod importer;
mod library;
mod discovery;
mod overview;
mod map_config;
mod parcels;
mod parcel_review;
mod preview;
mod traverse;
mod web;

use anyhow::{Context, Result, bail, ensure};
use library::Library;
use parcels::ParcelIndex;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

struct Options {
    root: PathBuf,
    cache: PathBuf,
    mode: String,
    port: u16,
    export: Option<PathBuf>,
}
fn options() -> Result<Options> {
    let mut args = std::env::args_os().skip(1);
    let mut root = None;
    let mut cache = None;
    let mut mode = String::new();
    let mut port = 0;
    let mut export = None;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--export") => {
                export = Some(PathBuf::from(args.next().context("--export needs a new ZIP path")?));
            }
            Some("--collection") => {
                root = Some(PathBuf::from(
                    args.next().context("--collection needs an Atlas folder")?,
                ))
            }
            Some("--cache") => {
                cache = Some(PathBuf::from(
                    args.next().context("--cache needs a folder")?,
                ))
            }
            Some("--port") => {
                port = args
                    .next()
                    .context("--port needs a number")?
                    .to_string_lossy()
                    .parse()?
            }
            Some("--check" | "--benchmark" | "--serve") => {
                mode = arg.to_string_lossy().into_owned()
            }
            _ => bail!(
                "Usage: atlas-viewer [--collection FOLDER] [--cache FOLDER] [--export NEW.zip | --check | --benchmark | --serve [--port N]]"
            ),
        }
    }
    let exe = std::env::current_exe()?;
    let root = match root.or_else(|| std::env::var_os("ATLAS_COLLECTION").map(PathBuf::from)) {
        Some(root) => root,
        None if importer::runtime().is_some() => importer::personal_collection()?,
        None => std::env::current_dir()?.join("collection"),
    };
    let default_cache = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
        .map(|p| p.join("Atlas Viewer/cache"))
        .unwrap_or_else(|| exe.parent().unwrap_or(Path::new(".")).join("cache"));
    let cache = cache.unwrap_or(default_cache);
    ensure!(
        !std::path::absolute(&cache)?.starts_with(std::path::absolute(&root)?),
        "Choose a cache folder outside the source collection"
    );
    Ok(Options {
        root,
        cache,
        mode,
        port,
        export,
    })
}

fn benchmark(lib: &Library, index: &ParcelIndex) -> Result<()> {
    let start = Instant::now();
    index.wait()?;
    let ready = start.elapsed();
    let (county, candidates) = lib.counties().into_iter()
        .find_map(|c| index.candidates(c).ok().filter(|v| v["pins"].as_array().is_some_and(|a| !a.is_empty())).map(|v| (c,v)))
        .context("The benchmark requires a collection with parcel numbers")?;
    let pins = candidates["pins"].as_array().context("Missing index")?;
    ensure!(
        !pins.is_empty(),
        "No parcel candidates for the benchmark"
    );
    let batch = pins
        .iter()
        .take(64)
        .filter_map(|p| p.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let mut timings = Vec::new();
    for _ in 0..101 {
        let now = Instant::now();
        std::hint::black_box(index.highlights(lib, county, &batch)?);
        timings.push(now.elapsed().as_micros());
    }
    timings.sort_unstable();
    println!(
        "{}",
        json!({"index_ready_ms":ready.as_millis(),"county":county,"county_candidates":pins.len(),
        "pins_per_batch":pins.len().min(64),"runs":timings.len(),"median_lookup_us":timings[50],"p95_lookup_us":timings[95]})
    );
    Ok(())
}

fn run() -> Result<()> {
    let opts = options()?;
    let start = Instant::now();
    let lib = Arc::new(Library::open(opts.root)?);
    if let Some(destination) = opts.export {
        ensure!(opts.mode.is_empty(), "Choose one operation per invocation.");
        return export::collection(&lib, &destination);
    }
    let summary = json!({"app_version":env!("CARGO_PKG_VERSION"),"documents":lib.docs.len(),"maps":lib.sheets.len(),"bound_maps":lib.sheets.values().filter(|s|s.document.is_some()).count(),
        "catalog_load_ms":start.elapsed().as_millis(),"run_id":lib.run_id});
    if opts.mode == "--check" || opts.mode == "--benchmark" {
        println!("{summary}");
    }
    if opts.mode == "--check" {
        return Ok(());
    }
    let index = ParcelIndex::start(lib.clone(), opts.cache.clone());
    if opts.mode == "--benchmark" {
        return benchmark(&lib, &index);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()?;
    let socket = runtime.block_on(tokio::net::TcpListener::bind(("127.0.0.1", opts.port)))?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    let url = format!("http://{}/{token}/", socket.local_addr()?);
    let _registration = discovery::publish(socket.local_addr()?.port(), &token)
        .inspect_err(|e| eprintln!("Atlas MCP discovery unavailable: {e}")).ok();
    let app = Arc::new(web::App::new(lib, index, opts.cache.clone(), map_config::load()?));
    if opts.mode == "--serve" {
        println!("{url}");
        return runtime.block_on(web::serve(socket, app, &token));
    }
    #[cfg(windows)]
    let desktop_app = app.clone();
    runtime.spawn(async move {
        if let Err(e) = web::serve(socket, app, &token).await {
            eprintln!("{e:#}");
        }
    });
    #[cfg(windows)]
    {
        desktop::show(&url, desktop_app, &opts.cache)
    }
    #[cfg(not(windows))]
    {
        bail!("Use --serve to open Atlas in a browser on this platform")
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error:#}");
        #[cfg(windows)]
        if std::env::args_os().len() == 1 {
            let msg: Vec<u16> = format!("{error:#}\0").encode_utf16().collect();
            let title: Vec<u16> = "Atlas Viewer\0".encode_utf16().collect();
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
                    std::ptr::null_mut(),
                    msg.as_ptr(),
                    title.as_ptr(),
                    16,
                );
            }
        }
        std::process::exit(1);
    }
}
