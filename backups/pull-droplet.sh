#!/usr/bin/env bash
# Copy the droplet's database backups here, so they outlive the droplet.
#
# Set up once: copy .env.example to .env and fill it in, make a key for this alone
# (ssh-keygen -t ed25519 -N "" -f ~/.ssh/droplet_backups), and on the droplet put its public
# half in root's authorized_keys behind a rule that lets it read the backup folder only:
#
#   command="rrsync -ro /var/backups/donguri",restrict ssh-ed25519 AAAA...
#
# Then: cp droplet-backups.* ~/.config/systemd/user/ && systemctl --user enable --now droplet-backups.timer
#
# Nothing is ever deleted to match the droplet, so a wiped or broken droplet cannot empty this
# folder; copies older than 30 days are removed here.
set -Eeuo pipefail

: "${DROPLET_SSH:?set DROPLET_SSH in backups/.env}"
DEST="${BACKUP_DEST:-$HOME/backups/droplet/donguri}"
umask 077
mkdir -p "$DEST"

rsync --archive --ignore-existing --include='donguri-*.dump' --exclude='*' \
  -e "ssh -i $HOME/.ssh/droplet_backups -o IdentitiesOnly=yes -o BatchMode=yes" \
  "$DROPLET_SSH:" "$DEST/"

find "$DEST" -name 'donguri-*.dump' -mtime +30 -delete
newest="$(ls -t "$DEST" | head -1)"
echo "newest copy: ${newest:-none}"
# A copy that stopped arriving is a failure, even when the transfer itself worked.
[ -n "$(find "$DEST" -name 'donguri-*.dump' -mmin -1560 -print -quit)" ]
