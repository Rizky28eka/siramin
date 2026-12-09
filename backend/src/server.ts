import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
const app = buildApp();
await app.listen({ port: cfg.PORT, host: cfg.HOST });
console.log(`siramin-backend listening on ${cfg.HOST}:${cfg.PORT}`);
