# Vault catalog provider compatibility release

The standalone provider uses an image that includes the October email-read repair and exact-source export verification. This build adds the catalog and filename routes to that specific API image. It pins the current image index, its Linux amd64 manifest and the input files. Existing export verification, provider guards and the separate worker image remain in place.

Provide a verified export of the running OCI image in `LIVE_IMAGE_FILES`. The export contains `app/apps/api/dist` and a `manifest.json` with `indexDigest`, `platformDigest`, and SHA-256 hashes for extracted files. Use the clean release checkout with its locked TypeScript compiler and the exact digest-pinned ECR image reference from the running task configuration.

```sh
node tools/release/vault-catalog-compat/build-overlay.mjs \
  "$LIVE_IMAGE_FILES" "$RELEASE_WORKTREE" "$NEW_OUTPUT_DIR" "$VAULT_PROVIDER_API_BASE_IMAGE"
```

The output includes a Dockerfile, the exact files it copies, and a manifest that records their hashes, the release Git revision and the retained production export file hashes. Build twice with the same inputs and compare file hashes before publication. A different live image or a source or compiler change requires a fresh review and validation.

Before rollout, verify the dedicated provider database has migrations 0217–0219 and confirm the runtime grants and immutable file-object boundary. Exercise catalog paging and search, permission denial, old exact-source and range downloads, email reads, and current filename update and download against an isolated instance. Apply the provider release first and verify the incumbent support and worker containers before releasing its AMIC OS caller.
