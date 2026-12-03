import { createApp } from './app.mjs';
import { createCatalogSync, createInstructionProxy, createProvider } from './provider.mjs';
import { createMonitor } from './monitor.mjs';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const request = createProvider();
request.instruction = createInstructionProxy();
const catalog = createCatalogSync();
const monitor = catalog ? createMonitor({ catalog }) : null;
const server = createApp({ request, catalog, monitor });
server.requestTimeout = 20000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxConnections = 128;
server.listen(port, host, () => console.log(`Relay API: http://${host}:${port}`));
if (catalog) {
  const updateCatalog = () => catalog.refresh().then(data => console.log(`Provider catalog updated: ${data.data.length} models`)).catch(error => console.error(`Provider catalog update failed: ${error.message}`));
  catalog.refresh().then(() => monitor.start()).catch(error => { console.error(`Provider catalog update failed: ${error.message}`); monitor.start(); });
  const catalogTimer = setInterval(updateCatalog, 20 * 60 * 1000);
  catalogTimer.unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  monitor?.stop();
  server.close(() => process.exit(0));
});
