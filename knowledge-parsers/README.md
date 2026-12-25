# @saip/knowledge-parsers

First-party parser and formatter plugins for the inference gateway. `inference.js` is only a
registration manifest; every parser and formatter owns its own plugin file:

- `plugins/parsers/*.js` — one file per document parser (JSON, YAML/TOML, markup, extra code,
  plain text, images, binary fallback, Docling documents). They complement the core parser plugins and
  keep the repository fallback last.
- `plugins/formatters/docling-markdown.js` — formats the Docling V2 response into canonical SAIP
  Markdown: real headings, page-provenance comments, furniture removal, tables/formulas and
  extracted figure assets. It never emits synthetic `# Page N` headings.
- `lib/` — shared text, image, code-language and Docling HTTP helpers.

Docling is the primary document parser whenever `SAIP_DOCLING_BASE_URL` is configured:

- It accepts every layout/document format the pinned Docling runtime advertises: PDF, Office/OpenDocument,
  HTML/MHTML, Markdown, CSV, images, AsciiDoc, LaTeX, VTT, EPUB, email, iWork, supported
  XML families, audio and video. Plain text and logs (`.txt`, `.text`, `.log`) stay on the local
  plain-text processor and are not Docling formats. Extension mapping lives in `lib/docling-formats.js`; generic
  `.json`, `.xml` and `.tar.gz` remain with local parsers unless an explicit Docling suffix is used.
- Without a configured URL, non-PDF formats use local parsers while PDFs fail visibly; when
  configured, conversion failures fail visibly with no fallback.
- `SAIP_DOCLING_VLM_PRESET` defaults to `granite_docling_v2_500m`; set
  `granite_docling_v2_2b` to select the larger open model.

The package registers through the standard extension manifest (`saip.inference`) and is loaded by
the inference gateway at boot. It never downloads content or runs installs.
