"""Make a standalone, offline design gallery from the Actions frontend."""
import base64
from pathlib import Path

here = Path(__file__).resolve().parent
repo = here.parent
out = repo / 'build' / 'design'
out.mkdir(parents=True, exist_ok=True)
reference = (here / 'reference.html').read_text(encoding='utf-8')
board = (here / 'board.html').read_text(encoding='utf-8')
font = base64.b64encode((repo / 'app/AdwaitaSans-UI.woff2').read_bytes()).decode()
brand = (repo / 'app/parcel.svg').read_text(encoding='utf-8')
board = board.replace('UIFONT', font).replace('BRANDSVG', brand)
# Reuse the frozen gallery's synthetic data and image map. There is no DB input.
start = reference.index('<script>const demoData=')
end = reference.index('</script>', start)
fixture = reference[start:end] + (here / 'many.js').read_text(encoding='utf-8') + '</script>'
page = (repo / 'public/index.html').read_text(encoding='utf-8')
scenes = (here / 'scenes.js').read_text(encoding='utf-8')
variants = (here / 'variants.css').read_text(encoding='utf-8')


def replace(before, after):
    global page
    if before not in page:
        raise ValueError(f'Preview integration changed near {before!r}')
    page = page.replace(before, after)


replace("connect-src 'self';", "connect-src 'none';")
replace('<main inert>', '<style>' + variants + '</style><main inert>')
replace('img-src data: blob: https:;', 'img-src data: blob:;')
replace('Сохранено на сервере', 'Демо · Сохранено')
# Serve every marketplace from the same offline fixtures.
start = page.index('function shopPhoto(path,width=0){')
end = page.index('\n}', start) + 2
replace(page[start:end], "function shopPhoto(path){return images[path]||''}")
# Each phone on the board is independent. A standalone preview uses real Back.
replace('const panelHistory=typeof history', 'const panelHistory=window===window.parent&&typeof history')
replace("history.replaceState(null,'','/'+hash)", "history.replaceState(null,'',hash||'#scan')")
replace("flow?'/#arrivals':'/'", "flow?'#arrivals':'#scan'")
replace("'/#statement", "'#statement")
ready = "document.querySelector('main').removeAttribute('inert');"
replace(ready, ready + '\n' + scenes)
page = page.replace('<script>', fixture + '<script>', 1)
recipient = page.replace(fixture, fixture + '<script>' + (here / 'recipient.js').read_text(encoding='utf-8') + '</script>', 1)
for name, text in [('index.html', board), ('app.html', reference), ('live.html', page), ('recipient.html', recipient)]:
    (out / name).write_text(text, encoding='utf-8')
