# Deploy VPS: broker MQTT dan TimescaleDB (catatan perubahan)

Server: `srv2239625` (Ubuntu 26.04), IP `179.67.230.109`, domain untuk broker `siramin.hellobolo.id`.
Server ini juga dipakai project lain (bengkelpro, harmoni-sehat, dan vhost nginx lain). Setiap
perubahan di bawah sudah dicatat dengan cara rollback-nya. Tidak ada password atau kunci di dokumen ini.

## Ringkasan

| Komponen | Status | Terbuka ke |
| --- | --- | --- |
| Broker MQTT (Mosquitto 2.0.20, kontainer `siramin-mqtt`) | Berjalan, TLS Let's Encrypt | Internet, port **8883** saja |
| TimescaleDB 2.26.1-pg17 (kontainer `siramin-timescale`) | Berjalan, skema Siramin diterapkan | Localhost saja, port **5433** |
| API dan dasbor Siramin | **Belum dibuka** (sesuai keputusan pemilik) | Tidak ada |
| Backend Siramin sebagai service | **Belum di VPS** (berjalan lokal saat diuji) | - |
| Port 1883 (MQTT tanpa TLS) | Tidak dipublikasikan | - |

## Perubahan dan cara membatalkannya

### 1. Firewall (ufw)
- Ditambah: `ufw allow 8883/tcp comment "siramin MQTT over TLS"` (IPv4 dan IPv6).
- Port lain tidak berubah (22, 80, 443 tetap seperti sebelumnya).
- Rollback: `ufw delete allow 8883/tcp`.

### 2. nginx (host)
- Ditambah satu vhost: `/etc/nginx/sites-available/siramin.hellobolo.id`, dengan symlink di `sites-enabled`.
- Vhost ini hanya melayani tantangan ACME di `/.well-known/acme-challenge/` (webroot `/var/www/bolo/projects/siramin-acme`) dan menjawab 404 untuk sisanya. Tidak ada proxy ke aplikasi.
- Sebelum reload: `nginx -t` lolos. Setelah reload, vhost lain tetap diuji dari luar dan tetap normal.
- Rollback: `rm /etc/nginx/sites-enabled/siramin.hellobolo.id /etc/nginx/sites-available/siramin.hellobolo.id`, lalu `nginx -t && systemctl reload nginx`.

### 3. Sertifikat Let's Encrypt
- Diterbitkan dengan `certbot certonly --webroot -w /var/www/bolo/projects/siramin-acme -d siramin.hellobolo.id` (sebelumnya dry-run lolos).
- Lokasi: `/etc/letsencrypt/live/siramin.hellobolo.id/`. Perpanjangan otomatis oleh timer certbot yang sudah ada.
- Hook pembaruan: `/etc/letsencrypt/renewal-hooks/deploy/siramin-mqtt.sh`. Hook ini hanya bekerja untuk lineage siramin, menyalin sertifikat ke folder broker, dan me-restart `siramin-mqtt`. Uji dry-run lolos.
- Rollback: hapus hook dan vhost; sertifikat tidak perlu dihapus.

### 4. Broker MQTT (`/opt/siramin-mosquitto`)
- `docker-compose.yml` dengan image `eclipse-mosquitto:2.0.20`, volume data `siramin-mqtt-data`, port `8883:8883` (semua antarmuka), dan 1883 tidak dipublikasikan.
- Konfigurasi dan ACL diambil langsung dari repo (`infra/mosquitto/`), disalin ke `etc/`. Hanya TLS, `allow_anonymous false`.
- `etc/certs/`: `ca.crt` (rantai Let's Encrypt), `server.crt`, `server.key`. Sertifikat buatan sendiri sebelumnya disimpan di `etc/certs/previous-selfsigned/` untuk rollback.
- Password per user (`backend`, `node-1`) dibuat acak di server, di `/opt/siramin-mosquitto/secrets.txt` (mode 600). Tidak ada di repo.
- Rollback: ubah port di `docker-compose.yml` ke `127.0.0.1:8883:8883` lalu `docker compose up -d`, atau `docker compose down` untuk mematikan.

### 5. TimescaleDB (`/opt/siramin-timescale`)
- `docker-compose.yml` dengan image `timescale/timescaledb:2.26.1-pg17`, port `127.0.0.1:5433:5432`, volume `siramin-pgdata`.
- Password database di `db_password.txt` (mode 600), dibaca lewat Docker secret. Database dan user: `siramin`.
- Skema diterapkan: `001_schema.sql`, lalu `002_timescale_optional.sql` (hypertable `reading`, agregat `reading_hourly`).
- Rollback: `docker compose down -v` menghapus data. Gunakan hanya bila data memang tidak diperlukan.

## Catatan Docker dan firewall
Docker menulis aturan iptables sendiri, dan port yang dipublikasikan kontainer (misalnya 8883) bisa berlaku walaupun ufw tidak mengizinkannya. Karena itu, hanya port yang memang dimaksudkan yang dipublikasikan. Dua kontainer baru di atas hanya mempublikasikan port yang tercatat di sini.

## Verifikasi yang sudah dijalankan (dari luar server, dari Mac)
- TLS ke `siramin.hellobolo.id:8883`: TLS 1.3, sertifikat Let's Encrypt, verifikasi OK.
- Node `node-1` menerbitkan ke topik sendiri lewat domain publik: diterima broker; backend menyimpannya ke `reading` di TimescaleDB.
- Node `node-1` menerbitkan ke topik perangkat lain: tidak tersimpan (ACL bekerja).
- Password salah: ditolak (`Not authorized`).
- Baris uji dihapus setelah pengujian. Tidak ada data uji yang tersisa.

## Belum dikerjakan (perlu keputusan atau langkah lanjut)
- Backend Siramin belum dijalankan sebagai service di VPS. Saat ini hanya berjalan lokal saat diuji.
- Akun untuk setiap perangkat nyata belum dibuat (hanya `node-1` sebagai uji).
- Rotasi password dan pemantauan kedaluwarsa sertifikat belum diatur.
- API dan dasbor tetap tidak dibuka sampai diputuskan.

## Backend Siramin (kontainer `siramin-backend`)

Dijalankan di VPS dari **clone repo GitHub** (`/opt/siramin-backend/src`, branch `main`), di-build di
server. Dockerfile ada di `docker-compose.yml` (`dockerfile_inline`), jadi repo tetap bersih dari Docker.
Tidak ada secret di image.

- Konfigurasi dan kredensial: `/opt/siramin-backend/backend.env` (mode 600). Berisi
  `DATABASE_URL` (ke `siramin-timescale` di jaringan Docker internal), `MQTT_URL`
  (`mqtts://siramin.hellobolo.id:8883`, sertifikat Let's Encrypt, tanpa CA tambahan), dan
  `UTC_OFFSET_MIN=420`, `MAX_MANUAL_S=300`, `RAW_RETENTION_DAYS=90`, Telegram mati.
- Port: `127.0.0.1:3410 -> 3000`. Port 3000 di localhost sudah dipakai aplikasi lain di server,
  jadi tidak dipakai. API **tidak** dipublikasikan ke internet.
- Jaringan: terhubung ke `siramin-timescale_default` dan `siramin-mosquitto_default` (external).
- Status: `healthy`. `GET /api/zones` tanpa token mengembalikan 401. Revisi yang berjalan: `15eeaa4` (lihat `git -C /opt/siramin-backend/src log -1`).
- Verifikasi: node yang menerbitkan dari luar lewat domain publik tersimpan di database; uji
  yang diterbitkan kemudian dihapus.
- Update: `git -C /opt/siramin-backend/src pull --ff-only origin main`, lalu
  `cd /opt/siramin-backend && docker compose build siramin-backend && docker compose up -d siramin-backend`.
  Cek `curl http://127.0.0.1:3410/healthz` dan `docker ps` setelahnya.
- Rollback: `docker compose down` di `/opt/siramin-backend` (tidak menghapus data database).

## Catatan operasional yang perlu dicek pemilik
- `bengkelpro-queue-1` tercatat restart 7 kali (kebijakan `unless-stopped`, exit code 0). Waktu start
  terakhirnya 12:56:49 UTC, sekitar 2 menit setelah reload nginx 12:54:58 UTC. Penyebab belum
  diketahui; kontainer itu tidak disentuh. Perlu diperiksa pemilik project bengkelpro.
- Belum ada akun broker untuk perangkat nyata, dan belum ada baris `device`/`zone` untuk node produksi.

## Verifikasi akses dari domain (dilakukan setelah push ke `main`)
- Repo `Rizky28eka/siramin`, branch `main` di GitHub: CI hijau (backend dan firmware-native).
- `siramin.hellobolo.id:8883`: TLS terverifikasi (Let's Encrypt). Node publish berhasil, password salah ditolak.
- Dari server, alamat publik untuk 1883, 3000, 3410, dan 5433 ditolak (tertutup).
- Catatan: uji port dari jaringan lokal tidak bisa dipakai sebagai bukti, karena jaringan itu menerima koneksi ke port mana pun. Bukti yang dipakai adalah uji dari dalam server dan handshake TLS.
