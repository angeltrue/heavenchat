import { defineConfig } from 'vite';

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "font-src 'self'",
  "connect-src 'self' https: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "worker-src 'self'",
  "manifest-src 'self'",
].join('; ');

const rawBase = process.env.PAGES_BASE;
const base = rawBase ? (rawBase.endsWith('/') ? rawBase : `${rawBase}/`) : '/';

export default defineConfig({
  base,
  plugins: [
    {
      name: 'heaven-prod-csp',
      apply: 'build',
      transformIndexHtml(html) {
        const meta = `<meta http-equiv="Content-Security-Policy" content="${PROD_CSP}" />`;
        return html.replace('<!-- CSP -->', meta);
      },
    },
  ],
  build: {
    target: 'es2022',
    sourcemap: false,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
  },
  worker: { format: 'es' },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
});
