# Atlas Viewer

Atlas Viewer is a **Rust desktop application for Windows** that connects recorded documents, map sheets and parcel evidence. Search a local archive, open a survey alongside its transcription, and prepare boundary calls for GIS work.

**[Download Atlas Viewer 0.4.0 for Windows x64](https://github.com/AndrewBaker-png/atlas-viewer/releases/download/v0.4.0/Atlas-Viewer-0.4.0-Windows-x64.exe)** · [Release notes](https://github.com/AndrewBaker-png/atlas-viewer/releases/tag/v0.4.0) · [Installation guide](#install-on-windows-x64)

Version 0.4.0 adds side-by-side Traverse Review, protects unsaved drafts during navigation, and verifies each PDF and map image during ZIP export.

![Atlas Viewer showing a fictional survey beside its transcription and four traverse calls](docs/traverse-review.png)

### Try the survey workflow

1. [Build the example](#run-the-example-from-source) and search for parcel `0000000001`. Open the survey and follow its related map sheet.
2. Choose **Traverse review** and open recording **001**. Compare the saved OCR with the PDF. Enter the four calls from the boundary description.
3. Switch to **Documents** and back. Resume the draft, choose **Completed**, then **Save worksheet**. Filter by **Completed · ready for GIS** to find it again.

The sample survey, parcel and map are fictional. No account, hosted database or GIS service is needed for this walkthrough.

### Inside the Rust rebuild

| Component | Implementation |
| --- | --- |
| Desktop and reader | [Tao and Wry](src/desktop.rs) host WebView2. A [Rust service](src/web.rs) serves the embedded interface on a session-specific loopback URL. |
| Search and evidence | [SQLite catalog](src/library.rs), [parcel indexing](src/parcels.rs) and [SHA-256 file checks](src/files.rs) keep search results connected to the source files. |
| Review | [Rust transactions](src/traverse.rs) check the source identity and revision before saving each worksheet. A stale save leaves the draft available for comparison. |
| Export | [Rust ZIP export](src/export.rs) streams original PDFs and map images, checks their hashes and publishes the archive only when every entry passes. |

The source build can browse an existing collection, review worksheets and export ZIPs without Python. The example generator uses Python. PDF intake, OCR and individual exhibit exports use the installer’s bundled Python tools.

## Traverse review

Each worksheet belongs to one viewing page. The queue lists saved worksheets and the next new page per document, with 20 entries per screen. Use the page links for other pages. A single mapped source page can supply the starting transcription. Check the original whenever the mapping or OCR is ambiguous.

**Completed** means the text is clean. **Processed in GIS** records that someone created the geometry. **Verified** records a separate accuracy check. The worksheet stores the calls as text and leaves geometry creation to the GIS operator.

Unsaved drafts stay in memory while you navigate. Save before exiting. The desktop app prompts you about open drafts on close. Saved worksheets live in `data/traverse.sqlite3` inside the collection. Back up the collection to retain them. The document and map ZIP excludes review data.

## Install on Windows x64

1. [Download the 0.4.0 installer](https://github.com/AndrewBaker-png/atlas-viewer/releases/download/v0.4.0/Atlas-Viewer-0.4.0-Windows-x64.exe) (39.7 MB). The installer is unsigned. You can check its SHA-256 against the [release notes](https://github.com/AndrewBaker-png/atlas-viewer/releases/tag/v0.4.0).
2. Run `Atlas-Viewer-0.4.0-Windows-x64.exe`. It installs for the current user and includes Python, PDFium, Tesseract and English language data. Microsoft Edge WebView2 Runtime is required.
3. Open **Atlas Viewer** from the Start menu. On first launch, Atlas creates a personal collection in `%LOCALAPPDATA%\Atlas Viewer\collection`.

If you’re upgrading, back up the entire collection folder first, including the archived originals, SQLite catalog and saved worksheets.

## Reading government records

To collect PDFs from a county recorder’s website, adapt the [Power Automate desktop flow template](docs/county-records.md) to the portal’s search and download controls.

Choose **Import → Preview PDF** for a recorded deed, easement or survey. Atlas extracts embedded text page by page. For pages without text and image pages with a short digital stamp, it renders grayscale images at up to 300 dpi and runs English [Tesseract OCR](https://github.com/tesseract-ocr/tesseract) locally. The recognition model is the standard English model. The government-record handling is in Atlas.

Atlas looks for labeled recording and instrument numbers, assessor parcel numbers, right-of-way references, county names and document titles. Expand **Attribute evidence** to see the page or filename and supporting excerpt. Conflicting first-page and filename candidates stay blank. Check digits, leading zeros, county and document type against the original before choosing **Import document**. Parcel candidates are research leads. The viewer archives the original, checks its SHA-256 for duplicates and indexes text by page for search.

For a sideways scan, clipped margin or missed stamp, expand **Review a scanned page** in the import preview. Choose its original page number, clockwise rotation and whether to include cropped margins. Select **Read page with OCR**, compare the text with the displayed image, edit it and choose **Use reviewed text**. Repeat for other pages before importing. Atlas indexes the accepted text and preserves the original PDF. Check the document fields separately after reviewing a page.

Faint stamps and handwriting can still miss recognition. Preview reports empty pages. The limit is 128 MiB and 500 pages per PDF. Use the personal collection or the generated example for import.

## Export documents and maps

Open a document and choose **Details → Export original pages** to download an exhibit PDF or a single map page as a PNG. Enter original page numbers in the desired order, for example `3, 1-2`. Rotation and margin adjustments apply to the exported copy.

For a full collection export, run the following from the application directory. Choose a new ZIP path in an existing folder.

```powershell
& '.\Atlas Viewer.exe' --collection .\collection --export .\records.zip | Out-Host
```

The ZIP contains original PDFs grouped by document type under `Documents` and bound PNG sheets under `Maps`. Entries use recording numbers when available. Repeated names receive numeric suffixes. Atlas checks the catalog hashes as it writes each file and publishes the ZIP only after all entries pass.

## Build the installer

After building on Windows x64, run `installer/prepare.ps1` and `installer/package.ps1` in PowerShell with Cargo on PATH. The first script verifies the pinned package hashes and creates a clean staging directory. The second compiles the installer into `target/release`. Third-party runtime notices ship alongside their packages.

## Run the example from source

On Windows x64, install a Rust toolchain that supports edition 2024, its matching C build tools, and the Microsoft Edge WebView2 Runtime. The example generator uses Python 3 with SQLite FTS5 support. From the repository folder in PowerShell, run

```powershell
python examples/create_collection.py collection
.\build.ps1 -Test
& '.\Atlas Viewer.exe' --collection .\collection
```

The generator creates a fictional PDF, a map sheet and searchable text locally. Search for **0000000001** under Documents or Parcel Viewer. Choose the **Example** county. Open the survey and follow its related sheet. The example generator requires a new destination directory.

## Use a collection

Pass its folder with `--collection`, set `ATLAS_COLLECTION`, or for a source build without the bundled runtime, place a folder named `collection` in the working directory. The viewer reads `reports/sqlite_review/current_input.json` for the database selection. Optional catalogs include `maps_archive/manifest.json`, `reports/sqlite_review/pdf_viewing_catalog.json`, and the review files in `reports/parcel_collection/`. The example generator shows the expected schema and path layout. Set up a collection with these generic filenames when moving an existing archive.

The viewer verifies file hashes before serving documents and sheets. The catalog opens read-only. Saving a parcel review writes to the collection’s separate review store. Appearance, the parcel index, and the WebView profile use a cache outside the collection. Override its location with `--cache`. Optional annotation and advanced editing controls require a separately installed compatible Python editor and its runtime. Set `ATLAS_EDITOR_ROOT` only for a trusted installation belonging to the selected collection.

Link parcels supports review status, duplicate checks, corrections and predecessor or successor links.

GIS Sources reads an optional `data/gis-sources.json` array of objects with `title` and `url`. Use HTTPS links. An omitted file produces an empty directory.

Parcel lookup works offline. To enable the interactive geometry map, set `ATLAS_PARCEL_MAP` to a local JSON file containing the keys below. Supply URLs for services you use and their required attribution.

| Key | Value |
| --- | --- |
| `service` | HTTPS ArcGIS MapServer endpoint with parcel layers supporting export and query. Each layer must expose PIN and OBJECTID. |
| `basemap` | HTTPS tiled MapServer endpoint in Web Mercator. |
| `attribution` | Display credit for the basemap and parcel boundaries. |
| `counties` | Object keyed by county name. Each value has a numeric `layer` ID and a `center` pair of Web Mercator coordinates in metres. |

## Verify

Run `./tests/run.ps1` in PowerShell 7 with the build prerequisites above and Node.js 22.4 or newer. It generates a temporary example, runs the Rust tests, checks the ZIP against both originals and exercises the Windows desktop UI in an isolated WebView2 profile. Add `-Screenshot` to regenerate the image in this README. Use `-Offline` with a populated Cargo cache.

To inspect an existing example and time parcel lookups, run

```powershell
& '.\Atlas Viewer.exe' --collection .\collection --check | Out-Host
& '.\Atlas Viewer.exe' --collection .\collection --benchmark | Out-Host
```

Use `--serve` for browser diagnostics. It prints a session-specific loopback URL. The repository tracks application source and the example generator. Collections, build products, cache files and runtime credentials are ignored.

## License

[MIT](LICENSE)
