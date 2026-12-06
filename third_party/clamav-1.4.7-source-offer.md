# ClamAV 1.4.7 source offer

AMIC Vault uses the official ClamAV 1.4.7 engine for SaaS file scanning.
The derivative in `infra/clamav.Dockerfile` starts from the official Linux
AMD64 image `sha256:854da67394465b68afb26408a33110cadfaa92c0e35615846d8b8ffe7a66630d`.
It verifies the upstream engine and startup files and installs five
signed Alpine 3.24 packages at fixed versions.

The corresponding source for ClamAV is the official signed tag
`clamav-1.4.7` at commit `664452aed0a0e53f1c5cd9cdda0f4f4b5714c292`,
available under GPL-2.0-only from the
[ClamAV release](https://github.com/Cisco-Talos/clamav/releases/tag/clamav-1.4.7)
and the [matching source tree](https://github.com/Cisco-Talos/clamav/tree/664452aed0a0e53f1c5cd9cdda0f4f4b5714c292).
The upstream repository provides the [license text](https://github.com/Cisco-Talos/clamav/blob/664452aed0a0e53f1c5cd9cdda0f4f4b5714c292/COPYING.txt).
The independently written Vault adapter communicates with the daemon over
its documented protocol and reports scan verdicts to Vault.

The Alpine BusyBox source package supplies `busybox`, `busybox-binsh`, and
`ssl_client` at `1.37.0-r32`. Alpine publishes the
[corresponding GPL-2.0-only package recipe and patches](https://gitlab.alpinelinux.org/alpine/aports/-/tree/b52cea3aa8201f39769a614bd1a3d422eafc8a1c/main/busybox)
and [lists the source package](https://pkgs.alpinelinux.org/package/v3.24/main/x86_64/busybox).
The Alpine OpenSSL source package supplies `libcrypto3` and `libssl3` at
`3.5.10-r0` under Apache-2.0. Its
[corresponding package recipe](https://gitlab.alpinelinux.org/alpine/aports/-/tree/cfb6d6707229d0229667025f983ba271d3c02bec/main/openssl)
references the [official OpenSSL 3.5.10 source](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10).
`infra/clamav.Dockerfile` records the signed package archives and their
SHA-256 hashes.
