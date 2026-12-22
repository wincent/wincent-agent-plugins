#!/bin/bash

set -euo pipefail

template_id="$1"
shift

api_key="${IMGFLIP_API_KEY:-}"

if [[ -z "$api_key" ]] && command -v op >/dev/null 2>&1; then
    api_key="$(op read 'op://CLI/imgflip-api-key/credential' 2>/dev/null || true)"
fi

if [[ -z "$api_key" ]]; then
    echo '{"success":false,"error_message":"IMGFLIP_API_KEY (or op://CLI/imgflip-api-key/credential via 1Password CLI) must be set. Create a free account and API key at https://imgflip.com/api"}'
    exit 1
fi

args=(
    -s -X POST https://api.imgflip.com/caption_image
    -H "Authorization: Bearer $api_key"
    --data-urlencode "template_id=$template_id"
)

i=0
for text in "$@"; do
    args+=(--data-urlencode "boxes[$i][text]=$text")
    ((++i))
done

curl "${args[@]}"
