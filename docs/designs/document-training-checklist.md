# Document Training System Redesign — Progress Checklist

**Design Doc:** [document-training-system-redesign.md](./document-training-system-redesign.md)  
**Created:** 2026-12-06  
**Last Updated:** 2026-12-06  

---

## Phase 0 — Foundation

Start immediately. All items are independent except 0c depends on 0d.

- [x] **0a:** Close doc-vs-code contract violations (size limits, perDoc manifest claim, OcrBackend diagram, pipeline fan-out description)
- [x] **0b:** Add multipart/form-data binary upload path to `POST /v1/data/documents`
- [x] **0c:** Move `chunk()` out of strategy into pluggable chunker registry driven by `sequence_len`
- [x] **0d:** Wire `chunk_chars` ↔ `sequence_len` validation guard at job acceptance

## Phase 1 — Structure Extraction

Depends on Phase 0c (chunker registry). 1d is independent but needed before Phase 2 & 4.

- [x] **1a:** Emit JSON structure sidecar (`knowledge/<id>/structure.json`) alongside `processed.md`
- [x] **1b:** Markdown heading parser — split on heading depth, build ancestor-chain edges
- [x] **1c:** Frontmatter preservation — parse and store as structured metadata in manifest
- [ ] **1d:** Make `DocProcessor` async + binary-capable; thread registry from config/Cordis

## Phase 2 — Continuous Ingestion (Engineering First)

Depends on Phase 1d (async processor). GitHub and Arxiv are P0.

- [ ] **2a:** GitHub clone ingestion source — full repo clone, auto-tag, auto-declare library
- [ ] **2b:** Arxiv search ingestion source — category/author/query search, PDF download
- [ ] **2c:** Scheduling infrastructure for pull-based ingestion sources
- [ ] **2d:** Incremental processing — diff-based updates, avoid re-processing unchanged content

## Phase 3 — Relational Assembly

3a depends on Phase 1a (structure graph). 3c depends on 2a + 3b.

- [ ] **3a:** Dual-dataset strategy — flat pretrain + assembled-context alpaca from same structure graph
- [ ] **3b:** Nested libraries — `includes[]` with configurable depth limit (default 3), cycle detection
- [ ] **3c:** Repository-as-library convention — remote URL → clone → documents + auto-declared library

## Phase 4 — Domain Processors (Engineering First)

Tree-sitter and repo diffs are P0. Scientist/analyst processors deferred.

- [ ] **4a:** Tree-sitter code parser (TS/Python/Rust) — symbol extraction, containment + import edges
- [ ] **4b:** Repository diff processor — structured change summaries linked to structure graph
- [ ] **4c:** Arxiv paper processor — section hierarchy, abstract, citation references
- [ ] **4d:** Standards/RFC parser — normative/informative sections, cross-references, version history

## Phase 5 — Evaluation

Depends on Phase 3a (dual-dataset) and Phase 4 specialists existing.

- [ ] **5a:** Knowledge recall benchmarks — per-specialist evaluation sets, track improvement over cycles
- [ ] **5b:** Staleness detection — flag libraries where documents exceed domain revision cadence
- [ ] **5c:** Adapter composition patterns — define specialist compositions via weighted linear merge

---

## Summary

| Phase | Items | Status |
|-------|-------|--------|
| 0 — Foundation | 4 | Not started |
| 1 — Structure | 4 | Not started |
| 2 — Ingestion | 4 | Not started |
| 3 — Assembly | 3 | Not started |
| 4 — Processors | 4 | Not started |
| 5 — Evaluation | 3 | Not started |
| **Total** | **22** | **0/22 complete** |
