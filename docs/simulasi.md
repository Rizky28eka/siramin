# Simulasi node dan server (tanpa perangkat)

Simulasi menjalankan **logika firmware yang sebenarnya** sebagai proses host, dan menghubungkannya ke
**server yang sebenarnya** (basis data, dispatcher, penyiraman otomatis, peringatan, routing pesan)
lewat jaringan dalam memori yang bisa diputus. Waktu disimulasikan, jadi skenario 15 menit selesai
dalam hitungan detik.

## Bagaimana bekerja

- `firmware/sim/node_sim.cpp`: proses C++ di host. Ia memakai pustaka yang sama dengan perangkat
  (`firmware/lib/irrigation_core/`): kontroler pompa, supervisor, sekuensing perintah, kodek pesan,
  buffer cincin, jurnal, dan pelacak kelembapan. Orkestrasinya (urutan perintah, kontrol, sampel,
  pengiriman ulang buffer) mengikuti `src/main.cpp`. Bagian perangkat keras (Arduino, I2C, GPIO,
  Wi-Fi, PubSubClient, LittleFS) tidak ikut; penggantinya adalah protokol masukan.
- `backend/test/sim/node-process.ts`: membangun dan menjalankan simulator.
- `backend/test/sim/world.ts`: dunia simulasi. Fisika tanah (kering dan basah), aliran, tangki,
  sensor (normal, hilang, macet), jaringan dengan pemutusan, dan server asli dengan jam yang
  disuntikkan.
- `backend/test/sim.integration.test.ts`: 12 skenario.

Jalankan (membutuhkan PostgreSQL dan `g++`; ArduinoJson dari `pio test -e native` sudah ada):

```bash
cd firmware && pio test -e native          # membangun libdeps dan menguji logika
cd ../backend && npm test                  # termasuk simulasi
```

Tanpa PostgreSQL atau tanpa `g++`, suite simulasi dilewati (bukan gagal).

## Skenario

| # | Skenario | Yang dibuktikan |
| --- | --- | --- |
| 1 | Zona kering disiram server, berhenti di ambang basah | Perintah `on` dengan durasi zona, `off` dari server sebelum batas waktu |
| 2 | Server diam setelah perintah, koneksi putus | Pompa berhenti di akhir durasi, tidak menyala sendiri |
| 3 | Server mati saat pompa jalan | Tidak ada perintah selama mati; pompa berhenti sendiri |
| 4 | Tangki kosong saat jalan | Pompa berhenti dalam 1 detik; fault terkunci; bersih hanya setelah tangki terisi |
| 5 | Aliran terblokir | Pompa berhenti setelah masa tenggang; fault `no-flow`; peringatan kritis |
| 6 | Sensor hilang saat jalan | Pompa berhenti pada sampel berikutnya; fault `sensor-invalid`; bersih setelah sampel valid |
| 7 | Reboot | Pompa mati sampai sampel valid; perintah sebelumnya ditolak `not-armed` |
| 8 | Koneksi putus 10 menit | Pembacaan tersimpan di node, tiba berurutan dengan waktu asli, tanpa celah |
| 9 | Reboot saat koneksi putus | Pembacaan belum terkirim pulih dari flash, tidak hilang |
| 10 | Perintah ganda dan perintah basi | Dijalankan sekali; perintah lama setelah yang lebih baru ditolak `stale` |
| 11 | Batas air harian tercapai | Penyiraman otomatis ditolak dengan alasan batas |
| 12 | Zona mode manual | Server tidak pernah menyalakan pompa |

Tes unit di `firmware/test/test_native/` (64 tes) juga mencakup gerbang boot, batas durasi dan
kedaluwarsa perintah, pelacak kelembapan, dan kebijakan OTA.

## Bug yang ditemukan simulasi

Simulasi menemukan tiga hal yang tidak terlihat dari tes unit:

1. Pompa tidak berhenti saat perintah habis di mode server-decides (karena kontroler lokal tidak lagi
   menghentikannya). Diperbaiki: di mode itu pompa hanya jalan selama perintah masih berlaku.
2. Sensor yang hilang baru ketahuan setelah tiga interval, karena pembacaan lama masih dianggap segar.
   Diperbaiki dengan `MoistureTracker`: sampel tidak valid langsung membatalkan kepercayaan.
3. Refaktor pelacak sempat menandai node "sudah terbaca" oleh sampel yang tidak valid, sehingga
   gerbang boot terbuka. Ditangkap skenario 7 dan diperbaiki, dengan tes unit khusus.

## Batas simulasi (yang masih perlu perangkat)

- Fisika tanah dan aliran adalah **model**, bukan pengukuran. Angkanya tidak membuktikan perilaku
  tanah sungguhan.
- Broker adalah jaringan dalam memori, bukan Mosquitto. Tes integrasi MQTT dengan Aedes ada terpisah.
- Pengiriman QoS 0 di firmware (PubSubClient) belum diubah menjadi QoS 1 (tugas 3.5b). Simulasi
  memodelkan hilangnya pesan saat koneksi putus, tetapi tidak memodelkan pesan yang hilang saat
  koneksi sebenarnya masih ada.
- Waktu dan sampel mengikuti perilaku firmware (sampel setiap 60 detik), tetapi tidak memodelkan
  jitter, tegangan rendah, atau perilaku Wi-Fi.
- Glue Arduino (`main.cpp`) hanya dibandingkan dengan simulator secara manual, bukan dijalankan.
  Kompilasi `pio run -e esp32s3` tetap dilakukan terpisah.
