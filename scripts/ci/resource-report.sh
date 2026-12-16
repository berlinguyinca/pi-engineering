#!/bin/sh
# Print what this CI shard actually used, from the Slurm job's cgroup: peak memory and average cores.
# The cpus/mem workflow labels are sized from these numbers (peak RSS x 1.5). Informational: it never
# fails (callers add `|| true`), and says so when the host exposes no cgroup counters.
shard=${1:-?}
cg=$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null | head -1)
base=/sys/fs/cgroup$cg
peak=
for d in "$base" "$(dirname "$base")" "$(dirname "$(dirname "$base")")"; do
  if [ -r "$d/memory.peak" ]; then peak=$(cat "$d/memory.peak"); src=$d; break; fi
done
if [ -z "$peak" ] && [ -r /sys/fs/cgroup/memory/memory.max_usage_in_bytes ]; then peak=$(cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes); src=cgroup-v1; fi
cpu=
for d in "$base" "$(dirname "$base")" "$(dirname "$(dirname "$base")")"; do
  if [ -r "$d/cpu.stat" ]; then cpu=$(sed -n 's/^usage_usec //p' "$d/cpu.stat"); break; fi
done
up=$(cut -d. -f1 /proc/uptime 2>/dev/null)
echo "resource-report shard=$shard nproc=$(nproc) cgroup='$cg'"
if [ -n "$peak" ]; then echo "resource-report shard=$shard peak_memory_mib=$((peak / 1048576)) (from $src)"; else echo "resource-report shard=$shard peak_memory: no cgroup counter readable"; fi
if [ -n "$cpu" ]; then echo "resource-report shard=$shard cpu_seconds_total=$((cpu / 1000000)) (divide by shard wall seconds for average cores)"; else echo "resource-report shard=$shard cpu: no cgroup counter readable"; fi
echo "resource-report shard=$shard host_uptime_s=${up:-?} loadavg=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
