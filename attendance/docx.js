// Builds a small Word (.docx) file in the browser: paragraphs and bordered tables.
function makeDocx(blocks) {
  const xml = s => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\ud800-\udfff￾￿]/gu, '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const para = (text, bold, size) => `<w:p><w:r><w:rPr>${bold ? '<w:b/>' : ''}<w:sz w:val="${size || 22}"/></w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
  const widths = [900, 5000, 3100];
  const table = rows => `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders>${['top','left','bottom','right','insideH','insideV'].map(s => `<w:${s} w:val="single" w:sz="4" w:color="808080"/>`).join('')}</w:tblBorders></w:tblPr><w:tblGrid>${widths.map(w => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.map((r, i) => `<w:tr>${i ? '' : '<w:trPr><w:tblHeader/></w:trPr>'}${r.map((c, j) => `<w:tc><w:tcPr><w:tcW w:w="${widths[j]}" w:type="dxa"/></w:tcPr>${para(c, !i, 20)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const files = [
    ['[Content_Types].xml', head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', head + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + blocks.map(b => b.table ? table(b.table) : para(b.text, b.bold, b.size)).join('') + '<w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:right="1200" w:bottom="1200" w:left="1200"/></w:sectPr></w:body></w:document>']
  ];
  // Uncompressed ZIP container
  const enc = new TextEncoder();
  const crc = d => { let c = -1; for (const b of d) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return (c ^ -1) >>> 0; };
  const rec = fields => { const out = []; for (const [v, n] of fields) for (let i = 0; i < n; i++) out.push((v >>> (8 * i)) & 255); return new Uint8Array(out); };
  const parts = [], central = []; let offset = 0;
  for (const [name, content] of files) {
    const n = enc.encode(name), d = enc.encode(content);
    const common = [[20,2],[0x800,2],[0,2],[0,2],[0x21,2],[crc(d),4],[d.length,4],[d.length,4],[n.length,2],[0,2]];
    parts.push(rec([[0x04034b50,4], ...common]), n, d);
    central.push(rec([[0x02014b50,4],[20,2], ...common, [0,2],[0,2],[0,2],[0,4],[offset,4]]), n);
    offset += 30 + n.length + d.length;
  }
  const size = central.reduce((s, x) => s + x.length, 0);
  const end = rec([[0x06054b50,4],[0,2],[0,2],[files.length,2],[files.length,2],[size,4],[offset,4],[0,2]]);
  return new Blob([...parts, ...central, end], {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
}
