/**
 * downloadShare — save a real backend file (PDF/CSV) or generated text to the
 * device cache and open the native share sheet. Authenticated downloads use
 * the same base URL + access token as src/lib/api.js. Throws on failure so
 * callers can show an honest error — never fakes a download.
 */
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import api from './api';
import { getAccessToken } from './tokenStore';

const safeName = (n) => String(n || 'download').replace(/[^\w.\-]+/g, '_');

async function shareFile(uri, mimeType) {
  if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available on this device.');
  await Sharing.shareAsync(uri, { mimeType, dialogTitle: 'Share file' });
}

/** Download an authenticated API file (path like '/billing/me/invoices/ID/invoice.pdf'). */
export async function downloadAndShare(path, filename, mimeType = 'application/pdf') {
  const token = await getAccessToken();
  const dest = `${FileSystem.cacheDirectory}${safeName(filename)}`;
  const res = await FileSystem.downloadAsync(`${api.defaults.baseURL}${path}`, dest, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Download failed (server returned ${res.status}).`);
  }
  await shareFile(res.uri, mimeType);
  return res.uri;
}

/** Write generated text (CSV built from real fetched data) and share as a file. */
export async function shareTextFile(filename, text, mimeType = 'text/csv') {
  const dest = `${FileSystem.cacheDirectory}${safeName(filename)}`;
  await FileSystem.writeAsStringAsync(dest, String(text ?? ''));
  await shareFile(dest, mimeType);
  return dest;
}
