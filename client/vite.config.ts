import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // The libraries change only when a dependency does, so a deploy
            // of Parley's own code leaves this file's name, and browsers'
            // copies of it, alone. ffmpeg stays out: it loads on demand.
            {
              name: "vendor",
              test: /node_modules[\\/](?!@ffmpeg[\\/])/,
            },
          ],
        },
      },
    },
  },
  optimizeDeps: {
    exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/util"],
  },
  server: {
    host: true,
    proxy: {
      "/upload": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
});
