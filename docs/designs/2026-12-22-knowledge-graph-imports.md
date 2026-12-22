# Knowledge imports, typed parsers and graph index

## Goal

Real repository and arxiv knowledge must enter durable collections as *all* tracked content, not a
hand-filtered subset, and must remain reconstructable when a short-context training job splits it
into chunks. Images are part of the corpus, not incidental UI assets.

## Pipeline

1. **Source capture** — `githubCloneSource` clones a public repository shallowly and lists every
   tracked file. No extension allowlist is applied unless the deployment explicitly supplies one.
   `arxivSource` records the search's `opensearch:totalResults`; date-bounded saved searches use
   `from_date`/`to_date`, and a response that returns fewer papers than the reported total records
   an `arxiv_result_truncated` error instead of silently presenting a partial corpus as complete.
2. **Typed processors** — core processors remain markdown/code/JSONL/PDF/DOCX. The first-party
   `@saip/knowledge-parsers` extension contributes JSON, YAML/TOML/config, markup, extra code
   languages/names, plain text, images/SVG and a repository-only binary/text fallback. Each
   contribution is a standard `document-processor` extension contribution. PDF extracts embedded
   images with `unpdf` and DOCX extracts embedded images through Mammoth; both keep placeholders in
   the intermediate text and store the binary bytes as assets. Repository images and binary files
   follow the same asset path.
3. **Durable document artifacts** — per document: `source<ext>` (exact bytes), `processed.md`
   (training text), `assets/<name>` (preserved binary assets, when present), `structure.json`
   (document graph), and `manifest.json` (source/hash/revision/processor/assets). A repository
   path is a distinct training item even when another path has identical bytes; the same path and
   bytes still deduplicate on repeat sync.
4. **Document graph** — `structure.json` v2 contains document, heading/symbol, reference and asset
   nodes plus `contains`/`references`/`imports`/`asset` edges and parsed link records. Markdown
   headings and links, code symbols/imports, and asset placeholders carry character ranges.
5. **Collection graph index** — after a sync (and after single-document mutation) the gateway joins
   member structure graphs into `collections/<name>/graph.json`: document nodes, sections/symbols,
   asset nodes, resolved cross-document markdown links and code imports, and explicit external
   nodes for unresolved links. `GET /v1/data/collections/:name/graph` exposes it; collection status
   carries its summary.
6. **Graph-aware chunking** — the structure-aware chunker accepts any document graph. When a
   strategy opts into `params.graph_context: true`, each knowledge row is prefixed with a compact
   graph envelope naming document/source, chunk position, section path, previous/next chunk ids,
   overlapping image assets and links. The chunk body remains untouched, so byte-exact reassembly
   still holds.

## Scope and limits

- Image bytes are preserved and linked, not decoded into a vision training signal: the current
  engineer base model is text-only. SVG markup and image descriptors remain in the text.
- OCR for scanned PDFs remains an optional `PdfOcrBackend`; a text-less repository PDF is retained
  with a placeholder instead of silently dropping the tracked file.
- The collection graph records unresolved references as external nodes; resolution is path-based
  within the collection and is not a semantic entity-resolution service.
