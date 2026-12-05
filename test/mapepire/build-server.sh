#!/usr/bin/env bash
# Builds the Mapepire server from github.com/normalform-dev/mapepire-jdbc and copies the JDBC drivers that
# the tests use (pgjdbc and jt400) beside it. Nothing it writes is committed: the default output folder,
# .nf/mapepire, is ignored by git.
#
#   test/mapepire/build-server.sh          # builds main
#   MAPEPIRE_REF=<branch|tag|sha> test/mapepire/build-server.sh
#
# It needs git with read access to the private repository, a JDK 8 or newer, and Maven 3 (`mvn` on the
# PATH, or one that an earlier Maven wrapper left under ~/.m2/wrapper/dists).
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
out=${NF_MAPEPIRE_DIR:-$root/.nf/mapepire}
ref=${MAPEPIRE_REF:-main}
repo=${MAPEPIRE_REPO:-https://github.com/normalform-dev/mapepire-jdbc.git}
pgjdbc=${PGJDBC_VERSION:-42.7.4}
jt400=${JT400_VERSION:-21.0.7}

mvn=$(command -v mvn || true)
if [ -z "$mvn" ]; then
  mvn=$(ls -d "$HOME"/.m2/wrapper/dists/apache-maven-3*/*/bin/mvn 2>/dev/null | tail -1 || true)
fi
if [ -z "$mvn" ]; then
  echo "build-server.sh: Maven 3 is needed: put mvn on the PATH" >&2
  exit 1
fi

mkdir -p "$out"
src="$out/src"
if [ -d "$src/.git" ]; then
  git -C "$src" fetch -q origin "$ref"
  git -C "$src" checkout -q --detach FETCH_HEAD
else
  git clone -q "$repo" "$src"
  git -C "$src" checkout -q --detach "$ref"
fi

(cd "$src" && "$mvn" -B -q package -DskipTests -Dmaven.compiler.release=8)
cp "$(ls "$src"/target/mapepire-server-*-jar-with-dependencies.jar | head -1)" "$out/mapepire-server.jar"

# Maven resolves the drivers through its own cache and checks their checksums.
for artifact in "org.postgresql:postgresql:$pgjdbc" "net.sf.jt400:jt400:$jt400"; do
  (cd "$src" && "$mvn" -B -q dependency:copy -Dartifact="$artifact" -DoutputDirectory="$out" -Dmdep.stripVersion=true)
done

echo "built $(git -C "$src" rev-parse --short HEAD) of mapepire-jdbc into $out:"
ls -1 "$out"/*.jar
