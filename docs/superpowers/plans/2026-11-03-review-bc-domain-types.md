# REVIEW-B/C Domain + StorageState Plan

Track 4 of the multi-fix design.

## Delivered

- `canonicalSessionDomain` + apex→www dual-read in `sessionDomainCandidates`
- `putSession` / mark / delete write under the canonical apex host
- Hardened injective `secretIdFor` / `secretIdForHost` (reject path/underscore collisions)
- Shared `StorageState` (+ cookie type) in `@hypercrawl/shared`; core/registry/cli re-export
