<div align="right">

[English](README.md) · **Bahasa Indonesia**

</div>

# Siramin: irigasi otomatis berbasis sensor dan IoT

[![ESP32](https://img.shields.io/badge/ESP32-E7352C?style=flat-square&logo=espressif&logoColor=white)](#tech-stack)
[![PlatformIO](https://img.shields.io/badge/PlatformIO-F5822A?style=flat-square&logo=platformio&logoColor=white)](#tech-stack)
[![MQTT](https://img.shields.io/badge/MQTT-660066?style=flat-square&logo=mqtt&logoColor=white)](#tech-stack)
[![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#tech-stack)
[![Fastify](https://img.shields.io/badge/Fastify-000000?style=flat-square&logo=fastify&logoColor=white)](#tech-stack)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](#tech-stack)

Siramin mengukur kondisi tanah dan udara lalu menyiram menurut aturan, sehingga lahan kecil memakai air secukupnya dan punya catatan tiap musim. Node sensor di lahan membaca kelembapan tanah, suhu, kelembapan udara, dan debit air, lalu mengirimnya lewat MQTT. Server menyimpan deret waktu, mengevaluasi aturan irigasi, dan memerintahkan pompa; node tetap menjaga batas keselamatannya sendiri dan tidak pernah bergantung pada server untuk mematikan pompa. Pemilik memantau lewat dasbor Grafana dan menerima peringatan di Telegram. Disusun sebagai objek skripsi IoT lengkap: rangkaian, firmware, jaringan, basis data, dan dasbor, dengan paket dokumentasi yang bisa dipertahankan.

**Bentuk produk:** perangkat keras (mikrokontroler dan sensor), firmware, layanan data, dan dasbor pemantauan, dengan dokumentasi skripsi lengkap.

## Daftar isi

- [Latar belakang](#latar-belakang)
- [Peran dan hak akses](#peran-dan-hak-akses)
- [Fitur](#fitur)
- [Manfaat](#manfaat)
- [Referensi desain](#referensi-desain)
- [Arsitektur](#arsitektur)
- [Tech stack](#tech-stack)
- [Model data](#model-data)
- [Alur utama](#alur-utama)
- [Keamanan dan keandalan](#keamanan-dan-keandalan)
- [Pengujian](#pengujian)
- [Fase pengembangan](#fase-pengembangan)
- [Penyesuaian](#penyesuaian)
- [Status](#status)
- [Memulai](#memulai)
- [Penulis](#penulis)

## Latar belakang

Mahasiswa butuh proyek IoT yang lengkap dan bisa diuji, bukan sekadar sensor yang menyalakan lampu. Petani kecil menyiram dengan perkiraan, sehingga air terbuang atau tanaman kering, dan tidak ada data untuk belajar dari musim ke musim. Pompa berjalan kering, tangki kosong tanpa disadari, dan relai yang macet bisa membanjiri bedengan atau membakar motor.

Irigasi berbasis data menghemat air dan tenaga, dan mencakup elektronika, sistem tertanam, jaringan, dan data sekaligus, sehingga kaya untuk dibahas dan diuji dalam skripsi. Bagian tersulit bukan menyalakan pompa, melainkan melakukannya dengan aman ketika sensor melenceng, Wi-Fi putus, listrik berkedip, atau server mati.

## Peran dan hak akses

Satu pemesan per instalasi, bukan multi-tenant. Peran adalah kontrol akses di dalam satu lahan, ditegakkan di server (API dan ACL broker MQTT). Menyembunyikan tombol di dasbor bukan kontrol akses.

| Peran | Siapa | Boleh | Tidak boleh |
| --- | --- | --- | --- |
| **Pemilik** | Pemilik lahan | Semuanya: zona, aturan, ambang, jadwal, perangkat, kalibrasi, rilis firmware, penerima peringatan, pengguna, laporan, cadangan | Menghapus log audit, menaikkan batas keras pompa di atas yang ditegakkan firmware |
| **Operator** | Pekerja lahan | Melihat data langsung dan riwayat, menyalakan atau mematikan pompa manual dalam waktu terbatas, mengakui peringatan, mencatat perawatan | Mengubah aturan, ambang, kalibrasi, perangkat, atau pengguna; memperpanjang proses manual melebihi batas |
| **Admin** | Pemasang atau mahasiswa (teknis) | Mendaftarkan dan menonaktifkan perangkat, memutar kredensial, mengirim firmware bertanda tangan, membaca log, menjalankan cadangan dan pemulihan | Mengubah aturan irigasi atau ambang, melihat token Telegram dalam teks biasa |
| **Perangkat** | Node sensor (identitas mesin) | Menerbitkan pembacaan dan status miliknya, membaca perintah miliknya | Membaca topik perangkat lain, menerbitkan perintah, mengubah pengaturan apa pun |

Setiap perintah manual, perubahan aturan, perubahan kalibrasi, dan rilis firmware dicatat di log audit: siapa, apa, mengapa, kapan.

## Fitur

**Perangkat dan firmware**
- Pengambilan sampel berkala (bawaan tiap 60 detik, dapat diatur) untuk kelembapan tanah kapasitif, suhu dan kelembapan udara (SHT31), dan debit air, dengan median dari beberapa sampel lalu rata-rata bergerak eksponensial; kalibrasi dua titik per sensor (udara kering dan air) ke persen, dibatasi 0 sampai 100.
- Pembacaan di luar rentang fisik, sensor yang tidak menjawab di I2C, atau nilai yang sama persis selama berjam-jam ditandai tidak valid dan tidak pernah dipakai untuk menyalakan pompa.
- Data disangga di LittleFS sebagai buffer cincin saat jaringan putus, dikirim dari yang tertua saat tersambung kembali dengan stempel waktu asli dan nomor urut, sehingga server bisa mendeteksi celah dan membuang duplikat; bila buffer penuh, sampel mentah tertua dibuang lebih dulu dan kehilangannya dilaporkan.
- Waktu dari NTP saat daring dan dari penghitung RTC saat tidak; pembacaan diberi tanda bila jam belum tersinkron.
- Pembaruan firmware lewat udara (OTA) bertanda tangan: node memverifikasi tanda tangan dan versi sebelum berganti partisi, menjalankan citra baru dalam masa percobaan, dan kembali ke citra sebelumnya bila tidak mengonfirmasi kesehatannya dalam batas waktu.
- Watchdog tugas, penanganan brown-out (pompa dipaksa mati saat boot sampai node membaca sensor valid), tidur hemat daya di antara sampel saat memakai baterai atau surya, dan pelaporan tegangan baterai.
- Pendaftaran perangkat dengan identitas unik; kredensial dapat diputar tanpa flash ulang.

**Kontrol irigasi**
- Aturan ambang dengan histeresis: mulai pada atau di bawah kelembapan bawah, berhenti pada atau di atas kelembapan atas; di dalam pita, pompa mempertahankan keadaannya sehingga tidak bolak-balik hidup dan mati. Ambang bawah harus lebih kecil dari ambang atas; konfigurasi ditolak bila tidak.
- Waktu hidup minimum dan waktu istirahat minimum per pompa, batas keras lama jalan per siklus, dan batas air harian per zona.
- Pengaman pompa di node: tangki kosong menghentikan pompa seketika, tidak ada aliran setelah masa tenggang (jalan kering atau selang tersumbat) menghentikannya dan mengunci kesalahan, dan kesalahan terkunci harus dibersihkan operator. Semua ini tidak bergantung pada server.
- Jadwal waktu (misalnya siklus pagi) yang hanya jalan bila kelembapan menunjukkan tanah butuh air, atau tanpa syarat bila pemilik memilih demikian; melewati siram karena hujan atau tanah sudah lembap adalah aturan, bukan tebakan.
- Mode otomatis, terjadwal, dan manual per zona. Perintah manual selalu punya durasi, dibatasi oleh maksimum yang dikonfigurasi, dan kedaluwarsa sendiri; kehilangan kontak tidak pernah membiarkan pompa menyala karena node berhenti saat perintah kedaluwarsa.
- Banyak zona dengan sensor, katup atau pompa, dan aturan masing-masing; zona dapat dinonaktifkan untuk perawatan.
- Perintah dikonfirmasi oleh node; bila konfirmasi tidak datang, server mencoba ulang dalam jumlah terbatas lalu mengangkat peringatan, bukan menganggapnya berhasil.

**Data dan analitik**
- Penyimpanan deret waktu dengan agregat per jam dan per hari serta kebijakan retensi untuk data mentah.
- Perkiraan kebutuhan air dari penurunan kelembapan di antara penyiraman dan tren suhu, ditampilkan sebagai saran, tidak pernah diterapkan otomatis.
- Deteksi anomali: sensor macet, lonjakan atau penurunan tak masuk akal, kelembapan tidak naik setelah penyiraman (penetes tersumbat atau sensor di luar zona akar), dan aliran saat pompa mati (katup bocor).
- Liter terpakai per zona per hari dari sensor debit, dibandingkan dengan periode sebelumnya.

**Peringatan dan pelaporan**
- Peringatan Telegram lewat adaptor: kelembapan kritis, pompa menyala terlalu lama, tidak ada aliran, tangki kosong, perangkat offline (diam lebih dari tiga interval), OTA gagal, dan baterai lemah.
- Status peringatan: muncul, diakui, selesai; kondisi yang sama tidak mengirim pesan tiap menit (ada interval ulang dan ringkasan harian), dan jam tenang berlaku kecuali untuk kesalahan kritis.
- Laporan konsumsi air per zona dan periode, diekspor sebagai CSV.
- Bot Telegram menjawab `/status` dan `/zones` hanya untuk ID obrolan yang diizinkan, dan menerima `/pump <zona> <menit>` dari operator dalam batas manual.

**Paket dokumentasi skripsi:** skema rangkaian dan daftar komponen, uji akurasi dan kalibrasi sensor terhadap pembanding, uji latensi dan kehilangan paket, uji buffer offline dan pemulihan, uji keselamatan pompa, dan kasus uji untuk aturan irigasi.

## Manfaat

**Untuk mahasiswa (penulis skripsi):** proyek IoT lengkap dengan perangkat, jaringan, data, dan dasbor, plus dokumentasi pengujian yang bisa dipertahankan.

**Untuk pemilik lahan:** air dipakai secukupnya, tangki kosong atau pompa jalan kering terdeteksi lebih awal, dan data musim tersimpan untuk penanaman berikutnya.

## Referensi desain

Acuan gaya, bukan untuk disalin persis. Gambar ada di `../../refrensi-design/`.

- `web/dashboard/dashboard-atex-market-overview-dark.png`: tema gelap hitam arang dengan sidebar sempit, empat kartu angka besar dengan indikator naik/turun hijau dan merah, grafik utama dengan pilihan tampilan (Line, Candle, Depth) dan lencana LIVE, pemilih rentang waktu (24H, 7D, 30D), daftar aset berharga, dan tabel aktivitas terbaru dengan status.
- Dipakai pada dasbor lahan: kartu kelembapan, suhu, dan debit air; grafik sensor langsung dengan pemilih rentang waktu dan lencana LIVE; daftar zona dengan nilai terbaru; dan tabel riwayat penyiraman dengan status Filled/Pending sebagai model status selesai/menunggu.

## Arsitektur

```mermaid
flowchart LR
    A["Node sensor (ESP32-S3)<br/>sensor, relai pompa,<br/>batas aman lokal, buffer LittleFS"] -- "MQTT lewat TLS" --> B["Mosquitto<br/>(ACL per perangkat)"]
    B --> C["Backend Fastify<br/>validasi, aturan, perintah"]
    C --> D[("PostgreSQL + TimescaleDB")]
    D --> E["Grafana"]
    C -- "perintah pompa" --> B
    C --> F["Adaptor Telegram"]
    G["Pemilik / operator"] --> E
    G --> F
```

## Tech stack

Perangkat lapangan berdaya rendah dengan koneksi tidak stabil, sehingga dipilih mikrokontroler dengan buffer lokal dan protokol ringan. Data sensor adalah deret waktu, sehingga dipilih basis data yang dirancang untuknya. Semuanya dipasang manual di satu VPS; kontainer tidak dipakai di repositori ini.

| Lapisan | Teknologi | Alasan |
| --- | --- | --- |
| Perangkat | ESP32-S3 dengan sensor kelembapan tanah kapasitif, SHT31, sensor debit, dan relai pompa | Wi-Fi bawaan, hemat daya, dan banyak referensi. |
| Firmware | C++ dengan PlatformIO dan FreeRTOS (kerangka Arduino) | Tugas pengambilan sampel, jaringan, dan kontrol berjalan terpisah; logika murni ada di pustaka yang juga dibangun di host untuk pengujian. |
| Penyimpanan di perangkat | LittleFS | Buffer saat jaringan putus. |
| Protokol | MQTT lewat TLS (Mosquitto), QoS 1, kredensial dan ACL per perangkat | Ringan dan andal untuk jaringan lemah. |
| Backend | Node.js 24 dengan TypeScript dan Fastify, zod untuk validasi muatan | Pelanggan MQTT dan API ringan, mudah dijelaskan; validasi bertipe menolak muatan buruk. |
| Database | PostgreSQL dengan TimescaleDB, satu database per pemesan | Agregasi deret waktu efisien. Bukan multi-tenant. |
| Dasbor | Grafana | Grafik deret waktu tanpa membangun dari nol. |
| Notifikasi | Bot Telegram lewat adaptor | Peringatan cepat tanpa aplikasi tambahan; bisa dimatikan lewat konfigurasi. |
| Pengujian | Vitest (backend), Unity dengan `pio test -e native` (logika firmware) | Logika diuji di laptop tanpa perangkat keras. |

## Model data

Perangkat, Zona, Sensor, Pembacaan, Kalibrasi, AturanIrigasi, Jadwal, PerintahPompa, KejadianPompa, Peringatan, VersiFirmware, Pengguna, LogAudit. Sketsa skema pertama ada di `infra/timescale/001_schema.sql` (perangkat, zona, hypertable pembacaan, kejadian pompa, log audit); belum diterapkan ke basis data.

## Alur utama

- **Pembacaan:** sampel, saring, validasi, terbitkan (atau sangga), server memvalidasi muatan, menyimpan, mengevaluasi aturan, dan dapat memerintahkan pompa. Nomor urut ganda atau tidak berurutan disimpan sekali dan celah dilaporkan.
- **Siklus pompa:** `idle`, `running` (dimulai oleh aturan, jadwal, atau perintah manual), `stopping`, kembali ke `idle`; `fault` dimasuki saat tangki kosong, tidak ada aliran, batas maksimum, atau sensor tidak valid, dan terkunci sampai operator membersihkannya.
- **Perintah:** `requested`, `delivered`, `acknowledged` oleh node, atau `expired` lalu dicoba ulang dalam jumlah terbatas, kemudian peringatan.
- **Perangkat:** `registered`, `active`, `offline` (diam), `deactivated` (kredensial dicabut di broker).
- **Pembaruan firmware:** `offered`, `downloaded`, `verified`, `installed` masa percobaan, lalu `confirmed` atau `rolled back`.
- **Peringatan:** `raised`, `acknowledged`, `resolved`, dengan aturan ulang dan jam tenang.

## Keamanan dan keandalan

- Otorisasi diperiksa di server dan broker: tiap perangkat punya nama pengguna dan ACL sendiri dan hanya boleh menerbitkan di topiknya sendiri.
- Komunikasi memakai TLS; kata sandi dan token Telegram ada di berkas lingkungan di luar repositori, tidak pernah di kode.
- Keselamatan pompa tidak bergantung pada server: node menegakkan batas jalan maksimum, tangki kosong, dan tidak ada aliran, dan perintah manual kedaluwarsa di node.
- Mati listrik atau brown-out membuat pompa mati saat boot sampai ada pembacaan valid.
- Firmware bertanda tangan; pembaruan yang gagal otomatis dikembalikan.
- Muatan divalidasi terhadap skema; nilai di luar rentang ditolak, bukan disimpan.
- Perintah Telegram hanya diterima dari ID obrolan yang dikonfigurasi, dan integrasinya dapat dimatikan.
- Log audit hanya bisa ditambah. Cadangan harian basis data dengan retensi dan pemulihan yang benar-benar diuji.

## Pengujian

- Tes logika yang sudah ada: filter, kalibrasi, dan pengendali pompa (histeresis, waktu minimum, jalan maksimum, tidak ada aliran, tangki kosong, sensor tidak valid) berjalan di host dengan `pio test -e native`; validasi muatan, konfigurasi, dan aturan sisi server berjalan dengan Vitest.
- Masih harus dikerjakan: akurasi dan kalibrasi sensor terhadap pembanding; kehilangan paket dan latensi pada beberapa jarak dan beban; perilaku saat jaringan atau broker putus dan pulih (pemutaran ulang buffer, duplikat); uji keselamatan pompa di meja dengan relai nyata dan beban tiruan (tangki kosong, perintah macet, sensor debit dicabut, listrik diputus saat jalan); OTA, citra rusak, dan rollback; aturan irigasi terhadap data simulasi dan rekaman; uji hak akses tiap peran dan ACL broker.
- Uji lapangan: satu musim penuh pada satu zona, dengan pemakaian air terukur dibandingkan kebiasaan lama. Belum ada yang diukur; hasil dilaporkan hanya bila sudah ada.

## Fase pengembangan

1. Satu node sensor mengirim data ke server dan dasbor.
2. Kontrol pompa dengan aturan dan pengaman.
3. Buffer offline, OTA, dan peringatan.
4. Banyak zona, analitik, dan laporan.

## Penyesuaian

Nama lahan dan logo di dasbor; jumlah zona, ambang kelembapan, jadwal, batas durasi pompa dan batas air harian, interval sampel, jam tenang, penerima peringatan, dan Telegram hidup atau mati, lewat konfigurasi.

## Status

Kerangka proyek sudah terpasang. Backend (Fastify, TypeScript) berhasil dibangun, lolos lint, dan lulus 138 tes; pustaka logika firmware lulus 47 tes di host dengan `pio test -e native`. Firmware ESP32-S3 (sampling, filter median + EMA, kirim MQTT, pengawas pompa dengan batas keselamatan di node dan perintah manual yang kedaluwarsa) **berhasil dikompilasi** dengan `pio run -e esp32s3` tetapi **belum di-flash dan belum diuji di perangkat**, dan berkas konfigurasi Mosquitto, TimescaleDB, dan Grafana ada tetapi **belum dipasang dan belum dijalankan**. Pelanggan MQTT yang memvalidasi dan menyimpan pembacaan ke PostgreSQL sudah ada dan diuji dengan broker lokal (Aedes) dan PostgreSQL biasa; **belum diuji dengan Mosquitto dan TimescaleDB sungguhan**. Dasbor Grafana (kelembapan, suhu, kelembapan udara, debit, liter per hari, kejadian pompa) sudah disediakan dan kuerinya terbukti jalan di Grafana 13 dengan data contoh pada PostgreSQL biasa; belum dilihat dengan data perangkat nyata. Adaptor Telegram (peringatan keluar, `/status`, `/zones`, dan `/pump` khusus operator) baru diuji dengan server Telegram tiruan lokal; belum ada bot sungguhan yang tersambung, dan peringatan dibangkitkan otomatis (fault pompa, kelembapan kritis, perintah tak diakui, perangkat diam), disimpan, dan bertahan setelah restart, terbukti hanya dengan broker lokal dan PostgreSQL. Belum ada API pompa untuk operator.

## Memulai

### Prasyarat

- Node.js 24+ dan npm (diuji dengan 24)
- Python 3 dan PlatformIO Core (`pip install platformio`) untuk tes firmware

### Backend

```bash
cd backend
npm ci
npm run lint
npm test
npm run build
cp .env.example .env     # lalu isi nilainya; jangan pernah commit .env
npm run dev              # http://127.0.0.1:3000/healthz  (belum diuji manual)
```

### Tes logika firmware (host, tanpa perangkat keras)

```bash
cd firmware
pio test -e native
```

### Belum diuji

- `pio run -e esp32s3` (kompilasi untuk papan) dan flashing: butuh toolchain ESP32 dan perangkat keras.
- Pemasangan manual Mosquitto, PostgreSQL dengan TimescaleDB, Grafana, dan layanan backend di VPS: lihat `infra/README.md`.

## Penulis

**Rizky Eka Haryadi**
[GitHub](https://github.com/Rizky28eka) · [LinkedIn](https://www.linkedin.com/in/rizky28eka/) · [Portfolio](https://heyeka.io)
