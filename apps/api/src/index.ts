// Vercel entrypoint (zero-config Express): the default-exported app runs as one
// Vercel Function on Fluid compute (300 s default duration, enough for ingestion).
// Vercel's detector requires this file to import express itself.
// Local development uses src/dev.ts, which calls listen().
import type { Express } from 'express';
import express from 'express';
import { createApp } from './http.js';

void express; // imported so Vercel detects this file as the Express entrypoint
const app: Express = createApp();

export default app;
