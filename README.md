# Tiller 0.9.12 — original pre-redesign source

Public reference snapshot of original integration commit `ab7b583` (2026-11-28). Includes the Kotlin Multiplatform mobile client (Android, Android Auto, iOS and desktop), TypeScript backend, React web client, integrations, tests and operational source scripts.

## Layout
- `mobile/`: native client; `mobile/composeApp/src/autoMain/` contains Android Auto.
- `server/src/`: backend implementation.
- `web/src/`: web implementation.
- `android/`: legacy Android client.
- `scripts/`, `integrations/`, `docs/ops/`: tooling and operational code.

## Public snapshot notes
Signing keys, personal operational configuration, historical design/research notes, generated caches and original Git history are excluded. Deployment hostnames, device identifiers, addresses and some personal labels have been replaced with placeholders. Configure your own deployment before running. Test fixtures can contain intentionally fake credential-like strings. This snapshot has not been build-tested after sanitization. No open-source license is implied by public visibility.

Two secret-redaction test files (`web/src/lib/redact.test.ts` and `server/src/toolNarration.test.ts`) are excluded because GitHub push protection detected token-shaped test data. Their implementation files remain included.
