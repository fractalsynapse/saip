# @saip/knowledge-parsers

First-party parser and formatter plugins for the inference gateway. `inference.js` is only a
registration manifest; every parser and formatter owns its own plugin file:

- `plugins/parsers/*.js` — one file per document parser (JSON, YAML/TOML, markup, extra code,
  plain text, images, binary fallback, Docling PDF). They complement the core parser plugins and
  keep the repository fallback last.
- `plugins/formatters/docling-markdown.js` — formats the Docling V2 response into canonical SAIP
  Markdown: real headings, page-provenance comments, furniture removal, tables/formulas and
  extracted figure assets. It never emits synthetic `# Page N` headings.
- `lib/` — shared text, image, code-language and Docling HTTP helpers.

The Docling PDF parser is selected by deployment configuration, not hard-coded:

- `SAIP_PDF_PARSER=auto` (default) uses Docling when `SAIP_DOCLING_BASE_URL` is set; otherwise the
  built-in PDF.js parser handles PDFs.
- `SAIP_PDF_PARSER=docling` requires the Docling service and fails visibly when it is missing.
- `SAIP_PDF_PARSER=pdfjs` forces the local PDF.js fallback.
- `SAIP_DOCLING_VLM_PRESET` defaults to `granite_docling_v2_500m`; set
  `granite_docling_v2_2b` to select the larger open model.

The package registers through the standard extension manifest (`saip.inference`) and is loaded by
the inference gateway at boot. It never downloads content or runs installs.
