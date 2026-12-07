import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// GitHub Pages serves the project site under /danims-launchpad/.
// Hash-based routing keeps every route working from that static base.
export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/danims-launchpad/' : '/',
  plugins: [react()],
}))
