import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
export default defineConfig({
  base: './',
  plugins: [react(), tailwind()],
  build: {
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        manualChunks: {
          icons: ['lucide-react'],
          runtime: [
            'react',
            'react-dom',
            'react-dom/client',
            '@tanstack/react-query',
            '@tanstack/react-router',
          ],
        },
      },
    },
  },
})
