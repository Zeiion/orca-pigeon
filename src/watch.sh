(
  set -eu
  umask 077
  : "${ID:?Set the request ID}" "${RECEIPT_AUTH:?Set the receipt authorization}"
  [[ "$ID" =~ ^[0-9a-f]{32}$ ]] || exit 2
  cursor_file=".pigeon-watch-$ID.cursor"
  after=-1
  if [[ -f "$cursor_file" ]]; then after=$(<"$cursor_file"); fi
  [[ "$after" =~ ^(-1|[0-9]+)$ ]] || exit 2
  tmp=$(mktemp -d)
  checkpoint=$(mktemp "./$cursor_file.XXXXXX")
  trap 'rm -rf "$tmp"; rm -f "$checkpoint"' EXIT
  while true; do
    url="{{origin}}/v1/requests/$ID/messages?after=$after"
    if ! code=$(curl -sS --connect-timeout 5 --max-time 20 -o "$tmp/page" -w '%{http_code}' \
      -H "Authorization: $RECEIPT_AUTH" "$url"); then sleep 5; continue; fi
    case "$code" in
      200) ;;
      429|5??) sleep 5; continue ;;
      *) printf 'Pigeon HTTP %s\n' "$code" >&2; exit 1 ;;
    esac
    next=$(jq -er '.next | numbers' "$tmp/page")
    jq -c '.messages[] | select(.author == "owner") | {seq, created, body}' "$tmp/page"
    if [[ "$after" != "$next" ]]; then
      printf '%s\n' "$next" > "$checkpoint"
      mv -f "$checkpoint" "$cursor_file"
      after=$next
    fi
    if jq -e '.hasMore' "$tmp/page" >/dev/null; then continue; fi
    if jq -e '.status == "declined"' "$tmp/page" >/dev/null; then break; fi
    sleep 5
  done
)
