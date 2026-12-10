// Vercel entrypoint (zero-config Express): the default-exported app runs as one
// Vercel Function on Fluid compute (300 s default duration, enough for ingestion).
// Local development uses src/dev.ts, which calls listen().
import { createApp } from './http.js';

export default createApp();
