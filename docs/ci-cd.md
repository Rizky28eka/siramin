# CI/CD

## CI
Workflow `.github/workflows/ci.yml` pada push ke `main` dan pull request: job `backend` (npm ci, lint, tes, build) dan job `firmware-native` (PlatformIO, `pio test -e native`).

## Cabang `release`
Job `release` di workflow CI menjalankan `git push origin HEAD:refs/heads/release`. Job ini hanya jalan pada push ke `main` dan hanya setelah semua job CI hijau, jadi `release` selalu menunjuk commit yang lulus CI. Tidak ada tag, tidak ada kunci SSH, dan GitHub tidak punya akses ke server.

## Sisi server (BELUM dipasang)
Model yang dituju adalah model tarik: server yang menarik cabang `release`, bukan GitHub yang mendorong. **Penarik di VPS untuk project ini belum dipasang oleh pekerjaan ini dan harus disiapkan terpisah.** Sampai itu selesai, tidak ada deploy otomatis; cabang `release` hanya penanda commit yang aman dirilis.

Catatan siramin: rencana server melakukan `git pull` dari GitHub (cabang `release`) lewat tugas terjadwal atau layanan systemd. Pengaturan itu belum ada; lihat `docs/deploy-vps.md` untuk kondisi server saat ini.
