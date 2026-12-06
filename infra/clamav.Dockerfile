FROM clamav/clamav@sha256:854da67394465b68afb26408a33110cadfaa92c0e35615846d8b8ffe7a66630d

# Keep the approved ClamAV engine and update only the five installed Alpine packages.
RUN set -eu; \
    scratch="$(mktemp -d)"; \
    trap 'rm -rf "$scratch"' EXIT; \
    capture_packages() { \
      awk -F: '$1 == "P" { pkg = $2 } $1 == "V" { print pkg, $2 }' /lib/apk/db/installed | LC_ALL=C sort; \
    }; \
    capture_packages > "$scratch/before"; \
    sed -e 's/^busybox 1\.37\.0-r31$/busybox 1.37.0-r32/' \
        -e 's/^busybox-binsh 1\.37\.0-r31$/busybox-binsh 1.37.0-r32/' \
        -e 's/^ssl_client 1\.37\.0-r31$/ssl_client 1.37.0-r32/' \
        -e 's/^libcrypto3 3\.5\.9-r1$/libcrypto3 3.5.10-r0/' \
        -e 's/^libssl3 3\.5\.9-r1$/libssl3 3.5.10-r0/' \
        "$scratch/before" > "$scratch/expected"; \
    sha256sum /usr/sbin/clamd /usr/bin/freshclam /usr/bin/clamscan /init > "$scratch/engine"; \
    cd "$scratch"; \
    for package in busybox-1.37.0-r32.apk busybox-binsh-1.37.0-r32.apk ssl_client-1.37.0-r32.apk libcrypto3-3.5.10-r0.apk libssl3-3.5.10-r0.apk; do \
      wget -q -O "$package" "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/$package"; \
    done; \
    printf '%s\n' \
      '5aa726009dd00e4b0f07cc78b8ed7310c02dd628e2cc093cd8d2af577538b88b  busybox-1.37.0-r32.apk' \
      'd07c503fd58968b3246c37a03084f053e58aaa81e7317a89983e603e93c30b8b  busybox-binsh-1.37.0-r32.apk' \
      '4e3079af6bfb7ff406283fca446100744543defdbae4baa61b1787028e4d7739  ssl_client-1.37.0-r32.apk' \
      '4d83ddbbfb98473a7a203abcef0388a1ded210d9e08d9605cc3efb1f5904c817  libcrypto3-3.5.10-r0.apk' \
      'f854b75592662f5cf4057386deda2af70b88cf24c688ab516c45bb08039534a4  libssl3-3.5.10-r0.apk' \
      | sha256sum -c -; \
    apk verify ./*.apk; \
    apk add --no-cache --no-network ./*.apk; \
    capture_packages > "$scratch/after"; \
    cmp "$scratch/expected" "$scratch/after"; \
    sha256sum -c "$scratch/engine"
