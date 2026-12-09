#!/usr/bin/env bash
# Hybrid bring-up (#388), hardened: train the two new ml-engineer leaves under the single-GPU
# lifecycle, then let the preference-leaf commit trigger the hybrid recompile + composite gate.
#
# Hardened after the first attempt fired both leaf jobs at a crash-looping gateway (the repo .env
# had lost SAIP_R2_BUCKET to a CLI test leak). Now: pre-flight the .env and gateway health, ABORT
# (never break-through) on a crash loop, and re-verify health before each job submission.
#
# Detached; logs to var/ml-engineer-loop/supervisor3.log.
set -u
cd "$(dirname "$0")/../.." || exit 1
TOKEN=$(grep SAIP_GATEWAY_TOKEN .env | cut -d= -f2)
TRAIN=http://localhost:8001
log(){ echo "[hybrid $(date +%H:%M:%S)] $*"; }
jqpy(){ python3 -c "import sys,json;$1" 2>/dev/null; }

healthy(){ curl -s -m 5 $TRAIN/health 2>/dev/null | grep -q '"ok"'; }
crashing(){ docker ps -a --format '{{.Status}}' -f name=training-training-api-1 | grep -qi "restarting\|exited"; }

# ── pre-flight ──
if ! grep -q "^SAIP_R2_BUCKET=" .env; then
  log "ABORT: .env has no SAIP_R2_BUCKET — the gateway cannot construct storage. Restore it first."
  exit 1
fi
log "pre-flight: .env bucket present"

if ! healthy; then
  log "gateway not healthy — restarting on the current build..."
  docker compose -f training/docker-compose.dev.yml up -d --force-recreate training-api 2>&1 | tail -1
fi
# Wait for health, but ABORT on a crash loop instead of breaking through to fire jobs at a dead gateway.
ok=""
for i in $(seq 1 25); do
  sleep 3
  if healthy; then ok=1; log "gateway healthy at $((i*3))s"; break; fi
  if crashing; then log "ABORT: gateway crash-looping — check .env / boot log"; docker logs training-training-api-1 2>&1 | tail -3; exit 1; fi
done
[ -z "$ok" ] && { log "ABORT: gateway never became healthy"; exit 1; }

# Confirm the composite-gate build + hybrid registry are actually live before spending GPU time.
if ! curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/adapters/ml-engineer-hybrid/decisions >/dev/null 2>&1; then
  log "WARNING: decisions route not reachable — build may be stale (continuing; will surface below)"
fi

train_leaf() {
  LEAF=$1
  log "── leaf $LEAF ──"
  if ! healthy; then log "  gateway unhealthy before $LEAF — aborting bring-up"; exit 1; fi
  log "  stopping vLLM to free VRAM for training..."
  docker stop inference-vllm-1 > /dev/null 2>&1
  RESP=$(curl -s -m 30 -X POST $TRAIN/v1/learning/jobs -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "{\"adapter\":\"$LEAF\"}")
  JOB=$(echo "$RESP" | jqpy "print(json.load(sys.stdin).get('id',''))")
  if [ -z "$JOB" ]; then
    log "  job submission failed: $(echo "$RESP" | head -c 240)"
    log "  restarting vLLM and continuing to next leaf"
    docker compose -f inference/docker-compose.yml up -d vllm 2>&1 | tail -1
    return 1
  fi
  log "  job $JOB queued"
  STATUS=""
  for i in $(seq 1 240); do
    STATUS=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/jobs/$JOB | jqpy "d=json.load(sys.stdin);print(d.get('status','?'))")
    case "$STATUS" in succeeded|failed|cancelled|interrupted) break ;; esac
    sleep 30
  done
  log "  job $JOB → ${STATUS:-timeout}"
  if [ "$STATUS" != "succeeded" ]; then
    ERR=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/jobs/$JOB | jqpy "d=json.load(sys.stdin);print((d.get('error') or {}).get('message',''))")
    log "  leaf did not succeed: $ERR"
    docker compose -f inference/docker-compose.yml up -d vllm 2>&1 | tail -1
    return 1
  fi
  log "  starting vLLM (the leaf gate rides out the restart via withEngineRetry)..."
  docker compose -f inference/docker-compose.yml up -d vllm 2>&1 | tail -1
  for i in $(seq 1 60); do sleep 10; curl -s -m 5 http://localhost:8733/v1/models 2>/dev/null | grep -q saip-instruct && { log "  engine ready"; break; }; done
  for i in $(seq 1 60); do
    D=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/jobs/$JOB | jqpy "d=json.load(sys.stdin);print((d.get('promotion') or {}).get('decision',''))")
    [ -n "$D" ] && { log "  leaf gate decision: $D"; break; }
    sleep 15
  done
  return 0
}

train_leaf ml-engineer-behavior
train_leaf ml-engineer-preference

log "waiting for the hybrid composite-gate decision (preference commit should trigger the recompile)..."
HV=""
for i in $(seq 1 80); do
  HV=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/adapters/ml-engineer-hybrid/decisions | jqpy "d=json.load(sys.stdin);ds=d.get('decisions',[]);print(ds[0].get('decision','') if ds else '')")
  [ -n "$HV" ] && break
  sleep 15
done
if [ -n "$HV" ]; then
  log "HYBRID VERDICT: $HV"
  curl -s -m 10 -H "Authorization: Bearer $TOKEN" $TRAIN/v1/learning/adapters/ml-engineer-hybrid/decisions | jqpy "
d = json.load(sys.stdin)
for dec in d.get('decisions', []):
    print(json.dumps({'ts': dec.get('at'), 'cycle': 'hybrid', 'status': 'composite_gate', 'composite': 'ml-engineer-hybrid',
        'version': dec.get('version'), 'decision': dec.get('decision'),
        'compositeFidelity': (dec.get('composite') or {}).get('fidelity'),
        'components': [{'id': c['id'], 'version': c['version'], 'fidelity': c['fidelity']} for c in dec.get('components', [])],
        'blockedBy': [b['id'] for b in dec.get('blockedBy', [])], 'reason': dec.get('reason'), 'margin': dec.get('margin')}))
" >> var/ml-engineer-loop/metrics.jsonl
  log "verdict mirrored to metrics.jsonl"
else
  log "no hybrid decision after 20min — likely merge_component_missing (a leaf failed) or engine trouble; recent gateway composite logs:"
  docker logs training-training-api-1 2>&1 | grep -i "composite\|hybrid\|merge" | tail -6
fi
log "bring-up script done"
