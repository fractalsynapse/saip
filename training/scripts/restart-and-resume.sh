#!/usr/bin/env bash
# Waits for the in-flight cycle-3 job to terminate, restarts the training gateway
# (to apply SAIP_INFERENCE_URL from the fixed compose), then resumes the loop.
# Runs detached; logs to var/ml-engineer-loop/supervisor.log.
set -u
cd "$(dirname "$0")/../.." || exit 1
TOKEN=$(grep SAIP_GATEWAY_TOKEN .env | cut -d= -f2)
# Job to wait on: explicit arg, else read from loop state (the in-flight cycle).
JOB="${1:-$(python3 -c "import json;print(json.load(open('var/ml-engineer-loop/state.json')).get('jobId',''))" 2>/dev/null)}"
[ -z "$JOB" ] && { echo "[sup] no jobId in state and no arg — nothing to wait on"; exit 1; }
log(){ echo "[sup $(date +%H:%M:%S)] $*"; }
log "waiting for job $JOB to terminate..."
for i in $(seq 1 240); do
  S=$(curl -s -m 10 -H "Authorization: Bearer $TOKEN" "http://localhost:8001/v1/learning/jobs/$JOB" | python3 -c "import sys,json;print(json.load(sys.stdin).get('status','?'))" 2>/dev/null)
  log "poll $i: $S"
  case "$S" in
    succeeded|failed|cancelled|interrupted) break ;;
  esac
  sleep 30
done
log "job settled at $S — restarting gateway to apply inference-URL fix"
docker compose -f training/docker-compose.dev.yml up -d --force-recreate training-api 2>&1 | tail -2
for i in $(seq 1 20); do sleep 3; H=$(curl -s -m 5 http://localhost:8001/health 2>/dev/null); echo "$H" | grep -q '"ok"' && { log "gateway healthy"; break; }; done
U=$(docker exec training-training-api-1 sh -c 'echo $SAIP_INFERENCE_URL' 2>/dev/null)
log "gateway SAIP_INFERENCE_URL=$U"
log "resuming loop (cycle 3 benchmark → cycle 4+)"
npx tsx training/scripts/ml-engineer-loop.ts --cycles 10
log "loop exited"
