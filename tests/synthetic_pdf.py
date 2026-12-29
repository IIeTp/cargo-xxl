def statement_pdf(*lines, inline=False):
    """Make a paginated text statement without a bank file or a PDF library."""
    header=('Account currency: BYN       Balance: 0.00',) if inline else ('Account currency','BYN')
    pages=[lines[i:i+46] for i in range(0,len(lines),46)] or [()]
    kids=' '.join(f'{4+i*2} 0 R' for i in range(len(pages)))
    objects=['<< /Type /Catalog /Pages 2 0 R >>',
             f'<< /Type /Pages /Count {len(pages)} /Kids [{kids}] >>',
             '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>']
    for page in pages:
        content='BT /F 10 Tf 30 740 Td 15 TL\n'+''.join(
            f'({line}) Tj T*\n' for line in (*header,*page))+'ET\n'
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {len(objects)+2} 0 R '
                       '/Resources << /Font << /F 3 0 R >> >> >>')
        objects.append(f'<< /Length {len(content)} >>\nstream\n{content}endstream')
    doc='%PDF-1.4\n'
    offsets=[]
    for i,body in enumerate(objects,1):
        offsets.append(len(doc))
        doc+=f'{i} 0 obj\n{body}\nendobj\n'
    xref=len(doc)
    size=len(objects)+1
    doc+=f'xref\n0 {size}\n0000000000 65535 f \n'+''.join(f'{n:010} 00000 n \n' for n in offsets)
    return (doc+f'trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n').encode('ascii')
