set -a && . ./.env && set +a
: > var/power-during-train.csv
for i in $(seq 1 70); do
  line=$(timeout 12 docker exec axolotl-worker nvidia-smi --query-gpu=utilization.gpu,memory.used,power.draw,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | tail -1)
  printf '%s,%s\n' "$(date +%s)" "$line" >> var/power-during-train.csv
  sleep 1.2
done
