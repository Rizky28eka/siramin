# Rencana kerja: Siramin

Acuan: `README.id.md`. Centang hanya setelah kriteria "Selesai bila" terbukti dengan perintah dan hasilnya.

## Fase 0: kerangka (selesai)

- [x] Backend Fastify TypeScript: build, lint, tes lulus. Bukti: `npm run lint && npm test && npm run build` di `backend/`.
- [x] Logika murni firmware (filter, kalibrasi, pengendali pompa) lulus di host. Bukti: `pio test -e native` di `firmware/`.
- [x] Berkas konfigurasi Mosquitto dan skema Timescale (belum dijalankan).

## Fase 1: satu node mengirim data ke server dan dasbor

- [ ] Firmware: sampling SHT31, kelembapan tanah, debit; filter median + EMA; kirim JSON lewat MQTT. Selesai bila: pembacaan masuk ke tabel `reading` dari perangkat nyata. Kemajuan (belum dicentang): kode ditulis, `pio run -e esp32s3` SUCCESS dan `pio test -e native` 12 tes lulus; **belum di-flash dan belum diuji di perangkat**. Belum ada buffer offline (fase 3); pembacaan saat broker mati dibuang. Nilai kalibrasi di `config.h` hanya contoh.
- [x] Backend: pelanggan MQTT, validasi dengan `readingSchema`, simpan ke Timescale. Selesai bila: tes integrasi dengan broker lokal. Bukti: `npm run lint && npm test && npm run build` di `backend/` (25 tes lulus, termasuk `ingest.integration.test.ts` dengan broker Aedes dan PostgreSQL sementara). Belum diuji: Mosquitto dan TimescaleDB sungguhan (tidak terpasang di mesin ini; pernyataan hypertable dibuang dalam tes).
- [x] Grafana: panel kelembapan, suhu, debit. Bukti: dasbor `infra/grafana/dashboards/siramin-field.json` dan berkas provisioning di-load Grafana 13.3.1 tanpa error; 9 kueri (variabel zona + semua panel) mengembalikan data lewat API kueri Grafana pada PostgreSQL biasa dengan data contoh. Belum diuji: `timescaledb: true`, tampilan di peramban, data perangkat nyata.

## Fase 2: kontrol pompa dengan aturan dan pengaman
## Fase 3: buffer offline, OTA, peringatan Telegram
## Fase 4: banyak zona, analitik, laporan

## Pertanyaan terbuka

- Rentang kalibrasi sensor kelembapan tanah belum diukur; nilai bawaan hanya contoh.
- Kunci penandatanganan firmware OTA: siapa yang menyimpan dan di mana (diputuskan pemilik).
