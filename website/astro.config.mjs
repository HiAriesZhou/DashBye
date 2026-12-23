import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import { rewriteDocHref } from './src/lib/doc-links.mjs';

// Rewrites relative links in docs/*.md (see doc-links.mjs) and opens off-site links in place.
function rehypeDocLinks() {
  const visit = node => {
    if (node.type === 'element' && node.tagName === 'a' && typeof node.properties?.href === 'string') {
      node.properties.href = rewriteDocHref(node.properties.href);
    }
    node.children?.forEach(visit);
  };
  return tree => visit(tree);
}

export default defineConfig({
  site: 'https://dashbye.lol',
  trailingSlash: 'always',
  markdown: {
    processor: unified({ rehypePlugins: [rehypeDocLinks] }),
    shikiConfig: { themes: { light: 'github-light', dark: 'github-dark' } },
  },
  vite: {
    build: {
      // Keep bundled scripts external so strict CSP script-src 'self' works without unsafe-inline.
      assetsInlineLimit: 0,
    },
  },
});
