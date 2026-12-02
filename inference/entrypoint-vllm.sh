#!/bin/sh
# saip-vllm entrypoint wrapper (#286).
#
# Upstream vLLM ships `ENTRYPOINT ["vllm","serve"]`, which cannot expand an environment variable. SAIP
# passes the hardware-appropriate flags as `$ENGINE_ARGS` (composed by the platform from the active
# profile, because a compose file cannot express "the args for this card" the way code that measures the
# card can). This script is the bridge — and it refuses to guess.
set -eu

if [ -z "${ENGINE_ARGS:-}" ]; then
  # Deliberate hard failure. Without it, an unset ENGINE_ARGS means `vllm serve` with no arguments, which
  # boots vLLM's DEFAULT model and appears to work — the exact shape of #286's original symptom, where a
  # model nobody configured was served until the read-only cache turned it into a 600-second timeout.
  # "Serve something arbitrary" is never the right fallback for an inference gateway.
  echo "[saip-vllm] ENGINE_ARGS is unset; refusing to start vLLM on its default model." >&2
  echo "[saip-vllm] expected e.g. ENGINE_ARGS=\"--model <id> --max-model-len 65536 --gpu-memory-utilization 0.6875 --language-model-only --host 0.0.0.0 --port 8000\"" >&2
  exit 2
fi

# Word-splitting is the point of this wrapper: the flags arrive as one string. Quoted, "$ENGINE_ARGS"
# would be handed to vllm as a single argument and fail obscurely; unquoted, it splits on whitespace the
# way the shell does. Model ids and paths in these arguments contain no spaces by construction — the
# composer in lib/engine-args.ts builds them from config values, and an id with a space would break the
# engine regardless of this line.
# shellcheck disable=SC2086
exec vllm serve ${ENGINE_ARGS} "$@"
