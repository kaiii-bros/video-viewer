# Deploy fitur TikTok Downloader

1. Salin `index.html` (ganti yang lama) dan folder `api/` (berisi `tiktok.js`) ke root repo `kaiii-bros/video-viewer` (Add file > Upload files). Vercel deploy otomatis.
2. Daftar di https://socialkit.dev, ambil API key.
3. Vercel > project faxweb > Settings > Environment Variables: tambah `SOCIALKIT_API_KEY` (Production). Opsi lain ada di `.env.example`.
4. Redeploy (Deployments > ... > Redeploy) agar env var terbaca.
5. Uji dengan link TikTok publik asli di https://faxweb.vercel.app/.

Tes lokal: `node test/tiktok.test.js` (penyedia ditiru). Tes UI butuh Playwright.
