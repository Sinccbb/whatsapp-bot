# WhatsApp Bot

Bot WhatsApp berbasis Node.js menggunakan `@whiskeysockets/baileys` dengan integrasi Gemini AI, pencarian web, text-to-speech, stiker (teks, gambar, GIF, dan video bersuara), catatan lokal, media acak, serta mini-game interaktif.

## Fitur

- Tanya jawab AI menggunakan Google Gemini (`!tanya`)
- Pencarian web langsung dari chat (`!search`)
- Pembuatan stiker dari teks, gambar, GIF, dan video bersuara (`!stiker`)
- Text-to-speech menjadi voice note (`!suara`)
- Penyimpanan catatan lokal (`!simpan`, `!catatan`, `!hapuscatatan`, `!listcatatan`)
- Kirim gambar pemandangan acak (`!pemandangan`, `!healing`)
- Kirim audio dan gambar acak dari folder lokal (`!soundmeme`, `!gambarrandom`)
- Mini-game tebak-tebakan Cak Lontong dan Hangman dengan papan skor (`!game`, `!tebakkata`)

## Prasyarat

- Node.js versi 18 atau lebih baru
- FFmpeg (diperlukan untuk konversi stiker gambar, GIF, dan video bersuara)
- Akun WhatsApp aktif untuk scan QR code
- Gemini API Key dari Google AI Studio (opsional, hanya diperlukan untuk fitur `!tanya`)

## Cara Instalasi dan Menjalankan

### 1. Clone Repository

```bash
git clone https://github.com/Sinccbb/whatsapp-bot.git
cd whatsapp-bot
```

### 2. Instalasi dan Menjalankan Bot

Pilih salah satu cara di bawah ini.

#### Cara Otomatis (Windows)

1. Masuk ke folder `Windows` lalu jalankan `install.bat` (klik dua kali). Script akan mengecek Node.js, menginstall dependency, membuat folder aset, dan meminta `GEMINI_API_KEY`.
2. Jalankan `Windows\run.bat` untuk menyalakan bot.

#### Cara Otomatis (Linux / macOS)

1. Beri izin eksekusi pada script:
   ```bash
   chmod +x Linux/install.sh Linux/run.sh
   ```
2. Jalankan instalasi:
   ```bash
   ./Linux/install.sh
   ```
3. Jalankan bot:
   ```bash
   ./Linux/run.sh
   ```

#### Cara Termux (Android)

1. Install paket yang diperlukan di Termux:
   ```bash
   pkg update && pkg upgrade -y
   pkg install -y nodejs git ffmpeg
   ```
2. Clone repository dan masuk ke foldernya:
   ```bash
   git clone https://github.com/Sinccbb/whatsapp-bot.git
   cd whatsapp-bot
   ```
3. Install dependency:
   ```bash
   npm install
   ```
4. Salin file `.env.example` menjadi `.env` (isi `GEMINI_API_KEY` jika ingin memakai `!tanya`):
   ```bash
   cp .env.example .env
   ```
5. Jalankan bot dengan mode Pairing Code:
   ```bash
   npm run pairing
   ```
   Atau langsung sertakan nomor HP:
   ```bash
   node index.js --pairing=6281234567890
   ```

#### Cara Manual (Semua OS)

1. Install dependency:
   ```bash
   npm install
   ```
2. Salin file `.env.example` menjadi `.env`, lalu isi `GEMINI_API_KEY`:
   ```bash
   cp .env.example .env
   ```
3. Jalankan bot:
   ```bash
   npm start
   ```

### 3. Login WhatsApp

Saat pertama kali dijalankan, bot mendukung dua metode login:

1. **Scan QR Code**: QR code akan muncul di terminal. Buka WhatsApp di HP, masuk ke **Perangkat Tertaut** (Linked Devices), lalu scan QR code tersebut.
2. **Pairing Code (Cocok untuk Termux)**: Pilih opsi `2` saat bot dijalankan (atau gunakan `npm run pairing` / `PAIRING_PHONE=628xxx` di `.env`). Bot akan menampilkan kode 8 digit. Buka WhatsApp di HP, masuk ke **Perangkat Tertaut** > **Tautkan Perangkat** > **Tautkan dengan nomor telepon**, lalu masukkan kode tersebut.

Sesi login akan tersimpan otomatis di folder `baileys_auth`.

## Persiapan Folder Media Lokal

- `somem/` : isi dengan file audio (`.mp3`, `.ogg`, `.wav`, `.m4a`, `.opus`, `.aac`) untuk perintah `!soundmeme`.
- `gambar/` : isi dengan file gambar (`.jpg`, `.jpeg`, `.png`, `.gif`, `.webp`) untuk perintah `!gambarrandom`.

## Daftar Perintah

Ketik perintah berikut di chat WhatsApp (bisa di chat pribadi maupun grup):

| Perintah | Fungsi |
| --- | --- |
| `!menu` | Menampilkan daftar semua perintah |
| `!ping` | Mengecek apakah bot sedang aktif |
| `!tanya <pertanyaan>` | Bertanya ke Gemini AI |
| `!search <kata kunci>` | Mencari informasi di internet (jeda 15 detik) |
| `!stiker <teks>` | Mengubah teks menjadi stiker WhatsApp |
| `!stiker` (kirim atau reply media) | Mengubah gambar jadi stiker, GIF jadi stiker animasi, atau video jadi stiker bersuara |
| `!suara <teks>` | Mengubah teks menjadi voice note (maks 200 karakter, jeda 10 detik) |
| `!simpan <judul> <isi>` | Menyimpan catatan ke file lokal |
| `!catatan <judul>` | Membuka catatan yang tersimpan |
| `!hapuscatatan <judul>` | Menghapus catatan yang tersimpan |
| `!listcatatan` | Melihat semua judul catatan |
| `!pemandangan` / `!healing` | Mengirim foto acak |
| `!soundmeme` | Mengirim audio acak dari folder `somem` |
| `!gambarrandom` | Mengirim gambar acak dari folder `gambar` |
| `!game` | Memulai game tebak-tebakan Cak Lontong |
| `!jawab <jawaban>` | Menjawab soal Cak Lontong |
| `!nyerah` | Menyerah pada game Cak Lontong |
| `!tebakkata <nama>` | Memulai game Hangman |
| `!tebak <huruf>` | Menebak satu huruf (A-Z) di game Hangman |
| `!nyerahtebak` | Menyerah pada game Hangman |
| `!lihatskor` | Melihat 10 pemain tercepat di Hangman |

## Troubleshooting

- **Fitur `!tanya` gagal atau error model**: Pastikan `GEMINI_API_KEY` di file `.env` sudah benar. Jika perlu mengganti model, tambahkan baris `GEMINI_MODEL=gemini-2.5-flash` di file `.env`.
- **Stiker media gagal diproses**: Pastikan `ffmpeg` sudah terpasang dan bisa dipanggil dari terminal (`ffmpeg -version`).
