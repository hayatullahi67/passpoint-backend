// Vercel runs this file. It loads the app that `npm run vercel-build`
// compiled into dist/, so Vercel never has to compile the TypeScript itself.
// On a computer, use `npm run dev` (src/server.ts) instead.
export { default } from './dist/app.js';
