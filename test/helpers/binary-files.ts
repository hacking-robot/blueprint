/**
 * Small files of the types a document may have whose file is not text, built
 * for the tests. They hold the least a reader of the type needs to see: a PDF
 * is known by its first line, and an Office file is a ZIP whose first entry
 * is `[Content_Types].xml`, which names the main part, and whose folders say
 * which of the three it is.
 */

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** A ZIP with its entries stored, not compressed. */
function zipOf(entries: Record<string, string>) {
  const enc = new TextEncoder()
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = enc.encode(name)
    const data = enc.encode(text)
    const crc = crc32(data)
    const head = new Uint8Array(30 + nameBytes.length)
    const h = new DataView(head.buffer)
    h.setUint32(0, 0x04034b50, true)
    h.setUint16(4, 20, true)
    h.setUint16(12, 0x21, true)
    h.setUint32(14, crc, true)
    h.setUint32(18, data.length, true)
    h.setUint32(22, data.length, true)
    h.setUint16(26, nameBytes.length, true)
    head.set(nameBytes, 30)
    const dir = new Uint8Array(46 + nameBytes.length)
    const d = new DataView(dir.buffer)
    d.setUint32(0, 0x02014b50, true)
    d.setUint16(4, 20, true)
    d.setUint16(6, 20, true)
    d.setUint16(12, 0x21, true)
    d.setUint32(16, crc, true)
    d.setUint32(20, data.length, true)
    d.setUint32(24, data.length, true)
    d.setUint16(28, nameBytes.length, true)
    d.setUint32(42, offset, true)
    dir.set(nameBytes, 46)
    local.push(head, data)
    central.push(dir)
    offset += head.length + data.length
  }
  const directorySize = central.reduce((sum, part) => sum + part.length, 0)
  const end = new Uint8Array(22)
  const e = new DataView(end.buffer)
  e.setUint32(0, 0x06054b50, true)
  e.setUint16(8, central.length, true)
  e.setUint16(10, central.length, true)
  e.setUint32(12, directorySize, true)
  e.setUint32(16, offset, true)
  const all = new Uint8Array(offset + directorySize + 22)
  let at = 0
  for (const part of [...local, ...central, end]) {
    all.set(part, at)
    at += part.length
  }
  return all
}

const TYPES =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
const OF_OFFICE_DOCUMENT = 'application/vnd.openxmlformats-officedocument'

/** A Word document, an Excel workbook or a PowerPoint presentation, with no content of its own. */
export function officeFile(kind: 'docx' | 'xlsx' | 'pptx') {
  // The part that makes the file one of the three, and the type it is declared to have.
  const main: Record<typeof kind, [part: string, contentType: string]> = {
    docx: ['word/document.xml', `${OF_OFFICE_DOCUMENT}.wordprocessingml.document.main+xml`],
    xlsx: ['xl/workbook.xml', `${OF_OFFICE_DOCUMENT}.spreadsheetml.sheet.main+xml`],
    pptx: ['ppt/presentation.xml', `${OF_OFFICE_DOCUMENT}.presentationml.presentation.main+xml`],
  }
  const [part, contentType] = main[kind]
  return zipOf({
    '[Content_Types].xml': `${TYPES}<Override PartName="/${part}" ContentType="${contentType}"/></Types>`,
    [part]: '<empty/>',
  })
}

/** A PDF with one empty page: enough for every reader of the type to call it one. */
export function pdfFile() {
  const stream = 'BT /F1 12 Tf 72 720 Td (A report.) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let text = '%PDF-1.4\n'
  const offsets: number[] = []
  const encoder = new TextEncoder()
  let length = encoder.encode(text).length
  for (const [index, body] of objects.entries()) {
    offsets.push(length)
    const object = `${index + 1} 0 obj\n${body}\nendobj\n`
    text += object
    length += encoder.encode(object).length
  }
  // The table of offsets follows the objects, and `startxref` says where it starts.
  const tableAt = length
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  text += `${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${tableAt}\n%%EOF\n`
  return encoder.encode(text)
}

/** A ZIP that is none of the three: what a file of another kind looks like to the reader of types. */
export function plainZipFile() {
  return zipOf({ 'readme.txt': 'not an office file' })
}

/** The first bytes of a few files a document may never be, for a path that claims otherwise. */
export const hostileFiles = {
  png: () =>
    Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]),
  elf: () => Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  exe: () => new TextEncoder().encode('MZ\u0090\u0000\u0003\u0000\u0000\u0000\u0004'),
} as const
