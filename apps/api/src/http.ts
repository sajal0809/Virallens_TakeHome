import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { requireJsonForMutations } from './auth.js';
import { config } from './config.js';
import { LlmError } from './llm.js';
import { usingBlob } from './storage.js';
import { authRouter } from './routes/auth.js';
import { chatRouter } from './routes/chat.js';
import { documentsRouter } from './routes/documents.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // The web app proxies /api/* to this server (same origin), so no CORS is enabled:
  // other origins cannot call the API with the user's cookie.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(cookieParser());
  app.use(requireJsonForMutations);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    // Reports which provider is configured (never the key) so a deploy can be verified.
    const configured = Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY);
    const googleSignIn = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
    res.json({
      ok: true,
      provider: configured ? config.provider : 'missing',
      answers: config.groqApiKey ? `groq:${config.groqChatModel}` : configured ? `${config.provider}:${config.chatModel}` : 'missing',
      // Every model an answer can fall back to, in order (free quotas are per model).
      answerChain: [
        ...(config.groqApiKey ? [config.groqChatModel, config.groqFallbackModel].filter(Boolean).map((m) => `groq:${m}`) : []),
        ...(configured ? [config.chatModel, config.chatFallbackModel].filter(Boolean).map((m) => `${config.provider}:${m}`) : []),
      ],
      googleSignIn,
    });
  });
  app.get('/api/config', (_req, res) => {
    res.json({ uploadMode: usingBlob() ? 'blob' : 'direct' });
  });

  app.use('/api/auth', authRouter);
  app.use('/api', documentsRouter);
  app.use('/api', chatRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Express 5 forwards rejected promises here. Never echo internals or document text.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof LlmError) {
      // Provider errors carry quota/auth details, never document text; log them for operators.
      console.error('model provider error', { status: err.status, error: err.message });
      if (res.headersSent) return;
      if (err.status === 429) {
        res.status(503).json({
          error: 'The AI service is at its rate limit right now. Please wait a minute and try again.',
        });
      } else {
        res.status(502).json({ error: 'The AI service returned an error. Please try again.' });
      }
      return;
    }
    const status = typeof err === 'object' && err && 'status' in err ? Number(err.status) : 500;
    if (status >= 500) {
      console.error('request failed', { error: err instanceof Error ? err.message : String(err) });
    }
    if (res.headersSent) return;
    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: status === 413 ? 'File too large' : status < 500 ? 'Bad request' : 'Something went wrong. Please try again.',
    });
  });

  return app;
}
