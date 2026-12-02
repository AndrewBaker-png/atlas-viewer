"""Read a selected PDF or commit its reviewed attributes using Python Atlas intake."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from types import SimpleNamespace


def attributes(filename, pages):
    from easement_discovery import extract_page_references

    names = json.loads(os.environ["ATLAS_COUNTIES"])
    options = "|".join(re.escape(name) for name in names) or "(?!)"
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

    for page, method, text, dpi, version in pages:
        for field, matches in extract_page_references(text)["identifier_evidence"].items():
            for match in matches:
                add(field, match["normalized"], page, match["snippet"])
        if page == 1:
            for line in text.splitlines():
                for county in re.finditer(county_pattern, line, re.I):
                    add("county", county[1].title(), page, line.strip()[:180])
                title = re.fullmatch(r"\s*(?:document type\s*[:\-]\s*)?(" + kind_pattern + r")\s*", line, re.I)
                if title:
                    add("label", title[1].capitalize(), page, line.strip())

    stem = Path(filename).stem.replace("_", " ")
    county = re.match(r"^(" + options + r")\b", stem, re.I)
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


def handle():
    installed, bundle, root, database = map(Path, sys.argv[1:5])
    sys.path[:0] = [str(bundle), str(installed / "scripts"), str(installed / ".python_packages")]
    os.environ["TESSDATA_PREFIX"] = str(bundle / "tessdata")
    import atlas_ocr_import as intake

    args = json.loads(sys.stdin.buffer.readline())
    pdf = sys.stdin.buffer.read(intake.MAX_PDF_BYTES + 1)
    index = SimpleNamespace(index_path=database, signature={"run_id": args["run"]})
    digest = hashlib.sha256(pdf).hexdigest()
    filename = args["filename"]
    intake.validate_filename(filename)
    if args["action"] == "preview":
        if not (bundle / "tessdata/eng.traineddata").is_file():
            raise ValueError("The packaged English OCR model is missing. Rebuild Atlas with its ocr folder.")
        count = intake.inspect_pdf(intake._pdf_module(), pdf)
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as con:
            intake._check_collection(con, index)
            duplicate = intake._existing(con, digest)
        if duplicate:
            return duplicate
        pages = intake._extract(pdf, count, lambda done: None)
        suggestions, candidates = attributes(filename, pages)
        return dict(state="ready", pages=count, readings=pages, sha256=digest,
                    suggestions=suggestions, candidates=candidates,
                    methods=[row[1] for row in pages], empty_pages=sum(not row[2].strip() for row in pages))

    if args["action"] != "save" or digest != args["sha256"]:
        raise ValueError("The PDF changed. Preview it again.")
    item = intake._metadata(filename, args["county"], args["recording"], args["label"])
    pages = args["readings"]
    item.update(pages=len(pages), sha256=digest)
    return intake._save(SimpleNamespace(index=index, collection_root=root), item, pdf, pages)


if __name__ == "__main__":
    try:
        result = handle()
    except Exception as exc:
        result = {"error": str(exc)}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=True).encode("ascii"))
