/* eslint-disable @typescript-eslint/no-require-imports */
const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Native and worker-based packages that must not be bundled by webpack
  serverExternalPackages: ['@napi-rs/canvas', 'pdfjs-dist'],
  outputFileTracingRoot: path.resolve(__dirname),
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'covers.openlibrary.org' },
      { protocol: 'https', hostname: 'image.unsplash.com' },
      { protocol: 'https', hostname: '*.public.blob.vercel-storage.com' }
    ]
  }
};

module.exports = nextConfig;
