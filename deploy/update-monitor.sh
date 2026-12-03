set -eu
release=/var/tmp/relay-ai-release.tar.gz
backup=/var/tmp/relay-ai-before-monitor.tar.gz
tar -czf "$backup" -C /opt/relay-ai dist server deploy
cp /etc/systemd/system/relay-ai.service /var/tmp/relay-ai-before-monitor.service
cp /etc/nginx/conf.d/relay.conf /var/tmp/relay-ai-before-monitor.conf
tar -xzf "$release" -C /opt/relay-ai --no-same-owner
chown -R root:root /opt/relay-ai/server /opt/relay-ai/dist /opt/relay-ai/deploy
chmod -R go-w /opt/relay-ai/server /opt/relay-ai/dist /opt/relay-ai/deploy
install -m 644 /opt/relay-ai/deploy/relay-ai.service /etc/systemd/system/relay-ai.service
install -m 644 /opt/relay-ai/deploy/relay.conf /etc/nginx/conf.d/relay.conf
nginx -t
systemctl daemon-reload
systemctl restart relay-ai
systemctl reload nginx
systemctl is-active relay-ai nginx
