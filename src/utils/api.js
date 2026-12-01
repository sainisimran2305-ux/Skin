/**
 * Resolve the backend API base URL cleanly across local dev and Render production.
 */
export function getApiBaseUrl() {
  if (import.meta.env.VITE_API_URL) {
    return import.meta.env.VITE_API_URL.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined' && window.location.hostname.endsWith('onrender.com')) {
    return 'https://prakriti-backend.onrender.com';
  }
  return 'http://localhost:8000';
}
