/// <reference types="vitest" />
import path from 'path';
import { defineConfig } from 'vite';

const isExternal = (id: string) =>
  id === 'electron' ||
  id === '@trpc/server' ||
  id.startsWith('@trpc/server/') ||
  id === '@trpc/client' ||
  id.startsWith('@trpc/client/');

module.exports = defineConfig({
  base: './',
  build: {
    lib: {
      entry: path.resolve(__dirname, './index.ts'),
      name: 'electron-trpc',
      formats: ['es', 'cjs'],
      fileName: (format) => ({ es: 'main.mjs', cjs: 'main.cjs' })[format as 'es' | 'cjs'],
    },
    outDir: path.resolve(__dirname, '../../dist'),
    rollupOptions: {
      external: isExternal,
    },
  },
});
