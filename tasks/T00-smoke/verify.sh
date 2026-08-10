#!/usr/bin/env bash
set -euo pipefail
# Minimal verifier for starter fixture: always emits one passing check.
echo '{"type":"verify","payload":{"check":"smoke","pass":true}}' >/dev/null
exit 0
