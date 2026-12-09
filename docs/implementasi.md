# Rencana kerja: Siramin

Acuan: `README.id.md`. Centang hanya setelah kriteria "Selesai bila" terbukti dengan perintah dan hasilnya.

## Fase 0: kerangka (selesai)

- [x] Backend Fastify TypeScript: build, lint, tes lulus. Bukti: `npm run lint && npm test && npm run build` di `backend/`.
- [x] Logika murni firmware (filter, kalibrasi, pengendali pompa) lulus di host. Bukti: `pio test -e native` di `firmware/`.
- [x] Berkas konfigurasi Mosquitto dan skema Timescale (belum dijalankan).

## Fase 1: satu node mengirim data ke server dan dasbor

- [ ] Firmware: sampling SHT31, kelembapan tanah, debit; filter median + EMA; kirim JSON lewat MQTT. Selesai bila: pembacaan masuk ke tabel `reading` dari perangkat nyata.
- [ ] Backend: pelanggan MQTT, validasi dengan `readingSchema`, simpan ke Timescale. Selesai bila: tes integrasi dengan broker lokal.
- [ ] Grafana: panel kelembapan, suhu, debit.

## Fase 2: kontrol pompa dengan aturan dan pengaman
## Fase 3: buffer offline, OTA, peringatan Telegram
## Fase 4: banyak zona, analitik, laporan

## Pertanyaan terbuka

- Rentang kalibrasi sensor kelembapan tanah belum diukur; nilai bawaan hanya contoh.
- Kunci penandatanganan firmware OTA: siapa yang menyimpan dan di mana (diputuskan pemilik).
