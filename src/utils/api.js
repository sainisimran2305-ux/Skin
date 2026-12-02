/**
 * Resolve the backend API base URL cleanly across local dev, Cloudflare Workers, and Render production.
 */
export function getApiBaseUrl() {
  if (import.meta.env.VITE_API_URL) {
    return import.meta.env.VITE_API_URL.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
      return 'http://localhost:8000';
    }
    return 'https://skin-xe7f.onrender.com';
  }
  return 'http://localhost:8000';
}
