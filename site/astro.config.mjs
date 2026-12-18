import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import { remarkPlaceholders } from './src/remark/placeholders.mjs';

// Cloudflare Pages: Root directory = site, Build command = npm run build, Output = dist
export default defineConfig({
  site: 'https://agear.cc',
  output: 'static',
  trailingSlash: 'ignore',
  build: { format: 'directory' },
  markdown: {
    // Plain monospace code blocks (no runtime/Shiki color payload); see global.css.
    syntaxHighlight: false,
    // Replace {{PLACEHOLDER}} tokens in docs Markdown from src/config.ts.
    processor: unified({ remarkPlugins: [remarkPlaceholders], smartypants: false }),
  },
  devToolbar: { enabled: false },
});
