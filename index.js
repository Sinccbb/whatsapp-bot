require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const crypto = require('crypto');
const googleIt = require('google-it');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { getAudioUrl } = require('google-tts-api');

// --- PENGATURAN API KEY GEMINI ---
const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
const geminiModelName = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
let aiModel = null;

if (geminiApiKey) {
    const genAI = new GoogleGenerativeAI(geminiApiKey);
    aiModel = genAI.getGenerativeModel({ model: geminiModelName });
} else {
    console.warn('PERINGATAN: GEMINI_API_KEY belum diisi di file .env. Fitur !tanya tidak akan aktif.');
}

// --- HELPER FILE JSON ---
function loadJsonFile(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) {
            fs.writeFileSync(filePath, JSON.stringify(fallback, null, 2));
            return fallback;
        }
        const raw = fs.readFileSync(filePath, 'utf-8').trim();
        if (!raw) return fallback;
        return JSON.parse(raw);
    } catch (err) {
        console.error(`Gagal membaca ${filePath}:`, err.message);
        return fallback;
    }
}

function saveJsonFile(filePath, data) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        execFile('ffmpeg', args, (err, stdout, stderr) => {
            if (err) {
                err.stderr = stderr;
                return reject(err);
            }
            resolve({ stdout, stderr });
        });
    });
}

async function convertGifToAnimatedWebp(media) {
    const id = crypto.randomBytes(6).toString('hex');
    const tmpDir = os.tmpdir();
    const inputPath = path.join(tmpDir, `stiker_in_${id}.gif`);
    const outputPath = path.join(tmpDir, `stiker_out_${id}.webp`);

    try {
        fs.writeFileSync(inputPath, Buffer.from(media.data, 'base64'));
        await runFfmpeg([
            '-y',
            '-i', inputPath,
            '-vcodec', 'libwebp',
            '-vf', "scale='iw*min(300/iw,300/ih)':'ih*min(300/iw,300/ih)',format=rgba,pad=300:300:'(300-iw)/2':'(300-ih)/2':'#00000000',setsar=1,fps=12",
            '-loop', '0',
            '-t', '00:00:05.0',
            '-preset', 'default',
            '-an',
            '-vsync', '0',
            '-s', '512:512',
            outputPath
        ]);
        const webpBase64 = fs.readFileSync(outputPath, 'base64');
        return new MessageMedia('image/webp', webpBase64, 'sticker.webp');
    } finally {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    }
}

async function extractAudioFromVideo(media) {
    const id = crypto.randomBytes(6).toString('hex');
    const tmpDir = os.tmpdir();
    const ext = (media.mimetype.split('/')[1] || 'mp4').split(';')[0];
    const inputPath = path.join(tmpDir, `vid_in_${id}.${ext}`);
    const outputPath = path.join(tmpDir, `vid_audio_${id}.ogg`);

    try {
        fs.writeFileSync(inputPath, Buffer.from(media.data, 'base64'));
        await runFfmpeg([
            '-y',
            '-i', inputPath,
            '-vn',
            '-t', '30',
            '-c:a', 'libopus',
            '-b:a', '64k',
            outputPath
        ]);
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
            return null;
        }
        const audioBase64 = fs.readFileSync(outputPath, 'base64');
        return new MessageMedia('audio/ogg; codecs=opus', audioBase64, 'sound.ogg');
    } catch (err) {
        // Video tanpa stream audio atau ffmpeg gagal ekstrak audio
        return null;
    } finally {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    }
}

function getFilteredFiles(dirPath, allowedExts) {
    if (!fs.existsSync(dirPath)) return null;
    return fs.readdirSync(dirPath).filter((file) => {
        if (file.startsWith('.')) return false;
        const fullPath = path.join(dirPath, file);
        if (!fs.statSync(fullPath).isFile()) return false;
        const ext = path.extname(file).toLowerCase();
        return allowedExts.includes(ext);
    });
}

function stripHtml(html) {
    return html
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

async function searchWeb(query) {
    // 1. Coba Bing Search HTML
    try {
        const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}`, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
            }
        });
        if (res.ok) {
            const html = await res.text();
            const blocks = html.split('<li class="b_algo"').slice(1);
            const results = [];
            for (const block of blocks) {
                const linkMatch = block.match(/<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/);
                if (!linkMatch) continue;
                const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
                results.push({
                    title: stripHtml(linkMatch[2]),
                    link: linkMatch[1],
                    snippet: snippetMatch ? stripHtml(snippetMatch[1]) : 'Tidak ada ringkasan.'
                });
                if (results.length >= 3) break;
            }
            if (results.length > 0) return results;
        }
    } catch (err) {
        console.error('Bing search gagal:', err.message);
    }

    // 2. Fallback ke Wikipedia Bahasa Indonesia
    try {
        const wikiRes = await fetch(
            `https://id.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=3`
        );
        if (wikiRes.ok) {
            const data = await wikiRes.json();
            const items = (data.query && data.query.search) || [];
            if (items.length > 0) {
                return items.map((item) => ({
                    title: item.title,
                    link: `https://id.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
                    snippet: stripHtml(item.snippet)
                }));
            }
        }
    } catch (err) {
        console.error('Wikipedia search gagal:', err.message);
    }

    // 3. Fallback terakhir ke google-it
    try {
        const results = await googleIt({ query, disableConsole: true });
        if (results && results.length > 0) return results.slice(0, 3);
    } catch (err) {
        console.error('google-it gagal:', err.message);
    }

    return [];
}

// --- PENGATURAN DATABASE, SISTEM JEDA & SESI GAME ---
const fileCatatan = './catatan.json';
loadJsonFile(fileCatatan, {});

const HOF_FILE = './hall_of_fame.json';
let hofTebakKata = loadJsonFile(HOF_FILE, []);

let waktuTerakhirTTS = 0;
let waktuTerakhirSearch = 0;
const sesiGame = {};

// --- DATA SOAL CAK LONTONG ---
const cakLontong = [
    { soal: 'Makan makan apa yang mudah?', jawaban: 'Tahu Easy', deskripsi: 'xixixixixixixixi' },
    { soal: 'Restoran apa yang rugi?', jawaban: 'Restoran Mie Ga Cuan', deskripsi: 'xixixixixixixixi' },
    { soal: 'Kenapa matahari tenggelam?', jawaban: 'Karena gak bisa berenang', deskripsi: 'xixixixixixixixi' },
    { soal: 'Burung, burung apa yang suka nolak?', jawaban: 'Burung Gak Gak', deskripsi: 'xixixixixixixixi terkocok perut bapack' },
    { soal: 'Sayuran apa yang dingin?', jawaban: 'Sayur Cold', deskripsi: 'xixixixixixixixi' },
    { soal: 'Gula, gula apa yang bukan gula?', jawaban: "Gula Aren't", deskripsi: 'xixixixixixixixi' },
    { soal: 'Nama kota apa yang banyak bapak-bapaknya?', jawaban: 'Purwodaddy', deskripsi: 'xixixixixixi' }
];

// --- DATA & FUNGSI TEBAK KATA (HANGMAN) ---
const wordBankTebakKata = ['AMBA', 'JUNAIDI', 'PAIDI', 'SUPADI', 'UNCLESAM', 'KOMPUTER', 'POHON', 'WASAP'];
const MAX_WRONG = 6;
const sesiTebakKata = {};

function getHangmanArt(wrong) {
    let art = '```\n +---+\n |   |\n';
    art += wrong >= 1 ? ' O   |\n' : '     |\n';
    if (wrong === 2) art += ' |   |\n';
    else if (wrong === 3) art += '/|   |\n';
    else if (wrong >= 4) art += '/|\\  |\n';
    else art += '     |\n';
    if (wrong === 5) art += '/    |\n';
    else if (wrong >= 6) art += '/ \\  |\n';
    else art += '     |\n';
    art += '     |\n=========```';
    return art;
}

const client = new Client({
    authStrategy: new LocalAuth(),
    webVersionCache: {
        type: 'none'
    },
    puppeteer: {
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

client.on('qr', (qr) => {
    console.log('Scan QR code di bawah ini menggunakan WhatsApp di HP kamu:');
    qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
    console.log('Bot WhatsApp online dan siap digunakan.');
});

client.on('auth_failure', (msg) => {
    console.error('Autentikasi WhatsApp gagal:', msg);
});

client.on('disconnected', (reason) => {
    console.warn('Bot terputus dari WhatsApp:', reason);
});

// --- MESIN PENGOLAH PESAN ---
client.on('message_create', async (message) => {
    const teks = message.body;
    if (!teks) return;

    const chatId = message.fromMe ? message.to : message.from;
    const trimmed = teks.trim();
    if (!trimmed.startsWith('!')) return;

    const spaceIdx = trimmed.indexOf(' ');
    const command = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

    // --- CEK JAWABAN GAME CAK LONTONG ---
    if (command === '!jawab' && sesiGame[chatId]) {
        if (!arg) {
            await message.reply('Tulis jawabanmu! Contoh: *!jawab Tahu Easy*');
            return;
        }
        const jawabanUser = arg.toLowerCase();
        const jawabanBenar = sesiGame[chatId].jawaban.toLowerCase();

        if (jawabanUser === jawabanBenar) {
            await message.reply(
                `BENAR!\n\nJawaban: *${sesiGame[chatId].jawaban.toUpperCase()}*\nAlasan: ${sesiGame[chatId].deskripsi}`
            );
            delete sesiGame[chatId];
        } else {
            await message.reply('Salah! Coba lagi atau ketik *!nyerah*.');
        }
        return;
    }

    if (command === '!nyerah' && sesiGame[chatId]) {
        await message.reply(
            `Wooo nyerah!\n\nJawaban: *${sesiGame[chatId].jawaban.toUpperCase()}*\nAlasan: ${sesiGame[chatId].deskripsi}`
        );
        delete sesiGame[chatId];
        return;
    }

    // --- 0. FITUR GAME CAK LONTONG ---
    if (command === '!game') {
        if (sesiGame[chatId]) {
            await message.reply('Selesaikan dulu game yang lagi jalan, atau ketik *!nyerah*.');
            return;
        }

        const soalAcak = cakLontong[Math.floor(Math.random() * cakLontong.length)];
        sesiGame[chatId] = {
            jawaban: soalAcak.jawaban,
            deskripsi: soalAcak.deskripsi
        };

        await message.reply(
            `*TEBAK-TEBAKAN CAK LONTONG*\n\nSoal: *${soalAcak.soal}*\n\n_Balas dengan *!jawab <jawabanmu>*. Ketik *!nyerah* kalau pusing mikirnya._`
        );
        return;
    }

    // --- 1. FITUR PESAN SUARA (TTS) ---
    if (command === '!suara') {
        const sekarang = Date.now();
        const jeda = 10000;

        if (sekarang - waktuTerakhirTTS < jeda) {
            const sisaWaktu = Math.ceil((jeda - (sekarang - waktuTerakhirTTS)) / 1000);
            await message.reply(`Sabar! Mesin suaranya lagi pendinginan. Tunggu *${sisaWaktu} detik* lagi ya.`);
            return;
        }

        if (!arg) {
            await message.reply('Teksnya mana? Contoh: *!suara Halo kawan-kawan*');
            return;
        }

        if (arg.length > 200) {
            await message.reply('Teks terlalu panjang! Maksimal 200 karakter untuk fitur suara.');
            return;
        }

        try {
            const urlAudio = getAudioUrl(arg, {
                lang: 'id',
                slow: false,
                host: 'https://translate.google.com'
            });

            const media = await MessageMedia.fromUrl(urlAudio, { unsafeMime: true });
            await client.sendMessage(chatId, media, { sendAudioAsVoice: true });
            waktuTerakhirTTS = sekarang;
        } catch (error) {
            console.error('Mesin suara ngadat:', error);
            await message.reply('Waduh, pita suara bot lagi serak. Gagal bikin pesan suara.');
        }
        return;
    }

    // --- 2. FITUR GUDANG CATATAN ---
    if (command === '!simpan') {
        const spasiPertama = arg.indexOf(' ');
        if (!arg || spasiPertama === -1) {
            await message.reply('Format salah! Ketik: *!simpan <judul> <isi catatannya>*');
            return;
        }

        const judul = arg.substring(0, spasiPertama).toLowerCase();
        const isi = arg.substring(spasiPertama + 1).trim();
        if (!isi) {
            await message.reply('Isi catatannya kosong! Ketik: *!simpan <judul> <isi catatannya>*');
            return;
        }

        const dataCatatan = loadJsonFile(fileCatatan, {});
        dataCatatan[judul] = isi;
        saveJsonFile(fileCatatan, dataCatatan);

        await message.reply(`Siap! Catatan *${judul}* sudah tersimpan.`);
        return;
    }

    if (command === '!catatan') {
        if (!arg) {
            await message.reply('Judulnya mana? Contoh: *!catatan belanja*');
            return;
        }

        const judul = arg.toLowerCase();
        const dataCatatan = loadJsonFile(fileCatatan, {});

        if (dataCatatan[judul]) {
            await message.reply(`*Catatan: ${judul}*\n\n${dataCatatan[judul]}`);
        } else {
            await message.reply(`Catatan *${judul}* tidak ditemukan.`);
        }
        return;
    }

    if (command === '!hapuscatatan') {
        if (!arg) {
            await message.reply('Judulnya mana? Contoh: *!hapuscatatan belanja*');
            return;
        }

        const judul = arg.toLowerCase();
        const dataCatatan = loadJsonFile(fileCatatan, {});

        if (dataCatatan[judul]) {
            delete dataCatatan[judul];
            saveJsonFile(fileCatatan, dataCatatan);
            await message.reply(`Catatan *${judul}* berhasil dihapus.`);
        } else {
            await message.reply(`Catatan *${judul}* tidak ditemukan.`);
        }
        return;
    }

    if (command === '!listcatatan') {
        const dataCatatan = loadJsonFile(fileCatatan, {});
        const daftarJudul = Object.keys(dataCatatan);

        if (daftarJudul.length === 0) {
            await message.reply('Gudang catatan masih kosong.');
        } else {
            let pesanBalasan = '*DAFTAR CATATAN TERSIMPAN*\n\n';
            daftarJudul.forEach((j, index) => {
                pesanBalasan += `${index + 1}. ${j}\n`;
            });
            pesanBalasan += '\n_Ketik *!catatan <judul>* untuk membukanya._';
            await message.reply(pesanBalasan);
        }
        return;
    }

    // --- 3. FITUR STIKER (GAMBAR, GIF, VIDEO BERSUARA, & TEKS) ---
    if (command === '!stiker') {
        let targetMsg = null;
        if (message.hasMedia) {
            targetMsg = message;
        } else if (message.hasQuotedMsg) {
            const quoted = await message.getQuotedMessage();
            if (quoted && quoted.hasMedia) {
                targetMsg = quoted;
            }
        }

        if (targetMsg) {
            try {
                const media = await targetMsg.downloadMedia();
                if (!media || !media.mimetype) {
                    await message.reply('Gagal mengunduh media.');
                    return;
                }

                const isGif = Boolean(targetMsg.isGif) || media.mimetype === 'image/gif';
                const isVideo = media.mimetype.startsWith('video/') && !targetMsg.isGif;
                const isImage = media.mimetype.startsWith('image/');

                if (media.mimetype === 'image/gif') {
                    const webpMedia = await convertGifToAnimatedWebp(media);
                    await client.sendMessage(chatId, webpMedia, {
                        sendMediaAsSticker: true,
                        stickerName: 'Stiker GIF',
                        stickerAuthor: 'Bot Wasap'
                    });
                } else if (isImage) {
                    await client.sendMessage(chatId, media, {
                        sendMediaAsSticker: true,
                        stickerName: 'Stiker Gambar',
                        stickerAuthor: 'Bot Wasap'
                    });
                } else if (isGif) {
                    await client.sendMessage(chatId, media, {
                        sendMediaAsSticker: true,
                        stickerName: 'Stiker GIF',
                        stickerAuthor: 'Bot Wasap'
                    });
                } else if (isVideo) {
                    await client.sendMessage(chatId, media, {
                        sendMediaAsSticker: true,
                        stickerName: 'Stiker Video',
                        stickerAuthor: 'Bot Wasap'
                    });

                    const audioMedia = await extractAudioFromVideo(media);
                    if (audioMedia) {
                        await client.sendMessage(chatId, audioMedia, { sendAudioAsVoice: true });
                    }
                } else {
                    await message.reply('Format media tidak didukung. Kirim gambar, GIF, atau video.');
                }
            } catch (error) {
                console.error('Gagal bikin stiker media:', error);
                await message.reply('Waduh, gagal memproses media menjadi stiker.');
            }
            return;
        }

        const teksStiker = arg.replace(/^["']|["']$/g, '').trim();
        if (!teksStiker) {
            await message.reply('Kirim atau reply gambar, GIF, atau video dengan *!stiker*, atau ketik *!stiker <teks>*.');
            return;
        }

        try {
            const urlGambar = `https://placehold.co/512x512/128C7E/FFFFFF.png?text=${encodeURIComponent(teksStiker)}`;
            const media = await MessageMedia.fromUrl(urlGambar, { unsafeMime: true });

            await client.sendMessage(chatId, media, {
                sendMediaAsSticker: true,
                stickerName: 'Stiker Teks',
                stickerAuthor: 'Bot Wasap'
            });
        } catch (error) {
            console.error('Gagal bikin stiker teks:', error);
            await message.reply('Waduh, gagal bikin stiker.');
        }
        return;
    }

    // --- 4. FITUR PEMANDANGAN ALAM ---
    if (command === '!pemandangan' || command === '!healing') {
        try {
            await message.reply('Sedang mencari foto acak buat kamu...');
            const angkaAcak = Math.floor(Math.random() * 10000);
            const urlGambar = `https://picsum.photos/800/600?random=${angkaAcak}`;

            const media = await MessageMedia.fromUrl(urlGambar, { unsafeMime: true });
            await client.sendMessage(chatId, media, { caption: 'Nih foto buat healing.' });
        } catch (error) {
            console.error('Gagal mengambil gambar:', error);
            await message.reply('Waduh, gagal mengambil gambar.');
        }
        return;
    }

    // --- 5A. FITUR SOUND MEME ---
    if (command === '!soundmeme') {
        const folderSomem = './somem';
        const audioExts = ['.mp3', '.ogg', '.wav', '.m4a', '.opus', '.aac'];
        const files = getFilteredFiles(folderSomem, audioExts);

        if (files === null) {
            await message.reply('Folder "somem" belum dibuat.');
            return;
        }
        if (files.length === 0) {
            await message.reply('Folder "somem" masih kosong (isi dengan file audio .mp3/.ogg/.wav).');
            return;
        }

        try {
            const fileAcak = files[Math.floor(Math.random() * files.length)];
            const media = MessageMedia.fromFilePath(path.join(folderSomem, fileAcak));
            await client.sendMessage(chatId, media);
        } catch (error) {
            console.error('Gagal mengirim sound meme:', error);
            await message.reply('Waduh, gagal mengirim suaranya.');
        }
        return;
    }

    // --- 5B. FITUR GAMBAR RANDOM ---
    if (command === '!gambarrandom') {
        const folderGambar = './gambar';
        const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
        const files = getFilteredFiles(folderGambar, imageExts);

        if (files === null) {
            await message.reply('Folder "gambar" belum dibuat.');
            return;
        }
        if (files.length === 0) {
            await message.reply('Folder "gambar" masih kosong (isi dengan file .jpg/.png/.webp).');
            return;
        }

        try {
            const fileAcak = files[Math.floor(Math.random() * files.length)];
            const media = MessageMedia.fromFilePath(path.join(folderGambar, fileAcak));
            await client.sendMessage(chatId, media, { caption: 'Ini gambar random buat kamu!' });
        } catch (error) {
            console.error('Gagal mengirim gambar random:', error);
            await message.reply('Waduh, gagal mengirim gambar. Pastikan format filenya didukung.');
        }
        return;
    }

    // --- 6. SEARCH INTERNET DENGAN JEDA ---
    if (command === '!search') {
        const sekarang = Date.now();
        const jeda = 15000;

        if (sekarang - waktuTerakhirSearch < jeda) {
            const sisaWaktu = Math.ceil((jeda - (sekarang - waktuTerakhirSearch)) / 1000);
            await message.reply(`Sabar! Mesin pencarinya lagi ambil napas. Tunggu *${sisaWaktu} detik* lagi ya.`);
            return;
        }

        if (!arg) {
            await message.reply('Mau cari apa? Contoh: *!search jadwal sholat hari ini*');
            return;
        }

        try {
            waktuTerakhirSearch = sekarang;
            await message.reply(`Sedang mencari: *${arg}*...`);

            const results = await searchWeb(arg);
            if (!results || results.length === 0) {
                await message.reply('Hasil pencarian tidak ditemukan.');
                return;
            }

            let pesanBalasan = `*HASIL PENCARIAN: ${arg}*\n\n`;
            results.forEach((res, i) => {
                pesanBalasan += `*${i + 1}. ${res.title}*\n`;
                pesanBalasan += `_${res.snippet}_\n`;
                pesanBalasan += `${res.link}\n\n`;
            });

            await message.reply(pesanBalasan.trim());
        } catch (error) {
            console.error('Error saat Search:', error);
            await message.reply('Gagal mencari di internet. Coba lagi beberapa saat.');
        }
        return;
    }

    // --- 7. MENU & PING ---
    if (command === '!ping') {
        await message.reply('Pong! Bot aktif dan berjalan normal.');
        return;
    }

    if (command === '!menu') {
        const teksMenu =
            `*MENU BOT WHATSAPP*\n\n` +
            `1. *!ping* - Cek status bot\n` +
            `2. *!tanya <pertanyaan>* - Tanya jawab dengan Gemini AI\n` +
            `3. *!search <kata kunci>* - Cari info di internet\n` +
            `4. *!stiker* / *!stiker <teks>* - Ubah gambar/GIF/video (+ suara) atau teks jadi stiker\n` +
            `5. *!suara <teks>* - Ubah teks jadi voice note (maks 200 karakter, jeda 10 dtk)\n` +
            `6. *!simpan <judul> <isi>* - Simpan catatan\n` +
            `7. *!catatan <judul>* - Buka catatan tersimpan\n` +
            `8. *!hapuscatatan <judul>* - Hapus catatan tersimpan\n` +
            `9. *!listcatatan* - Lihat daftar semua catatan\n` +
            `10. *!pemandangan* / *!healing* - Kirim foto acak\n` +
            `11. *!soundmeme* - Kirim audio acak dari folder somem\n` +
            `12. *!gambarrandom* - Kirim gambar acak dari folder gambar\n` +
            `13. *!game* - Mulai tebak-tebakan Cak Lontong\n` +
            `14. *!jawab <jawaban>* / *!nyerah* - Jawab atau menyerah di game Cak Lontong\n` +
            `15. *!tebakkata <nama>* - Mulai game Hangman\n` +
            `16. *!tebak <huruf>* / *!nyerahtebak* - Tebak huruf atau menyerah di Hangman\n` +
            `17. *!lihatskor* - Cek papan peringkat Hangman\n\n` +
            `_Ketik perintah di atas untuk menggunakan fitur bot._`;
        await message.reply(teksMenu);
        return;
    }

    // --- 8. FITUR AI (GEMINI VIA !tanya) ---
    if (command === '!tanya') {
        if (!aiModel) {
            await message.reply('Fitur AI belum aktif karena GEMINI_API_KEY belum diatur di file .env.');
            return;
        }
        if (!arg) {
            await message.reply('Mau tanya apa? Contoh: *!tanya Jelaskan apa itu Node.js*');
            return;
        }

        try {
            const result = await aiModel.generateContent(arg);
            const balasanAI = result.response.text();
            await message.reply(balasanAI);
        } catch (error) {
            console.error('Error AI:', error.message || error);
            await message.reply('Maaf, Gemini AI sedang bermasalah atau API key tidak valid.');
        }
        return;
    }

    // --- 9. FITUR GAME: TEBAK KATA (HANGMAN) ---
    if (command === '!tebakkata') {
        if (!arg) {
            await message.reply('Tulis namamu dulu! Contoh: *!tebakkata Budi*');
            return;
        }

        if (sesiTebakKata[chatId]) {
            await message.reply('Selesaikan dulu tebak kata yang lagi jalan, atau ketik *!nyerahtebak*.');
            return;
        }

        const secretWord = wordBankTebakKata[Math.floor(Math.random() * wordBankTebakKata.length)];
        sesiTebakKata[chatId] = {
            nama: arg,
            waktuMulai: Date.now(),
            secret: secretWord,
            display: Array(secretWord.length).fill('_'),
            guessed: [],
            wrong: 0
        };

        let pesan = `*GAME TEBAK KATA*\n\n`;
        pesan += `Pemain: *${arg}*\n`;
        pesan += `Kata ini punya *${secretWord.length} huruf*.\n\n`;
        pesan += `Kata: ${sesiTebakKata[chatId].display.join(' ')}\n\n`;
        pesan += `Balas dengan *!tebak <huruf>* (contoh: !tebak A).`;

        await message.reply(pesan);
        return;
    }

    if (command === '!nyerahtebak' && sesiTebakKata[chatId]) {
        await message.reply(`Yah, menyerah! Kata rahasianya adalah: *${sesiTebakKata[chatId].secret}*`);
        delete sesiTebakKata[chatId];
        return;
    }

    if (command === '!tebak' && sesiTebakKata[chatId]) {
        const huruf = arg.toUpperCase();
        const game = sesiTebakKata[chatId];

        if (huruf.length !== 1 || !/^[A-Z]$/.test(huruf)) {
            await message.reply('Masukkan tepat satu huruf A-Z! (contoh: *!tebak A*)');
            return;
        }

        if (game.guessed.includes(huruf)) {
            await message.reply(`Huruf *${huruf}* sudah pernah ditebak! Coba yang lain.`);
            return;
        }

        game.guessed.push(huruf);
        let benar = false;

        for (let i = 0; i < game.secret.length; i++) {
            if (game.secret[i] === huruf) {
                game.display[i] = huruf;
                benar = true;
            }
        }

        if (!benar) {
            game.wrong++;
        }

        const isMenang = !game.display.includes('_');
        const isKalah = game.wrong >= MAX_WRONG;

        const statusPesan = benar ? `Benar! Huruf *${huruf}* ada.` : `Salah! Huruf *${huruf}* tidak ada.`;
        const gambarHangman = getHangmanArt(game.wrong);
        const tampilanKata = game.display.join(' ');
        const hurufDitebak = game.guessed.join(', ');

        let balasan = `${statusPesan}\n${gambarHangman}\n\nKata: *${tampilanKata}*\nNyawa tersisa: ${MAX_WRONG - game.wrong}\nSudah ditebak: ${hurufDitebak}`;

        if (isMenang) {
            const durasi = Math.floor((Date.now() - game.waktuMulai) / 1000);
            hofTebakKata.push({
                nama: game.nama,
                kata: game.secret,
                durasi,
                tanggal: new Date().toLocaleDateString('id-ID')
            });
            saveJsonFile(HOF_FILE, hofTebakKata);

            balasan += `\n\n*SELAMAT ${game.nama}!* Kamu menebak kata *${game.secret}* dalam waktu *${durasi} detik*!\nNamamu sudah tercatat di Hall of Fame.`;
            delete sesiTebakKata[chatId];
        } else if (isKalah) {
            balasan += `\n\n*GAME OVER ${game.nama}!* Nyawa habis.\nKata rahasianya adalah: *${game.secret}*`;
            delete sesiTebakKata[chatId];
        }

        await message.reply(balasan);
        return;
    }

    // --- 10. FITUR LIHAT HALL OF FAME ---
    if (command === '!lihatskor') {
        if (hofTebakKata.length === 0) {
            await message.reply('Belum ada pemain di Hall of Fame. Yuk main dan cetak rekor!');
            return;
        }

        const skorDiurutkan = [...hofTebakKata].sort((a, b) => a.durasi - b.durasi);
        let pesanBalasan = `*HALL OF FAME (TEBAK KATA)*\n_Diurutkan dari pemain tercepat_\n\n`;

        const batas = Math.min(10, skorDiurutkan.length);
        for (let i = 0; i < batas; i++) {
            const data = skorDiurutkan[i];
            pesanBalasan += `*${i + 1}. ${data.nama}*\n`;
            pesanBalasan += `Waktu: ${data.durasi} detik | Kata: ${data.kata}\n`;
            pesanBalasan += `Tanggal: ${data.tanggal}\n\n`;
        }

        await message.reply(pesanBalasan.trim());
        return;
    }
});

async function startBot(attempt = 1) {
    const maxAttempts = 3;
    try {
        await client.initialize();
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        console.error(`Gagal inisialisasi bot (percobaan ${attempt}/${maxAttempts}):`, msg);

        if (attempt < maxAttempts && msg.includes('Execution context was destroyed')) {
            console.log('Halaman WhatsApp Web reload saat inisialisasi. Mencoba ulang dalam 3 detik...');
            try {
                await client.destroy();
            } catch (_) {}
            const cacheDir = path.join(__dirname, '.wwebjs_cache');
            if (fs.existsSync(cacheDir)) {
                fs.rmSync(cacheDir, { recursive: true, force: true });
            }
            setTimeout(() => startBot(attempt + 1), 3000);
        } else {
            process.exit(1);
        }
    }
}

async function clearAuthAndRestart() {
    console.warn('Sesi WhatsApp logout atau kadaluarsa. Membersihkan sesi lama...');
    try {
        await client.destroy();
    } catch (_) {}
    const authDir = path.join(__dirname, '.wwebjs_auth');
    if (fs.existsSync(authDir)) {
        try {
            fs.rmSync(authDir, { recursive: true, force: true });
        } catch (err) {
            console.error('Gagal menghapus folder .wwebjs_auth secara otomatis:', err.message);
            console.error('Silakan hapus folder .wwebjs_auth secara manual lalu jalankan ulang bot.');
            process.exit(1);
        }
    }
    console.log('Sesi lama dibersihkan. Memulai ulang bot untuk scan QR baru...');
    setTimeout(() => startBot(1), 2000);
}

process.on('unhandledRejection', (err) => {
    const msg = err && err.message ? err.message : String(err);
    if (msg.includes('EBUSY') && msg.includes('.wwebjs_auth')) {
        clearAuthAndRestart();
        return;
    }
    console.error('Unhandled Rejection:', err);
});

startBot();
