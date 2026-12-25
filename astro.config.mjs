import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://laiiihz.github.io',
  devToolbar: {
    enabled: false,
  },
  vite: {
    build: {
      assetsInlineLimit: 4096,
    },
  },
});
