#!/bin/sh
# Start the harness with the profile the IMAGE was built with, then hand over to the CMD.
#
# Why this exists: docker-compose mounts the named volume `saip-dsh-home` at /root/.dsh, and Docker
# populates a named volume from the image **only when the volume is first created**. So rebuilding the
# image with a changed profile silently changed nothing for anyone with an existing volume — the harness
# kept running the stale profile from the volume while the image advertised the new one. Observed exactly
# that way while verifying #255: a rebuilt image with `defaultModel` added reported zero copies of the key
# inside the container.
#
# That is the same failure class as #244 ("installed inert") and #233 ("never registered"): the artifact
# says one thing and the system does another, with nothing in between complaining. Configuration is not
# user data — the image is authoritative for the profile, the volume is authoritative for sessions,
# goals and archives.
#
# Nothing here deletes session history: only the profile directory is synced.
set -eu

SRC=/opt/saip/profile
DST=/root/.dsh/profiles/saip

if [ -d "$SRC" ]; then
  mkdir -p "$DST"
  # -p preserves timestamps so an unchanged file is not rewritten every start.
  cp -Rp "$SRC/." "$DST/"
  # The volume may hold a profile the image no longer declares; compare and say so rather than letting
  # a stale file win by being loaded after the copy.
  for f in cordis.patch.yml cordis.yml; do
    if [ -f "$DST/$f" ] && ! cmp -s "$SRC/$f" "$DST/$f" 2>/dev/null; then
      echo "[saip-dsh] profile/$f was stale in the dsh-home volume; replaced from the image" >&2
    fi
  done
fi

exec "$@"
