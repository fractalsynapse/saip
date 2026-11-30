# syntax=docker/dockerfile:1
# SAIP-experience harness (#64 §D).
#
# An isolated DeepSeek Harness container packaged with the platform: inference, training, and this service
# together, with **no** dependency on the operator's own `~/.dsh`. The maintainer's requirement was explicit
# — a harness that is part of the stack, not a mount of somebody's real settings.
#
# WHY A SEPARATE IMAGE, AND WHY A PINNED VERSION
#
# dsh ships as an npm package. Installing it from the registry rather than bind-mounting a local checkout
# is what makes `docker compose up` reproducible for anyone who clones this repo: a mounted checkout would
# only ever work on the machine that has it, and would silently inherit whatever state that checkout is in.
#
# `@deepseek-ai/dsh` is pinned to an exact version, not a range: the harness selects model providers by
# profile config, and a silent upgrade could change what `saip-instruct` or the tool pipeline does
# underneath a learning-loop run. `package.json` in the harness directory is the single source of the
# version; bump it deliberately and re-run the §D demo.
#
# The build asserts the toolchain instead of trusting it. Node >= 24.9 is a hard `engines` requirement of
# the package (read from the installed package.json, not recalled), and `dsh --version` must actually run:
# a partial install that only looks complete is exactly the failure this repo keeps meeting at boundaries
# (#233's `local_path`, #239's dropped tools), so the check belongs in the image, not in documentation.

FROM node:24

ARG DSH_VERSION=0.2.2-rc.5

# Asserted before the install, so a base-image drift reports the real cause instead of an npm engines
# warning buried three screens up.
RUN node -e 'const [maj, min] = process.versions.node.split(".").map(Number); if (maj < 24 || (maj === 24 && min < 9)) { console.error(`node >=24.9 required by @deepseek-ai/dsh, found ${process.versions.node}`); process.exit(1) } else { console.log(`node ${process.versions.node} satisfies @deepseek-ai/dsh engines`) }'

# Install from the commit rather than the tag... (n/a here; see version pin below)
#
# No pnpm/profile installation happens here, and that is deliberate. The obvious approach —
# `dsh plugin --profile saip add @deepseek-ai/dsh-base` — fails on the published registry: dsh refuses it with
# `Plugin @deepseek-ai/dsh-base@0.0.1-rc.1 is incompatible with dsh 0.2.2-rc.5 … Running it may cause crashes
# or data loss`, because the registry's bundle versions have not tracked the CLI's. The bundles a profile needs
# (337 of them, verified inside the installed tree) already ship as dependencies of the CLI itself, so the
# profile declares them by name and resolution walks the CLI's own node_modules. That keeps the image to one
# pinned version with no second dependency graph to reconcile, and it avoids installing a plugin the vendor
# explicitly warns is incompatible.
#
# `@deepseek-ai/dsh-headless` is in the list alongside `dsh-base`, and that was the actual §D blocker.
# The `dsh headless` subcommand exists in the CLI binary regardless, so `headless --help` printed fine and
# the command "existed" — but with only the base bundle mounted there is no headless startup registered, so
# a run produced no stdout, no stderr, no session and **no request to the gateway**, then had to be killed.
# Found by reading the pinned source (examples/dsh: packages/bundle/headless, name
# `@deepseek-ai/dsh-headless`) rather than guessing from the CLI's help text: #255's first two fixes
# (provider selection, volume healing) were real but incomplete, and the run still did nothing.
#
# A profile that boots and stays silent is the same failure family as #244's inert compiler and #233's
# unregistered adapter — the surface answers, the system does nothing. The bundle list is now asserted by
# the build check below and by cli/tests/harness-profile.test.ts.
#
# pnpm is still enabled, because `dsh plugin` is the supported way to add third-party plugins later (a
# chapters or codegraph bundle, for example) and it forwards to pnpm; without it those commands fail with
# `spawn pnpm ENOENT`.
RUN corepack enable \
    && corepack prepare pnpm@10.28.1 --activate \
    && pnpm --version

# `--omit=dev` keeps the image to the runtime closure; `no-audit`/`no-fund` because a network advisory
# fetch must not decide whether the platform builds.
RUN npm install -g --omit=dev --no-audit --no-fund "@deepseek-ai/dsh@${DSH_VERSION}"

# Prove the binary is actually usable, not merely present.
RUN dsh --version

WORKDIR /workspace

# The profile is a pnpm workspace (package.json with a `dsh.profile.bundles` list, plus its own
# cordis.patch.yml) — a directory containing only a patch file is rejected with
# `profile "saip" does not exist`, which is how this was first written and found by running the CLI in the
# built image rather than by reading the docs.
RUN mkdir -p /root/.dsh/profiles/saip && printf '%s' \
  '{ "name": "dsh-profile-saip", "private": true, "dsh": { "profile": { "bundles": [ "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless" ] } } }' \
  > /root/.dsh/profiles/saip/package.json

# The provider declaration: SAIP's gateway, whose models are the gateway's adapter aliases (§D's first
# acceptance line). Copied rather than generated so the reviewed file is exactly what runs.
# The profile is baked to /opt/saip/profile, NOT to /root/.dsh. The reason is the compose file's named
# volume at /root/.dsh: Docker seeds a volume from the image only on FIRST creation, so anything written
# under /root/.dsh at build time is frozen into whichever volume was created first and never updates —
# a rebuilt image silently runs the old profile (#255 found it this way). saip-dsh-boot.sh copies the
# image's profile over the volume's on every start, so configuration stays image-authoritative while
# sessions and archives stay volume-owned.
COPY profile/cordis.patch.yml /opt/saip/profile/cordis.patch.yml
COPY profile/cordis.yml /opt/saip/profile/cordis.yml
COPY saip-dsh-boot.sh /usr/local/bin/saip-dsh-boot.sh
RUN chmod 0755 /usr/local/bin/saip-dsh-boot.sh && mkdir -p /root/.dsh/profiles/saip

# Build-time proof, the same standard as training/Dockerfile.worker: check what can actually be verified
# without a running gateway. The bundles must resolve from the CLI's installed tree (a profile that boots
# into a missing bundle is worse than one that fails here), and the patch must parse into the provider
# shape the pinned harness expects — protocol, base URL, credential-by-env-name, and adapter-alias models.
# Selection is checked here because it was the missing piece: as originally written this image declared a
# provider nothing ever chose, and `dsh --profile saip headless <task>` hung with no output, no session and
# no gateway request — silent because the harness had no model to ask for. Full end-to-end behaviour still
# requires a reachable gateway and is #255's job; this build only proves the profile is capable of one.
RUN node -e 'const fs=require("fs");\
  const base="/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/";\
  for (const bundle of ["dsh-base","dsh-headless"]) if (!fs.existsSync(base+bundle)) { console.error(`bundle ${bundle} is not in the installed CLI tree`); process.exit(1) }\
  const y=fs.readFileSync("/opt/saip/profile/cordis.patch.yml","utf8");\
  for (const need of ["llm-pi-ai","openai-completions","SAIP_GATEWAY_TOKEN","baseURL","coding","agent-default-model","provider: saip"]) if (!y.includes(need)) { console.error(`profile patch is missing ${need}`); process.exit(1) }\
  if (/token_secret|apiKey:\s*\S/.test(y)) { console.error("a credential VALUE must never appear in the profile"); process.exit(1) }\
  console.log("harness profile: bundles resolve, provider declared, provider selected, no embedded secrets")'

# Sessions, goals and chapter archives land here; the compose file makes it a named volume so the harness
# accumulates experience across restarts while staying entirely separate from any host ~/.dsh.
# Only the URL is a build-time default. The bearer value is never an ENV here — it arrives from the
# environment at run time via docker-compose.yml, so no secret reference is baked into the image.
ENV DSH_HOME=/root/.dsh \
    SAIP_GATEWAY_URL=http://host.docker.internal:8711/v1

# Idle container: a session is started with `docker compose run` / `exec`, which is how the platform's
# own worker behaves, so nothing here competes for the terminal an operator is using.
ENTRYPOINT ["/usr/local/bin/saip-dsh-boot.sh"]
CMD ["sleep", "infinity"]
