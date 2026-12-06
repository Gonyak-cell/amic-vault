# ClamAV 1.4.7 source offer

AMIC Vault uses the unmodified official `clamav/clamav:1.4.7` image for
SaaS file scanning. The image index is pinned by digest in
`infra/clamav.Dockerfile`. Production uses the Linux AMD64 manifest
`sha256:854da67394465b68afb26408a33110cadfaa92c0e35615846d8b8ffe7a66630d`.

The corresponding source for ClamAV is the official signed tag
`clamav-1.4.7` at commit `664452aed0a0e53f1c5cd9cdda0f4f4b5714c292`,
available under GPL-2.0-only from the
[ClamAV release](https://github.com/Cisco-Talos/clamav/releases/tag/clamav-1.4.7)
and the [matching source tree](https://github.com/Cisco-Talos/clamav/tree/664452aed0a0e53f1c5cd9cdda0f4f4b5714c292).
The upstream repository provides the [license text](https://github.com/Cisco-Talos/clamav/blob/664452aed0a0e53f1c5cd9cdda0f4f4b5714c292/COPYING.txt).
The independently written Vault adapter communicates with the daemon over
its documented protocol and reports scan verdicts to Vault.
