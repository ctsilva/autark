import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Plugin, type ViteDevServer, defineConfig } from 'vite';

export function pluginWatchNodeModules(modules: string[]) {
  const pattern = `/node_modules\\/(?!${modules.join('|')}).*/`;
  return {
    name: 'watch-node-modules',
    configureServer: (server: ViteDevServer): void => {
      server.watcher.options = {
        ...server.watcher.options,
        ignored: [new RegExp(pattern), '**/.git/**'],
      };
    },
  };
}

// autk-db loads DuckDB's worker and wasm from beside its own module. Vite does not
// see those URLs (they are built at run time), so copy them next to the built chunks.
const DUCKDB_ASSETS = [
  'duckdb-mvp.wasm',
  'duckdb-browser-mvp.worker.js',
  'duckdb-eh.wasm',
  'duckdb-browser-eh.worker.js',
];

export function pluginDuckDbAssets(): Plugin {
  let assetsDir = 'assets';
  return {
    name: 'autk-duckdb-assets',
    apply: 'build',
    configResolved(config) {
      assetsDir = config.build.assetsDir;
    },
    generateBundle() {
      const dist = dirname(createRequire(import.meta.url).resolve('@urban-toolkit/autk-db'));
      for (const file of DUCKDB_ASSETS) {
        this.emitFile({
          type: 'asset',
          fileName: `${assetsDir}/${file}`,
          source: readFileSync(join(dist, file)),
        });
      }
    },
  };
}

export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        // Shared dependency chunks import one another; keep module order so that
        // d3-geo's top-level code does not run before d3-array defines Adder.
        strictExecutionOrder: true,
        codeSplitting: {
          groups: [{
            name: 'dependencies',
            test: /[\\/](?:node_modules|dist)[\\/]/,
            maxSize: 350_000,
            entriesAware: true,
          }],
        },
      },
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        niteroi: fileURLToPath(new URL('./src/niteroi/main.html', import.meta.url)),
        provenance: fileURLToPath(new URL('./src/provenance/main.html', import.meta.url)),
        shadows: fileURLToPath(new URL('./src/shadows/main.html', import.meta.url)),
        urbane: fileURLToPath(new URL('./src/urbane/main.html', import.meta.url)),
        'urban-pulse': fileURLToPath(new URL('./src/urban-pulse/main.html', import.meta.url)),
      },
    },
  },
  plugins: [
    pluginDuckDbAssets(),
    pluginWatchNodeModules([
      '@urban-toolkit/autk-core',
      '@urban-toolkit/autk-map',
      '@urban-toolkit/autk-db',
      '@urban-toolkit/autk-plot',
      '@urban-toolkit/autk-compute',
    ]),
  ],
  optimizeDeps: {
    exclude: [
      '@urban-toolkit/autk-core',
      '@urban-toolkit/autk-map',
      '@urban-toolkit/autk-db',
      '@urban-toolkit/autk-plot',
      '@urban-toolkit/autk-compute',
    ],
  },

  server: {
    fs: {
      allow: ['..'],
    },
    open: process.env.PLAYWRIGHT ? false : '/',
    cors: {
      origin: '*',
      allowedHeaders: 'Range, Content-Type, Authorization',
      exposedHeaders: 'Content-Range',
    },
  },
});
