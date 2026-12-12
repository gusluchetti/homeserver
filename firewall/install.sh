#!/bin/sh
# Check the rules, install them, and load them now and at every boot. Run with sudo.
# Safe to run again after editing hostfw.nft or hostfw.local.nft.
set -eu
cd "$(dirname "$0")"
[ -f hostfw.local.nft ] || { echo "copy hostfw.local.nft.example to hostfw.local.nft and fill it in first" >&2; exit 1; }
install -Dm644 hostfw.local.nft /etc/nftables.d/hostfw.local.nft
nft -c -f hostfw.nft
install -Dm644 hostfw.nft /etc/nftables.d/hostfw.nft
install -m644 hostfw.service /etc/systemd/system/hostfw.service
systemctl daemon-reload
systemctl enable hostfw.service
systemctl restart hostfw.service
nft list table inet hostfw | grep -c . | xargs echo "hostfw loaded, lines:"
