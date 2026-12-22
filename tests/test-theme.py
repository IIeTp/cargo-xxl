"""Catch visual drift between the app, report and extension without a browser dependency."""
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
extension = root/'app'
theme = (extension/'theme.css').read_text().strip()
assert theme in (root/'public/index.html').read_text()
# Main text, muted labels, CTA, status colors and keyboard rings on their actual surfaces.
colors = dict(re.findall(r'--([\w-]+):\s*#([0-9a-f]{3,6});',theme))
def luminance(name):
    value = colors[name]
    if len(value)==3:
        value = ''.join(c*2 for c in value)
    channels = [v/255 for v in bytes.fromhex(value)]
    linear = [v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4 for v in channels]
    return sum(v*w for v,w in zip(linear,(.2126,.7152,.0722)))

def check(a,b,minimum=4.5):
    low,high=sorted([luminance(a),luminance(b)])
    ratio=(high+.05)/(low+.05)
    assert ratio>=minimum, (a,b,ratio)

for surface in ['surface','paper','soft']:
    for text in ['ink','muted','accent','ok','alert']:
        check(text,surface)
    check('focus',surface,3)
for text in ['ok','alert','pending','warning']:
    check(text,text+'-soft')
check('accent-strong','tint')
check('accent','tint-hover')
check('inverse-muted','inverse')
print('PASS: Cargo XXL theme, text contrast and keyboard focus colors.')
