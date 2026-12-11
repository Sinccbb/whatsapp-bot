require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFile } = require('child_process');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const googleIt = require('google-it');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { getAudioUrl } = require('google-tts-api');

// --- PENGATURAN API KEY GEMINI ---
const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
const geminiModelName = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
let aiModel = null;

if (geminiApiKey) {
    const genAI = new GoogleGenerativeAI(geminiApiKey);
    aiModel = genAI.getGenerativeModel({ model: geminiModelName });
} else {
    console.warn('PERINGATAN: GEMINI_API_KEY belum diisi di file .env. Fitur !tanya tidak akan aktif.');
}

// --- HELPER FILE JSON & MEDIA LOKAL ---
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

function getAudioMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const map = {
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg; codecs=opus',
        '.opus': 'audio/ogg; codecs=opus',
        '.wav': 'audio/wav',
        '.m4a': 'audio/mp4',
        '.aac': 'audio/aac'
    };
    return map[ext] || 'audio/mpeg';
}

// --- HELPER FFMPEG (STIKER & AUDIO) ---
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

async function imageBufferToWebp(buffer, ext = 'png') {
    const id = crypto.randomBytes(6).toString('hex');
    const tmpDir = os.tmpdir();
    const inputPath = path.join(tmpDir, `stiker_img_in_${id}.${ext}`);
    const outputPath = path.join(tmpDir, `stiker_img_out_${id}.webp`);

    try {
        fs.writeFileSync(inputPath, buffer);
        await runFfmpeg([
            '-y',
            '-i', inputPath,
            '-vcodec', 'libwebp',
            '-vf', "scale='iw*min(512/iw,512/ih)':'ih*min(512/iw,512/ih)',format=rgba,pad=512:512:'(512-iw)/2':'(512-ih)/2':'#00000000',setsar=1",
            '-lossless', '0',
            '-q:v', '75',
            outputPath
        ]);
        return fs.readFileSync(outputPath);
    } finally {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    }
}

async function videoBufferToAnimatedWebp(buffer, ext = 'mp4') {
    const id = crypto.randomBytes(6).toString('hex');
    const tmpDir = os.tmpdir();
    const inputPath = path.join(tmpDir, `stiker_vid_in_${id}.${ext}`);
    const outputPath = path.join(tmpDir, `stiker_vid_out_${id}.webp`);

    try {
        fs.writeFileSync(inputPath, buffer);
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
        return fs.readFileSync(outputPath);
    } finally {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    }
}

async function extractOpusAudioFromVideo(buffer, ext = 'mp4') {
    const id = crypto.randomBytes(6).toString('hex');
    const tmpDir = os.tmpdir();
    const inputPath = path.join(tmpDir, `vid_aud_in_${id}.${ext}`);
    const outputPath = path.join(tmpDir, `vid_aud_out_${id}.ogg`);

    try {
        fs.writeFileSync(inputPath, buffer);
        await runFfmpeg([
            '-y',
            '-i', inputPath,
            '-vn',
            '-t', '10',
            '-c:a', 'libopus',
            '-b:a', '64k',
            outputPath
        ]);
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
            return null;
        }
        return fs.readFileSync(outputPath);
    } catch (_) {
        return null;
    } finally {
        if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    }
}

// --- PATCH PROTOBUF FIELD 26 UNTUK SOUND STICKER ---
let stickerProtoPatched = false;
function patchStickerAudioProto(proto) {
    if (stickerProtoPatched) return;
    stickerProtoPatched = true;

    const StickerMessage = proto.Message.StickerMessage;
    const AudioMessage = proto.Message.AudioMessage;
    const origEncode = StickerMessage.encode;

    StickerMessage.encode = function encodeWithAudio(message, writer) {
        const w = origEncode.call(this, message, writer);
        if (message && message._audioMessage) {
            const audioBytes = AudioMessage.encode(message._audioMessage).finish();
            // Field 26, wire type 2 (length-delimited): (26 << 3) | 2 = 210
            w.uint32(210).bytes(audioBytes);
        }
        return w;
    };
}

// --- HELPER PENCARIAN WEB ---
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

// --- HELPER EKSTRAK PESAN BAILEYS ---
function unwrapMessageContent(msgContent) {
    if (!msgContent) return null;
    if (msgContent.ephemeralMessage) return unwrapMessageContent(msgContent.ephemeralMessage.message);
    if (msgContent.viewOnceMessage) return unwrapMessageContent(msgContent.viewOnceMessage.message);
    if (msgContent.viewOnceMessageV2) return unwrapMessageContent(msgContent.viewOnceMessageV2.message);
    return msgContent;
}

function getMessageText(content) {
    if (!content) return '';
    return (
        content.conversation ||
        (content.extendedTextMessage && content.extendedTextMessage.text) ||
        (content.imageMessage && content.imageMessage.caption) ||
        (content.videoMessage && content.videoMessage.caption) ||
        ''
    );
}

function getTargetMediaMessage(content, msgKey) {
    if (content.imageMessage || content.videoMessage) {
        return { key: msgKey, message: content };
    }
    const quoted = content.extendedTextMessage &&
        content.extendedTextMessage.contextInfo &&
        content.extendedTextMessage.contextInfo.quotedMessage;
    if (quoted) {
        const unwrappedQuoted = unwrapMessageContent(quoted);
        if (unwrappedQuoted && (unwrappedQuoted.imageMessage || unwrappedQuoted.videoMessage)) {
            return {
                key: {
                    remoteJid: msgKey.remoteJid,
                    id: content.extendedTextMessage.contextInfo.stanzaId,
                    participant: content.extendedTextMessage.contextInfo.participant
                },
                message: unwrappedQuoted
            };
        }
    }
    return null;
}

// --- HELPER INPUT TERMINAL & LOGIN PAIRING CODE ---
function askQuestion(promptText) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    return new Promise((resolve) => {
        rl.question(promptText, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}

function normalizePhoneNumber(input) {
    let digits = (input || '').replace(/\D/g, '');
    if (digits.startsWith('0')) {
        digits = '62' + digits.slice(1);
    }
    return digits;
}

async function resolveLoginMethod() {
    const args = process.argv.slice(2);
    const pairingFlag = args.find((a) => a === '--pairing' || a.startsWith('--pairing='));
    const envPhone = normalizePhoneNumber(process.env.PAIRING_PHONE || '');

    if (pairingFlag) {
        const inlinePhone = pairingFlag.includes('=') ? pairingFlag.split('=')[1] : '';
        let phone = normalizePhoneNumber(inlinePhone || envPhone);
        if (!phone && process.stdin.isTTY) {
            const input = await askQuestion('Masukkan nomor WhatsApp (contoh 6281234567890): ');
            phone = normalizePhoneNumber(input);
        }
        if (phone) return { mode: 'pairing', phone };
    }

    if (envPhone) {
        return { mode: 'pairing', phone: envPhone };
    }

    if (!process.stdin.isTTY) {
        return { mode: 'qr', phone: '' };
    }

    console.log('\nPilih metode login WhatsApp:');
    console.log('1. Scan QR Code');
    console.log('2. Pairing Code (Nomor HP - cocok untuk Termux)');
    const choice = await askQuestion('Pilihan (1/2) [1]: ');

    if (choice === '2') {
        const input = await askQuestion('Masukkan nomor WhatsApp (contoh 6281234567890): ');
        const phone = normalizePhoneNumber(input);
        if (phone.length >= 8) {
            return { mode: 'pairing', phone };
        }
        console.warn('Nomor tidak valid, beralih ke mode QR Code.');
    }

    return { mode: 'qr', phone: '' };
}

// --- FUNGSI UTAMA BOT BAILEYS ---
async function startBot(previousLoginConfig = null) {
    const baileys = await import('@whiskeysockets/baileys');
    const {
        default: makeWASocket,
        useMultiFileAuthState,
        makeCacheableSignalKeyStore,
        DisconnectReason,
        Browsers,
        fetchLatestBaileysVersion,
        fetchLatestWaWebVersion,
        downloadMediaMessage,
        prepareWAMessageMedia,
        generateWAMessageFromContent,
        proto
    } = baileys;

    patchStickerAudioProto(proto);

    const logger = pino({ level: 'silent' });
    const authDir = path.join(__dirname, 'baileys_auth');
    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    let loginConfig = previousLoginConfig || { mode: 'qr', phone: '' };
    if (!state.creds.registered && !previousLoginConfig) {
        loginConfig = await resolveLoginMethod();
    }
    let pairingCodeRequested = false;

    let version;
    try {
        const waWebInfo = await fetchLatestWaWebVersion({});
        version = waWebInfo.version;
    } catch (_) {
        try {
            const baileysInfo = await fetchLatestBaileysVersion();
            version = baileysInfo.version;
        } catch (_) {
            version = undefined;
        }
    }

    const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        logger,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            if (loginConfig.mode === 'pairing' && !state.creds.registered) {
                if (!pairingCodeRequested) {
                    pairingCodeRequested = true;
                    try {
                        const code = await sock.requestPairingCode(loginConfig.phone);
                        const formatted = (code || '').match(/.{1,4}/g)?.join('-') || code;
                        console.log('\n========================================');
                        console.log(`Kode Pairing WhatsApp: ${formatted}`);
                        console.log('Buka WhatsApp di HP -> Perangkat Tertaut -> Tautkan Perangkat -> Tautkan dengan nomor telepon.');
                        console.log('========================================\n');
                    } catch (err) {
                        console.error('Gagal meminta Pairing Code:', err.message || err);
                        pairingCodeRequested = false;
                    }
                }
            } else {
                console.log('Scan QR code di bawah ini menggunakan WhatsApp di HP kamu:');
                qrcode.generate(qr, { small: true });
            }
        }

        if (connection === 'open') {
            console.log('Bot WhatsApp (Baileys) online dan siap digunakan.');
        }

        if (connection === 'close') {
            const err = lastDisconnect && lastDisconnect.error;
            const statusCode = err && err.output ? err.output.statusCode : null;
            const errMsg = err && err.message ? err.message : 'unknown';

            try {
                await saveCreds();
            } catch (_) {}

            if (statusCode === DisconnectReason.loggedOut) {
                console.warn(`Sesi WhatsApp logout/ditolak (${statusCode}: ${errMsg}). Membersihkan sesi lama...`);
                if (fs.existsSync(authDir)) {
                    fs.rmSync(authDir, { recursive: true, force: true });
                }
                setTimeout(() => startBot(null), 2000);
            } else if (statusCode === DisconnectReason.restartRequired) {
                console.log('Restart koneksi diperlukan setelah login, menghubungkan ulang...');
                setTimeout(() => startBot(loginConfig), 500);
            } else {
                console.warn(`Koneksi terputus (${statusCode || 'no-code'}: ${errMsg}), menghubungkan ulang dalam 3 detik...`);
                setTimeout(() => startBot(loginConfig), 3000);
            }
        }
    });

    async function sendSoundSticker(jid, webpBuffer, oggBuffer, quotedMsg) {
        const stickerMedia = await prepareWAMessageMedia(
            { sticker: webpBuffer },
            { upload: sock.waUploadToServer }
        );
        const audioMedia = await prepareWAMessageMedia(
            { audio: oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
            { upload: sock.waUploadToServer }
        );

        const waMsg = generateWAMessageFromContent(
            jid,
            { stickerMessage: stickerMedia.stickerMessage },
            { quoted: quotedMsg }
        );

        waMsg.message.stickerMessage._audioMessage = audioMedia.audioMessage;
        await sock.relayMessage(jid, waMsg.message, { messageId: waMsg.key.id });
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            try {
                if (!msg.message) continue;
                const chatId = msg.key.remoteJid;
                if (!chatId || chatId === 'status@broadcast') continue;

                const content = unwrapMessageContent(msg.message);
                const teks = getMessageText(content);
                if (!teks) continue;

                const trimmed = teks.trim();
                if (!trimmed.startsWith('!')) continue;

                const spaceIdx = trimmed.indexOf(' ');
                const command = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
                const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

                const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

                // --- CEK JAWABAN GAME CAK LONTONG ---
                if (command === '!jawab' && sesiGame[chatId]) {
                    if (!arg) {
                        await reply('Tulis jawabanmu! Contoh: *!jawab Tahu Easy*');
                        continue;
                    }
                    const jawabanUser = arg.toLowerCase();
                    const jawabanBenar = sesiGame[chatId].jawaban.toLowerCase();

                    if (jawabanUser === jawabanBenar) {
                        await reply(
                            `BENAR!\n\nJawaban: *${sesiGame[chatId].jawaban.toUpperCase()}*\nAlasan: ${sesiGame[chatId].deskripsi}`
                        );
                        delete sesiGame[chatId];
                    } else {
                        await reply('Salah! Coba lagi atau ketik *!nyerah*.');
                    }
                    continue;
                }

                if (command === '!nyerah' && sesiGame[chatId]) {
                    await reply(
                        `Wooo nyerah!\n\nJawaban: *${sesiGame[chatId].jawaban.toUpperCase()}*\nAlasan: ${sesiGame[chatId].deskripsi}`
                    );
                    delete sesiGame[chatId];
                    continue;
                }

                // --- 0. FITUR GAME CAK LONTONG ---
                if (command === '!game') {
                    if (sesiGame[chatId]) {
                        await reply('Selesaikan dulu game yang lagi jalan, atau ketik *!nyerah*.');
                        continue;
                    }

                    const soalAcak = cakLontong[Math.floor(Math.random() * cakLontong.length)];
                    sesiGame[chatId] = {
                        jawaban: soalAcak.jawaban,
                        deskripsi: soalAcak.deskripsi
                    };

                    await reply(
                        `*TEBAK-TEBAKAN CAK LONTONG*\n\nSoal: *${soalAcak.soal}*\n\n_Balas dengan *!jawab <jawabanmu>*. Ketik *!nyerah* kalau pusing mikirnya._`
                    );
                    continue;
                }

                // --- 1. FITUR PESAN SUARA (TTS) ---
                if (command === '!suara') {
                    const sekarang = Date.now();
                    const jeda = 10000;

                    if (sekarang - waktuTerakhirTTS < jeda) {
                        const sisaWaktu = Math.ceil((jeda - (sekarang - waktuTerakhirTTS)) / 1000);
                        await reply(`Sabar! Mesin suaranya lagi pendinginan. Tunggu *${sisaWaktu} detik* lagi ya.`);
                        continue;
                    }

                    if (!arg) {
                        await reply('Teksnya mana? Contoh: *!suara Halo kawan-kawan*');
                        continue;
                    }

                    if (arg.length > 200) {
                        await reply('Teks terlalu panjang! Maksimal 200 karakter untuk fitur suara.');
                        continue;
                    }

                    try {
                        const urlAudio = getAudioUrl(arg, {
                            lang: 'id',
                            slow: false,
                            host: 'https://translate.google.com'
                        });
                        const res = await fetch(urlAudio);
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        const audioBuffer = Buffer.from(await res.arrayBuffer());

                        await sock.sendMessage(
                            chatId,
                            { audio: audioBuffer, mimetype: 'audio/mpeg', ptt: true },
                            { quoted: msg }
                        );
                        waktuTerakhirTTS = sekarang;
                    } catch (error) {
                        console.error('Mesin suara ngadat:', error);
                        await reply('Waduh, pita suara bot lagi serak. Gagal bikin pesan suara.');
                    }
                    continue;
                }

                // --- 2. FITUR GUDANG CATATAN ---
                if (command === '!simpan') {
                    const spasiPertama = arg.indexOf(' ');
                    if (!arg || spasiPertama === -1) {
                        await reply('Format salah! Ketik: *!simpan <judul> <isi catatannya>*');
                        continue;
                    }

                    const judul = arg.substring(0, spasiPertama).toLowerCase();
                    const isi = arg.substring(spasiPertama + 1).trim();
                    if (!isi) {
                        await reply('Isi catatannya kosong! Ketik: *!simpan <judul> <isi catatannya>*');
                        continue;
                    }

                    const dataCatatan = loadJsonFile(fileCatatan, {});
                    dataCatatan[judul] = isi;
                    saveJsonFile(fileCatatan, dataCatatan);

                    await reply(`Siap! Catatan *${judul}* sudah tersimpan.`);
                    continue;
                }

                if (command === '!catatan') {
                    if (!arg) {
                        await reply('Judulnya mana? Contoh: *!catatan belanja*');
                        continue;
                    }

                    const judul = arg.toLowerCase();
                    const dataCatatan = loadJsonFile(fileCatatan, {});

                    if (dataCatatan[judul]) {
                        await reply(`*Catatan: ${judul}*\n\n${dataCatatan[judul]}`);
                    } else {
                        await reply(`Catatan *${judul}* tidak ditemukan.`);
                    }
                    continue;
                }

                if (command === '!hapuscatatan') {
                    if (!arg) {
                        await reply('Judulnya mana? Contoh: *!hapuscatatan belanja*');
                        continue;
                    }

                    const judul = arg.toLowerCase();
                    const dataCatatan = loadJsonFile(fileCatatan, {});

                    if (dataCatatan[judul]) {
                        delete dataCatatan[judul];
                        saveJsonFile(fileCatatan, dataCatatan);
                        await reply(`Catatan *${judul}* berhasil dihapus.`);
                    } else {
                        await reply(`Catatan *${judul}* tidak ditemukan.`);
                    }
                    continue;
                }

                if (command === '!listcatatan') {
                    const dataCatatan = loadJsonFile(fileCatatan, {});
                    const daftarJudul = Object.keys(dataCatatan);

                    if (daftarJudul.length === 0) {
                        await reply('Gudang catatan masih kosong.');
                    } else {
                        let pesanBalasan = '*DAFTAR CATATAN TERSIMPAN*\n\n';
                        daftarJudul.forEach((j, index) => {
                            pesanBalasan += `${index + 1}. ${j}\n`;
                        });
                        pesanBalasan += '\n_Ketik *!catatan <judul>* untuk membukanya._';
                        await reply(pesanBalasan);
                    }
                    continue;
                }

                // --- 3. FITUR STIKER (GAMBAR, GIF, VIDEO BERSUARA, & TEKS) ---
                if (command === '!stiker') {
                    const targetMedia = getTargetMediaMessage(content, msg.key);

                    if (targetMedia) {
                        try {
                            const mediaBuffer = await downloadMediaMessage(targetMedia, 'buffer', {});
                            const imgMsg = targetMedia.message.imageMessage;
                            const vidMsg = targetMedia.message.videoMessage;

                            if (imgMsg) {
                                const mime = imgMsg.mimetype || 'image/jpeg';
                                if (mime === 'image/gif') {
                                    const webpBuffer = await videoBufferToAnimatedWebp(mediaBuffer, 'gif');
                                    await sock.sendMessage(chatId, { sticker: webpBuffer }, { quoted: msg });
                                } else {
                                    const ext = (mime.split('/')[1] || 'png').split(';')[0];
                                    const webpBuffer = await imageBufferToWebp(mediaBuffer, ext);
                                    await sock.sendMessage(chatId, { sticker: webpBuffer }, { quoted: msg });
                                }
                            } else if (vidMsg) {
                                const mime = vidMsg.mimetype || 'video/mp4';
                                const ext = (mime.split('/')[1] || 'mp4').split(';')[0];
                                const webpBuffer = await videoBufferToAnimatedWebp(mediaBuffer, ext);

                                if (vidMsg.gifPlayback) {
                                    await sock.sendMessage(chatId, { sticker: webpBuffer }, { quoted: msg });
                                } else {
                                    const oggBuffer = await extractOpusAudioFromVideo(mediaBuffer, ext);
                                    if (oggBuffer) {
                                        await sendSoundSticker(chatId, webpBuffer, oggBuffer, msg);
                                    } else {
                                        await sock.sendMessage(chatId, { sticker: webpBuffer }, { quoted: msg });
                                    }
                                }
                            }
                        } catch (error) {
                            console.error('Gagal bikin stiker media:', error);
                            await reply('Waduh, gagal memproses media menjadi stiker.');
                        }
                        continue;
                    }

                    const teksStiker = arg.replace(/^["']|["']$/g, '').trim();
                    if (!teksStiker) {
                        await reply('Kirim atau reply gambar, GIF, atau video dengan *!stiker*, atau ketik *!stiker <teks>*.');
                        continue;
                    }

                    try {
                        const urlGambar = `https://placehold.co/512x512/128C7E/FFFFFF.png?text=${encodeURIComponent(teksStiker)}`;
                        const res = await fetch(urlGambar);
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        const imgBuffer = Buffer.from(await res.arrayBuffer());
                        const webpBuffer = await imageBufferToWebp(imgBuffer, 'png');
                        await sock.sendMessage(chatId, { sticker: webpBuffer }, { quoted: msg });
                    } catch (error) {
                        console.error('Gagal bikin stiker teks:', error);
                        await reply('Waduh, gagal bikin stiker.');
                    }
                    continue;
                }

                // --- 4. FITUR PEMANDANGAN ALAM ---
                if (command === '!pemandangan' || command === '!healing') {
                    try {
                        await reply('Sedang mencari foto acak buat kamu...');
                        const angkaAcak = Math.floor(Math.random() * 10000);
                        const urlGambar = `https://picsum.photos/800/600?random=${angkaAcak}`;
                        const res = await fetch(urlGambar);
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        const imgBuffer = Buffer.from(await res.arrayBuffer());

                        await sock.sendMessage(
                            chatId,
                            { image: imgBuffer, caption: 'Nih foto buat healing.' },
                            { quoted: msg }
                        );
                    } catch (error) {
                        console.error('Gagal mengambil gambar:', error);
                        await reply('Waduh, gagal mengambil gambar.');
                    }
                    continue;
                }

                // --- 5A. FITUR SOUND MEME ---
                if (command === '!soundmeme') {
                    const folderSomem = './somem';
                    const audioExts = ['.mp3', '.ogg', '.wav', '.m4a', '.opus', '.aac'];
                    const files = getFilteredFiles(folderSomem, audioExts);

                    if (files === null) {
                        await reply('Folder "somem" belum dibuat.');
                        continue;
                    }
                    if (files.length === 0) {
                        await reply('Folder "somem" masih kosong (isi dengan file audio .mp3/.ogg/.wav).');
                        continue;
                    }

                    try {
                        const fileAcak = files[Math.floor(Math.random() * files.length)];
                        const filePath = path.join(folderSomem, fileAcak);
                        const audioBuffer = fs.readFileSync(filePath);
                        await sock.sendMessage(
                            chatId,
                            { audio: audioBuffer, mimetype: getAudioMimeType(filePath), ptt: false },
                            { quoted: msg }
                        );
                    } catch (error) {
                        console.error('Gagal mengirim sound meme:', error);
                        await reply('Waduh, gagal mengirim suaranya.');
                    }
                    continue;
                }

                // --- 5B. FITUR GAMBAR RANDOM ---
                if (command === '!gambarrandom') {
                    const folderGambar = './gambar';
                    const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
                    const files = getFilteredFiles(folderGambar, imageExts);

                    if (files === null) {
                        await reply('Folder "gambar" belum dibuat.');
                        continue;
                    }
                    if (files.length === 0) {
                        await reply('Folder "gambar" masih kosong (isi dengan file .jpg/.png/.webp).');
                        continue;
                    }

                    try {
                        const fileAcak = files[Math.floor(Math.random() * files.length)];
                        const imgBuffer = fs.readFileSync(path.join(folderGambar, fileAcak));
                        await sock.sendMessage(
                            chatId,
                            { image: imgBuffer, caption: 'Ini gambar random buat kamu!' },
                            { quoted: msg }
                        );
                    } catch (error) {
                        console.error('Gagal mengirim gambar random:', error);
                        await reply('Waduh, gagal mengirim gambar. Pastikan format filenya didukung.');
                    }
                    continue;
                }

                // --- 6. SEARCH INTERNET DENGAN JEDA ---
                if (command === '!search') {
                    const sekarang = Date.now();
                    const jeda = 15000;

                    if (sekarang - waktuTerakhirSearch < jeda) {
                        const sisaWaktu = Math.ceil((jeda - (sekarang - waktuTerakhirSearch)) / 1000);
                        await reply(`Sabar! Mesin pencarinya lagi ambil napas. Tunggu *${sisaWaktu} detik* lagi ya.`);
                        continue;
                    }

                    if (!arg) {
                        await reply('Mau cari apa? Contoh: *!search jadwal sholat hari ini*');
                        continue;
                    }

                    try {
                        waktuTerakhirSearch = sekarang;
                        await reply(`Sedang mencari: *${arg}*...`);

                        const results = await searchWeb(arg);
                        if (!results || results.length === 0) {
                            await reply('Hasil pencarian tidak ditemukan.');
                            continue;
                        }

                        let pesanBalasan = `*HASIL PENCARIAN: ${arg}*\n\n`;
                        results.forEach((res, i) => {
                            pesanBalasan += `*${i + 1}. ${res.title}*\n`;
                            pesanBalasan += `_${res.snippet}_\n`;
                            pesanBalasan += `${res.link}\n\n`;
                        });

                        await reply(pesanBalasan.trim());
                    } catch (error) {
                        console.error('Error saat Search:', error);
                        await reply('Gagal mencari di internet. Coba lagi beberapa saat.');
                    }
                    continue;
                }

                // --- 7. MENU & PING ---
                if (command === '!ping') {
                    await reply('Pong! Bot aktif dan berjalan normal.');
                    continue;
                }

                if (command === '!menu') {
                    const teksMenu =
                        `*MENU BOT WHATSAPP*\n\n` +
                        `1. *!ping* - Cek status bot\n` +
                        `2. *!tanya <pertanyaan>* - Tanya jawab dengan Gemini AI\n` +
                        `3. *!search <kata kunci>* - Cari info di internet\n` +
                        `4. *!stiker* / *!stiker <teks>* - Ubah gambar/GIF/video bersuara atau teks jadi stiker\n` +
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
                    await reply(teksMenu);
                    continue;
                }

                // --- 8. FITUR AI (GEMINI VIA !tanya) ---
                if (command === '!tanya') {
                    if (!aiModel) {
                        await reply('Fitur AI belum aktif karena GEMINI_API_KEY belum diatur di file .env.');
                        continue;
                    }
                    if (!arg) {
                        await reply('Mau tanya apa? Contoh: *!tanya Jelaskan apa itu Node.js*');
                        continue;
                    }

                    try {
                        const result = await aiModel.generateContent(arg);
                        const balasanAI = result.response.text();
                        await reply(balasanAI);
                    } catch (error) {
                        console.error('Error AI:', error.message || error);
                        await reply('Maaf, Gemini AI sedang bermasalah atau API key tidak valid.');
                    }
                    continue;
                }

                // --- 9. FITUR GAME: TEBAK KATA (HANGMAN) ---
                if (command === '!tebakkata') {
                    if (!arg) {
                        await reply('Tulis namamu dulu! Contoh: *!tebakkata Budi*');
                        continue;
                    }

                    if (sesiTebakKata[chatId]) {
                        await reply('Selesaikan dulu tebak kata yang lagi jalan, atau ketik *!nyerahtebak*.');
                        continue;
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

                    await reply(pesan);
                    continue;
                }

                if (command === '!nyerahtebak' && sesiTebakKata[chatId]) {
                    await reply(`Yah, menyerah! Kata rahasianya adalah: *${sesiTebakKata[chatId].secret}*`);
                    delete sesiTebakKata[chatId];
                    continue;
                }

                if (command === '!tebak' && sesiTebakKata[chatId]) {
                    const huruf = arg.toUpperCase();
                    const game = sesiTebakKata[chatId];

                    if (huruf.length !== 1 || !/^[A-Z]$/.test(huruf)) {
                        await reply('Masukkan tepat satu huruf A-Z! (contoh: *!tebak A*)');
                        continue;
                    }

                    if (game.guessed.includes(huruf)) {
                        await reply(`Huruf *${huruf}* sudah pernah ditebak! Coba yang lain.`);
                        continue;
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

                    await reply(balasan);
                    continue;
                }

                // --- 10. FITUR LIHAT HALL OF FAME ---
                if (command === '!lihatskor') {
                    if (hofTebakKata.length === 0) {
                        await reply('Belum ada pemain di Hall of Fame. Yuk main dan cetak rekor!');
                        continue;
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

                    await reply(pesanBalasan.trim());
                    continue;
                }
            } catch (err) {
                console.error('Error memproses pesan:', err);
            }
        }
    });
}

startBot().catch((err) => {
    console.error('Gagal menjalankan bot:', err);
    process.exit(1);
});
