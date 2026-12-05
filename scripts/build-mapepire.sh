#!/usr/bin/env bash
# Builds the Mapepire server from github.com/normalform-dev/nf-jdbc-bridge (a fork of the Mapepire server) and copies the JDBC drivers that
# the tests use (pgjdbc and jt400) beside it. Nothing it writes is committed: the default output folder,
# .nf/mapepire, is ignored by git.
#
#   scripts/build-mapepire.sh          # builds main
#   MAPEPIRE_REF=<branch|tag|sha> scripts/build-mapepire.sh
#
# It needs git with read access to the private repository, a JDK 8 or newer, and Maven 3 (`mvn` on the
# PATH, or one that an earlier Maven wrapper left under ~/.m2/wrapper/dists).
#
# Access to the repository comes from git's own credentials, or from MAPEPIRE_REPO_TOKEN, a token that may read
# it. The token is passed to git through the environment as an HTTP header, never in the URL, because git
# would store a URL's token in .git/config.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
out=${NF_MAPEPIRE_DIR:-$root/.nf/mapepire}
ref=${MAPEPIRE_REF:-main}
repo=${MAPEPIRE_REPO:-https://github.com/normalform-dev/nf-jdbc-bridge.git}
pgjdbc=${PGJDBC_VERSION:-42.7.4}
jt400=${JT400_VERSION:-21.0.7}

mvn=$(command -v mvn || true)
if [ -z "$mvn" ]; then
  mvn=$(ls -d "$HOME"/.m2/wrapper/dists/apache-maven-3*/*/bin/mvn 2>/dev/null | tail -1 || true)
fi
if [ -z "$mvn" ]; then
  echo "build-mapepire.sh: Maven 3 is needed: put mvn on the PATH" >&2
  exit 1
fi

if [ -n "${MAPEPIRE_REPO_TOKEN:-}" ]; then
  basic=$(printf 'x-access-token:%s' "$MAPEPIRE_REPO_TOKEN" | base64 | tr -d '\n')
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Basic $basic"
fi

mkdir -p "$out"
src="$out/src"
if [ ! -d "$src/.git" ]; then
  git init -q "$src"
  git -C "$src" remote add origin "$repo"
fi
# The same path for a new and an existing clone: point origin at the repository asked for, fetch the ref
# (a branch, tag or commit) and check out exactly what was fetched.
git -C "$src" remote set-url origin "$repo"
git -C "$src" fetch -q --depth 1 origin "$ref"
git -C "$src" checkout -q --detach FETCH_HEAD

# clean, so that a jar from an earlier build of another version cannot be taken for this one.
# -C (--strict-checksums) makes a checksum mismatch fail the build instead of printing a warning.
(cd "$src" && "$mvn" -B -q -C clean package -DskipTests -Dmaven.compiler.release=8)
jars=("$src"/target/mapepire-server-*-jar-with-dependencies.jar)
if [ "${#jars[@]}" -ne 1 ] || [ ! -f "${jars[0]}" ]; then
  echo "build-mapepire.sh: expected one server jar in $src/target, found ${#jars[@]}" >&2
  exit 1
fi
cp "${jars[0]}" "$out/mapepire-server.jar"

# Maven resolves the drivers through its own cache and, with -C, fails on a checksum mismatch.
for artifact in "org.postgresql:postgresql:$pgjdbc" "net.sf.jt400:jt400:$jt400"; do
  (cd "$src" && "$mvn" -B -q -C dependency:copy -Dartifact="$artifact" -DoutputDirectory="$out" -Dmdep.stripVersion=true)
done

echo "built $(git -C "$src" rev-parse --short HEAD) of nf-jdbc-bridge into $out:"
ls -1 "$out"/*.jar
