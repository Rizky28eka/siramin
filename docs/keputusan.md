# Keputusan arsitektur (sementara, untuk sandbox)

Dokumen ini mencatat keputusan yang diambil untuk melanjutkan pengembangan tanpa perangkat keras,
VPS, atau kredensial layanan eksternal. Setiap keputusan bersifat **sementara** dan bisa diubah oleh
pemilik. Mengubahnya berarti mengubah kode atau konfigurasi yang disebut di bawah, bukan menulis ulang
dokumen ini.

## 1. Penyiraman otomatis: server mengambil keputusan, node menjalankan dengan pengaman

- **Server** (`backend/src/domain/auto-irrigation.ts`, `backend/src/auto/controller.ts`) menentukan
  kapan menyiram: histeresis `on_below` / `off_above` per zona, jeda minimal `min_rest_s`, durasi
  `max_run_s`, dan jadwal per zona. Keputusan diambil dari data nyata di basis data dan lewat jalur
  perintah yang sama dengan operator (`CommandDispatcher`), sehingga batas air harian dan zona
  perawatan tetap berlaku.
- **Node** (`firmware/lib/irrigation_core/pump_supervisor.*`) tidak lagi menyalakan pompa dari
  kelembapannya sendiri (`PumpConfig::localAuto = false` di supervisor). Pompa hanya jalan selama
  perintah masih berlaku, dan berhenti sendiri saat perintah habis, saat koneksi putus, saat tangki
  kosong, saat tidak ada aliran, atau saat sensor tidak valid.
- **Kondisi gagal** (diuji di `sim.integration.test.ts`):
  - server mati atau koneksi putus setelah perintah dikirim: pompa berhenti di akhir durasi;
  - server mati saat pompa jalan: tidak ada perintah baru selama server mati, pompa berhenti sendiri;
  - data basi, sensor macet, fault yang masih terkunci, atau perintah sebelumnya belum selesai:
    server tidak memulai pompa;
  - sensor hilang saat pompa jalan: pompa berhenti dan fault `sensor-invalid` terkunci.
- **Mode per zona** (`zone.mode`): `off`, `manual`, atau `auto`. Default `manual`, jadi tidak ada
  penyiraman otomatis sebelum pemilik mengaktifkannya.

## 2. Autentikasi API operator: token berhash, peran, rotasi, audit, pembatasan

- Token berbentuk `sir_<id>.<rahasia>`, rahasia 256 bit. Yang disimpan hanya SHA-256 rahasianya
  (`backend/src/api/tokens.ts`, `token-store.ts`). Token ditampilkan sekali saat dibuat.
- Peran sesuai README: `owner` (semua), `operator` (baca, pompa manual dengan batas, bersihkan fault,
  akui peringatan), `admin` (baca dan audit). Hak aksi dicek di server untuk setiap rute
  (`backend/src/api/permissions.ts`, `app.ts`).
- Kedaluwarsa wajib (1 sampai 365 hari, bawaan 90). Rotasi membatalkan token lama seketika. Pencabutan
  langsung berlaku.
- Setiap keputusan dicatat di `audit_log`: permintaan perintah, pembuatan, rotasi, dan pencabutan
  token, serta percobaan yang ditolak. Rahasia tidak pernah masuk audit (diuji).
- Pembatasan gagal masuk per alamat: 10 kegagalan dalam 10 menit mengunci alamat itu 15 menit.
- Token pertama dibuat di server oleh installer: `npm run token -- create --name pemilik --role owner --days 30`.
  Tidak ada endpoint publik untuk membuat owner.
- Pesan 401 selalu sama, sehingga penyerang tidak bisa membedakan token yang tidak ada, sudah
  dicabut, kedaluwarsa, atau salah rahasia.

## 3. Kunci penandatanganan OTA: di luar repositori

- Manifest pembaruan (`backend/src/ota/manifest.ts`) ditandatangani Ed25519 atas bytes kanonik. Versi
  harus bilangan bulat positif yang naik; node menolak versi yang sama atau lebih lama.
- Kunci privat hanya dibaca dari `SIRAMIN_OTA_SIGNING_KEY` (lingkungan) atau `SIRAMIN_OTA_KEY_FILE`
  (berkas), dan berkas di dalam pohon repositori ditolak (`backend/src/ota/keys.ts`, diuji). Kunci
  tidak pernah dicatat ke log.
- Sumber rahasia lain (manajer rahasia) bisa ditambahkan dengan pola yang sama. Belum ada di sandbox.
- Keputusan belum final: siapa yang menyimpan kunci di VPS dan bagaimana rotasinya. Itu tetap milik
  pemilik.

## 4. Satu node satu zona, tetapi backend mendukung banyak zona

- **Konfigurasi bawaan sementara**: satu node melayani satu zona (`ZONE_ID` di `firmware/include/config.h`).
  Banyak zona berarti banyak node. Tidak ada perubahan firmware untuk ini.
- Backend sudah menerima banyak zona dari banyak perangkat: topik per zona, tabel `zone`, batas air,
  jadwal, analitik, dan laporan semuanya per zona. Tes integrasi memakai beberapa zona pada satu
  perangkat.
- Satu node banyak zona (beberapa pin dan pompa) butuh perubahan firmware dan belum dikerjakan.

## 5. Nilai demo: diberi label dan bisa diubah

Semua angka contoh ada di `backend/src/domain/demo-config.ts` dan di `.env.example`, dengan label DEMO.
Nilainya bisa diubah lewat lingkungan tanpa mengubah kode:

| Nilai | Variabel | Bawaan (DEMO) | Catatan |
| --- | --- | --- | --- |
| Batas jeda celah data | `GAP_CAP_S` | 300 detik | Lihat bagian 6 |
| Sensor macet | `ANOMALY_STUCK_WINDOW` | 12 pembacaan | |
| Lonjakan kelembapan | `ANOMALY_JUMP_POINTS` | 30 poin | |
| Aliran saat pompa mati | `ANOMALY_LEAK_LPM`, `ANOMALY_LEAK_CONSECUTIVE` | 0,5 L/menit, 3 | |
| Kelembapan tidak naik | `ANOMALY_RESPONSE_MIN`, `ANOMALY_MIN_RISE_POINTS` | 30 menit, 3 poin | |
| Saran kebutuhan air | `DRYING_MIN_SAMPLES`, `DRYING_RISE_POINTS` | 12, 2 poin | Hanya saran |
| Batas kering zona | `zone.on_below` / `off_above` (basis data) | 30 / 45 | Dari pemilik |
| Kalibrasi kelembapan | `CRITICAL_MOISTURE_PCT` | 15 | Belum dikalibrasi |

Nilai di firmware (`config.h`, misalnya kalibrasi tanah 3200/1400, 450 pulsa per liter) juga contoh.

## 6. Aturan jeda lima menit (dipertahankan dan diuji)

Aturan: pembacaan yang terpisah lebih dari `GAP_CAP_S` detik dihitung sebagai `GAP_CAP_S` detik.

- **Kenapa dipertahankan**: untuk batas air harian, melebihkan itu aman. Saat data terputus, lebih baik
  mengira terlalu banyak daripada terlalu sedikit. Aturan yang sama dipakai laporan, batas air,
  pemeliharaan, dan panel Grafana, sehingga angkanya konsisten.
- **Batasnya diketahui**: pemutusan data menambah sampai `GAP_CAP_S` detik debit per kejadian. Tes
  integrasi mengunci perilaku ini (pemutusan 23 jam menambah 5 L).
- **Bisa diubah**: `GAP_CAP_S` dipakai di SQL laporan, batas air, dan pemeliharaan.

## 7. Konsistensi definisi hari dan zona waktu

- Satu definisi untuk semua: hari lokal dihitung dari `UTC_OFFSET_MIN`, dari waktu UTC, dan **tidak**
  bergantung pada zona waktu sesi basis data (diuji dengan sesi UTC dan New York).
- Berlaku untuk batas air harian, laporan CSV, ringkasan harian (`reading_daily`), dan panel Grafana
  "Water used per local day" (membaca `reading_daily`).

## 8. TimescaleDB: opsional, belum diuji di sandbox

- Skema dasar (`001_schema.sql`) berjalan di PostgreSQL biasa. Tidak ada lagi `CREATE EXTENSION`
  atau `create_hypertable` di sana.
- `002_timescale_optional.sql` hanya aktif bila ekstensi terpasang (hypertable, agregat per jam).
  Bila tidak, ia hanya memberi pemberitahuan (diuji).
- **Belum diuji**: ekstensi tidak bisa dipasang di sandbox. Homebrew menolak tap resmi Timescale
  karena belum dipercaya, dan Docker tidak berjalan. Memercayai tap berarti memasang kode pihak ketiga
  di mesin pemilik, jadi itu tidak dilakukan tanpa persetujuan. Uji bisa dijalankan setelah
  `brew trust timescale/tap` disetujui pemilik, atau dengan kontainer.
- Retensi tetap dikerjakan job backend. Kebijakan retensi Timescale dibiarkan dikomentari.

## 9. Batas sandbox

Yang **tidak** bisa dibuktikan di sandbox, dan karena itu tidak diklaim selesai:

- perilaku fisik pompa, relai, dan aliran nyata;
- sensor nyata dan kalibrasinya;
- firmware dijalankan di ESP32 (hanya dikompilasi, lihat `docs/implementasi.md`);
- broker Mosquitto dan TimescaleDB sungguhan;
- Telegram dengan bot dan token sungguhan (adaptor diuji dengan mock dan server tiruan);
- uji lapangan satu musim.
