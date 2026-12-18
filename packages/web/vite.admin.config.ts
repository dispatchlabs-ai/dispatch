import { defineConfig, mergeConfig } from 'vite';
import shared from './vite.config';

export default mergeConfig(
  shared,
  defineConfig({
    build: { outDir: 'dist/admin', rollupOptions: { input: 'admin.html' } },
  }),
);
