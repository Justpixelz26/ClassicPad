import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
export default defineConfig(() => {
  return { root: 'site', plugins: [react(), nodePolyfills({ include: ['buffer'], globals: { Buffer: true, global: false, process: false } })], build: { outDir: '../public', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 900 }, server: { proxy: { '/api': process.env.API_PROXY ?? 'http://127.0.0.1:8787' } } };
});
