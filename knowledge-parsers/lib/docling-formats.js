/**
 * Extension mapping for the pinned Docling runtime (docling-serve 1.43.0 /
 * docling 2.159.0). The authoritative source is the runtime's InputFormat and
 * FormatToExtensions tables; keep this file in sync when the pinned image moves.
 *
 * Generic containers with ambiguous formats stay with the local parsers unless
 * the suffix identifies a Docling format unambiguously:
 *   - `.json` is not assumed to be a DoclingDocument; use `.docling.json`.
 *   - `.xml` is not assumed to be JATS/XBRL/USPTO/DocLang; use `.jats`, `.nxml`,
 *     `.xbrl`, `.dclg`, `.dclg.xml` or `.uspto.xml`.
 *   - generic `.tar.gz`/`.xml.gz` are not assumed to be METS/MediaWiki; use
 *     `.mets.tar.gz`, `.wiki.gz` or `.wikitext.gz`.
 */

/** Longest suffixes first; checked against the lower-cased source path. */
const SPECIAL_SUFFIX_FORMATS = [
  ['.docling.json', 'json_docling'],
  ['.dclg.xml', 'xml_doclang'],
  ['.uspto.xml', 'xml_uspto'],
  ['.mets.tar.gz', 'mets_gbs'],
  ['.wikitext.gz', 'mediawiki'],
  ['.wiki.gz', 'mediawiki'],
]

/** Extension (without dot, lower case) -> Docling InputFormat value. */
export const DOCLING_EXTENSION_FORMATS = {
  // Word / Office
  docx: 'docx', dotx: 'docx', docm: 'docx', dotm: 'docx',
  doc: 'doc', dot: 'doc',
  rtf: 'rtf',
  pptx: 'pptx', potx: 'pptx', ppsx: 'pptx', pptm: 'pptx', potm: 'pptx', ppsm: 'pptx',
  ppt: 'ppt', pot: 'ppt', pps: 'ppt',
  xlsx: 'xlsx', xlsm: 'xlsx', xltx: 'xlsx', xltm: 'xlsx',
  xls: 'xls', xlt: 'xls',
  odt: 'odt', ott: 'odt',
  ods: 'ods', ots: 'ods',
  odp: 'odp', otp: 'odp',
  // PDF
  pdf: 'pdf',
  // Markup / structured documents. Plain text and logs (.txt/.text/.log) are local formats.
  md: 'md', markdown: 'md', qmd: 'md', rmd: 'md',
  html: 'html', htm: 'html', xhtml: 'html',
  mhtml: 'mhtml', mht: 'mhtml',
  adoc: 'asciidoc', asciidoc: 'asciidoc', asc: 'asciidoc',
  csv: 'csv',
  vtt: 'vtt',
  tex: 'latex', latex: 'latex',
  // Images
  jpg: 'image', jpeg: 'image', png: 'image', tif: 'image', tiff: 'image',
  bmp: 'image', webp: 'image', gif: 'image',
  // XML document families with unambiguous extensions
  jats: 'xml_jats', nxml: 'xml_jats',
  xbrl: 'xml_xbrl',
  dclg: 'xml_doclang',
  dclx: 'dclx',
  wiki: 'mediawiki', wikitext: 'mediawiki',
  json_docling: 'json_docling',
  // Audio / video
  wav: 'audio', mp3: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', flac: 'audio',
  mp4: 'video', avi: 'video', mov: 'video', mkv: 'video', webm: 'video',
  // Mail / books / iWork / legacy documents
  eml: 'email', msg: 'email',
  epub: 'epub',
  boxnote: 'boxnote',
  pages: 'iwork_pages',
  key: 'iwork_keynote',
  numbers: 'iwork_numbers',
  ebc: 'ebcdic', ebcdic: 'ebcdic',
  afp: 'afp',
  ics: 'calendar', ical: 'calendar', icalendar: 'calendar', ifb: 'calendar',
}

export const DOCLING_FORMAT_VALUES = [...new Set(Object.values(DOCLING_EXTENSION_FORMATS))]

/**
 * Resolve a ProcessMeta-compatible object to a Docling InputFormat value.
 * Returns null for formats Docling does not advertise and for ambiguous
 * generic containers documented above.
 */
export function doclingFormatFor(meta) {
  const source = String(meta?.source ?? '').trim().toLowerCase()
  for (const [suffix, format] of SPECIAL_SUFFIX_FORMATS) {
    if (source.endsWith(suffix)) return format
  }
  let extension = String(meta?.ext ?? '').trim().toLowerCase().replace(/^\.+/, '')
  if (!extension) {
    const match = source.match(/\.([a-z0-9]+)$/)
    extension = match?.[1] ?? ''
  }
  return DOCLING_EXTENSION_FORMATS[extension] ?? null
}
