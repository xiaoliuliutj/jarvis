import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // 构建产物用相对路径：Electron 在没有 Vite 时用 file:// 直接加载 dist/index.html，
  // 绝对路径 /assets/... 会 ERR_FILE_NOT_FOUND 白屏。
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    allowedHosts: ['localhost', '127.0.0.1'],
    headers: {
      'Access-Control-Allow-Origin': '*',
    },
  },
})

