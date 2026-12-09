# AGENTS.md: Siramin

Ikuti aturan di `../../AGENTS.md`. Berkas ini hanya memuat yang khusus untuk produk ini dan tidak boleh bertentangan dengan aturan root.

## Model

Satu pemesan per instalasi, bukan multi-tenant. Penyesuaian oleh pemesan lewat konfigurasi (nama, logo, warna, isi).

## Aturan khusus produk

- Keselamatan pompa harus tegak di firmware node, bukan di server: batas jalan maksimum, tangki kosong, dan tidak ada aliran tidak boleh bergantung pada jaringan atau backend.
- Perintah manual selalu berdurasi dan kedaluwarsa di node. Setelah boot atau brown-out, pompa mati sampai ada pembacaan valid.
- Logika murni (filter, kalibrasi, pengendali pompa) tinggal di `firmware/lib/` tanpa ketergantungan Arduino dan wajib punya tes `pio test -e native`.
- Muatan MQTT divalidasi skema di backend; token Telegram dan kata sandi broker hanya di `.env`, tidak pernah di repositori.
- Firmware ESP32 belum dikompilasi di repositori ini; jangan menyatakannya selesai sebelum `pio run -e esp32s3` dan uji di perangkat terbukti.

## Pertanyaan terbuka

- Rentang kalibrasi sensor kelembapan tanah belum diukur; nilai bawaan hanya contoh.
- Siapa menyimpan kunci penandatanganan firmware OTA dan di mana (keputusan pemilik).
