#!/usr/bin/env bash
# RS #598: stages a package tree from stand-in binaries and checks that the tarball carries the agent skill at both
# install paths, byte-identical to skills/rsale/SKILL.md, and that no package script writes under a user's home.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" "$WORK/root" "$WORK/x"
printf 'stand-in\n' > "$WORK/src/RSale"
printf '\177ELF' > "$WORK/src/cloak-runtime"
truncate -s 11000000 "$WORK/src/cloak-runtime"
chmod 0755 "$WORK/src/RSale" "$WORK/src/cloak-runtime"

stage_tree "$WORK/src" "$WORK/root"
tar --owner=0 --group=0 --numeric-owner -czf "$WORK/root.tar.gz" -C "$WORK" root
tar -tzvf "$WORK/root.tar.gz" | grep 'SKILL\.md'
tar -xzf "$WORK/root.tar.gz" -C "$WORK/x"
for f in opt/rsale/skills/rsale/SKILL.md usr/share/rsale/skills/rsale/SKILL.md; do
  cmp "$REPO/skills/rsale/SKILL.md" "$WORK/x/root/$f"
  [[ "$(stat -c %a "$WORK/x/root/$f")" == 644 ]] || { echo "bad mode on $f" >&2; exit 1; }
done
grep -q '^/usr/share/rsale$' "$HERE/rsale.spec" || { echo "rsale.spec %files does not list /usr/share/rsale" >&2; exit 1; }
if grep -nE '\$\{?HOME|~/' "$HERE"/rsale.spec "$HERE"/PKGBUILD "$HERE"/build-deb.sh | grep -i skill; then
  echo "a package script writes a skill under the user's home" >&2
  exit 1
fi
for hook in postinst preinst post_install '%post'; do
  if grep -nE "^[[:space:]]*$hook\b" "$HERE"/rsale.spec "$HERE"/PKGBUILD "$HERE"/build-deb.sh; then
    echo "unexpected install hook: $hook" >&2
    exit 1
  fi
done
echo "skill packaging: OK"
