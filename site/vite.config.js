import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import prefixSelector from 'postcss-prefix-selector';

// local/dashboard/styles.css styles a whole document; on skillar.sh it must only
// style the embedded views, with its :root tokens replaced by src/dashboard/embed.css.
const localDashboardStyles = /[\\/]local[\\/]dashboard[\\/]styles\.css$/;
const embedPrefix = '.dash-embed';

// The pages that wait for a script before showing anything carry their own "could not load" notice.
const bootGuard = {
  name: 'boot-guard',
  transformIndexHtml: html => html.replace('<!-- boot-guard -->',
    () => `<script>\n${readFileSync(new URL('./src/boot-guard.js', import.meta.url), 'utf8')}</script>`),
};

export default defineConfig({
  plugins: [react(), bootGuard],
  build: {
    rollupOptions: {
      output: {
        // The consent pages the Worker draws (public/mcp-consent.css) load the same font file by this name.
        assetFileNames: asset => asset.names?.includes('PretendardVariable.woff2') ? 'fonts/[name][extname]' : 'assets/[name]-[hash][extname]',
      },
      input: {
        landing: 'index.html',
        notFound: '404.html',
        login: 'login/index.html',
        connections: 'connections/index.html',
        dashboard: 'dashboard/index.html',
        skills: 'skills/index.html',
        sessions: 'sessions/index.html',
      },
    },
  },
  resolve: {
    // The local views live outside the site package; their bare imports must
    // resolve from site/node_modules so CI builds without local/node_modules.
    dedupe: ['react', 'react-dom', 'd3-sankey', 'zod', 'prismjs', '@astryxdesign/core', '@astryxdesign/theme-neutral', '@stylexjs/stylex'],
  },
  server: { fs: { allow: ['..'] } },
  css: {
    postcss: {
      plugins: [
        prefixSelector({
          prefix: embedPrefix,
          includeFiles: [localDashboardStyles],
          transform(prefix, selector, prefixedSelector) {
            if (selector === ':root') return `${prefix}-root-tokens-unused`;
            if (selector === 'html' || selector === 'body') return prefix;
            return prefixedSelector;
          },
        }),
      ],
    },
  },
});
