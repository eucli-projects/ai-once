import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url))

// 开发期只读桥接：仅当侧车 URL 与令牌同时存在时注册，供浏览器开发模式读取连接信息。
// 环境变量缺失时不注册任何路由，普通开发服务器与 `vite build` 正式产物保持原行为。
function devBridgePlugin(): Plugin {
  return {
    name: 'ai-once-dev-bridge',
    apply: 'serve',
    configureServer(server) {
      const url = process.env.AI_ONCE_DEV_BACKEND_URL
      const token = process.env.AI_ONCE_DEV_BACKEND_TOKEN
      if (!url || !token) return
      const dataDir = process.env.AI_ONCE_DEV_DATA_DIR || ''
      const route = '/__ai_once_dev_endpoint'
      server.middlewares.use((request, response, next) => {
        if (request.method !== 'GET' || request.url?.split('?')[0] !== route) {
          next()
          return
        }
        response.statusCode = 200
        response.setHeader('Content-Type', 'application/json; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.end(JSON.stringify({ url, token, dataDir }))
      })
    },
  }
}

export default defineConfig({
  cacheDir: process.env.AI_ONCE_VITE_CACHE_DIR || path.join(ROOT_DIR, 'node_modules/.vite'),
  clearScreen: false,
  plugins: [react(), devBridgePlugin()],
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（环境变量 > launch/launch.local.json 的 devServerPort），缺省 1436。
    port: devServerPort(),
    strictPort: true,
    watch: {
      // 构建产物与源码仓外的托管目录不参与文件监听，避免拖慢开发服务器首屏。
      ignored: [
        '**/src-tauri/**',
        '**/backend-go/**',
        '**/dist/**',
        '**/dist-app/**',
        '**/.tmp/**',
      ],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
