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

Celah yang ditemukan pada `PumpController` (Fase 0) terhadap README: pompa belum "mati sampai ada pembacaan valid pertama" setelah boot (perintah manual masih bisa menyalakannya tanpa sensor valid), dan perintah manual berdurasi/kedaluwarsa belum ada (kontroler menganggap pemanggil sudah memeriksanya).

- [x] 2.1 Firmware, logika murni: gerbang boot (pompa mati sampai ada pembacaan valid pertama, termasuk untuk perintah manual) dan `ManualCommand` (durasi wajib, dipotong oleh batas maksimum, kedaluwarsa di node, tahan limpahan `millis()`, dibatalkan saat fault). Selesai bila: tes host untuk tiap kasus lulus (`pio test -e native`). Bukti: 20 tes lulus, termasuk gerbang boot, batas dan kedaluwarsa durasi, limpahan `millis()`, pembatalan saat fault, dan perintah baru berulang tidak bisa melewati `maxRunMs`. Diimplementasikan di `pump_supervisor.*` dan gerbang di `PumpController`. Belum dipakai di `main.cpp` (tugas 2.2).
- [x] 2.2 Firmware, integrasi: pengurai perintah `siramin/<id>/cmd/zone/<zona>/pump` (id, aksi, durasi) sebagai logika murni dengan tes, relay digerakkan lewat `PumpController`, kirim ack dan peristiwa pompa (tambah ACL tulis untuk node). Selesai bila: `pio run -e esp32s3` berhasil dan tes host lulus; uji bangku dengan relay nyata tetap diperlukan sebelum dicentang sebagai "terbukti". Bukti: `pio test -e native` 24 tes lulus (pengurai perintah, pembuat ack dan peristiwa) dan `pio run -e esp32s3` SUCCESS tanpa peringatan dari `main.cpp`. Belum diuji: relay nyata, broker nyata, ack dan peristiwa diterima server (server belum mengonsumsinya, tugas 2.3 dan 2.4). Kontrak pesan: perintah `siramin/<id>/cmd/zone/<zona>/pump`, ack `.../zone/<zona>/ack`, peristiwa `.../zone/<zona>/event` (kind: start|stop|fault|manual).
- [x] 2.3 Backend: skema perintah dan ack (zod), mesin status perintah `requested → delivered → acknowledged | expired`, ulang terbatas lalu peringatan. Selesai bila: tes Vitest untuk tiap transisi dan batas ulang lulus. Bukti: `npm run lint && npm test && npm run build` di `backend/` (46 tes lulus; `command.test.ts` mencakup skema, tiap transisi, ulang terbatas lalu kedaluwarsa satu kali, ack terlambat setelah kedaluwarsa, ack salah perangkat/zona, penggantian perintah lama, batas durasi, id naik). Perintah baru untuk zona yang sama membatalkan perintah lama (`superseded`) agar "on" lama tidak diulang setelah "off". Untuk itu firmware kini menolak id yang lebih lama dari id terakhir (`CommandSequencer`, 26 tes host lulus, `pio run -e esp32s3` SUCCESS) dan mengulang jawaban asli saat pengiriman ulang. Belum ada: pelacak belum dihubungkan ke MQTT (menerbitkan perintah, membaca ack/peristiwa) dan belum menyimpan ke database; itu tugas 2.4. Id perlu dibenihkan dari jam (`firstId`) saat server dijalankan agar tetap naik setelah restart.
- [ ] 2.4 Backend: hubungkan pelacak ke MQTT (terbitkan perintah, ulang, baca ack dan peristiwa node), tulis `pump_event` dan `audit_log`, perintah "on" yang menunggu terlalu lama dibatalkan (bukan dikirim terlambat), dan batas air harian per zona menolak perintah "on". Selesai bila: tes integrasi dengan broker lokal dan PostgreSQL.
- [ ] 2.4b Backend: jadwal waktu per zona (menyiram hanya bila tanah perlu, atau tanpa syarat). Terhalang pertanyaan terbuka tentang siapa yang memutuskan penyiraman otomatis.
- [ ] 2.5 Backend: perintah manual lewat API dengan pemeriksaan peran di server (owner, operator) dan batas durasi. Terhalang pertanyaan terbuka tentang cara autentikasi.
- [ ] 2.6 Uji bangku keselamatan pompa dengan relay dan beban tiruan (tangki kosong, perintah macet, sensor debit dicabut, daya putus saat jalan). Hanya bisa dilakukan pemilik dengan perangkat keras.
## Fase 3: buffer offline, OTA, peringatan Telegram
## Fase 4: banyak zona, analitik, laporan

## Pertanyaan terbuka

- Rentang kalibrasi sensor kelembapan tanah belum diukur; nilai bawaan hanya contoh.
- Kunci penandatanganan firmware OTA: siapa yang menyimpan dan di mana (diputuskan pemilik).
- Siapa yang memutuskan penyiraman otomatis berdasarkan ambang: node (kontroler histeresis lokal, tetap menyiram saat jaringan putus) atau server (`decide` lalu perintah berdurasi)? README menyebut keduanya. Sementara kontroler node tetap memakai ambang lokal dari `config.h` sebagai pengaman; keputusan arsitektur ada pada pemilik.
- Cara autentikasi API dasbor/operator (sesi, token, atau lewat Grafana/Telegram saja) belum ditetapkan; menghalangi tugas 2.5.
