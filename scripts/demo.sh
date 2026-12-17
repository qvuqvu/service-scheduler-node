#!/usr/bin/env bash
# Walks through the booking story against a running API with plain curl: availability, booking, an idempotent
# retry, a conflict with suggestions, cancellation, rebooking and the resulting metrics.
#
#   npm start                  # in another terminal
#   ./scripts/demo.sh [base-url]
set -euo pipefail

BASE_URL="${1:-http://localhost:5080}"
API="$BASE_URL/api/v1"

SAIGON="d0000000-0000-0000-0000-000000000001"
EV_CHECK="5e000000-0000-0000-0000-000000000004"
HUY="c0000000-0000-0000-0000-000000000001"
HUY_VF8="ae000000-0000-0000-0000-000000000001"
LINH="c0000000-0000-0000-0000-000000000002"
LINH_VF6="ae000000-0000-0000-0000-000000000004"

step() { printf '\n== %s\n' "$1"; }

# Prints the status line and the interesting headers, then the body. Usage: call METHOD URL [extra curl args...]
call() {
  local method="$1" url="$2"
  shift 2
  curl -sS -i -X "$method" "$url" "$@" | tr -d '\r' | awk '
    BEGIN { in_body = 0 }
    in_body { print; next }
    /^$/ { in_body = 1; next }
    /^HTTP\// || tolower($0) ~ /^(location|idempotent-replayed|x-trace-id):/ { print "  " $0 }'
}

# First value of a JSON string field in a response body, without needing jq.
field() { grep -o "\"$1\":\"[^\"]*\"" | head -n 1 | cut -d '"' -f 4; }

# Tomorrow in Ho Chi Minh City (GNU date first, then BSD/macOS date), skipping Sunday.
if day=$(TZ=Asia/Ho_Chi_Minh date -d tomorrow +%F 2>/dev/null); then
  [ "$(date -d "$day" +%u)" = 7 ] && day=$(date -d "$day + 1 day" +%F)
else
  day=$(TZ=Asia/Ho_Chi_Minh date -v+1d +%F)
  [ "$(date -j -f %F "$day" +%u)" = 7 ] && day=$(date -j -v+1d -f %F "$day" +%F)
fi

step "1. Availability for an EV battery check at Keyloop Motors Saigon on $day"
availability=$(curl -sS "$API/dealerships/$SAIGON/availability?serviceTypeId=$EV_CHECK&date=$day")
start=$(printf '%s' "$availability" | field startTime)
echo "  first start time: $start"

step "2. Book it for Huy's VinFast VF 8"
key="demo-$(date +%s)-$RANDOM"
booking="{\"dealershipId\":\"$SAIGON\",\"customerId\":\"$HUY\",\"vehicleId\":\"$HUY_VF8\",\"serviceTypeId\":\"$EV_CHECK\",\"startTime\":\"$start\"}"
booked=$(call POST "$API/appointments" -H "Content-Type: application/json" -H "Idempotency-Key: $key" -d "$booking")
echo "$booked"
appointment_id=$(printf '%s' "$booked" | field id)

step "3. Retry with the same Idempotency-Key: same appointment, Idempotent-Replayed: true"
call POST "$API/appointments" -H "Content-Type: application/json" -H "Idempotency-Key: $key" -d "$booking" | head -n 5

step "4. Linh wants the same time for her VinFast VF 6: 409 with suggested start times"
competing="{\"dealershipId\":\"$SAIGON\",\"customerId\":\"$LINH\",\"vehicleId\":\"$LINH_VF6\",\"serviceTypeId\":\"$EV_CHECK\",\"startTime\":\"$start\"}"
call POST "$API/appointments" -H "Content-Type: application/json" -d "$competing"
echo

step "5. Huy cancels"
call POST "$API/appointments/$appointment_id/cancel" | head -n 3

step "6. Linh tries again and gets the slot"
rebooked=$(call POST "$API/appointments" -H "Content-Type: application/json" -d "$competing")
printf '%s\n' "$rebooked" | head -n 3

step "7. Booking metrics exposed for Prometheus"
curl -sS "$BASE_URL/metrics" | grep '^scheduler_bookings_total' | sed 's/^/  /'

# Leave the database as we found it, so the demo can run again on the same day.
curl -sS -o /dev/null -X POST "$API/appointments/$(printf '%s' "$rebooked" | field id)/cancel"
