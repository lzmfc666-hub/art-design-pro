// Only Vite-generated browser JS and CSS carry a content fingerprint.
export function assetCacheControl(pathname) {
  return /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/.test(pathname)
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600'
}
