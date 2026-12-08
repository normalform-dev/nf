#!/usr/bin/env bash
# Revenue and share of returned orders for each region in one year, from the sample shop.
#   examples/scripts/region-report.sh 2025
# Two statements run at once, and jq joins their rows by region.
set -euo pipefail
year=${1:?usage: region-report.sh <year>}
from="$year-01-01" to="$((year + 1))-01-01"
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT

nf sql shop --json -p "$from" -p "$to" '
  SELECT r.name AS region, SUM(l.amount)::numeric(14,2) AS revenue
  FROM order_lines l JOIN orders o ON o.id = l.order_id
  JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
  WHERE o.order_date >= $1::date AND o.order_date < $2::date
  GROUP BY r.name' >"$tmp/revenue.json" &

nf sql shop --json -p "$from" -p "$to" '
  SELECT r.name AS region, COUNT(*) FILTER (WHERE o.status = $$returned$$) AS returned, COUNT(*) AS orders
  FROM orders o JOIN customers c ON c.id = o.customer_id JOIN regions r ON r.id = c.region_id
  WHERE o.order_date >= $1::date AND o.order_date < $2::date
  GROUP BY r.name' >"$tmp/returns.json" &

wait

jq -s '
  (.[1] | INDEX(.region)) as $ret
  | .[0] | sort_by(.region)
  | map({region, revenue, returnedPct: ((100 * $ret[.region].returned / $ret[.region].orders) | round)})
' "$tmp/revenue.json" "$tmp/returns.json"
