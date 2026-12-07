"""Extract selected original pages into a corrected exhibit PDF or map image."""
from contextlib import closing
import io
import sys
import pypdfium2 as pdfium


def extract(source, selection, rotation, expand, kind):
    if rotation not in (0, 90, 180, 270) or kind not in ('pdf', 'png'):
        raise ValueError('Invalid export format or rotation.')
    with pdfium.PdfDocument(source) as original:
        pages = []
        for token in selection.split(','):
            first, dash, last = token.strip().partition('-')
            start = int(first)
            end = int(last) if dash else start
            if not 1 <= start <= end <= len(original) or len(pages) + end - start + 1 > 500:
                raise ValueError('Choose up to 500 pages within the original PDF.')
            pages.extend(range(start - 1, end))
        with pdfium.PdfDocument.new() as packet:
            packet.import_pages(original, pages=pages)
            output = io.BytesIO()
            for i in range(len(packet)):
                with closing(packet[i]) as page:
                    if expand:
                        page.set_cropbox(*page.get_mediabox())
                    page.set_rotation((page.get_rotation() + rotation) % 360)
                    if kind == 'png':
                        if len(packet) != 1:
                            raise ValueError('Choose one original page for a map image.')
                        scale = min(300 / 72, 5000 / max(page.get_size()))
                        with closing(page.render(scale=scale)) as bitmap:
                            bitmap.to_pil().save(output, format='PNG')
            if kind == 'pdf':
                packet.save(output)
            return output.getvalue()


if __name__ == '__main__':
    sys.stdout.buffer.write(extract(sys.stdin.buffer.read(), sys.argv[1], int(sys.argv[2]),
                                    sys.argv[3] == '1', sys.argv[4]))
