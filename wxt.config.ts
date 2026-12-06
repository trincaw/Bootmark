import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  manifestVersion: 3,
  manifest: ({ browser }) => {
    const base = {
      name: 'Bootmark',
      description:
        'Cross-browser bookmark synchronization using a user-provided GitHub repository.',
      permissions: ['bookmarks', 'storage', 'alarms'],
      host_permissions: ['https://api.github.com/*'],
    };

    if (browser === 'firefox') {
      return {
        ...base,
        browser_specific_settings: {
          gecko: {
            id: 'bootmark@bootmark.dev',
            strict_min_version: '128.0',
            data_collection_permissions: {
              required: ['none'],
            },
          },
        },
      };
    }

    return base;
  },
});
