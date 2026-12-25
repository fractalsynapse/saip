# Changelog — @saip/knowledge-parsers

### Fixed
- **Plain text and logs stay local instead of going to Docling (#523).** Removed `.txt`/`.text` from the Docling extension map, removed `.txt` from `extra-code-processor` ownership, and extended `plain-text-processor` to own `.txt`, `.text` and `.log`.

### Added
- **DocLang output from the Docling parser (#504).** Requested `doclang` alongside derived Markdown/JSON, returned canonical DocLang, and added `renderDocLang` for no-model re-rendering with stored-asset rehydration in Markdown/HTML.
- **Docling all-format input mapping (#502).** Added `lib/docling-formats.js` mirroring the pinned Docling 1.43.0 InputFormat/extension table; the Docling processor now parses all mapped formats and sends the corresponding `from_formats` value. Generic JSON/XML/tar.gz remain local unless an explicit Docling suffix is used.
- **Docling required for PDFs (#489).** Removed `SAIP_PDF_PARSER` modes and PDF.js fallback selection; the `pdf-docling` plugin accepts every PDF and fails visibly when `SAIP_DOCLING_BASE_URL` or the service is unavailable.
- **Docling timeout default (#489).** Raised the default conversion deadline to 30 minutes for 200+ page papers; test covers the default and env override.
- **Named Docling errors for runtime fallback (#489).** `DoclingError` now carries stable failure codes, task id, server message, phase and formatter identity; task failure, timeout, malformed response/result, HTTP failure and unreachable-service cases are distinguishable, and the `pdf-docling` plugin preserves them for auto-mode fallback.
- **One plugin file per parser/formatter and Docling V2 PDF plugins (#489).** `inference.js` is now a thin registration manifest; each existing processor moved into `plugins/parsers/`. Added the `pdf-docling` parser and `docling-markdown` formatter plugins for the Docling V2 service: real headings, tables, LaTeX formulas, page-provenance comments, furniture removal and embedded figure assets, with no synthetic `# Page N` headings.
- **Knowledge imports, typed parsers and graph index (#487).** Repository sync now includes every tracked file by default; the new `@saip/knowledge-parsers` extension covers structured/config/markup/code/image/fallback formats; PDF/DOCX images are preserved as assets; per-document structure graphs and collection graph indexes link docs, sections/symbols, assets and cross-document references; arxiv saved searches support date/size bounds and total-result accounting; knowledge rows can carry graph context for reconstructability.
