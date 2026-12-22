# @saip/knowledge-parsers

First-party `document-processor` contributions for the inference gateway. They complement the core
markdown/code/JSONL/PDF/DOCX processors with structured-config, markup, extra-language, image and
binary processors so every tracked repository file can be ingested without silent skips.

- Structured JSON is parsed and normalized; YAML/TOML and markup/text formats preserve every byte of
  prose with a language marker.
- Images are stored as binary assets (`assets/<name>`) with a textual descriptor/placeholder, and SVG
  keeps its markup in the training text.
- The final fallback inspects the bytes: valid text is retained as text; binary content is preserved
  as an asset with a descriptor rather than decoded as UTF-8.

The package registers through the standard extension manifest (`saip.inference`) and is loaded by the
inference gateway at boot. It never downloads content or runs installs.
