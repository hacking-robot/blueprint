import { fileTypeFromBuffer } from 'file-type'
import mime from 'mime'
import { assetExtensionOf } from '../../domain/assets'

/**
 * Detects an asset's media type from its bytes and rejects disallowed file
 * types — executables, scripts and HTML/XHTML — regardless of the filename or
 * client-declared Content-Type (prd.md, FR-A2; architecture.md, section 10).
 */

export type AssetTypeResult =
  | { readonly ok: true; readonly contentType: string }
  | { readonly ok: false; readonly reason: string }

/** Extensions always refused regardless of bytes (HTML, active web pages, scripts, executables). */
const DISALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  'html',
  'htm',
  'xhtml',
  'xht',
  'shtml',
  'shtm',
  'mhtml',
  'mht',
  'hta',
  'jsp',
  'asp',
  'aspx',
  'php',
  'phtml',
  'cgi',
  'js',
  'mjs',
  'cjs',
  'vbs',
  'vbe',
  'wsf',
  'wsh',
  'ps1',
  'psm1',
  'psd1',
  'bat',
  'cmd',
  'sh',
  'bash',
  'zsh',
  'csh',
  'ksh',
  'fish',
  'exe',
  'dll',
  'com',
  'scr',
  'pif',
  'msi',
  'msp',
  'mst',
  'elf',
  'so',
  'dylib',
  'bin',
  'out',
  'run',
  'app',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'apk',
  'ipa',
  'jar',
  'war',
  'ear',
  'class',
  'wasm',
  'swf',
  'chm',
  'lnk',
  'iso',
  'cab',
])

/** Binary MIME types detected by `file-type` that Blueprint allows as assets. */
const ALLOWED_BINARY_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/zip',
  'application/gzip',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/flac',
  'audio/mp4',
])

/** Executable/active binary MIME types rejected with a specific security message. */
const EXECUTABLE_MIMES: ReadonlySet<string> = new Set([
  'application/x-elf',
  'application/x-msdownload',
  'application/x-mach-binary',
  'application/wasm',
  'application/java-vm',
  'application/java-archive',
  'application/x-msi',
  'application/x-deb',
  'application/x-rpm',
  'application/x-apple-diskimage',
  'application/x-shockwave-flash',
  'application/vnd.ms-htmlhelp',
  'application/x-sh',
  'application/x-executable',
])

/** Extensions whose files must carry a recognised binary signature rather than plain text. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'bmp',
  'tif',
  'tiff',
  'ico',
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'zip',
  'gz',
  'mp4',
  'webm',
  'mp3',
  'ogg',
  'wav',
  'flac',
  'm4a',
])

/**
 * Explicit mapping for text and diagram asset extensions where `mime` either
 * returns null (`.puml`, `.drawio`, `.excalidraw`) or maps to an unrelated
 * legacy type (`.mmd` -> karaoke, `.dot` -> MS Word).
 */
const TEXT_EXTENSION_MIMES: Readonly<Record<string, string>> = {
  txt: 'text/plain',
  log: 'text/plain',
  mmd: 'text/plain',
  puml: 'text/plain',
  plantuml: 'text/plain',
  dot: 'text/plain',
  gv: 'text/plain',
  sql: 'text/plain',
  proto: 'text/plain',
  graphql: 'text/plain',
  gql: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  conf: 'text/plain',
  cfg: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  excalidraw: 'application/json',
  geojson: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'application/xml',
  drawio: 'application/xml',
  xsd: 'application/xml',
  wsdl: 'application/xml',
  plist: 'application/xml',
}

/** Text-family MIME types allowed via `mime.getType()` fallback. */
const ALLOWED_TEXT_MIMES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/yaml',
  'application/xml',
])

const HTML_ROOT_TAGS: ReadonlySet<string> = new Set([
  'html',
  'head',
  'body',
  'script',
  'iframe',
  'frameset',
  'object',
  'embed',
  'applet',
  'meta',
  'link',
  'style',
])

/** The namespace of XHTML. A root element that declares it as its own is a page. */
const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

const PREFIX_INSPECT_BYTES = 8192

/** Checks raw executable magic numbers directly in addition to `file-type`. */
function rawExecutableKind(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 4) return undefined
  const b0 = bytes[0]
  const b1 = bytes[1]
  const b2 = bytes[2]
  const b3 = bytes[3]
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return 'ELF executable'
  if (b0 === 0x00 && b1 === 0x61 && b2 === 0x73 && b3 === 0x6d) return 'WebAssembly binary'
  // Read as the four bytes, without a sign: each of these magics begins with a byte over 0x7f,
  // and the shift alone made the number negative, so that none of them ever matched (the third
  // review of R1.12).
  const magic = (((b0 ?? 0) << 24) | ((b1 ?? 0) << 16) | ((b2 ?? 0) << 8) | (b3 ?? 0)) >>> 0
  if (
    magic === 0xfeedface ||
    magic === 0xcefaedfe ||
    magic === 0xfeedfacf ||
    magic === 0xcffaedfe ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca
  ) {
    return 'Mach-O or JVM binary'
  }
  return undefined
}

/**
 * Decodes a UTF-16 BOM prefix (up to `PREFIX_INSPECT_BYTES`) to catch UTF-16
 * encoded HTML or shebang scripts before rejecting non-UTF-8 files.
 */
function decodeUtf16Prefix(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 2) return undefined
  const b0 = bytes[0]
  const b1 = bytes[1]
  if (b0 === 0xff && b1 === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2, PREFIX_INSPECT_BYTES))
  }
  if (b0 === 0xfe && b1 === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2, PREFIX_INSPECT_BYTES))
  }
  return undefined
}

/**
 * Inspects a decoded text prefix in linear time (no backtracking regexes) to
 * distinguish HTML/XHTML, shebang scripts and SVG root elements.
 */
function inspectTextMarkup(text: string): 'shebang' | 'html' | 'svg' | 'other' {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (withoutBom.startsWith('#!')) return 'shebang'

  const sample = withoutBom.slice(0, PREFIX_INSPECT_BYTES)
  const lower = sample.toLowerCase()
  let at = 0

  while (at < lower.length) {
    while (at < lower.length && isAsciiWhitespace(lower.charCodeAt(at))) at += 1
    if (at >= lower.length) return 'other'

    if (lower.startsWith('<!--', at)) {
      const end = lower.indexOf('-->', at + 4)
      if (end === -1) return 'other'
      at = end + 3
      continue
    }
    if (lower.startsWith('<?', at)) {
      const end = lower.indexOf('?>', at + 2)
      if (end === -1) return 'other'
      at = end + 2
      continue
    }
    if (lower.startsWith('<!doctype', at)) {
      const afterDoctype = at + '<!doctype'.length
      const end = lower.indexOf('>', afterDoctype)
      const declaration = end === -1 ? lower.slice(afterDoctype) : lower.slice(afterDoctype, end)
      const rootName = declaration.trimStart().split(/[\s[\]/>]/, 1)[0] ?? ''
      if (rootName === 'html') return 'html'
      if (end === -1) return 'other'
      at = end + 1
      continue
    }
    break
  }

  if (lower[at] !== '<') return 'other'
  const rest = lower.slice(at + 1)
  const tagEnd = rest.search(/[\s/>]/)
  const tag = tagEnd === -1 ? rest : rest.slice(0, tagEnd)
  if (HTML_ROOT_TAGS.has(tag)) return 'html'
  // An element that lives in the XHTML namespace is a page, as `<html>` is, an `<svg>` root as any
  // other. Only its own start tag says which namespace that is. The namespace named anywhere else
  // says nothing about the root: in the HTML label that draw.io writes inside a `<foreignObject>`
  // of its SVG export or in the `label` of a table of its file, in a feed beside its root, in a
  // stylesheet bound to a prefix, or in a comment, a doctype or a processing instruction before it.
  // Reading it there refused every SVG export of draw.io (the second review of R1.12), and every
  // XML and every diagram whose first 8 KiB named the namespace (the third review).
  if (namespaceOfRoot(lower, at) === XHTML_NAMESPACE) return 'html'
  return tag === 'svg' ? 'svg' : 'other'
}

/**
 * The namespace of the element whose start tag begins at `at`, as that tag
 * alone declares it: the default namespace when its name has no prefix, and
 * the one bound to its prefix when it has one. `undefined` when the tag
 * declares none for it. `text` is in lower case. Linear in the length of the
 * tag, and a `>` inside a quoted value does not end it.
 */
function namespaceOfRoot(text: string, at: number): string | undefined {
  const end = text.length
  let i = at + 1
  while (i < end && !isAsciiWhitespace(text.charCodeAt(i)) && text[i] !== '>' && text[i] !== '/') {
    i += 1
  }
  const colon = text.indexOf(':', at + 1)
  const prefix = colon !== -1 && colon < i ? text.slice(at + 1, colon) : undefined
  let defaultNamespace: string | undefined
  let ofPrefix: string | undefined
  while (i < end) {
    while (i < end && isAsciiWhitespace(text.charCodeAt(i))) i += 1
    if (i >= end || text[i] === '>') break
    if (text[i] === '/') {
      i += 1
      continue
    }
    // The name of an attribute, up to `=`, a space or the end of the tag.
    const nameStart = i
    while (
      i < end &&
      text[i] !== '=' &&
      !isAsciiWhitespace(text.charCodeAt(i)) &&
      text[i] !== '>'
    ) {
      i += 1
    }
    const name = text.slice(nameStart, i)
    while (i < end && isAsciiWhitespace(text.charCodeAt(i))) i += 1
    if (text[i] !== '=') continue
    i += 1
    while (i < end && isAsciiWhitespace(text.charCodeAt(i))) i += 1
    const quote = text[i]
    let value: string
    if (quote === '"' || quote === "'") {
      const from = i + 1
      let to = from
      while (to < end && text[to] !== quote) to += 1
      value = text.slice(from, to)
      i = to < end ? to + 1 : to
    } else {
      const from = i
      let to = from
      while (to < end && text[to] !== '>' && !isAsciiWhitespace(text.charCodeAt(to))) to += 1
      value = text.slice(from, to)
      i = to
    }
    if (name === 'xmlns') defaultNamespace = value
    else if (prefix !== undefined && name === `xmlns:${prefix}`) ofPrefix = value
  }
  return prefix === undefined ? defaultNamespace : ofPrefix
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c
}

/**
 * Checks whether `bytes` are valid UTF-8 without NUL bytes and returns the
 * inspected prefix. Rejects binary blobs disguised under text extensions.
 */
function decodeUtf8Text(bytes: Uint8Array): string | undefined {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0x00) return undefined
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** Detects the canonical asset MIME type from `bytes` and `name`, refusing disallowed types. */
export async function detectAssetType(bytes: Uint8Array, name: string): Promise<AssetTypeResult> {
  const ext = assetExtensionOf(name)
  if (ext !== undefined && DISALLOWED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `has a disallowed file extension ".${ext}". Executables, scripts and HTML files are not allowed`,
    }
  }

  const rawExec = rawExecutableKind(bytes)
  if (rawExec !== undefined) {
    return {
      ok: false,
      reason: `contains an executable (${rawExec}), which is not allowed`,
    }
  }

  let detected: { ext: string; mime: string } | undefined
  try {
    detected = await fileTypeFromBuffer(bytes)
  } catch {
    detected = undefined
  }

  if (detected !== undefined) {
    if (EXECUTABLE_MIMES.has(detected.mime)) {
      return {
        ok: false,
        reason: `contains a disallowed binary type (${detected.mime}). Executables and active plugins are not allowed`,
      }
    }
    if (detected.mime !== 'application/xml') {
      if (!ALLOWED_BINARY_MIMES.has(detected.mime)) {
        return {
          ok: false,
          reason: `has binary type "${detected.mime}", which is not in the allowed asset types`,
        }
      }
      return { ok: true, contentType: detected.mime }
    }
  }

  const utf16 = decodeUtf16Prefix(bytes)
  if (utf16 !== undefined) {
    const kind = inspectTextMarkup(utf16)
    if (kind === 'html') {
      return { ok: false, reason: 'contains HTML content, which is not allowed' }
    }
    if (kind === 'shebang') {
      return { ok: false, reason: 'contains an executable script (#!), which is not allowed' }
    }
    return {
      ok: false,
      reason: 'is UTF-16 encoded rather than UTF-8 text or a recognised binary asset format',
    }
  }

  const text = decodeUtf8Text(bytes)
  if (text === undefined) {
    return {
      ok: false,
      reason: 'is of no binary type the service recognises, and is not valid UTF-8 text',
    }
  }

  const markup = inspectTextMarkup(text)
  if (markup === 'shebang') {
    return { ok: false, reason: 'contains an executable script (#!), which is not allowed' }
  }
  if (markup === 'html') {
    return { ok: false, reason: 'contains HTML or XHTML content, which is not allowed' }
  }
  if (markup === 'svg') {
    return { ok: true, contentType: 'image/svg+xml' }
  }
  if (ext === 'svg') {
    return { ok: false, reason: 'ends in ".svg", but its bytes are not an SVG document' }
  }
  if (detected?.mime === 'application/xml') {
    return { ok: true, contentType: 'application/xml' }
  }
  if (ext !== undefined && BINARY_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `ends in ".${ext}", but its bytes do not match a recognised binary format`,
    }
  }

  if (ext === undefined) {
    return { ok: true, contentType: 'text/plain' }
  }
  const explicit = TEXT_EXTENSION_MIMES[ext]
  if (explicit !== undefined) {
    return { ok: true, contentType: explicit }
  }
  const byMime = mime.getType(ext)
  if (byMime !== null && ALLOWED_TEXT_MIMES.has(byMime)) {
    return { ok: true, contentType: byMime }
  }
  return {
    ok: false,
    reason: `ends in ".${ext}", which is not an allowed text asset extension`,
  }
}

/**
 * Validates that a rename target `newName` is compatible with the stored
 * `contentType` of an asset (forbids disallowed extensions, and forbids
 * crossing between SVG, binary and text families).
 */
export function validateAssetRenameName(newName: string, contentType: string): string | undefined {
  const ext = assetExtensionOf(newName)
  if (ext !== undefined && DISALLOWED_EXTENSIONS.has(ext)) {
    return `has a disallowed file extension ".${ext}". Executables, scripts and HTML files are not allowed`
  }
  if (contentType === 'image/svg+xml' && ext !== 'svg') {
    return 'must keep the ".svg" extension for an SVG asset'
  }
  if (contentType !== 'image/svg+xml' && ext === 'svg') {
    return 'cannot use the ".svg" extension for a non-SVG asset'
  }
  const isBinary = ALLOWED_BINARY_MIMES.has(contentType)
  if (isBinary && ext !== undefined && !BINARY_EXTENSIONS.has(ext)) {
    return `uses a text extension ".${ext}", which does not match this asset's binary content type (${contentType})`
  }
  if (!isBinary && ext !== undefined && BINARY_EXTENSIONS.has(ext)) {
    return `uses a binary extension ".${ext}", which does not match this asset's text content type (${contentType})`
  }
  return undefined
}
