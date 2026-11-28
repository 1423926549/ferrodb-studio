import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          codemirror: [
            '@codemirror/view',
            '@codemirror/state',
            '@codemirror/lang-sql',
            '@codemirror/autocomplete',
            '@codemirror/commands',
            '@codemirror/language',
            '@lezer/highlight',
          ],
        },
      },
    },
  },
});
