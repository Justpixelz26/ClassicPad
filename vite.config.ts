import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
export default defineConfig(({ mode }) => {
  // Until the logo file is in site/public, the site shows the approved one from the live domain.
  process.env.VITE_LOGO ??= loadEnv(mode, 'site').VITE_LOGO ?? 'https://classicpad.io/logo.png';
  return { root: 'site', plugins: [react(), nodePolyfills({ include: ['buffer'], globals: { Buffer: true, global: false, process: false } })], build: { outDir: '../public', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 900 }, server: { proxy: { '/api': process.env.API_PROXY ?? 'http://127.0.0.1:8787' } } };
});
