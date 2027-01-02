import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import solidJs from '@astrojs/solid-js';
import { docsKit } from '@f0rbit/ui/starlight';

const github = 'https://github.com/f0rbit/corpus';

export default defineConfig({
  integrations: [
    solidJs(),
    starlight({
      title: '@f0rbit/corpus',
      description: 'Functional snapshotting library for TypeScript',
      plugins: [
        docsKit({
          name: '@f0rbit/corpus',
          mark: './src/assets/logo.svg',
          package: '../package.json',
          links: [
            { label: 'GitHub', href: github },
            { label: 'Docs', href: '/getting-started/' },
          ],
          // A static GitHub Pages build has no runtime env; pk_* ingest keys are write-only.
          analytics: {
            project: 'project_48a94a81-b0ef-4bc9-b7f9-c1d08dae78f5',
            key: 'pk_project4_d0b2f338464827cc064fae49',
          },
        }),
      ],
      social: [{ icon: 'github', label: 'GitHub', href: github }],
      customCss: ['./src/styles/custom.css'],
      head: [
        {
          tag: 'meta',
          attrs: {
            name: 'google-site-verification',
            content: '3ilm2YAZDrg4jakb38CkhoubqHXKA_o4mMh4tFYCVls',
          },
        },
      ],
      sidebar: [
        {
          label: 'Getting Started',
          slug: 'getting-started',
        },
        {
          label: 'Guides',
          items: [
            { label: 'Storage Backends', slug: 'guides/backends' },
            { label: 'Cloudflare Deployment', slug: 'guides/cloudflare' },
            { label: 'SST Integration', slug: 'guides/sst' },
            { label: 'Events and Observability', slug: 'guides/events-and-observability' },
            { label: 'Observations', slug: 'guides/observations' },
            { label: 'Entities', slug: 'guides/entities' },
            { label: 'Transactions', slug: 'guides/transactions' },
            { label: 'Version Sets', slug: 'guides/version-sets' },
            { label: 'Pipeline Templates', slug: 'guides/pipeline-templates' },
            { label: 'Bundles', slug: 'guides/bundles' },
            { label: 'Testing Patterns', slug: 'guides/testing' },
          ],
        },
        {
          label: 'CLI',
          items: [
            { label: 'Overview', slug: 'cli/overview' },
            { label: 'Configuration', slug: 'cli/configuration' },
            { label: 'Clone Semantics', slug: 'cli/clone' },
          ],
        },
        {
          label: 'Testing',
          items: [
            { label: 'Overview', slug: 'testing/overview' },
            { label: 'Arbitraries', slug: 'testing/arbitraries' },
            { label: 'Laws', slug: 'testing/laws' },
            { label: 'Vending', slug: 'testing/vending' },
          ],
        },
        {
          label: 'Core',
          items: [
            { label: 'create_corpus', slug: 'api/core/create-corpus' },
            { label: 'create_store', slug: 'api/core/create-store' },
            { label: 'define_store', slug: 'api/core/define-store' },
            { label: 'Observations', slug: 'api/core/observations' },
            { label: 'Pointers', slug: 'api/core/pointers' },
            { label: 'Types', slug: 'api/core/types' },
          ],
        },
        {
          label: 'Backends',
          items: [
            { label: 'Memory', slug: 'api/backends/memory' },
            { label: 'File System', slug: 'api/backends/file' },
            { label: 'Cloudflare', slug: 'api/backends/cloudflare' },
            { label: 'Layered', slug: 'api/backends/layered' },
            { label: 'Types', slug: 'api/backends/types' },
            { label: 'Extending', slug: 'api/extending-backends' },
          ],
        },
        {
          label: 'Codecs',
          slug: 'api/codecs',
        },
        {
          label: 'Streaming',
          slug: 'api/streaming',
        },
        {
          label: 'Utilities',
          slug: 'api/utilities',
        },
        {
          label: 'Drizzle Schema',
          slug: 'api/schema',
        },
        {
          label: 'Copy',
          slug: 'api/copy',
        },
        {
          label: 'Gc',
          slug: 'api/gc',
        },
        {
          label: 'Bundle',
          slug: 'api/bundle',
        },
      ],
    }),
  ],
  site: 'https://f0rbit.github.io',
  base: '/corpus',
});
