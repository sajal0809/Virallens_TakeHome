import { createApp } from './http.js';

const port = Number(process.env.PORT ?? 4000);
createApp().listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});
