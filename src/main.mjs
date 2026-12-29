// Process entry: load the configuration and serve the API and the read-only
// WebUI console on one shared listener. Serverless-safe: no disk writes, no
// background timers; discovery runs on demand and all state is in-memory.
import http from 'node:http';
import path from 'node:path';
import { parseListen, ConfigError } from './config.mjs';
import { loadFromEnv, ENV_PREFIX } from './env.mjs';
import { Telemetry } from './telemetry.mjs';
import { ModelCatalog, PricingRegistry, decodeCapabilities, decodeLaneEntries, fetchJson, fetchModels, CAPABILITIES_URL, v2UserAgent } from './models.mjs';
import { Gateway } from './gateway/gateway.mjs';
import { ANONYMOUS_ZEN_KEY } from './gateway/shaping.mjs';
import { sendError, sendJson } from './gateway/http.mjs';
import { ANTHROPIC, CHAT, RESPONSES, SYSTEM_ONE } from './protocol/bridge.mjs';
import { createAdminServer } from './admin/admin.mjs';
import { AvailabilityStore, ProbeRunner } from './probes.mjs';

function parseArgs(argv) {
  const args = { listen: '', envFile: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '-listen' || arg === '--listen') args.listen = next();
    else if (arg === '-env-file' || arg === '--env-file') args.envFile = next();
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write(`usage: opencode2api [-env-file .env] [-listen host:port]

Configuration comes exclusively from OPENCODE2API_* environment variables (a
.env file in the working directory is read first; real environment values
win). The API and the read-only WebUI share one listener. Serverless-safe:
no disk writes and no background timers; discovery runs on demand and all
runtime state is in-memory for the instance lifetime.
`);
      process.exit(0);
    }
  }
  return args;
}

async function readJson(url, fetchImpl) {
  const text = await fetchJson(url, { Accept: 'application/json', 'User-Agent': v2UserAgent() }, fetchImpl);
  return JSON.parse(text);
}

export class App {
  constructor({ cfg, telemetry, fetchImpl = fetch }) {
    this.cfg = cfg;
    this.telemetry = telemetry;
    this.fetch = fetchImpl;
    this.pricing = new PricingRegistry();
    this.availability = new AvailabilityStore({ logger: telemetry });
    this.catalog = new ModelCatalog({
      overrides: cfg.models.protocols,
      pricing: this.pricing,
      availability: this.availability,
    });
    this.catalog.refreshSeconds = cfg.models.refresh_seconds;
    this.catalog.freeOnly = cfg.models.free_only;
    this.catalog.setAliases(cfg.models.aliases, cfg.models.strip_free_suffix);
    this.gateway = new Gateway({ cfg, catalog: this.catalog, telemetry, fetchImpl, availability: this.availability });
    this.probes = new ProbeRunner({ catalog: this.catalog, availability: this.availability, gateway: this.gateway, cfg, logger: telemetry, fetchImpl });
    this.server = null;
    this.adminHandler = null;
    this.apiBase = '';
    this.discovery = null;
    this.discoveredAt = 0;
  }

  // ensureDiscovery runs discovery once per refresh window, on demand from a
  // request. There is no background timer: a serverless instance only does
  // work while serving a request.
  ensureDiscovery() {
    const fresh = this.discoveredAt && Date.now() - this.discoveredAt < Math.max(this.cfg.models.refresh_seconds, 1) * 1000;
    if (fresh) return this.discovery ?? Promise.resolve();
    if (!this.discovery || !this.discovering) {
      this.discovering = true;
      this.discovery = this.discover()
        .catch((error) => this.telemetry.warn('discovery failed', { error: error.message }))
        .finally(() => {
          this.discovering = false;
          this.discoveredAt = Date.now();
        });
    }
    return this.discovery;
  }

  // discover refreshes the anonymous lane's model list (the primary source:
  // protocol, pricing and limits come straight from /v1/models). The 7.5MB
  // capability catalog is an optional supplement (models.catalog=true) used
  // only to fill gaps and mark deprecated models.
  async discover() {
    try {
      const [anonymousEntries, catalogData] = await Promise.allSettled([
        this.anonymousDiscovery(),
        this.cfg.models.catalog ? readJson(CAPABILITIES_URL, this.fetch) : Promise.resolve(null),
      ]);
      // The anonymous list belongs to the Zen tier: the public credential is
      // served by the Zen lane, so those models are routable there.
      const anonymousList = anonymousEntries.status === 'fulfilled' ? anonymousEntries.value : [];
      const zen = anonymousList.length ? decodeLaneEntries(anonymousList) : null;
      if (!zen) {
        this.telemetry.warn('model discovery returned no lane lists', {
          anonymous_error: anonymousEntries.status === 'rejected' ? anonymousEntries.reason?.message : '',
        });
        return;
      }
      let capabilities = null;
      if (catalogData.status === 'fulfilled' && catalogData.value) {
        capabilities = decodeCapabilities(catalogData.value);
      } else if (this.cfg.models.catalog) {
        this.telemetry.warn('capability catalog refresh failed', { error: catalogData.reason?.message });
      }
      this.catalog.replace({ zen, go: null, capabilities });
      this.pricing.installLanePrices(zen.prices);
      this.telemetry.info('model catalog refreshed', { zen: this.catalog.zen.size, go: this.catalog.go.size, source: 'lane' });
    } catch (error) {
      this.telemetry.warn('discovery failed', { error: error.message });
    }
  }

  // anonymousDiscovery lists the free tier's models with the public credential.
  async anonymousDiscovery() {
    if (!this.cfg.anonymous) return [];
    const state = this.gateway.anonymousLaneState();
    if (!state.allowed) return [];
    try {
      return await fetchModels(this.cfg.upstream.anonymous, ANONYMOUS_ZEN_KEY, this.fetch);
    } catch (error) {
      this.telemetry.warn('anonymous model catalog refresh failed', { error: error.message });
      return [];
    }
  }

  handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    // The console shares this listener: /api/* and static assets go to the
    // admin handler, inference routes to the gateway.
    if (this.adminHandler && (pathname.startsWith('/api/') || !pathname.startsWith('/v1/') && pathname !== '/healthz')) {
      // Admin data endpoints need the catalog too; without this the console
      // renders empty lists on a cold instance until an inference request
      // happens to trigger discovery. Static assets and auth skip discovery.
      const needsCatalog = /^\/api\/(debug\/models|models\/availability|monitor|discover)$/.test(pathname);
      if (needsCatalog) {
        return Promise.resolve()
          .then(() => this.ensureDiscovery())
          .then(() => this.adminHandler(req, res))
          .catch((error) => {
            this.telemetry.error('admin handler failed', { error: error.stack || error.message, path: pathname });
            if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal_error', message: 'internal server error' } });
            else res.end();
          });
      }
      return this.adminHandler(req, res);
    }
    const run = (handler) => Promise.resolve().then(handler).catch((error) => {
      this.telemetry.error('request handler failed', { error: error.stack || error.message, path: pathname });
      if (!res.headersSent) sendError(res, CHAT, 500, 'internal server error', 'server_error');
      else res.end();
    });
    if (req.method === 'GET' && pathname === '/healthz') return run(() => this.gateway.handleHealth(res));
    // Inference and model listing need the catalog; discovery runs on demand
    // (once per refresh window) instead of on a background timer.
    if (pathname.startsWith('/v1/')) return run(async () => {
      await this.ensureDiscovery();
      this.routeRequest(req, res, pathname);
    });
    sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error', param: null, code: null } });
  }

  routeRequest(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/v1/models') return this.gateway.handleModels(req, res);
    if (req.method === 'POST' && pathname === '/v1/chat/completions') return this.serveInference(req, res, CHAT);
    if (req.method === 'POST' && pathname === '/v1/responses') return this.serveInference(req, res, RESPONSES);
    if (req.method === 'POST' && pathname === '/v1/messages') return this.serveInference(req, res, ANTHROPIC);
    if (req.method === 'POST' && pathname === '/v1/systemone') return this.gateway.handleSystemOne(req, res);
    return sendError(res, CHAT, 404, `unknown endpoint ${pathname}`, 'invalid_request_error');
  }

  // serveInference runs the gateway handler for one protocol.
  serveInference(req, res, protocol) {
    return this.gateway.handleInference(req, res, protocol);
  }

  async listen() {
    const { host, port } = parseListen(this.args?.listen || this.cfg.listen);
    this.adminHandler = this.cfg.webui.enabled ? createAdminServer(this) : null;
    await new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res));
      this.server.once('error', reject);
      this.server.listen(port, host, resolve);
    });
    this.telemetry.info('listening', { address: `${host}:${port}`, webui: this.cfg.webui.enabled });
    this.apiBase = `http://127.0.0.1:${port}`;
  }

  async close() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }
}

export async function main(argv = []) {
  const args = parseArgs(argv);

  let cfg;
  try {
    cfg = loadFromEnv({ dotenvPath: path.resolve(args.envFile || process.env[ENV_PREFIX + 'ENV_FILE'] || '.env') });
  } catch (error) {
    throw error instanceof ConfigError ? error : new Error(`load configuration: ${error.message}`);
  }
  const telemetry = new Telemetry({ level: cfg.logging.level });
  const app = new App({ cfg, telemetry });
  app.args = args;
  telemetry.info('configuration loaded', { source: 'env' });
  // Listen immediately. Discovery runs on demand from the first inference
  // request (once per refresh window); there are no background timers and
  // nothing is written to disk, so the process is serverless-safe.
  await app.listen();
  const shutdown = async (signal) => {
    telemetry.info('shutting down', { signal });
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return app;
}
