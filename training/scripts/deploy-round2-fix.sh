#!/usr/bin/env bash
# Deploy the gate attribution+retry build at the cycle-4 boundary, then re-measure
# every suspect version cleanly and resume the loop. Detached; logs to supervisor2.log.
set -u
cd "$(dirname "$0")/../.." || exit 1
TOKEN=$(grep SAIP_GATEWAY_TOKEN .env | cut -d= -f2)
JOB=train-20261208-mxezzent-p5l7
log(){ echo "[deploy $(date +%H:%M:%S)] $*"; }

log "waiting for cycle-4 job $JOB to terminate (monitor already stopped)..."
for i in $(seq 1 120); do
  S=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" "http://localhost:8001/v1/learning/jobs/$JOB" | python3 -c "import sys,json;print(json.load(sys.stdin).get('status','?'))" 2>/dev/null)
  case "$S" in succeeded|failed|cancelled|interrupted) log "job settled: $S"; break ;; esac
  sleep 30
done

log "waiting for the gate decision to land on the job record..."
for i in $(seq 1 40); do
  D=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" "http://localhost:8001/v1/learning/jobs/$JOB" | python3 -c "import sys,json;d=json.load(sys.stdin);print((d.get('promotion') or {}).get('decision',''))" 2>/dev/null)
  [ -n "$D" ] && { log "decision: $D"; break; }
  sleep 15
done

log "restarting training gateway with the attribution+retry build..."
docker compose -f training/docker-compose.dev.yml up -d --force-recreate training-api 2>&1 | tail -1
for i in $(seq 1 20); do sleep 3; curl -s -m 5 http://localhost:8001/health 2>/dev/null | grep -q '"ok"' && { log "gateway healthy"; break; }; done

log "starting vLLM and waiting for the engine..."
docker compose -f inference/docker-compose.yml up -d vllm 2>&1 | tail -1
for i in $(seq 1 60); do sleep 10; curl -s -m 5 http://localhost:8733/v1/models 2>/dev/null | grep -q saip-instruct && { log "engine ready at $((i*10))s"; break; }; done

log "clean pinned re-measurements (pre-load through gateway, completion probes)..."
for V in 8 9 11 12 13 14; do
  log "benchmarking ml-engineer@v$V..."
  curl -s -m 1500 -X POST http://localhost:8001/v1/benchmark/run \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "{\"adapterId\":\"ml-engineer\",\"sampleSize\":15,\"version\":$V}" \
    > "var/ml-engineer-loop/benchmark-clean-v$V.json"
  python3 -c "
import json
try:
    d = json.load(open('var/ml-engineer-loop/benchmark-clean-v$V.json'))
    modes = {}
    for r in d.get('results', []): modes[r.get('probeMode','?')] = modes.get(r.get('probeMode','?'),0)+1
    print('  v$V: fid=%.1f%% cov=%.1f%% probes=%s model=%s' % (d.get('meanFidelity',0)*100, d.get('meanCoverage',0)*100, modes, d.get('modelId','?')))
except Exception as e:
    print('  v$V FAILED:', open('var/ml-engineer-loop/benchmark-clean-v$V.json').read()[:150])
"
done

log "resuming loop monitor (consumes cycle-4 decision, runs cycle 5 under the fixed gate)"
setsid nohup npx tsx training/scripts/ml-engineer-loop.ts --cycles 5 >> var/ml-engineer-loop/loop.log 2>&1 < /dev/null &
disown
log "monitor relaunched; deploy script done"
