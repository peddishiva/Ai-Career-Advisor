/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
      {
        protocol: 'https',
        hostname: 'avatars.githubusercontent.com',
      },
    ],
    formats: ['image/avif', 'image/webp'],
    minimumCacheTTL: 60 * 60 * 24 * 30, // 30 days
    unoptimized: process.env.NODE_ENV !== 'production', // Only optimize in production
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  // Standard Next.js output (compatible with `next start`, `preview`, and Vercel)
  // Disable source maps for faster builds
  productionBrowserSourceMaps: false,
  // Configure build output
  distDir: '.next',
  generateBuildId: async () => {
    return process.env.VERCEL_GIT_COMMIT_SHA || 'build';
  },
  // Enable compression
  compress: true,
  // Enable HTTP/2
  httpAgentOptions: {
    keepAlive: true,
  },
  // Prevent Next.js 16 dev hydration from stalling on HMR WebSocket when WS is unavailable
  experimental: {
    reactDebugChannel: false,
  },
};

module.exports = nextConfig;
