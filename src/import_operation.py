"""Read a selected PDF or commit its reviewed attributes locally."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys



def attributes(filename, pages):

    names = json.loads(os.environ["ATLAS_COUNTIES"])
    options = "|".join(re.escape(name) for name in names) or r"[A-Za-z][A-Za-z-]*"
    county_pattern = r"\b(" + options + r")\s+County\b"
    kind_pattern = (r"(?:statutory warranty deed|quit\s*claim deed|deed of trust|warranty deed|"
                    r"(?:temporary construction |permanent |utility |access )?easement(?: agreement)?|"
                    r"record of survey|survey|deed)")
    candidates = []
    seen = set()

    def add(field, value, page, excerpt):
        if (field, value, page) not in seen:
            candidates.append(dict(field=field, value=value, page=page, excerpt=excerpt))
            seen.add((field, value, page))

    patterns = {
        "recording": r"(?:recording|instrument|auditor'?s? file|document)",
        "parcel": r"(?:tax parcel|parcel|apn|assessor'?s? account)",
        "project_rw": r"(?:r/w|right.of.way|project)",
    }
    for page, method, text in pages:
        for line in text.splitlines():
            for field, pattern in patterns.items():
                match = re.search(r"\b" + pattern + r"\s*(?:(?:number|no\.?|id)\s*)?[:#\s]+([A-Z]{0,3}\d[\d-]{3,20}[A-Z]{0,4})\b", line, re.I)
                if match:
                    add(field, match[1], page, line.strip()[:180])
        if page == 1:
            for line in text.splitlines():
                for county in re.finditer(county_pattern, line, re.I):
                    add("county", county[1].title(), page, line.strip()[:180])
                title = re.fullmatch(r"\s*(?:document type\s*[:\-]\s*)?(" + kind_pattern + r")\s*", line, re.I)
                if title:
                    add("label", title[1].capitalize(), page, line.strip())

    stem = Path(filename).stem.replace("_", " ")
    county = names and re.match(r"^(" + options + r")\b", stem, re.I)
    kind = re.search(r"\b(" + kind_pattern + r")\b", stem, re.I)
    recording = re.search(r"(?<!\d)(\d{6,18})$", stem)
    for field, match in [("county", county), ("label", kind), ("recording", recording)]:
        if match:
            add(field, match[1].capitalize(), None, filename)

    suggestions = {}
    for field in ("county", "label", "recording"):
        values = {c["value"] for c in candidates if c["field"] == field and c["page"] in (None, 1)}
        if len(values) == 1:
            suggestions[field] = values.pop()
    return suggestions, candidates



SCHEMA = """
CREATE TABLE IF NOT EXISTS atlas_received_documents(id INTEGER PRIMARY KEY,
    recording TEXT, filename TEXT, label TEXT, source_sha256 TEXT UNIQUE,
    archive_path TEXT, page_count INTEGER, county TEXT);
CREATE TABLE IF NOT EXISTS atlas_imported_ocr_pages(id INTEGER PRIMARY KEY,
    document INTEGER, page INTEGER, text TEXT, method TEXT, UNIQUE(document,page));
CREATE VIRTUAL TABLE IF NOT EXISTS atlas_imported_ocr_search USING fts5(text);
"""


def initialize(destination):
    import tempfile
    import uuid
    if destination.exists():
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
        root = Path(staging) / "collection"
        folder = root / "reports/sqlite_review"
        folder.mkdir(parents=True)
        run = str(uuid.uuid4())
        schema = "easement-ocr-database/v1"
        with closing(sqlite3.connect(root / "collection.sqlite")) as db, db:
            db.executescript("""
                CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE documents(id INTEGER PRIMARY KEY, document_id TEXT, county TEXT, source_pdf TEXT);
                CREATE TABLE source_files(path TEXT, sha256 TEXT);
                CREATE TABLE pages(document INTEGER, page TEXT, status TEXT);
            """ + SCHEMA)
            meta = {"schema": schema, "complete": True, "run_id": run, "review_identity": {"id":run}}
            db.executemany("INSERT INTO metadata VALUES (?,?)", [(k,json.dumps(v)) for k,v in meta.items()])
        (folder / "current_input.json").write_text(json.dumps({
            "schema":schema+"/current", "run_id":run, "database_path":"collection.sqlite"}))
        try:
            root.rename(destination)
        except FileExistsError:
            pass


def extract(pdf):
    import pypdfium2 as pdfium
    import tesserocr
    from contextlib import ExitStack

    readings = []
    with pdfium.PdfDocument(pdf) as doc, ExitStack() as resources:
        if not 1 <= len(doc) <= 500:
            raise ValueError("Choose a document with 1 to 500 pages.")
        engine = None
        for i in range(len(doc)):
            with closing(doc[i]) as page, closing(page.get_textpage()) as layer:
                text = layer.get_text_bounded().replace("\x00", "").strip()
                method = "Embedded text"
                # A scanned sheet may also carry a short digital filing stamp.
                images = page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE])
                if not text or (len(text) < 150 and next(images, None) is not None):
                    if engine is None:
                        engine = resources.enter_context(tesserocr.PyTessBaseAPI(
                            path=str(Path(sys.executable).parent / "tessdata"), lang="eng"))
                    scale = min(300 / 72, 4200 / max(page.get_size()))
                    with closing(page.render(scale=scale)) as bitmap:
                        engine.SetImage(bitmap.to_pil().convert("L"))
                        engine.SetSourceResolution(max(70, round(scale * 72)))
                        recognized = engine.GetUTF8Text().strip()
                    engine.Clear()
                    if text and text.casefold() not in recognized.casefold():
                        recognized = text + "\n" + recognized
                    method = "Embedded text + OCR" if text else "English OCR"
                    text = recognized.strip()
                readings.append((i + 1, method, text))
    return readings


def inspect_scan(pdf, args):
    import base64
    import io
    import pypdfium2 as pdfium
    import tesserocr

    number, rotation = args["page"], args["rotation"]
    if rotation not in (0, 90, 180, 270):
        raise ValueError("Choose a quarter-turn rotation.")
    with pdfium.PdfDocument(pdf) as doc:
        if not 1 <= number <= len(doc):
            raise ValueError("Choose a page in the original PDF.")
        with closing(doc[number - 1]) as page:
            if args["expand"]:
                page.set_cropbox(*page.get_mediabox())
            scale = min(300 / 72, 4200 / max(page.get_size()))
            with closing(page.render(scale=scale, rotation=rotation)) as bitmap:
                image = bitmap.to_pil().convert("L")
    with tesserocr.PyTessBaseAPI(path=str(Path(sys.executable).parent / "tessdata"), lang="eng") as engine:
        engine.SetImage(image)
        engine.SetSourceResolution(max(70, round(scale * 72)))
        text = engine.GetUTF8Text().strip()
    image.thumbnail((1000, 1000))
    preview = io.BytesIO()
    image.save(preview, format="PNG")
    return {"text": text, "image": base64.b64encode(preview.getvalue()).decode("ascii")}


def duplicate(db, digest):
    for sql in (
        "SELECT id FROM atlas_received_documents WHERE source_sha256=?",
        "SELECT d.id FROM documents d JOIN source_files s ON d.source_pdf=s.path WHERE s.sha256=?",
    ):
        row = db.execute(sql, (digest,)).fetchone()
        if row:
            return {"state":"duplicate", "document":row[0]}


def handle():
    root, database = map(Path, sys.argv[1:3])
    args = json.loads(sys.stdin.buffer.readline())
    pdf = sys.stdin.buffer.read()
    digest = hashlib.sha256(pdf).hexdigest()
    filename = Path(args["filename"]).name
    if not filename.lower().endswith(".pdf"):
        raise ValueError("Choose a PDF file.")
    if args["action"] == "inspect":
        return inspect_scan(pdf, args)
    saving = args["action"] == "save"
    mode = "rw" if saving else "ro"
    with closing(sqlite3.connect(database.as_uri() + "?mode=" + mode, uri=True)) as db, db:
        if saving:
            db.execute("BEGIN IMMEDIATE")
        run = json.loads(db.execute("SELECT value FROM metadata WHERE key='run_id'").fetchone()[0])
        if run != args["run"]:
            raise ValueError("Collection changed. Preview the document again.")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='atlas_received_documents'").fetchone():
            raise ValueError("Use the personal collection for PDF import.")
        existing = duplicate(db, digest)
        if existing:
            return existing
        if not saving:
            pages = extract(pdf)
            suggestions, candidates = attributes(filename, pages)
            return dict(state="ready", pages=len(pages), readings=pages, sha256=digest,
                        suggestions=suggestions, candidates=candidates,
                        methods=[row[1] for row in pages], empty_pages=sum(not row[2] for row in pages))
        county, label, recording = (args[key].strip() for key in ("county","label","recording"))
        if (not county or not label or len(county.encode()) > 100 or len(label)>100 or len(recording)>100
                or not all(c.isalnum() or c in " -'" for c in county) or digest != args["sha256"]):
            raise ValueError("Check the county, document type and recording number.")
        pages = args["readings"]
        record = db.execute("""SELECT max(1000000000,coalesce((SELECT max(id) FROM documents),0),
            coalesce((SELECT max(id) FROM atlas_received_documents),0))+1""").fetchone()[0]
        archive = digest + ".pdf"
        db.execute("""INSERT INTO atlas_received_documents
            (id,recording,filename,label,source_sha256,archive_path,page_count,county)
            VALUES (?,?,?,?,?,?,?,?)""",(record,recording,filename,label,digest,archive,len(pages),county))
        for number, method, text in pages:
            row = db.execute("INSERT INTO atlas_imported_ocr_pages(document,page,text,method) VALUES (?,?,?,?)",
                             (record,number,text,method))
            db.execute("INSERT INTO atlas_imported_ocr_search(rowid,text) VALUES (?,?)",(row.lastrowid,text))
        path = root / "source_pdfs/received" / county / archive
        if not path.resolve().is_relative_to(root.resolve()):
            raise ValueError("Invalid archive location.")
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists():
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                raise ValueError("Archive hash mismatch.")
        else:
            import tempfile
            with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
                pending = Path(tmp) / archive
                pending.write_bytes(pdf)
                pending.rename(path)
        db.commit()
        return {"state":"imported", "document": record}


if __name__ == "__main__":
    if sys.argv[1] == "--init":
        initialize(Path(sys.argv[2]))
    else:
        try:
            print(json.dumps(handle()))
        except Exception as error:
            print(json.dumps({"error":str(error)}))
