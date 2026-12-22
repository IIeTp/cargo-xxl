def statement_pdf(*lines, inline=False):
    """Make a single-page text statement without a bank file or a PDF library."""
    header=('Account currency: BYN       Balance: 0.00',) if inline else ('Account currency','BYN')
    content='BT /F 10 Tf 30 740 Td 15 TL\n'+''.join(
        f'({line}) Tj T*\n' for line in (*header,*lines))+'ET\n'
    objects=['<< /Type /Catalog /Pages 2 0 R >>',
             '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
             '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R '
             '/Resources << /Font << /F 5 0 R >> >> >>',
             f'<< /Length {len(content)} >>\nstream\n{content}endstream',
             '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>']
    doc='%PDF-1.4\n'
    offsets=[]
    for i,body in enumerate(objects,1):
        offsets.append(len(doc))
        doc+=f'{i} 0 obj\n{body}\nendobj\n'
    xref=len(doc)
    doc+='xref\n0 6\n0000000000 65535 f \n'+''.join(f'{n:010} 00000 n \n' for n in offsets)
    return (doc+f'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n').encode('ascii')
