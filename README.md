# Atlas Viewer

Atlas Viewer is a Windows desktop app for browsing local document and map collections. Search by recording number, parcel, county or saved text. Open a PDF, follow its related map sheets, inspect parcel evidence, or browse a collection’s Wiki and GIS references. SQLite stores the catalog. WebView2 displays the reader.

## Run the example

On Windows x64, install a Rust toolchain that supports edition 2024, its matching C build tools, and the Microsoft Edge WebView2 Runtime. The example generator uses Python 3 with SQLite FTS5 support. From the repository folder in PowerShell, run

```powershell
python examples/create_collection.py collection
.\build.ps1 -Test
& '.\Atlas Viewer.exe' --collection .\collection
```

The generator creates a fictional PDF, a map sheet and searchable text locally. Search for **0000000001** under Documents or Parcel Viewer. Choose the **Example** county. Open the survey and follow its related sheet. The example generator requires a new destination directory.

## Use a collection

Pass its folder with `--collection`, set `ATLAS_COLLECTION`, or place a folder named `collection` in the working directory. The viewer reads `reports/sqlite_review/current_input.json` for the database selection. Optional catalogs include `maps_archive/manifest.json`, `reports/sqlite_review/pdf_viewing_catalog.json`, and the review files in `reports/parcel_collection/`. The example generator shows the expected schema and path layout. Set up a collection with these generic filenames when moving an existing archive.

The viewer verifies file hashes before serving documents and sheets. The catalog opens read-only. Saving a parcel review writes to the collection’s separate review store. Appearance, the parcel index, and the WebView profile use a cache outside the collection. Override its location with `--cache`. Optional annotation and advanced editing controls require a separately installed compatible Python editor and its runtime. Set `ATLAS_EDITOR_ROOT` only for a trusted installation belonging to the selected collection.

Link parcels supports review status, duplicate checks, corrections and predecessor or successor links. PDF import appears when the trusted editor supplies compatible intake modules under `scripts/` and an OCR bundle under `ocr/` with PyMuPDF and `tessdata/eng.traineddata`. Preview a PDF and verify its attributes before saving.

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
