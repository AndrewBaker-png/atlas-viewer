"""Run one original Atlas annotation operation against the selected database."""
import json
from pathlib import Path
import site
import sys


def handle():
    root = Path(sys.argv[1])
    sys.path.insert(0, str(root / "scripts"))
    site.addsitedir(str(root / ".python_packages"))
    from atlas_connections import Connections
    from atlas_document_annotations import DocumentAnnotations
    from atlas_map_annotations import MapAnnotations
    from easement_csv_viewer import SQLiteReview
    from easement_documents import DocumentsLibrary
    from easement_map_library import MapLibrary
    from easement_viewing_pdfs import PDFViewingCatalog

    op, params, body = json.load(sys.stdin.buffer)
    index = SQLiteReview(Path(sys.argv[2]))
    docs = DocumentsLibrary(index, PDFViewingCatalog(index))
    collection = Connections(None, index).collection
    if op.startswith("document-"):
        store = DocumentAnnotations(docs, collection)
    else:
        store = MapAnnotations(MapLibrary(docs, root / "maps_archive"), collection)
    item = params.get("id")
    revision = int(params["revision"]) if "revision" in params else None
    if op.endswith("-annotations-save"):
        result = store.save(body)
    elif op.endswith("-annotations"):
        result = store.get(item, revision)
    elif op == "document-annotation-image":
        return "image/png", "", store.source(item)[1]
    elif op.endswith("-annotated-png"):
        name, data = store.export_png(item, revision)
        return "image/png", name, data
    elif op == "document-annotated-pdf":
        name, data = store.export_pdf(int(item))
        return "application/pdf", name, data
    else:
        raise ValueError("Unknown annotation operation")
    return "application/json", "", json.dumps(result).encode()


try:
    mime, name, data = handle()
    status = 200
except Exception as exc:
    status = 409 if type(exc).__name__ == "AnnotationConflict" else 422
    mime, name, data = "application/json", "", json.dumps({"error": str(exc)}).encode()
out = sys.stdout.buffer
out.write(json.dumps([status, mime, name]).encode() + b"\n")
out.write(data)
