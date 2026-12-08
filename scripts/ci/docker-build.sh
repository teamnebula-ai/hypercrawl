#!/bin/sh
# CI Docker task: the production image must build, typecheck and bundle.
# docker build does not trust the CI runner's certificate authority, if it sets one, so its public CA
# bundle is copied into the build context as .ci-ca.pem (git-ignored), which the
# Dockerfile's npm steps use when present.
set -eu
cd "$(git rev-parse --show-toplevel)"
if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "$SSL_CERT_FILE" ]; then
  cp "$SSL_CERT_FILE" .ci-ca.pem
  trap 'rm -f .ci-ca.pem' EXIT
fi
docker build -t hypercrawl-ci .
