"""Create a fictional Atlas collection using only Python's standard library."""

import argparse
import hashlib
import json
import sqlite3
import struct
import tempfile
import zlib
from pathlib import Path


def write(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def manifest(root, name, data):
    write(root, name, json.dumps(data, indent=2).encode())


def example_pdf(text):
    # Draw a fictional exhibit in PDF coordinates with the same courses as the OCR.
    commands = [
        "0.19 0.12 0.27 rg 0 550 520 70 re f",
        "1 g BT /F1 23 Tf 32 577 Td (Meadow Lane   /   Lot 01) Tj ET",
        "BT /F1 11 Tf 407 580 Td (EXHIBIT A) Tj ET",
        "0.96 0.96 0.97 rg 32 253 456 264 re f",
        "0.84 G 0.6 w",
        *[f"{x} 253 m {x} 517 l S" for x in range(44, 489, 24)],
        *[f"32 {y} m 488 {y} l S" for y in range(265, 518, 24)],
        "0.84 0.91 0.88 rg 0.09 0.35 0.31 RG 2 w 131 318 240 160 re B",
        "0.1 0.23 0.21 rg BT /F1 18 Tf 216 401 Td (LOT 01) Tj ET",
        "BT /F1 13 Tf 213 378 Td (9,600 sq ft) Tj ET",
        "BT /F1 13 Tf 229 486 Td (120 ft) Tj ET",
        "BT /F1 13 Tf 380 394 Td (80 ft) Tj ET",
        "445 466 m 436 436 l 445 442 l 454 436 l h f",
        "BT /F1 13 Tf 440 475 Td (N) Tj ET",
        "0.19 0.12 0.27 rg 126 313 10 10 re f",
        "BT /F1 12 Tf 116 296 Td (POB) Tj ET",
        "BT /F1 13 Tf 201 270 Td (MEADOW LANE) Tj ET",
        "BT /F1 18 Tf 32 215 Td (Boundary description) Tj ET",
        *[f"BT /F1 14 Tf 32 {186 - i * 21} Td ({line}) Tj ET"
          for i, line in enumerate(text.splitlines())],
        "0.4 g BT /F1 11 Tf 32 24 Td (FICTIONAL EXAMPLE     /     FOR DEMONSTRATION ONLY) Tj ET",
    ]
    stream = ("\n".join(commands) + "\n").encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 520 620] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"endstream",
    ]
    data = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(data)
    data.extend(f"xref\n0 6\n0000000000 65535 f \n".encode())
    for offset in offsets:
        data.extend(f"{offset:010d} 00000 n \n".encode())
    data.extend(f"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(data)


def example_sheet():
    def chunk(kind, contents):
        return (struct.pack(">I", len(contents)) + kind + contents
                + struct.pack(">I", zlib.crc32(kind + contents)))

    # A small fictional grid with a single highlighted plot.
    pixels = bytearray()
    for y in range(96):
        pixels.append(0)
        for x in range(160):
            if x % 32 < 2 or y % 32 < 2:
                pixels.extend((78, 72, 83))
            elif 64 < x < 96 and 32 < y < 64:
                pixels.extend((176, 149, 197))
            else:
                pixels.extend((239, 236, 231))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 160, 96, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))


def create(root):
    county = "Example"
    run = "example-run"
    record = 1_000_000_001
    filename = "Plot_001.pdf"
    source = f"source_pdfs/received/{county}/{filename}"
    text = ("Fictional survey of plot 0000000001.\n"
            "Beginning at the southwest corner of Lot 01,\n"
            "thence north 80 feet,\n"
            "thence east 120 feet,\n"
            "thence south 80 feet,\n"
            "thence west 120 feet to the point of beginning.")
    source_hash = write(root, source, example_pdf(text))
    database = "collection.sqlite"
    with sqlite3.connect(root / database) as db:
        db.executescript("""
            CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE documents(id INTEGER PRIMARY KEY, document_id TEXT, county TEXT, source_pdf TEXT);
            CREATE TABLE source_files(path TEXT, sha256 TEXT);
            CREATE TABLE pages(document INTEGER, page TEXT, status TEXT);
            CREATE TABLE atlas_received_documents(id INTEGER PRIMARY KEY, recording TEXT, filename TEXT,
                label TEXT, source_sha256 TEXT, archive_path TEXT, page_count INTEGER, county TEXT);
            CREATE TABLE atlas_imported_ocr_pages(id INTEGER PRIMARY KEY, document INTEGER,
                page INTEGER, text TEXT, method TEXT);
        """)
        metadata = {"schema": "easement-ocr-database/v1", "complete": True,
                    "run_id": run, "review_identity": {"name": "Example collection"}}
        db.executemany("INSERT INTO metadata VALUES (?,?)", [(k, json.dumps(v)) for k, v in metadata.items()])
        db.execute("INSERT INTO atlas_received_documents VALUES (?,?,?,?,?,?,?,?)",
                   (record, "001", filename, "Survey", source_hash, filename, 1, county))
        db.execute("INSERT INTO atlas_imported_ocr_pages VALUES (1,?,1,?,?)", (record, text, "embedded"))
        db.execute("CREATE VIRTUAL TABLE atlas_imported_ocr_search USING fts5(text)")
        db.execute("INSERT INTO atlas_imported_ocr_search(rowid,text) VALUES (1,?)", (text,))
    db.close()
    manifest(root, "reports/sqlite_review/current_input.json", {
        "schema": "easement-ocr-database/v1/current", "database_path": database, "run_id": run})
    sheet = "maps/example-grid.png"
    sheet_hash = write(root, "maps_archive/" + sheet, example_sheet())
    manifest(root, "maps_archive/manifest.json", {"schema": "easement-full-map-archive/v1", "exports": [{
        "archive_path": sheet, "png_sha256": sheet_hash, "source_pdf": source, "source_sha256": source_hash,
        "county": county, "recording_number": "001", "original_pdf_pages": [1], "review_status": "map_candidate",
        "width_px": 160, "height_px": 96}]})
    report = "reports/parcel_collection/"
    manifest(root, report + "snapshot.json", {"run_id": run})
    manifest(root, report + "supported_links.json", [])
    ids = {"document": "example-received-" + source_hash, "map": hashlib.sha256(sheet.encode()).hexdigest()[:24]}
    manifest(root, report + "review_queue.json", [
        {"kind": kind, "id": key, "county": county, "recording": "001", "atlas_document": record,
         "reasons": ["Verify the fictional parcel reference"], "candidates": []} for kind, key in ids.items()])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    destination = parser.parse_args().destination.resolve()
    if destination.exists():
        parser.exit(1, f"Choose a new directory. {destination} already exists.\n")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
        collection = Path(staging) / "collection"
        collection.mkdir()
        create(collection)
        collection.rename(destination)
    print(f"Created {destination}")
