# Production: https://185.252.147.140

Frontend: `/opt/relay-ai/dist`, served by Nginx. API: `relay-ai.service`,
unprivileged `relay-ai` user, `127.0.0.1:3000`, Node 24 in
`/opt/relay-runtime/node`. No production dependency installation is needed.
Other projects and VPN/proxy services are not part of this deployment.

Configuration: `relay.conf` and `relay-ai.service`. API has a 256 MiB memory
limit and 50% CPU quota. Nginx has 192 MiB and 50% CPU limits. Incoming proxy
requests have per-IP and global rate limits; upstream responses are capped
at 2 MiB, with at most 16 active application requests. These are safeguards,
not a guarantee against denial of service or host compromise.

HTTPS uses a short-lived Let's Encrypt IP certificate (`relay-ip`).
`relay-cert-renew.timer` checks every 6 hours; its deploy hook validates and
reloads Nginx after successful renewal. Check renewal failures regularly:

```sh
systemctl status relay-ai nginx relay-cert-renew.timer
journalctl -u relay-ai -n 50
journalctl -u relay-cert-renew -n 50
/opt/relay-runtime/certbot/bin/certbot certificates
```

Updates: test/build locally (`npm ci`, `npm test`, `npm run build`) and
upload only `dist/`, `server/` and deployment configs. Do not upload `.env`,
HAR files, browser profiles or other projects' credentials. Set
`VITE_API_URL=https://185.252.147.140` when building if the local `.env`
contains an old Render URL. Restart only `relay-ai` after backend changes;
validate Nginx config before reloading. `install.sh` is first-install only.

The SSH helper uses `RELAY_SSH_PASSWORD` from the invoking process and pins
the host key observed on the first SSH connection; that initial key was
not independently verified. Prefer an SSH key, and rotate the password
shared in chat. No credentials are embedded in deployment files.

Catalog/health monitoring uses `CVC_CATALOG_KEY` from `/etc/relay-ai.env` (root-only,
mode 600). `StateDirectory=relay-ai` creates writable persistent storage in
`/var/lib/relay-ai` for rolling 24-hour checks. Deploys must preserve that directory.
The Nginx API timeout is 70 seconds for manual model tests (60-second upstream cap).

The existing GitHub Pages workflow no longer runs automatically on push
after this change is committed and pushed. Existing Pages publication and
Render service must still be disabled through their respective accounts.
The Render service and GitHub repository settings have not been changed
by this deployment.
