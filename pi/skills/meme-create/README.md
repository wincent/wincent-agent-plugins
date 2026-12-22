# meme-create

Generate meme images using popular templates via the [imgflip](https://imgflip.com/) API.

Invoke `/skill:meme-create` with a template name and caption text, or ask Pi to create a meme. See the [skill](SKILL.md) for templates and usage.

## Setup

Requires `IMGFLIP_API_KEY` (injected via `nono-proxy` in sandboxed sessions, or read automatically from `op://CLI/imgflip-api-key/credential` via 1Password CLI when unsandboxed). Create a free account and API key at <https://imgflip.com/api>.
