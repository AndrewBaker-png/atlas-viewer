# Atlas Viewer

Atlas Viewer is a Windows desktop app for browsing local document and map collections. Search by recording number, parcel, county or saved text. Open a PDF, follow its related map sheets, inspect parcel evidence, or browse a collection’s Wiki and GIS references. SQLite stores the catalog. WebView2 displays the reader.

## Install on Windows x64

Download the installer from [Releases](https://github.com/AndrewBaker-png/atlas-viewer/releases/latest). It installs for the current user and includes Python, PDFium, Tesseract and English language data. Microsoft Edge WebView2 Runtime is required. Launch from Start to create an empty personal collection under `%LOCALAPPDATA%/Atlas Viewer/collection`. Back up that entire directory, including the archived originals and SQLite catalog.

## Reading government records

To collect PDFs from a county recorder’s website, adapt the [Power Automate desktop flow template](docs/county-records.md) to the portal’s search and download controls.

Choose **Import → Preview PDF** for a recorded deed, easement or survey. Atlas extracts embedded text page by page. For pages without text and image pages with a short digital stamp, it renders grayscale images at up to 300 dpi and runs English [Tesseract OCR](https://github.com/tesseract-ocr/tesseract) locally. The recognition model is the standard English model. The government-record handling is in Atlas.

Atlas looks for labeled recording and instrument numbers, assessor parcel numbers, right-of-way references, county names and document titles. Expand **Attribute evidence** to see the page or filename and supporting excerpt. Conflicting first-page and filename candidates stay blank. Check digits, leading zeros, county and document type against the original before choosing **Import document**. Parcel candidates are research leads. The viewer archives the original, checks its SHA-256 for duplicates and indexes text by page for search.

For a sideways scan, clipped margin or missed stamp, expand **Review a scanned page** in the import preview. Choose its original page number, clockwise rotation and whether to include cropped margins. Select **Read page with OCR**, compare the text with the displayed image, edit it and choose **Use reviewed text**. Repeat for other pages before importing. Atlas indexes the accepted text and preserves the original PDF. Check the document fields separately after reviewing a page.

Faint stamps and handwriting can still miss recognition. Preview reports empty pages. The limit is 128 MiB and 500 pages per PDF. Use the personal collection or the generated example for import.

## Export documents and maps

Open a document and choose **Details → Export original pages** to download an exhibit PDF or a single map page as a PNG. Enter original page numbers in the desired order, for example `3, 1-2`. Rotation and margin adjustments apply to the exported copy.

With the bundled runtime installed, run the following from the application directory. Choose a new ZIP path in an existing folder.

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

```powershell
& '.\Atlas Viewer.exe' --collection .\collection --check | Out-Host
& '.\Atlas Viewer.exe' --collection .\collection --benchmark | Out-Host
```

Use `--serve` for browser diagnostics. It prints a session-specific loopback URL. The repository tracks application source and the example generator. Collections, build products, cache files and runtime credentials are ignored.

## License

[MIT](LICENSE)
