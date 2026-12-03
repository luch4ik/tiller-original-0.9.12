#!/usr/bin/env bash
set -euo pipefail

# Visible acceptance-test lane for Tiller. Keep the normal shared Claude store
# so the session appears in the same inventory the phone reads, while pinning
# every model tier to the operator-selected model. No fallback is configured.
env_file="${HOME}/.config/tiller/env"
TILLER_CLAUDE_MODEL="$(sed -n 's/^TILLER_CLAUDE_MODEL=//p' "$env_file" | tail -1)"
if [ -z "$TILLER_CLAUDE_MODEL" ]; then
  echo "Tiller Claude model is not configured." >&2
  exit 1
fi

unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL AI_PROXY
unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX
export CLAUDE_CONFIG_DIR="${HOME}/.claude"
export ANTHROPIC_MODEL="${TILLER_CLAUDE_MODEL}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${TILLER_CLAUDE_MODEL}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${TILLER_CLAUDE_MODEL}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${TILLER_CLAUDE_MODEL}"
export ANTHROPIC_SMALL_FAST_MODEL="${TILLER_CLAUDE_MODEL}"
export CLAUDE_CODE_SUBAGENT_MODEL="${TILLER_CLAUDE_MODEL}"
export API_TIMEOUT_MS="${TILLER_CLAUDE_TIMEOUT_MS:-600000}"

cd /home/example/tiller
exec /home/example/bin/claude \
  --model "${TILLER_CLAUDE_MODEL}" \
  --dangerously-skip-permissions
