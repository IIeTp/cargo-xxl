"""Bundle the server UI without any private orders, photos or tracking numbers."""
import base64,html,json,re
from pathlib import Path
root=Path(__file__).resolve().parent
app=root/'app'
def read(name):return (app/name).read_text(encoding="utf-8")
core=base64.b64encode((root/'build/cargo.wasm').read_bytes()).decode('ascii')
bridge=(root/'web/delivery.js').read_text().replace('CARGO_WASM_BASE64',core)
theme=(root/'app/theme.css').read_text()
styles=theme+read('cards.css')+'\n.personalItem'+read('freight.css').split('.personalItem',1)[1].split('/* end report */')[0]
brand=(root/'app/parcel.svg').read_text().strip().replace('<svg ','<svg aria-hidden="true" ',1)
favicon=base64.b64encode((root/'app/toolbar.svg').read_bytes()).decode('ascii')
parts={'theme.css':theme,'ocrlicense':html.escape((root/'OCR-LICENSES.txt').read_text()),'brand.svg':brand,'favicon':favicon,'bridge':bridge,'pddlicense':html.escape((root/'PDD-LICENSES.txt').read_text()),'license':html.escape(read('ZXing-LICENSE'),quote=False),
       'freight.js':read('freight.js').replace('PERSONAL_CSS',json.dumps(styles))}
for f in ['card.js','gallery.js','report.js','report.css','report.html','cards.css','waybill.js','waybill-ocr.js','waybill.html','waybill.css','arrivals.js','arrivals.css','loads.js','loads.css','people.js','people.html','people.css','orders.html','orders.js','order-filters.js','pdd-json.js','dewu.js','import.html','import.css','import.js','scan.html','freight.html','bank.html','layout.css','components.css','phone.css','freight.css','orders.css','gallery.css','statement.css','statement.js','bank.js','storage.js','recipients.js','reader.min.js','scan.js']:
    parts[f]=read(f)
for f in ['refund.js','refund.css','refund.html','remove.js','remove.css','remove.html','parcels.js','gate.js','account.js','manual.js','manual.css','manual.html','updates.js','access.css','access.html']:
    parts[f]=read(f).replace('{{brand.svg}}',brand)
parts['uifont']=base64.b64encode((app/'AdwaitaSans-UI.woff2').read_bytes()).decode('ascii')
parts['fontlicense']=read('AdwaitaSans-LICENSE')
parts['bank.html']=parts['bank.html'].replace('<div id="pdfPreview"></div>',read('statement.html'))
template=read('view.html')
page=re.sub(r'\{\{([a-z0-9.-]+)\}\}',lambda m:parts[m[1]],template)
if page.lower().count('</script>')!=template.lower().count('</script>'): raise ValueError('Unexpected script tag')
(root/'public').mkdir(exist_ok=True)
(root/'public/index.html').write_bytes(page.encode())
print('HTML',len(page.encode()),'bytes')
