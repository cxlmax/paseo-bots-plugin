#!/bin/sh
# Run on a dedicated Linux server with Python 3.12, venv, Git and systemd.
set -eu
umask 027
[ "$(id -u)" = 0 ] || { echo "Install as root." >&2; exit 1; }
src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
dir=/opt/paseo-kc
revision=d79386923d6ada7de9c1deb3a5ae93e5a688bd59
if ! id -u paseo-kc >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/paseo-kc --shell /usr/sbin/nologin paseo-kc
fi
install -d -m 0750 -o root -g paseo-kc "$dir"
install -d -m 0700 /etc/paseo-kc
if [ ! -d "$dir/upstream" ]; then
  git clone --branch v1.4.7 --depth 1 https://github.com/GoogleCloudPlatform/knowledge-compiler.git "$dir/upstream"
fi
[ "$(git -C "$dir/upstream" rev-parse HEAD)" = "$revision" ] || { echo "Unexpected upstream revision." >&2; exit 1; }
[ -z "$(git -C "$dir/upstream" status --porcelain)" ] || { echo "Review upstream changes first." >&2; exit 1; }
python3.12 -m venv "$dir/venv"
"$dir/venv/bin/python" -m pip install -r "$src/requirements.txt" -e "$dir/upstream"
"$dir/venv/bin/python" -m pip check
install -m 0640 "$src/replica.py" "$src/replica_store.py" "$dir"
chgrp -R paseo-kc "$dir"
chmod -R g+rX,o-rwx "$dir"
if [ ! -e /etc/paseo-kc/replica.env ]; then
  install -m 0600 "$src/replica.env.example" /etc/paseo-kc/replica.env
fi
install -m 0644 "$src/paseo-kc.service" /etc/systemd/system/paseo-kc.service
systemctl daemon-reload
echo "Provision /etc/paseo-kc/replica.env, then run systemctl enable --now paseo-kc."
