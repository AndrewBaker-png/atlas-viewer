"""Open the selected record in the original Atlas editing workspace."""
import ctypes
import json
from pathlib import Path
import site
import sys
import time


def main():
    root, database, kind, record, task = sys.argv[1:]
    root = Path(root)
    sys.path.insert(0, str(root / "scripts"))
    site.addsitedir(str(root / ".python_packages"))
    from collection_start_menu import inspect_collection, launch_confirmed
    from easement_desktop_app import run_app

    def start():
        selected = inspect_collection(database, project_root=root)
        return launch_confirmed(selected, project_root=root, open_browser=False, desktop=True)

    control = {
        ("doc", "review"): "document-review",
        ("map", "review"): "map-review",
    }[(kind, task)]
    route = "#" + kind + "=" + record
    # Wait for the record-bound control, including when a large PDF opens slowly.
    def focus(app):
        window = app.main
        window.evaluate_js("location.hash = " + json.dumps(route) + "; true")
        script = """
          (() => {
            const record = typeof state === 'undefined' ? null : state.%s;
            const control = document.getElementById(%s);
            if (location.hash !== %s || String(record?.id) !== %s ||
                !control || control.disabled || control.hidden) return false;
            control.click();
            return true;
          })()
        """ % ("selected" if kind == "doc" else "selectedMap",
               json.dumps(control), json.dumps(route), json.dumps(record))
        for _ in range(600):
            if window not in app.windows:
                return
            try:
                if window.evaluate_js(script):
                    return
            except Exception:
                pass
            time.sleep(0.1)
        if window in app.windows:
            app.show_error(window, "Atlas could not open the requested control for this record.")

    run_app(startup_loader=start, after_start=focus)


try:
    main()
except Exception as exc:
    ctypes.windll.user32.MessageBoxW(None, str(exc), "Atlas reader", 0x10)
