# SAIP experience harness

An isolated [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) container that is part of the
platform rather than a mount of somebody's `~/.dsh`. It is the **experience producer** for the learning loop:
the thing a person actually chats with while SAIP records the session, and whose corrections become the
feedback records the next `corrective_sft` job trains on.

```
dsh (this service)  →  SAIP inference gateway  →  vLLM + adapter aliases
        │                                              │
        └──────── session + feedback records ◄─────────┘
                            │
                    SAIP training gateway → Axolotl → R2 → new adapter version
```

## Files

| Path | Purpose |
|---|---|
| `Dockerfile` | Node 24 + pnpm + pinned `@deepseek-ai/dsh`; creates the profile via the CLI and asserts the config resolves |
| `docker-compose.yml` | the service, its named `dsh-home` volume, and how it reaches the gateway |
| `profile/cordis.patch.yml` | the provider declaration: SAIP's gateway as a model provider whose models **are** the gateway's adapter aliases |

A profile is **not** just a directory with a patch file. `dsh --profile saip` rejected a copied-only patch
with `profile "saip" does not exist`, because a profile is a pnpm workspace — `package.json` carrying a
`dsh.profile.bundles` list, `pnpm-workspace.yaml`, and its own `cordis.yml`.

And it is **not** populated from the npm registry either. The obvious command fails on the published
versions:

> `dsh: installation rejected: Plugin @deepseek-ai/dsh-base@0.0.1-rc.1 is incompatible with dsh 0.2.2-rc.5:
> requirements {"@deepseek-ai/dsh-invariants":"^0.0.1-rc.1"}. Running it may cause crashes or data loss.`

Registry bundle versions have not tracked the CLI's release line. The bundles a profile needs (337 packages,
verified in the installed tree) already ship as dependencies of `@deepseek-ai/dsh` itself, so
`Dockerfile` declares `bundles: ["@deepseek-ai/dsh-base"]` and resolution walks the CLI's own
`node_modules` — one pinned version, no second dependency graph, and no plugin the vendor warns against
installing. pnpm is still enabled via corepack because `dsh plugin` forwards to it for third-party bundles
added later; without it those paths fail with `spawn pnpm ENOENT`.

Each of those facts came from running the command in the built image, not from the docs — which describe the
subcommand but neither its workspace requirements, its pnpm dependency, nor the registry's version skew.

## Bring-up

```sh
docker compose -f inference/docker-compose.yml up -d     # the gateway must be up first
docker compose -f harness/docker-compose.yml build
SAIP_GATEWAY_TOKEN=<your api_tokens value> \
  docker compose -f harness/docker-compose.yml up -d

# a session against the currently promoted coding adapter
docker compose -f harness/docker-compose.yml exec dsh dsh --profile saip -m coding
```

`SAIP_GATEWAY_TOKEN` is required with the shipped configuration: since #225 the gateway is fail-closed, so
an unauthenticated harness gets `401` rather than a silent anonymous fallback. That refusal is the intended
behaviour, not a reason to enable `dev_mode`.

## Why the profile declares every `compat` switch

`profile/cordis.patch.yml` sets `supportsStore`, `supportsDeveloperRole`, `supportsReasoningEffort`,
`supportsUsageInStreaming`, `supportsFinishReason` and `maxTokensField` explicitly, because the pinned
harness warns that leaving them out is unsafe for a private gateway:

> pi-ai decides each of these from the provider id and baseURL when no layer sets it, and a private
> gateway's URL says nothing: for an endpoint it does not recognize the detection answers as though it were
> OpenAI itself, which is wrong for most OpenAI-compatible gateways.

Each value is measured against the running gateway (vLLM 0.31.0 behind it), not inferred from the field
names — see the comments in that file for what proves each one, and which SAIP issue established it.

## Adapter aliases as models

The declared model is the single public `engineer` profile — exactly what `GET /v1/models` reports. A bare
name resolves to `@latest` from `adapters/_index.json`, so **a newly promoted profile becomes the model the
harness uses without any configuration change here.** Pinning a version (`engineer@000003`) is also accepted,
which is what makes a before/after comparison in a single session possible. Retired adapter names are no
longer declared and resolve to a 404.

## Learning loop

`training/scripts/harness-loop.ts` runs the closed loop against the engineer profile's legs. Its
default `SAIP_LOOP_ADAPTER` follows `SAIP_LOOP_STRATEGY`: `engineer-knowledge` for
`knowledge_embedding`, `engineer-preference` for `weighted_kto`, and `engineer-behavior` for
`corrective_sft`. It generates a patched harness profile whose default model and declared model id
are that leg, boots both gateways with the configured extension root, and reads the hardware tier
from `serviceProfiles:`.

## State and isolation

Everything the harness accumulates — sessions, goals, chapter archives — lives in the `saip-dsh-home` named
volume. Nothing reads or writes the operator's home directory. Reset with:

```sh
docker compose -f harness/docker-compose.yml down -v
```

The repo is mounted read-only at `/workspace` so a session can perform real SAIP work (§D's acceptance is a
real task, not a scripted prompt) without being able to edit the checkout it is being measured against.

## Known gaps, stated here rather than discovered later

- **No bridge yet.** §D's second line is one command that exports a finished session — messages, tool
  activity, artifacts, and the human's corrections as feedback records — into the Data API. Until it exists,
  harness conversations are recorded by the *gateway* (`sessions/<id>/conversation.jsonl`) but corrections
  made outside a gateway request are not captured.
- **Tool support was a hard dependency.** #239 fixed the gateway dropping `tools`/`tool_choice` and
  discarding `tool_calls` from responses; before it, no agent of any kind could run against SAIP. That work
  landed and was verified against the real engine, and it is why this directory exists now rather than as a
  design note.
- **The behavioural delta is unmeasured.** Running a task before and after a training round is §D's third
  line and the goal's "measurably better" claim. #233 recorded one prompt where the served adapter produced
  output identical to the base, which is expected for a 4-row corpus and is not evidence either way.

## Rebuilding after a profile change

`saip-dsh-home` is a named volume mounted at `/root/.dsh`, and Docker populates a named volume from the
image **only the first time the volume is created**. A rebuilt image therefore does not change the profile
an existing container uses — which is how #255's missing `defaultModel` stayed invisible: the image was
fixed, the container was healthy, and `dsh --profile saip headless` still sent no request.

The boot entrypoint (`saip-dsh-boot.sh`) closes that gap by copying the image's profile from
`/opt/saip/profile` into the volume on every start, and logging when the volume's copy was stale. It
touches only the profile directory; sessions, goals and chapter archives remain volume-owned and are never
deleted.

If you would rather reset experience as well:

```bash
docker compose -f harness/docker-compose.yml down -v   # destroys stored sessions
```

## What is proven, and what is not

Proven by `cli/tests/harness-profile.test.ts` and the image build check: the profile resolves its bundles,
declares the gateway provider, **selects** a model on it, and commits no credential values.

**Not** proven here: that a full harness session improves an answer after retraining. That is §D's
closed-loop demo (#255) and it needs a running gateway, a GPU and two sessions. `dsh headless` currently
does not terminate inside this container even with a selected model, so the demo remains open; the earlier
state was worse than "unverified" — the harness could not reach the gateway at all.
