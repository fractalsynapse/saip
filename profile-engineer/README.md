# @saip/profile-engineer

First-party SAIP extension package declaring the `engineer` model profile.

It contributes:

- three strategy legs — `engineer-knowledge` (`knowledge_embedding`), `engineer-behavior`
  (`corrective_sft`) and `engineer-preference` (`weighted_kto`, with
  `include_improved_response: true` so reaction reviews can add a desirable improved example) —
  compiled into the `engineer` profile composite;
- three held-out benchmark suite declarations attached to those legs (`knowledge-eval`,
  `behavior-eval`, `preference-eval` over the evaluation collections);
- two review tasks (`engineer-success` and `engineer-reaction`) using prompt/schema v2.

The deployment's `saip.yaml` owns the collections these definitions reference:

| Collection | Kind | Used by |
|------------|------|---------|
| `machine-learning` | knowledge | knowledge leg (merged arxiv searches and uploads) |
| `fractalsynapse-projects` | knowledge | knowledge leg (project repositories) |
| `engineer-sessions` | sessions | behavior and preference legs |
| `engineer-feedback` | feedback | behavior and preference legs; both review tasks |
| `engineer-knowledge-eval` | knowledge (evaluation) | `engineer-knowledge-suite` |
| `engineer-sessions-eval` | sessions (evaluation) | `engineer-behavior-suite`, `engineer-preference-suite` |
| `engineer-feedback-eval` | feedback (evaluation) | `engineer-behavior-suite`, `engineer-preference-suite` |

Repository URLs, arxiv saved searches and upload settings remain deployment data under the named
knowledge collection. Install this package under the controlled extension root
(`SAIP_EXTENSIONS_DIR`, or `.saip/extensions` beside the active config) and list it under
`extensions:` in `saip.yaml`; boot loads only packages named there.

The package declares `@saip/extensions` as a peer dependency and `saip.apiVersion: 1`. Its
`saip.definitions` entry exports the plain definition contributions consumed by the gateway loaders.
