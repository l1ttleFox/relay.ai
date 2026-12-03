set -eu
systemctl is-active relay-ai nginx
/opt/relay-runtime/node/bin/node --input-type=module -e '
import {readFile} from "node:fs/promises";
const response = await fetch("http://127.0.0.1:3000/api/catalog");
const data = await response.json();
if (!response.ok || data.healthSource !== "relay-probes") process.exit(1);
const tested = data.data.filter(m => m.checkedAt);
console.log(JSON.stringify({models:data.data.length,monitoringKeyUnavailable:data.monitoringKeyUnavailable,tested:tested.length,healthy:tested.filter(m=>m.ttftMs !== null).length,samples:tested.slice(0,3).map(m=>({id:m.id,checks:m.requests,uptime:m.uptime,ttftMs:m.ttftMs}))}));
const history = JSON.parse(await readFile("/var/lib/relay-ai/model-health.json", "utf8"));
console.log("Persistent history:", Object.keys(history).length, "models");
if ((!tested.length || !Object.keys(history).length) && !data.monitoringKeyUnavailable) process.exit(1);
'
journalctl -u relay-ai -n 8 --no-pager
