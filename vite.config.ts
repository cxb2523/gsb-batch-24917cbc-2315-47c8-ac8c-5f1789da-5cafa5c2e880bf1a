import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import type { Plugin } from 'vite';

// Inline GLSL loader: imports of *.glsl files become ES module string exports.
// Using an inline plugin avoids an extra dependency (vite-plugin-glsl) while
// keeping .glsl imports typed and tree-shake-safe.
function glslLoader(): Plugin {
  return {
    name: 'glsl-loader',
    transform(code, id) {
      if (id.endsWith('.glsl')) {
        return { code: `export default ${JSON.stringify(code)};`, map: null };
      }
    },
  };
}

// Production-ready CSP (mirrors the <meta> in index.html and public/_headers).
// Exported so the strict policy stays a single documented reference; the dev
// server uses DEV_CSP_DIRECTIVES below.
// Intentionally omits 'unsafe-eval' — WebGL gl.compileShader() is a native
// GPU API call and is unaffected by the eval restriction.
// worker-src includes blob: for dynamically constructed null-origin Workers
// used in the sandboxed math-shader mode (Phase 5).
export const CSP_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "upgrade-insecure-requests",
].join('; ');

// Dev-only CSP. Vite injects an inline React-Refresh preamble and an inline
// /@vite/client module, and the HMR socket uses ws:// on the dev origin, so
// the strict production policy would block the app from mounting at all under
// `npm run dev`. These relaxations apply ONLY to the dev server (the built
// bundle keeps CSP_DIRECTIVES via the index.html meta tag and public/_headers).
const DEV_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

/**
 * In dev, replace the strict production CSP <meta> in index.html with the
 * dev policy (the server also sends DEV_CSP_DIRECTIVES as an HTTP header;
 * two policies would both be enforced, so the meta must match the relaxed
 * dev needs). In build/preview the original meta is untouched.
 */
function devCspMeta(): Plugin {
  return {
    name: 'auraascii-dev-csp-meta',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(
        /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/,
        `<meta http-equiv="Content-Security-Policy" content="${DEV_CSP_DIRECTIVES}" />`,
      );
    },
  };
}

// Set base to the repo name when building for GitHub Pages; use / for local dev.
const base = process.env.GITHUB_ACTIONS === 'true' ? '/auraascii/' : '/';

export default defineConfig({
  base,
  plugins: [react(), glslLoader(), devCspMeta()],

  resolve: {
    alias: {
      '@engine':     path.resolve(__dirname, 'src/engine'),
      '@sources':    path.resolve(__dirname, 'src/sources'),
      '@components': path.resolve(__dirname, 'src/components'),
      '@utils':      path.resolve(__dirname, 'src/utils'),
      '@workers':    path.resolve(__dirname, 'src/workers'),
      '@data':       path.resolve(__dirname, 'src/data'),
      '@lib':        path.resolve(__dirname, 'src/lib'),
    },
  },

  server: {
    headers: {
      'Content-Security-Policy': DEV_CSP_DIRECTIVES,
      'X-Content-Type-Options':  'nosniff',
      'X-Frame-Options':          'DENY',
      'Referrer-Policy':          'no-referrer',
    },
  },

  // Pre-bundle gifuct-js during dep optimisation to ensure CJS->ESM conversion
  // runs at startup rather than on first import during the GIF decode path.
  optimizeDeps: {
    include: ['gifuct-js'],
  },

  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          react: ['react', 'react-dom'],
        },
      },
    },
  },
});
