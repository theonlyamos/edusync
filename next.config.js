/** @type {import('next').NextConfig} */
const nextConfig = {
    reactStrictMode: true,
    serverExternalPackages: ['@google/genai', 'bufferutil', 'utf-8-validate'],
    // @insyteai/shared exports TypeScript source (no build step); Next must transpile it.
    transpilePackages: ['@insyteai/shared']
}

module.exports = nextConfig 