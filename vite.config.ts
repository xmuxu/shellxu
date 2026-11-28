import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  base: './',
  plugins: [
    react(),
    {
      name: 'shellxu-development-csp',
      transformIndexHtml(html, context) {
        // React Refresh injects a development-only inline preamble. Packaged CSP stays strict.
        return context.server
          ? html.replace("script-src 'self';", "script-src 'self' 'unsafe-inline';")
          : html;
      },
    },
  ],
  optimizeDeps: { entries: ['index.html'] },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      ignored: [
        '**/release/**',
        '**/test-results/**',
        '**/.shellxu-data/**',
        '**/dist-electron/**',
      ],
    },
  },
});
